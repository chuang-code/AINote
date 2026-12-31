import { SessionRepository } from '@baishou/database'
import {
  extractSessionIdFromSessionJsonFileName,
  isSessionColdShardFileName
} from '@baishou/shared'
import { SessionFileService } from './session-file.service'
import {
  areSessionSyncMtimeMapsEqual,
  buildSessionSyncMtimeEntry,
  collectColdShardFingerprintsBySession,
  extractVaultFromSessionSyncMtimeKey,
  isSessionDiskStatUnchanged,
  resolveGhostSessionIdsToDelete,
  sessionSyncMtimeKey,
  type SessionSyncMtimeEntry,
  type SessionSyncMtimeMap
} from './session-sync-mtime.util'
import {
  partitionSessionFilesByActiveVault,
  statAndSortSessionFilesNewestFirst
} from './session-sync-order.util'
import {
  canRepoReceiveStreamingAggregate,
  STREAMING_SESSION_MIN_BYTES
} from './session-stream-import.helper'
import type { DiskResyncOptions } from '../vault/disk-resync.types'

/** 大于等于 1MB 的会话文件导入后充分让出宏任务给移动端 Hermes GC 回收 */
const LARGE_SESSION_GC_YIELD_BYTES = 1 * 1024 * 1024

function toEpochMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}

const yieldMacroTask = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve)
    else setTimeout(resolve, 0)
  })

const yieldForLargeSessionGc = async (): Promise<void> => {
  await yieldMacroTask()
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

type DbSessionSyncRow = {
  id: string
  vaultId?: string | null
  vaultName?: string | null
  updatedAt?: Date | number | string | null
}

async function listDbSessionsForSync(repo: SessionRepository): Promise<DbSessionSyncRow[]> {
  const fastList = (
    repo as SessionRepository & {
      listSessionSyncMetadata?: () => Promise<DbSessionSyncRow[]>
    }
  ).listSessionSyncMetadata
  return typeof fastList === 'function' ? fastList.call(repo) : repo.findAllSessionsAcrossVaults(-1)
}

function extractActualSessionId(sessionData: unknown): string {
  const id = (sessionData as { session?: { id?: unknown } } | null | undefined)?.session?.id
  return typeof id === 'string' ? id.trim() : ''
}

function canSkipUnchangedDbSession(params: {
  recorded: SessionSyncMtimeEntry | undefined
  dbRecord: DbSessionSyncRow
  diskMtimeMs: number | undefined
  byteSize: number | undefined
  diskColdShards: string | undefined
  nextSyncMtimes: SessionSyncMtimeMap
  mtimeKey: string
}): boolean {
  const { recorded, dbRecord, diskMtimeMs, byteSize, diskColdShards, nextSyncMtimes, mtimeKey } =
    params
  if (isSessionDiskStatUnchanged(recorded, diskMtimeMs, byteSize, diskColdShards)) {
    return true
  }
  // 冷分片清单相较上次已记录水位发生变化（如后到旧 mtime 的 .part-NNNN.json）时禁止按主文件 mtime 跳过
  const coldShardsChanged =
    recorded !== undefined && (recorded.coldShards ?? '') !== (diskColdShards ?? '')
  if (coldShardsChanged) return false

  const dbUpdatedMs = toEpochMs(dbRecord.updatedAt)
  if (diskMtimeMs != null && dbUpdatedMs != null && diskMtimeMs <= dbUpdatedMs) {
    nextSyncMtimes[mtimeKey] = buildSessionSyncMtimeEntry(diskMtimeMs, byteSize, diskColdShards)
    return true
  }
  return false
}

export class SessionSyncService {
  constructor(
    private readonly sessionRepo: SessionRepository,
    private readonly fileService: SessionFileService
  ) {}

  private getBackgroundRepo(): SessionRepository {
    const withPriority = (
      this.sessionRepo as SessionRepository & {
        withLockPriority?: (priority: 'high' | 'low') => SessionRepository
      }
    ).withLockPriority
    return typeof withPriority === 'function'
      ? withPriority.call(this.sessionRepo, 'low')
      : this.sessionRepo
  }

  private canStreamLargeSessions(repo: SessionRepository): boolean {
    return (
      typeof this.fileService.supportsStreamingSessionRead === 'function' &&
      this.fileService.supportsStreamingSessionRead() &&
      typeof this.fileService.streamSessionIntoRepo === 'function' &&
      canRepoReceiveStreamingAggregate(repo)
    )
  }

  /**
   * 同步指定的 JSON Session 到 DB 影子表中。
   * 走后台低优锁，避免外部文件同步抢占前台 UI 读写；超过 8MB 时优先走原生流式分批入库。
   */
  async syncSessionFile(sessionId: string, vaultName?: string | null): Promise<void> {
    const normalizedSessionId =
      extractSessionIdFromSessionJsonFileName(`${sessionId}.json`) ?? sessionId
    if (!normalizedSessionId) return
    const bgRepo = this.getBackgroundRepo()

    if (this.canStreamLargeSessions(bgRepo)) {
      const byteSize =
        typeof this.fileService.getSessionFileByteSize === 'function'
          ? await this.fileService.getSessionFileByteSize(normalizedSessionId, vaultName)
          : undefined
      if (byteSize != null && byteSize >= STREAMING_SESSION_MIN_BYTES) {
        const streamed = await this.fileService.streamSessionIntoRepo({
          sessionId: normalizedSessionId,
          vaultName,
          repo: bgRepo
        })
        if (streamed?.status === 'missing') {
          await bgRepo.deleteSessions([normalizedSessionId])
        }
        return
      }
    }

    let fileContent: unknown = await this.fileService.readSession(normalizedSessionId, vaultName)

    if (!fileContent) {
      await bgRepo.deleteSessions([normalizedSessionId])
      return
    }
    try {
      await bgRepo.upsertAggregate(fileContent)
    } finally {
      fileContent = null
    }
  }

  private async importSingleSessionFile(params: {
    fileId: string
    vaultName: string | undefined
    byteSize: number | undefined
    diskMtimeMs: number | undefined
    diskColdShards: string | undefined
    mtimeKey: string
    maxBytes: number | undefined
    bgRepo: SessionRepository
    canonicalFileIds: ReadonlySet<string>
    appliedSessionIds: Set<string>
    nextSyncMtimes: SessionSyncMtimeMap
    options?: DiskResyncOptions
    checkAliasUnchanged?: (actualSessionId: string) => boolean
    onImported: (actualSessionId: string) => void
    /** 只补不删：存量修复用，避免本机文件落后于本机库时把库里消息删掉 */
    additiveOnly?: boolean
  }): Promise<'imported' | 'skipped' | 'skipped-alias' | 'skipped-unchanged' | 'aborted'> {
    const {
      fileId,
      vaultName,
      byteSize,
      diskMtimeMs,
      diskColdShards,
      mtimeKey,
      maxBytes,
      bgRepo,
      canonicalFileIds,
      appliedSessionIds,
      nextSyncMtimes,
      options,
      checkAliasUnchanged,
      onImported,
      additiveOnly = false
    } = params

    const isLargeForGc = byteSize != null && byteSize >= LARGE_SESSION_GC_YIELD_BYTES
    const exceedsWholeReadCap = maxBytes != null && byteSize != null && byteSize > maxBytes
    const shouldStream =
      !additiveOnly &&
      byteSize != null &&
      (byteSize >= STREAMING_SESSION_MIN_BYTES || exceedsWholeReadCap) &&
      this.canStreamLargeSessions(bgRepo)

    if (shouldStream) {
      let skipOutcome: 'skipped-alias' | 'skipped-unchanged' | null = null
      const fallbackVaultId =
        (vaultName ? options?.vaultIdByName?.[vaultName] : undefined) ??
        (!vaultName || vaultName === options?.activeVaultName ? options?.activeVaultId : undefined)
      const streamResult = await this.fileService.streamSessionIntoRepo({
        sessionId: fileId,
        vaultName,
        fallbackVaultId,
        repo: bgRepo,
        shouldAbort: options?.shouldAbort,
        checkShouldSkip: (actualSessionId) => {
          if (
            appliedSessionIds.has(actualSessionId) ||
            (actualSessionId !== fileId && canonicalFileIds.has(actualSessionId))
          ) {
            skipOutcome = 'skipped-alias'
            return true
          }
          if (actualSessionId !== fileId && checkAliasUnchanged?.(actualSessionId)) {
            skipOutcome = 'skipped-unchanged'
            return true
          }
          return false
        }
      })
      if (!streamResult || streamResult.status === 'missing') {
        return 'skipped'
      }
      if (streamResult.status === 'aborted') {
        return 'aborted'
      }
      if (streamResult.status === 'skipped') {
        return skipOutcome ?? 'skipped'
      }
      const actualSessionId = streamResult.actualSessionId!
      appliedSessionIds.add(actualSessionId)
      if (diskMtimeMs != null) {
        nextSyncMtimes[mtimeKey] = buildSessionSyncMtimeEntry(diskMtimeMs, byteSize, diskColdShards)
      }
      onImported(actualSessionId)
      await yieldForLargeSessionGc()
      return 'imported'
    }

    if (exceedsWholeReadCap) {
      console.warn('[SessionSyncService] skip oversized session main JSON', {
        sessionId: fileId,
        vaultName: vaultName ?? null,
        byteSize,
        maxBytes
      })
      return 'skipped'
    }

    let sessionData: unknown = await this.fileService.readSession(fileId, vaultName)
    if (!sessionData) {
      return 'skipped'
    }
    try {
      const actualSessionId = extractActualSessionId(sessionData)
      if (!actualSessionId) {
        return 'skipped'
      }
      if (
        appliedSessionIds.has(actualSessionId) ||
        (actualSessionId !== fileId && canonicalFileIds.has(actualSessionId))
      ) {
        return 'skipped-alias'
      }
      if (actualSessionId !== fileId && checkAliasUnchanged?.(actualSessionId)) {
        return 'skipped-unchanged'
      }
      if (additiveOnly) {
        // 存量修复只补不删：本机磁盘文件可能落后于本机库
        // （消息刚落库、文件还没写回），按「文件为准」删除会抹掉刚落库的消息。
        await bgRepo.upsertAggregate(sessionData, { deleteMissingMessages: false })
      } else {
        await bgRepo.upsertAggregate(sessionData)
      }
      sessionData = null
      appliedSessionIds.add(actualSessionId)
      if (diskMtimeMs != null) {
        nextSyncMtimes[mtimeKey] = buildSessionSyncMtimeEntry(diskMtimeMs, byteSize, diskColdShards)
      }
      onImported(actualSessionId)
    } finally {
      sessionData = null
    }
    if (isLargeForGc) {
      await yieldForLargeSessionGc()
    } else {
      await yieldMacroTask()
    }
    return 'imported'
  }

  /**
   * 在启动、增量同步完成后调用，重建 AI 会话记忆。
   * 传入 diskVaultNames 时扫描全部工作区 Sessions/（跨 vault），否则仅扫活跃 vault。
   */
  async fullScanArchives(options?: DiskResyncOptions): Promise<void> {
    const bgRepo = this.getBackgroundRepo()
    const vaultNames = [
      ...new Set((options?.diskVaultNames ?? []).map((n) => n.trim()).filter(Boolean))
    ]
    const rawFiles =
      vaultNames.length > 0
        ? await this.fileService.listSessionsAcrossVaults(vaultNames)
        : await this.fileService.listAllSessions()
    const coldShardsByKey = collectColdShardFingerprintsBySession(rawFiles)
    const allFiles = rawFiles.filter((f) => !isSessionColdShardFileName(`${f.id}.json`))
    const allDbSessions = await listDbSessionsForSync(bgRepo)
    const maxBytes = options?.maxSessionJsonReadBytes

    console.warn('[SessionSync][FullScan]', {
      mode: vaultNames.length > 0 ? 'all-vaults' : 'active-vault-only',
      vaultNames: vaultNames.length > 0 ? vaultNames : undefined,
      fileCount: allFiles.length,
      dbCount: allDbSessions.length
    })

    let upserted = 0
    let skipped = 0
    let skippedAlias = 0
    let aborted = false
    const canonicalFileIds = new Set(allFiles.map((f) => f.id))
    const appliedSessionIds = new Set<string>()
    const knownSyncMtimes = options?.knownSessionSyncMtimes ?? {}
    const nextSyncMtimes: SessionSyncMtimeMap = { ...knownSyncMtimes }
    const seenMtimeKeys = new Set<string>()
    const partitions = partitionSessionFilesByActiveVault(allFiles, options?.activeVaultName)

    for (const partition of partitions) {
      if (options?.shouldAbort?.()) {
        aborted = true
        break
      }
      const ordered = await statAndSortSessionFilesNewestFirst(partition, this.fileService, {
        needSize: maxBytes != null || this.canStreamLargeSessions(bgRepo),
        shouldAbort: options?.shouldAbort
      })
      if (options?.shouldAbort?.()) {
        aborted = true
        break
      }
      for (const { file: f, size: byteSize, mtimeMs: diskMtimeMs } of ordered) {
        if (options?.shouldAbort?.()) {
          aborted = true
          break
        }
        const vaultName = 'vaultName' in f ? f.vaultName : undefined
        const mtimeKey = sessionSyncMtimeKey(vaultName, f.id)
        const diskColdShards = coldShardsByKey.get(mtimeKey)
        seenMtimeKeys.add(mtimeKey)
        try {
          const outcome = await this.importSingleSessionFile({
            fileId: f.id,
            vaultName,
            byteSize,
            diskMtimeMs,
            diskColdShards,
            mtimeKey,
            maxBytes,
            bgRepo,
            canonicalFileIds,
            appliedSessionIds,
            nextSyncMtimes,
            options,
            onImported: (actualSessionId) => {
              upserted++
              try {
                options?.onSessionImported?.({
                  sessionId: actualSessionId,
                  vaultName,
                  importedCount: upserted
                })
              } catch {
                // UI 通知回调异常不中断会话恢复
              }
            }
          })
          if (outcome === 'aborted') {
            aborted = true
            break
          }
          if (outcome === 'skipped') skipped++
          else if (outcome === 'skipped-alias') skippedAlias++
        } catch (e: unknown) {
          skipped++
          console.warn(`[SessionSyncService] 同步会话 ${f.id} 失败，跳过（非致命）:`, e)
          if (byteSize != null && byteSize >= LARGE_SESSION_GC_YIELD_BYTES) {
            await yieldForLargeSessionGc()
          }
        }
      }
      if (aborted) break
    }

    await this.persistSyncMtimesIfChanged(
      knownSyncMtimes,
      nextSyncMtimes,
      seenMtimeKeys,
      vaultNames,
      options?.activeVaultName,
      aborted,
      options?.onSessionSyncMtimesUpdated
    )

    const deletedGhosts = aborted
      ? 0
      : await this.cleanupGhostSessions(allFiles, allDbSessions, options, bgRepo)

    console.warn('[SessionSync][FullScan] done', {
      upserted,
      skipped,
      skippedAlias,
      deletedGhosts,
      ...(aborted ? { aborted: true } : {})
    })
  }

  /**
   * 冷启动 reconcile：优先按本机已同步磁盘水位（mtimeMs + size + coldShards）及 DB updatedAt 比对，
   * 仅读入缺失或发生磁盘/冷分片变更的会话 JSON；支持协作式 shouldAbort 中止。
   */
  async reconcileFromDisks(options?: DiskResyncOptions): Promise<void> {
    const bgRepo = this.getBackgroundRepo()
    const vaultNames = [
      ...new Set((options?.diskVaultNames ?? []).map((n) => n.trim()).filter(Boolean))
    ]
    const rawFiles =
      vaultNames.length > 0
        ? await this.fileService.listSessionsAcrossVaults(vaultNames)
        : await this.fileService.listAllSessions()
    if (options?.shouldAbort?.()) return

    const coldShardsByKey = collectColdShardFingerprintsBySession(rawFiles)
    const allFiles = rawFiles.filter((f) => !isSessionColdShardFileName(`${f.id}.json`))
    const allDbSessions = await listDbSessionsForSync(bgRepo)
    if (options?.shouldAbort?.()) return

    const dbById = new Map(allDbSessions.map((s) => [s.id, s]))
    const maxBytes = options?.maxSessionJsonReadBytes

    console.warn('[SessionSync][Reconcile]', {
      mode: vaultNames.length > 0 ? 'all-vaults' : 'active-vault-only',
      vaultNames: vaultNames.length > 0 ? vaultNames : undefined,
      fileCount: allFiles.length,
      dbCount: allDbSessions.length
    })

    let upserted = 0
    let skippedUnchanged = 0
    let skipped = 0
    let skippedAlias = 0
    let aborted = false
    const canonicalFileIds = new Set(allFiles.map((f) => f.id))
    const appliedSessionIds = new Set<string>()
    const knownSyncMtimes = options?.knownSessionSyncMtimes ?? {}
    const nextSyncMtimes: SessionSyncMtimeMap = { ...knownSyncMtimes }
    const seenMtimeKeys = new Set<string>()
    const partitions = partitionSessionFilesByActiveVault(allFiles, options?.activeVaultName)

    for (const partition of partitions) {
      if (options?.shouldAbort?.()) {
        aborted = true
        break
      }
      const ordered = await statAndSortSessionFilesNewestFirst(partition, this.fileService, {
        needSize: maxBytes != null || this.canStreamLargeSessions(bgRepo),
        shouldAbort: options?.shouldAbort
      })
      if (options?.shouldAbort?.()) {
        aborted = true
        break
      }
      for (const { file: f, size: byteSize, mtimeMs: diskMtimeMs } of ordered) {
        if (options?.shouldAbort?.()) {
          aborted = true
          break
        }
        const vaultName = 'vaultName' in f ? f.vaultName : undefined
        const mtimeKey = sessionSyncMtimeKey(vaultName, f.id)
        const diskColdShards = coldShardsByKey.get(mtimeKey)
        seenMtimeKeys.add(mtimeKey)
        try {
          const dbRecord = dbById.get(f.id)
          if (
            dbRecord &&
            canSkipUnchangedDbSession({
              recorded: knownSyncMtimes[mtimeKey],
              dbRecord,
              diskMtimeMs,
              byteSize,
              diskColdShards,
              nextSyncMtimes,
              mtimeKey
            })
          ) {
            skippedUnchanged++
            continue
          }

          const outcome = await this.importSingleSessionFile({
            fileId: f.id,
            vaultName,
            byteSize,
            diskMtimeMs,
            diskColdShards,
            mtimeKey,
            maxBytes,
            bgRepo,
            canonicalFileIds,
            appliedSessionIds,
            nextSyncMtimes,
            options,
            checkAliasUnchanged: (actualSessionId) => {
              const existingAliasDb = dbById.get(actualSessionId)
              return Boolean(
                existingAliasDb &&
                canSkipUnchangedDbSession({
                  recorded: knownSyncMtimes[mtimeKey],
                  dbRecord: existingAliasDb,
                  diskMtimeMs,
                  byteSize,
                  diskColdShards,
                  nextSyncMtimes,
                  mtimeKey
                })
              )
            },
            onImported: (actualSessionId) => {
              upserted++
              try {
                options?.onSessionImported?.({
                  sessionId: actualSessionId,
                  vaultName,
                  importedCount: upserted
                })
              } catch {
                // UI 通知回调异常不中断会话恢复
              }
            }
          })
          if (outcome === 'aborted') {
            aborted = true
            break
          }
          if (outcome === 'skipped') skipped++
          else if (outcome === 'skipped-alias') skippedAlias++
          else if (outcome === 'skipped-unchanged') skippedUnchanged++
        } catch (e: unknown) {
          skipped++
          console.warn(`[SessionSyncService] reconcile 会话 ${f.id} 失败，跳过（非致命）:`, e)
          if (byteSize != null && byteSize >= LARGE_SESSION_GC_YIELD_BYTES) {
            await yieldForLargeSessionGc()
          }
        }
      }
      if (aborted) break
    }

    await this.persistSyncMtimesIfChanged(
      knownSyncMtimes,
      nextSyncMtimes,
      seenMtimeKeys,
      vaultNames,
      options?.activeVaultName,
      aborted,
      options?.onSessionSyncMtimesUpdated
    )

    const deletedGhosts = aborted
      ? 0
      : await this.cleanupGhostSessions(allFiles, allDbSessions, options, bgRepo)

    console.warn('[SessionSync][Reconcile] done', {
      upserted,
      skippedUnchanged,
      skipped,
      skippedAlias,
      deletedGhosts,
      ...(aborted ? { aborted: true } : {})
    })
  }

  /**
   * 存量修复：把「磁盘会话文件已更新、库中仍是旧内容」的会话重新入库。
   *
   * 触发场景：
   * - 同步在本地合并改写了会话文件，合并结果没有回传入库路径（文件有新消息、库里没有）；
   * - 入库过程中断（文件已落盘、事务未提交）；
   * - 历史版本遗留的文件与库不一致。
   *
   * 只比较本机水位（mtime + size + 冷分片指纹），未变化的会话不读盘，避免每轮全库重读。
   * 导入按消息 id 增量比对，缺哪条补哪条，不会用「条数多的一方」覆盖另一方。
   */
  async repairChangedSessions(
    options: DiskResyncOptions = {}
  ): Promise<{
    checked: number
    repaired: string[]
    failed: Array<{ sessionId: string; error: string }>
  }> {
    const bgRepo = this.getBackgroundRepo()
    const vaultNames = [
      ...new Set((options.diskVaultNames ?? []).map((n) => n.trim()).filter(Boolean))
    ]
    const rawFiles = await this.fileService.listSessionsAcrossVaults(vaultNames)
    if (options.shouldAbort?.()) return { checked: 0, repaired: [], failed: [] }

    const coldShardsByKey = collectColdShardFingerprintsBySession(rawFiles)
    const files = rawFiles.filter((f) => !isSessionColdShardFileName(`${f.id}.json`))
    const knownSyncMtimes = options.knownSessionSyncMtimes ?? {}
    const nextSyncMtimes: SessionSyncMtimeMap = { ...knownSyncMtimes }
    const canonicalFileIds = new Set(files.map((f) => f.id))
    const appliedSessionIds = new Set<string>()
    const seenMtimeKeys = new Set<string>()
    const repaired: string[] = []
    const failed: Array<{ sessionId: string; error: string }> = []
    let checked = 0
    let aborted = false

    for (const f of files) {
      if (options.shouldAbort?.()) {
        aborted = true
        break
      }
      const vaultName = 'vaultName' in f ? f.vaultName : undefined
      const mtimeKey = sessionSyncMtimeKey(vaultName, f.id)
      const diskColdShards = coldShardsByKey.get(mtimeKey)
      seenMtimeKeys.add(mtimeKey)
      checked++
      try {
        const diskMtimeMs = await this.fileService.getSessionFileMtimeMs(f.id, vaultName)
        const byteSize = await this.fileService.getSessionFileByteSize(f.id, vaultName)
        const recorded = knownSyncMtimes[mtimeKey]
        if (isSessionDiskStatUnchanged(recorded, diskMtimeMs, byteSize, diskColdShards)) {
          continue
        }
        const outcome = await this.importSingleSessionFile({
          fileId: f.id,
          vaultName,
          byteSize,
          diskMtimeMs,
          diskColdShards,
          mtimeKey,
          maxBytes: options.maxSessionJsonReadBytes,
          bgRepo,
          canonicalFileIds,
          appliedSessionIds,
          nextSyncMtimes,
          options,
          additiveOnly: true,
          onImported: () => {}
        })
        if (outcome === 'imported') repaired.push(f.id)
      } catch (e: unknown) {
        failed.push({
          sessionId: f.id,
          error: e instanceof Error ? e.message : String(e)
        })
      }
    }

    await this.persistSyncMtimesIfChanged(
      knownSyncMtimes,
      nextSyncMtimes,
      seenMtimeKeys,
      vaultNames,
      options.activeVaultName,
      aborted,
      options.onSessionSyncMtimesUpdated
    )

    console.warn('[SessionSync][Repair] done', {
      checked,
      repaired: repaired.length,
      failed: failed.length,
      aborted: aborted ? true : undefined
    })
    return { checked, repaired, failed }
  }

  /**
   * 单会话定点修复：打开会话时检查「文件是否比上次入库更新」，
   * 更新过才读盘重新入库，没变过只做一次 stat，不产生额外 IO。
   */
  async repairSessionIfChanged(
    sessionId: string,
    vaultName: string | null | undefined,
    options: DiskResyncOptions = {}
  ): Promise<{ checked: boolean; repaired: boolean; error?: string }> {
    try {
      const normalizedId =
        extractSessionIdFromSessionJsonFileName(`${sessionId}.json`) ?? sessionId.trim()
      if (!normalizedId) return { checked: false, repaired: false }
      const knownSyncMtimes = options.knownSessionSyncMtimes ?? {}
      const mtimeKey = sessionSyncMtimeKey(vaultName, normalizedId)
      const diskMtimeMs = await this.fileService.getSessionFileMtimeMs(normalizedId, vaultName)
      const byteSize = await this.fileService.getSessionFileByteSize(normalizedId, vaultName)
      if (diskMtimeMs == null || !Number.isFinite(diskMtimeMs)) {
        return { checked: false, repaired: false }
      }
      const recorded = knownSyncMtimes[mtimeKey]
      // 单会话定点检查只比对 mtime + size：冷分片指纹需要额外列目录，
      // 而 getSessionFileMtimeMs 已经把冷分片的 mtime 计入最大值。
      const unchanged =
        !!recorded &&
        Math.abs(diskMtimeMs - recorded.mtimeMs) <= 1 &&
        (recorded.size == null || byteSize == null || recorded.size === byteSize)
      if (unchanged) {
        return { checked: true, repaired: false }
      }
      const nextSyncMtimes: SessionSyncMtimeMap = { ...knownSyncMtimes }
      const outcome = await this.importSingleSessionFile({
        fileId: normalizedId,
        vaultName: vaultName ?? undefined,
        byteSize,
        diskMtimeMs,
        diskColdShards: undefined,
        mtimeKey,
        maxBytes: options.maxSessionJsonReadBytes,
        bgRepo: this.getBackgroundRepo(),
        canonicalFileIds: new Set([normalizedId]),
        appliedSessionIds: new Set<string>(),
        nextSyncMtimes,
        options,
        additiveOnly: true,
        onImported: () => {}
      })
      if (outcome === 'imported' && options.onSessionSyncMtimesUpdated) {
        try {
          await options.onSessionSyncMtimesUpdated(nextSyncMtimes)
        } catch {
          // 水位持久化失败不阻断修复
        }
      }
      return { checked: true, repaired: outcome === 'imported' }
    } catch (e: unknown) {
      return {
        checked: true,
        repaired: false,
        error: e instanceof Error ? e.message : String(e)
      }
    }
  }

  private async persistSyncMtimesIfChanged(
    knownSyncMtimes: Readonly<SessionSyncMtimeMap>,
    nextSyncMtimes: SessionSyncMtimeMap,
    seenMtimeKeys: ReadonlySet<string>,
    vaultNames: readonly string[],
    activeVaultName: string | undefined,
    aborted: boolean,
    onUpdated?: (next: SessionSyncMtimeMap) => Promise<void> | void
  ): Promise<void> {
    if (!onUpdated) return
    if (!aborted) {
      const scannedScopes = new Set<string>(
        vaultNames.length > 0 ? vaultNames : [activeVaultName?.trim() || '__default__']
      )
      for (const key of Object.keys(nextSyncMtimes)) {
        const scope = extractVaultFromSessionSyncMtimeKey(key)
        if (scannedScopes.has(scope) && !seenMtimeKeys.has(key)) {
          delete nextSyncMtimes[key]
        }
      }
    }
    if (!areSessionSyncMtimeMapsEqual(knownSyncMtimes, nextSyncMtimes)) {
      try {
        await onUpdated(nextSyncMtimes)
      } catch {
        // 水位持久化失败不阻断同步主流程
      }
    }
  }

  private async cleanupGhostSessions(
    allFiles: ReadonlyArray<{ id: string; vaultName?: string }>,
    allDbSessions: ReadonlyArray<{
      id: string
      vaultName?: string | null
      vaultId?: string | null
    }>,
    options?: DiskResyncOptions,
    repo: SessionRepository = this.sessionRepo
  ): Promise<number> {
    const toDeleteIds = resolveGhostSessionIdsToDelete(allFiles, allDbSessions, options)
    if (toDeleteIds.length > 0) {
      await repo.deleteSessions(toDeleteIds)
    }
    return toDeleteIds.length
  }
}
