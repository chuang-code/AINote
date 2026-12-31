import type {
  IncrementalSyncPlanPreview,
  IncrementalSyncResult,
  ManifestEntry,
  SyncManifest,
  SyncProgressCallback,
  IncrementalSyncRunOptions
} from '@baishou/shared'
import {
  assertBidirectionalSyncDivergenceAllowed,
  buildIncrementalSyncPlanPreview,
  buildSyncConflictEventId,
  findPendingConflictByPath,
  mergePendingConflictItems,
  normalizeSyncObjectPath,
  type SyncConflictResolvedEvent,
  collectManifestVaultScopes,
  extractOversizedFileItem,
  extractVaultDirNamesFromManifestVaultMeta,
  extractVaultDirNamesFromRegistryRaw,
  finalizeIncrementalSyncManifest,
  isFileTooLargeForPlanError,
  isLegacyRemoteManifest,
  normalizeSyncManifest,
  pickRemoteSyncManifestRecord,
  SYNC_MANIFEST_FILENAME,
  isDiaryContentSyncPath,
  mergeJournalText,
  selectJournalMergeBase,
  isSessionJsonSyncPath,
  isStructuredJsonMergeSyncPath,
  isSyncRevisionConflictError,
  buildIncrementalSyncPlanMergeResult,
  buildIncrementalSyncPlanReuseBaseline,
  isSyncDivergenceConfirmationRequiredError,
  mergeVaultRegistryJsonText,
  mergeVaultSettingsOverridesJsonText,
  partitionSyncDecisionsByDependencyPhase,
  resolvePostConflictSnapshotHeadRevision,
  resolveSyncMergeDecisions,
  shouldAdvanceNoOpRemoteHeadRevision,
  SyncDeletePropagationChoiceRequiredError,
  SyncDeletePropagationBlockedError,
  SyncDivergenceConfirmationRequiredError,
  SyncDivergenceExceededError,
  SyncOversizedFilesError,
  prepareVaultRenamePassForPlan,
  prepareVaultRenamePassForSync,
  VAULT_REGISTRY_FILENAME,
  type SyncOversizedFileItem
} from '@baishou/shared'
import * as fs from 'fs'
import { runSelfHostedS3, type S3Workspace } from '@baishou/shared'
import { checkSelfHostedS3RemoteVersion } from '@baishou/shared'
import { guardedS3Transport, type S3PendingItem } from '@baishou/shared'
import { md5HexCrossPlatform } from '@baishou/shared'
import { replaceAutoDownload } from './self-hosted-s3-file'
import { isMonthlyJsonlRawPath } from '../raw-data/monthly-jsonl-path.util'
import type { IIncrementalSyncService } from './incremental-sync.interface'
import { threeWayMerge } from './three-way-merge'
import { S3NotConfiguredError, S3SyncError } from './sync.errors'
import { ThreeWaySyncManifestMixin } from './three-way-sync.manifest'
import { limitExecute } from './three-way-sync.utils'
import {
  applyJsonlConflictResolved,
  classifyMonthlyJsonlPath,
  shardKeyValidatorForJsonlKind
} from '../raw-data/monthly-jsonl-path.util'
import { MonthlyJsonlStore } from '../raw-data/stores/monthly-jsonl.store'
import { createNodeFileSystem } from '../fs/create-node-file-system'
import { mergeDesktopJsonlConflict } from './three-way-sync.jsonl'
import { mergeDesktopSessionJsonConflict } from './three-way-sync.session'
import * as path from 'path'

export { limitExecute } from './three-way-sync.utils'
export type {
  SyncContentSource,
  SyncContentWrittenHook,
  SyncLocalFileBackupHook,
  SyncLocalFileBackupReason
} from './three-way-sync.core'

/**
 * 三向合并增量同步服务
 *
 * 采用三向合并算法（本地 vs 远程 vs 祖先），支持删除传播。
 */
export class ThreeWaySyncService
  extends ThreeWaySyncManifestMixin
  implements IIncrementalSyncService
{
  /** 轻量检查远端是否已有新的清单提交（只发一次条件 GET）。 */
  async checkS3RemoteVersion(): Promise<{ changed: boolean }> {
    await this.loadConfig()
    if (this.config.target !== 's3' || !this.config.enabled) return { changed: false }
    return checkSelfHostedS3RemoteVersion(this.config)
  }

  /**
   * 共同祖先正文存储（设备本地，不参与同步）。
   *
   * 位置固定在 `<存储根>/.baishou/baseline/`，文件名是同步相对路径的编码形式。
   * `.baishou/baseline/**` 不在同步扫描范围内（只有 `.baishou/settings/**` 会被同步）。
   */
  /**
   * 祖先正文的历史候选文件。
   *
   * 两端并发写入时，共同祖先会被冲掉：先上传的一端把祖先换成了自己的版本。
   * 保留最近若干份候选，合并时才能挑出真正落在两端正文里的那一份。
   */
  private async resolveBaselineHistoryFilePath(key: string): Promise<string> {
    const root = await this.getSyncRoot()
    return path.join(root, '.baishou', 'baseline', `${encodeURIComponent(key)}.hist.json`)
  }

  /** 读取祖先正文候选（由新到旧）。 */
  private async readBaselineHistory(key: string): Promise<{ hash: string; text: string }[]> {
    try {
      const file = await this.resolveBaselineHistoryFilePath(key)
      const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as {
        entries?: { hash?: string; text?: string }[]
      }
      const entries = Array.isArray(parsed.entries) ? parsed.entries : []
      return entries
        .filter((item) => typeof item.hash === 'string' && typeof item.text === 'string')
        .map((item) => ({ hash: item.hash as string, text: item.text as string }))
    } catch {
      return []
    }
  }

  /** 记入一份祖先正文候选（按内容去重，只保留最近若干份）。 */
  private async appendBaselineHistory(key: string, bytes: Uint8Array): Promise<void> {
    const file = await this.resolveBaselineHistoryFilePath(key)
    const text = new TextDecoder().decode(bytes)
    const hash = md5HexCrossPlatform(bytes)
    const entries = await this.readBaselineHistory(key)
    const next = [{ hash, text }, ...entries.filter((item) => item.hash !== hash)].slice(0, 5)
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    await fs.promises.writeFile(tmp, JSON.stringify({ entries: next }), 'utf8')
    await fs.promises.rename(tmp, file)
  }

  /** 待处理冲突清单的本地存放位置（设备本地，不参与同步）。 */
  private async resolvePendingConflictsFilePath(): Promise<string> {
    const root = await this.getSyncRoot()
    return path.join(root, '.baishou', 'sync-pending.json')
  }

  /** 已解决冲突事件的本地存放位置（设备本地，不参与同步）。 */
  private async resolveResolvedEventsFilePath(): Promise<string> {
    const root = await this.getSyncRoot()
    return path.join(root, '.baishou', 'sync-conflict-resolved.json')
  }

  /** 读取上一次自动同步留下的待处理冲突清单。 */
  async getPendingSyncConflicts(): Promise<S3PendingItem[]> {
    try {
      const file = await this.resolvePendingConflictsFilePath()
      const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as {
        pending?: S3PendingItem[]
      }
      return Array.isArray(parsed.pending) ? parsed.pending : []
    } catch {
      return []
    }
  }

  /** 已解决的冲突事件：待办里移除后仍要留痕，重复轮询不能再用同一个事件标识。 */
  async getResolvedConflictEvents(): Promise<SyncConflictResolvedEvent[]> {
    try {
      const file = await this.resolveResolvedEventsFilePath()
      const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as {
        events?: SyncConflictResolvedEvent[]
      }
      return Array.isArray(parsed.events) ? parsed.events : []
    } catch {
      return []
    }
  }

  private async appendResolvedConflictEvent(event: SyncConflictResolvedEvent): Promise<void> {
    try {
      const file = await this.resolveResolvedEventsFilePath()
      const events = await this.getResolvedConflictEvents()
      const next = [event, ...events.filter((item) => item.eventId !== event.eventId)].slice(0, 200)
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(file, JSON.stringify({ events: next }, null, 2), 'utf8')
    } catch {
      // 留痕失败不影响裁决结果本身
    }
  }

  /** 冲突事件标识的作用域：存储目标 + 同步根（工作区）。 */
  private async conflictEventScope(): Promise<{ target: string; scope: string }> {
    return { target: this.config.target ?? 's3', scope: await this.getSyncRoot() }
  }

  /**
   * 记录本轮自动同步的待处理冲突，供界面展示与人工裁决。
   *
   * 合并写入：新一轮没有提到的旧条目一律保留；同一路径重复出现只保留一条，
   * 首次发现时间与事件标识沿用旧值，版本没变时不重写文件。
   * 冲突只能由用户裁决后消失，重启、空检查、再次手动同步都不能把它清掉。
   */
  async savePendingSyncConflicts(pending: S3PendingItem[]): Promise<void> {
    try {
      const file = await this.resolvePendingConflictsFilePath()
      let previous: S3PendingItem[] = []
      try {
        const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as {
          pending?: S3PendingItem[]
        }
        previous = Array.isArray(parsed.pending) ? parsed.pending : []
      } catch {
        previous = []
      }
      const { target, scope } = await this.conflictEventScope()
      const resolved = await this.getResolvedConflictEvents()
      const merged = mergePendingConflictItems({
        previous,
        incoming: pending,
        now: Date.now(),
        target,
        scope,
        avoidEventIds: resolved.map((event) => event.eventId)
      })
      // 内容没变就不重写：重复轮询不能留下「同一快照被反复保存」的痕迹。
      if (!merged.changed) return
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(
        file,
        JSON.stringify({ updatedAt: Date.now(), pending: merged.items }, null, 2),
        'utf8'
      )
    } catch {
      // 冲突清单写入失败不影响同步本身
    }
  }

  /**
   * 整体覆盖待处理冲突清单。
   *
   * 与 savePendingSyncConflicts 的合并写入相对：人工裁决成功后必须真正移除对应条目，
   * 否则合并写入会把上一轮的条目重新写回，被裁决的冲突会一直挂在清单里。
   */
  private async writePendingSyncConflicts(pending: S3PendingItem[]): Promise<void> {
    try {
      const file = await this.resolvePendingConflictsFilePath()
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      await fs.promises.writeFile(
        file,
        JSON.stringify({ updatedAt: Date.now(), pending }, null, 2),
        'utf8'
      )
    } catch {
      // 冲突清单写入失败不影响同步本身
    }
  }

  /**
   * 已被挂起、等待人工裁决的对象路径。
   *
   * 这些路径在普通同步里既不上传也不下载：普通「确认同步」只授权执行安全变更，
   * 不能替用户决定冲突保留哪一版。只有冲突抽屉里明确选择后才会继续。
   */
  private async resolveHeldConflictPaths(
    decisions: readonly {
      filePath: string
      type: string
      ancestorEntry?: unknown
      localEntry?: unknown
      remoteEntry?: unknown
    }[]
  ): Promise<Set<string>> {
    const pending = await this.getPendingSyncConflicts()
    const byPath = new Map(decisions.map((d) => [d.filePath, d]))
    return new Set(
      pending
        .filter((item) => {
          const d = byPath.get(item.path)
          if (
            !d ||
            d.ancestorEntry ||
            !isDiaryContentSyncPath(item.path) ||
            (item.category !== 'divergence' && item.category !== 'batch')
          )
            return true
          // Replan a one-sided addition only. Never turn an overwrite into an approved transfer.
          return !(
            (d.type === 'upload' && !d.remoteEntry && item.local && !item.remote) ||
            (d.type === 'download' && !d.localEntry && item.remote && !item.local)
          )
        })
        .map((item) => item.path)
        .filter(Boolean)
    )
  }

  private async retireTransferredHolds(paths: string[]) {
    if (!paths.length) return
    const completed = new Set(paths)
    const pending = await this.getPendingSyncConflicts()
    const remaining = pending.filter(
      (item) =>
        !completed.has(item.path) || (item.category !== 'divergence' && item.category !== 'batch')
    )
    if (remaining.length !== pending.length) await this.writePendingSyncConflicts(remaining)
  }

  /** 冲突副本目录（设备本地，不参与同步）。 */
  private async resolveConflictCopiesDir(): Promise<string> {
    const root = await this.getSyncRoot()
    return path.join(root, '.baishou', 'sync-conflict-backups')
  }

  /**
   * 找一份可校验的远端冲突副本。
   *
   * 只有内容哈希与待处理条目记录的远端版本一致才算可用：
   * 「下载前保存的旧本地稿」哈希对不上，绝不会被当成云端正文。
   */
  private async readVerifiableConflictCopy(
    filePath: string,
    expectedHash?: string
  ): Promise<{ bytes: Uint8Array; hash: string; savedAt: number } | undefined> {
    try {
      const dir = await this.resolveConflictCopiesDir()
      const safeName = filePath.replace(/[\\/]/g, '__')
      const names = (await fs.promises.readdir(dir)).filter((name) =>
        name.endsWith(`_${safeName}.remote`)
      )
      const entries = await Promise.all(
        names.map(async (name) => {
          const full = path.join(dir, name)
          const stat = await fs.promises.stat(full)
          const bytes = await fs.promises.readFile(full)
          return { bytes, hash: md5HexCrossPlatform(bytes), savedAt: stat.mtimeMs }
        })
      )
      return entries
        .filter((item) => !expectedHash || item.hash === expectedHash)
        .sort((a, b) => b.savedAt - a.savedAt)[0]
    } catch {
      return undefined
    }
  }

  /**
   * 读取同一文件在本地与远端的两版内容，供界面并排展示差异。
   *
   * 同时返回本地内容哈希与远端版本号：裁决保存时要用它们确认
   * 「保存的仍是界面上展示的那一版」，避免后台改动被悄悄覆盖。
   *
   * 云端当前读不到时回退到可校验的冲突副本（标明来自副本），没有可校验副本就明确报错，
   * 不能把空串当成云端正文交给用户裁决。
   */
  async getSyncConflictContents(filePath: string): Promise<{
    local: string
    remote: string
    localHash: string
    remoteHash: string
    remoteTag?: string
    /** 云端正文来自本地可校验副本（此刻读不到云端） */
    remoteFromCopy?: boolean
    /** 副本保存时间（毫秒） */
    remoteCopyAt?: number
  }> {
    const localPath = await this.resolveSyncFullPath(filePath)
    const local = fs.existsSync(localPath) ? await fs.promises.readFile(localPath, 'utf8') : ''
    const config = await this.getConfig()
    if (config.target !== 's3') throw new Error('当前同步目标不支持冲突裁决')
    const pendingItem = findPendingConflictByPath(await this.getPendingSyncConflicts(), filePath)
    const transport = guardedS3Transport(config, async () => {})
    try {
      const object = await transport.get(filePath)
      const remoteHash = md5HexCrossPlatform(object.bytes)
      // 旧挂起项可能没有副本：读到云端正文就补一份，之后离线才有可校验的回退。
      if (!(await this.readVerifiableConflictCopy(filePath, remoteHash))) {
        await this.saveConflictCopy(filePath, object.bytes, 'remote')
      }
      return {
        local,
        remote: new TextDecoder().decode(object.bytes),
        localHash: md5HexCrossPlatform(new TextEncoder().encode(local)),
        remoteHash,
        remoteTag: object.tag
      }
    } catch {
      const copy = await this.readVerifiableConflictCopy(filePath, pendingItem?.remote?.hash)
      if (!copy) {
        throw new Error('未能获取云端版本：当前读不到云端，且没有可校验的冲突副本')
      }
      return {
        local,
        remote: new TextDecoder().decode(copy.bytes),
        localHash: md5HexCrossPlatform(new TextEncoder().encode(local)),
        remoteHash: copy.hash,
        remoteFromCopy: true,
        remoteCopyAt: copy.savedAt
      }
    }
  }

  /**
   * 采用人工裁决结果：写回本地文件，并按远端当前版本条件上传。
   *
   * 裁决成功后立刻从待处理清单里移除该条目，并把这次事件记入已解决留痕。
   *
   * @param expected 界面上展示的那一版：远端版本号、远端内容哈希与本地内容哈希。
   *   任一项与当前实际值不一致时直接拒绝写入，让用户看到差异后重新裁决。
   */
  async resolveSyncConflict(
    filePath: string,
    content: string,
    expected?: { remoteTag?: string; localHash?: string; remoteHash?: string }
  ): Promise<void> {
    const localPath = await this.resolveSyncFullPath(filePath)
    const bytes = new TextEncoder().encode(content)
    const existing = fs.existsSync(localPath) ? await fs.promises.readFile(localPath, 'utf8') : ''
    const config = await this.getConfig()
    if (config.target !== 's3') throw new Error('当前同步目标不支持冲突裁决')
    const transport = guardedS3Transport(config, async () => {})

    // 先校验版本，再落盘：界面上看到的版本已经变了就别覆盖。
    const object = await transport.get(filePath)
    if (expected?.remoteTag && object.tag && expected.remoteTag !== object.tag) {
      throw new Error('云端版本已更新，请重新查看差异后再保存')
    }
    if (expected?.remoteHash && expected.remoteHash !== md5HexCrossPlatform(object.bytes)) {
      throw new Error('云端版本已更新，请重新查看差异后再保存')
    }
    const currentLocalHash = md5HexCrossPlatform(new TextEncoder().encode(existing))
    if (expected?.localHash && expected.localHash !== currentLocalHash) {
      throw new Error('本地文件已变化，请重新查看差异后再保存')
    }

    if (existing !== content) {
      await this.backupFile(filePath, '', 'conflict')
      await fs.promises.mkdir(path.dirname(localPath), { recursive: true })
      await fs.promises.writeFile(localPath, bytes)
    }
    await transport.put(filePath, bytes, object.tag)
    const allPending = await this.getPendingSyncConflicts()
    const resolvedItem = findPendingConflictByPath(allPending, filePath)
    const key = normalizeSyncObjectPath(filePath)
    await this.writePendingSyncConflicts(
      allPending.filter((item) => normalizeSyncObjectPath(item.path) !== key)
    )
    if (resolvedItem) {
      const { target, scope } = await this.conflictEventScope()
      await this.appendResolvedConflictEvent({
        eventId:
          resolvedItem.eventId ??
          buildSyncConflictEventId({ target, scope, path: resolvedItem.path }),
        path: resolvedItem.path,
        firstDetectedAt: resolvedItem.firstDetectedAt,
        resolvedAt: Date.now(),
        versions: resolvedItem.versions
      })
    }
    await this.notifyContentWritten(filePath, 'manual-merge')
    await this.publishResolvedManifest(filePath, bytes)
  }

  /**
   * 裁决结果要立刻对其他设备可见。
   *
   * 裁决走的是直接 PUT，不产生同步轮次；云端清单里仍是旧版本时，
   * 另一端按清单判断会认为「没有变化」，因而永远看不到这次裁决。
   * 这里只改这一个条目：本地清单、祖先快照与云端清单同步到裁决后的版本。
   */
  private async publishResolvedManifest(filePath: string, bytes: Uint8Array): Promise<void> {
    const entry: ManifestEntry = {
      hash: md5HexCrossPlatform(bytes),
      size: bytes.byteLength,
      lastModified: Date.now()
    }
    try {
      const localManifest = await this.getLocalManifest()
      localManifest.files = { ...(localManifest.files ?? {}), [filePath]: entry }
      await this.saveLocalManifest(localManifest)
    } catch {
      // 本地清单刷新失败不影响裁决结果本身
    }
    try {
      const ancestor = await this.getRemoteSnapshot()
      ancestor.files = { ...(ancestor.files ?? {}), [filePath]: entry }
      await this.saveRemoteSnapshot(ancestor)
    } catch {
      // 祖先快照刷新失败不影响裁决结果本身
    }
    try {
      await this.patchRemoteManifest(filePath, entry)
    } catch {
      // 云端清单刷新失败不影响裁决结果本身
    }
  }

  /** 只改云端清单里的一个条目，其余保持原样，再传回云端。 */
  private async patchRemoteManifest(filePath: string, entry: ManifestEntry): Promise<void> {
    const remoteFiles = await this.cloudClient.listFiles()
    const manifestFile = pickRemoteSyncManifestRecord(remoteFiles)
    if (!manifestFile) return
    const metaDir = await this.getSyncMetaDirectory()
    const tempPath = path.join(metaDir, `temp-resolved-manifest-${Date.now()}.json`)
    await fs.promises.mkdir(metaDir, { recursive: true })
    await this.cloudClient.downloadFile(manifestFile.filename, tempPath)
    try {
      const raw = await fs.promises.readFile(tempPath, 'utf8')
      const manifest = normalizeSyncManifest(JSON.parse(raw) as SyncManifest)
      manifest.files = { ...(manifest.files ?? {}), [filePath]: entry }
      await fs.promises.writeFile(tempPath, JSON.stringify(manifest, null, 2), 'utf8')
      await this.cloudClient.uploadFile(tempPath, `.baishou/${SYNC_MANIFEST_FILENAME}`)
    } finally {
      try {
        await fs.promises.unlink(tempPath)
      } catch {
        // 临时文件清理失败不影响同步本身
      }
    }
  }

  async autoSyncS3(
    current: S3Workspace['current'],
    context: () => Promise<
      Omit<Awaited<ReturnType<S3Workspace['snapshot']>>, 'local' | 'ancestor'>
    >,
    options?: { deferPaths?: ReadonlySet<string> }
  ) {
    this.invalidatePreparedManifests()
    const config = await this.getConfig()
    const valid = async () =>
      (await current()) && (await this.getSyncStorageHistoryState()) === 'match'
    // 上一轮已挂起、仍未裁决的冲突：本轮只保护这些对象，其余日记与聊天照常同步。
    const heldConflicts = (await this.getPendingSyncConflicts()).filter(
      (item) => item?.path && (item.category === undefined || item.category === 'conflict')
    )
    try {
      const result = await runSelfHostedS3({
        config,
        current: valid,
        deferPaths: options?.deferPaths,
        heldConflicts,
        onWritten: async (key, source) => {
          await this.notifyContentWritten(key, source)
        },
        snapshot: async () => ({
          ...(await context()),
          local: await this.buildLocalManifest(undefined, true),
          ancestor: await this.getRemoteSnapshot()
        }),
        read: async (key) => fs.promises.readFile(await this.resolveSyncFullPath(key)),
        replace: async (key, bytes, expected) => {
          const file = await this.resolveSyncFullPath(key)
          if (expected) await this.backupFile(key, expected, 'download-overwrite')
          if (!(await valid())) throw new Error('scope changed')
          await replaceAutoDownload(file, bytes, expected)
          if (isMonthlyJsonlRawPath(key))
            await this.markMonthlyJsonlPendingAfterExternalWrite(key, file)
        },
        checkpoint: async (manifest, ancestorManifest) => {
          await this.saveLocalManifest(manifest)
          if (!(await valid())) throw new Error('scope changed')
          await this.saveRemoteSnapshot(ancestorManifest ?? manifest)
          await this.saveLastRemoteVaultsSnapshot()
        },
        baseline: {
          read: async (key) => {
            const entries = await this.readBaselineHistory(key)
            const latest = entries[0]
            return latest ? new TextEncoder().encode(latest.text) : undefined
          },
          readAll: async (key) => this.readBaselineHistory(key),
          save: async (key, bytes) => {
            await this.appendBaselineHistory(key, bytes)
          }
        }
      })
      // 待处理冲突落到本地清单，界面才能列出待人工裁决的对象。
      if (result.report.outcome === 'ok') {
        await this.retireTransferredHolds([...result.uploaded, ...result.downloaded])
      }
      await this.savePendingSyncConflicts(result.report.pending ?? [])
      return result
    } finally {
      this.invalidatePreparedManifests()
    }
  }
  /**
   * 是否启用「日记冲突不做时钟裁定」。
   *
   * 自建 S3 同步要求：日记正文两端都改过时只能合并或交人工裁决，
   * 不能按首次上传、设备时钟或云端对象时间替用户选边。
   * 官方云与移动端沿用既有裁决方式。
   */
  protected isDiaryConflictProtectionEnabled(): boolean {
    return this.config.target === 's3'
  }

  /**
   * 日记正文的三方合并。
   *
   * 以共同祖先正文为基准做段落级合并：能合并就写出合并结果并按远端当前版本
   * 条件上传，两端随之收敛；同一段被两端改写、或没有可用基线时不合，
   * 交人工裁决。
   */
  protected async mergeDiaryConflict(
    filePath: string
  ): Promise<'merged' | 'conflict' | 'divergent'> {
    const localPath = await this.resolveSyncFullPath(filePath)
    const localText = fs.existsSync(localPath) ? await fs.promises.readFile(localPath, 'utf8') : ''
    const config = await this.getConfig()
    if (config.target !== 's3') return 'divergent'
    const transport = guardedS3Transport(config, async () => {})
    let object
    try {
      object = await transport.get(filePath)
    } catch {
      return 'divergent'
    }
    const remoteText = new TextDecoder().decode(object.bytes)
    const candidates = await this.readBaselineHistory(filePath)
    const picked = candidates.length
      ? selectJournalMergeBase(candidates, localText, remoteText, undefined)
      : null
    // 挑不出真正落在两端正文里的共同祖先：宁可交给人工，也不拿猜的基准硬合。
    if (!picked) return 'divergent'
    const result = mergeJournalText(picked.text, localText, remoteText)
    if (result.conflicts > 0) return 'conflict'
    const bytes = new TextEncoder().encode(result.text)
    const localHash = md5HexCrossPlatform(new TextEncoder().encode(localText))
    await this.backupFile(filePath, localHash, 'conflict')
    await replaceAutoDownload(localPath, bytes, localHash)
    await transport.put(filePath, bytes, object.tag)
    await this.appendBaselineHistory(filePath, bytes)
    await this.notifyContentWritten(filePath, 'auto-merge')
    return 'merged'
  }

  /**
   * 挂起一个日记冲突：两版都保留并各自留档，等待人工裁决。
   *
   * 本地文件保持原样（用户写的内容不被改写），远端版本另存一份可读副本，
   * 即使日记之后被删除也能从冲突副本找回。
   */
  protected async hangDiaryConflict(
    filePath: string,
    decision: { localEntry?: { hash: string; size: number; lastModified: number } | null },
    sameParagraph: boolean,
    pending: S3PendingItem[]
  ): Promise<void> {
    const localPath = await this.resolveSyncFullPath(filePath)
    const localText = fs.existsSync(localPath) ? await fs.promises.readFile(localPath, 'utf8') : ''
    const localHash = md5HexCrossPlatform(new TextEncoder().encode(localText))
    await this.backupFile(filePath, localHash, 'conflict')
    let remote: S3PendingItem['remote']
    const config = await this.getConfig()
    if (config.target === 's3') {
      const transport = guardedS3Transport(config, async () => {})
      try {
        const object = await transport.get(filePath)
        remote = {
          hash: md5HexCrossPlatform(object.bytes),
          size: object.bytes.byteLength,
          lastModified: decision.localEntry?.lastModified ?? Date.now()
        }
        await this.saveConflictCopy(filePath, object.bytes, 'remote')
      } catch {
        // 远端读不到时只保留本地版本，仍然挂起等待人工处理
      }
    }
    if (!remote) {
      remote = await this.captureRemoteConflictVersion(filePath, decision)
    }
    const journal = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(filePath)
    pending.push({
      path: filePath,
      reason: sameParagraph
        ? '两端改写了同一段内容，两版都已保留，需人工裁决保留哪一版'
        : '两端内容冲突且缺少可用基线，两版都已保留，需人工裁决保留哪一版',
      category: 'conflict',
      date: journal
        ? journal[1]
        : decision.localEntry?.lastModified
          ? new Date(decision.localEntry.lastModified).toISOString().slice(0, 10)
          : undefined,
      local: {
        hash: localHash,
        size: localText.length,
        lastModified: decision.localEntry?.lastModified ?? Date.now()
      },
      remote
    })
  }

  /** 冲突副本：远端版本另存一份可读副本，便于日记被删除后仍可找回。 */
  protected async saveConflictCopy(
    filePath: string,
    bytes: Uint8Array,
    tag: string
  ): Promise<void> {
    try {
      const dir = await this.resolveConflictCopiesDir()
      await fs.promises.mkdir(dir, { recursive: true })
      const safeName = filePath.replace(/[\\/]/g, '__')
      await fs.promises.writeFile(path.join(dir, `${Date.now()}_${safeName}.${tag}`), bytes)
    } catch {
      // 副本写入失败不影响挂起流程
    }
  }

  /**
   * 通过云端客户端取回远端那一版并留档。
   *
   * 自建 S3 走传输层读对象；其他目标（含内存云端）走客户端下载，
   * 保证「两版都可找回」在任何同步目标上都成立。
   */
  protected async captureRemoteConflictVersion(
    filePath: string,
    decision: { localEntry?: { hash: string; size: number; lastModified: number } | null }
  ): Promise<S3PendingItem['remote'] | undefined> {
    try {
      const root = await this.getSyncRoot()
      const dir = path.join(root, '.baishou', 'sync-conflict-backups')
      await fs.promises.mkdir(dir, { recursive: true })
      const safeName = filePath.replace(/[\\/]/g, '__')
      const target = path.join(dir, `${Date.now()}_${safeName}.remote`)
      await this.cloudClient.downloadFile(filePath, target)
      const bytes = await fs.promises.readFile(target)
      return {
        hash: md5HexCrossPlatform(bytes),
        size: bytes.byteLength,
        lastModified: decision.localEntry?.lastModified ?? Date.now()
      }
    } catch {
      return undefined
    }
  }

  async sync(
    onProgress?: SyncProgressCallback,
    runOptions?: IncrementalSyncRunOptions
  ): Promise<IncrementalSyncResult> {
    await this.loadConfig()
    if (!this.config.enabled) throw new S3NotConfiguredError()

    const startTime = Date.now()
    const result: IncrementalSyncResult = {
      uploaded: [],
      downloaded: [],
      conflicted: [],
      skipped: [],
      deletedRemote: [],
      deletedLocal: [],
      duration: 0,
      sessionId: ''
    }

    try {
      const prepared = await this.prepareSyncManifests({ onProgress })
      let {
        localManifest,
        remoteManifest,
        ancestorSnapshot,
        previousLocalManifest,
        storageHistory
      } = prepared
      assertBidirectionalSyncDivergenceAllowed(localManifest, remoteManifest, this.config, {
        storageHistory,
        highDivergenceConfirmed: runOptions?.highDivergenceConfirmed
      })

      const localVaults = await this.loadLocalVaultIdToNameMap()
      const lastRemoteVaults = (await this.getLastRemoteVaultsSnapshot()).vaults
      const renamePass = runOptions?.downloadOnly
        ? {
            remoteManifest,
            ancestorSnapshot,
            protectedDeleteRemotePaths: new Set<string>()
          }
        : await prepareVaultRenamePassForSync({
            localVaults,
            lastRemoteVaults,
            remoteManifest,
            ancestorSnapshot,
            cloudClient: this.cloudClient,
            preferDirectoryMove: this.config.target === 'webdav'
          })
      remoteManifest = renamePass.remoteManifest
      ancestorSnapshot = renamePass.ancestorSnapshot

      const allowedVaultDirNames = await this.resolveEffectiveSyncAllowedVaultDirs(
        localManifest,
        remoteManifest,
        lastRemoteVaults
      )

      const rawDecisions = resolveSyncMergeDecisions(
        threeWayMerge(localManifest, remoteManifest, ancestorSnapshot, {
          allowedVaultDirNames,
          protectDiaryConflicts: this.isDiaryConflictProtectionEnabled()
        }),
        localManifest,
        remoteManifest,
        ancestorSnapshot,
        previousLocalManifest,
        {
          deletePropagationChoice: runOptions?.deletePropagationChoice,
          ignoreDeleteRemotePaths: renamePass.protectedDeleteRemotePaths
        }
      )
      const deferredWritePaths = new Set<string>()
      const filteredDecisions = runOptions?.downloadOnly
        ? rawDecisions.filter((d) => {
            if (
              d.type === 'upload' ||
              d.type === 'delete-remote' ||
              (d.type === 'conflict-resolved' && d.direction === 'upload')
            ) {
              deferredWritePaths.add(d.filePath)
              result.skipped.push(d.filePath)
              return false
            }
            return true
          })
        : rawDecisions
      /**
       * 已被挂起、等待人工裁决的对象：普通同步既不上传也不下载。
       * 两版都原样保留（本地一版、云端一版），祖先也不推进，
       * 免得这一轮把「还在冲突中」的状态洗成「已一致」。
       */
      const heldConflictPaths = await this.resolveHeldConflictPaths(filteredDecisions)
      const decisions = filteredDecisions.map((d) =>
        d.type !== 'skip' && heldConflictPaths.has(d.filePath)
          ? { ...d, type: 'skip' as const, direction: undefined }
          : d
      )
      for (const path of heldConflictPaths) {
        if (!result.conflicted.includes(path)) result.conflicted.push(path)
      }
      const total = decisions.length
      let completedCount = 0
      const revisionConflictPaths = new Set<string>(deferredWritePaths)
      /** 因内容冲突挂起、等待人工裁决的日记。 */
      const hungConflictPaths = new Set<string>()
      /** 本轮新发现、需要人工裁决的冲突。 */
      const pendingConflicts: S3PendingItem[] = []
      /** 本轮自动合并成功的对象（两端各自改动后合成一份）。 */
      const mergedPaths: string[] = []
      const unexecutedDecisionPaths = new Set<string>()
      const oversizedFiles: SyncOversizedFileItem[] = []

      const recordOversizedFile = (d: (typeof decisions)[number], err: unknown) => {
        const item = extractOversizedFileItem(err, d.filePath, d.localEntry?.size ?? 0)
        console.warn(
          `[ThreeWaySync] Skipping oversized file due to 403 FILE_TOO_LARGE_FOR_PLAN: ${item.filePath} (${item.sizeBytes} bytes)`
        )
        unexecutedDecisionPaths.add(d.filePath)
        if (!result.skipped.includes(d.filePath)) {
          result.skipped.push(d.filePath)
        }
        if (!oversizedFiles.some((existing) => existing.filePath === item.filePath)) {
          oversizedFiles.push(item)
        }
      }

      const recordRevisionConflict = async (d: (typeof decisions)[number], err: unknown) => {
        console.warn(
          `[ThreeWaySync] Skipping ${d.filePath} due to 409 SYNC_REVISION_CONFLICT (will merge on next sync):`,
          err instanceof Error ? err.message : err
        )
        if (d.localEntry) {
          await this.backupFile(d.filePath, d.localEntry.hash)
        }
        revisionConflictPaths.add(d.filePath)
        if (!result.conflicted.includes(d.filePath)) {
          result.conflicted.push(d.filePath)
        }
      }

      const syncItem = async (d: (typeof decisions)[number]) => {
        try {
          switch (d.type) {
            case 'upload':
              if (
                await this.uploadFile(d.filePath, {
                  localEntry: d.localEntry,
                  remoteEntry: d.remoteEntry
                })
              ) {
                result.uploaded.push(d.filePath)
              } else {
                unexecutedDecisionPaths.add(d.filePath)
                result.skipped.push(d.filePath)
              }
              break
            case 'download':
              if (await this.downloadFile(d.filePath, d.remoteEntry?.hash)) {
                result.downloaded.push(d.filePath)
              } else if (d.localEntry) {
                unexecutedDecisionPaths.add(d.filePath)
                result.skipped.push(d.filePath)
              }
              break
            case 'delete-remote':
              await this.deleteRemoteFile(d.filePath, d.remoteEntry?.revision)
              result.deletedRemote.push(d.filePath)
              break
            case 'delete-local':
              await this.deleteLocalFile(d.filePath)
              result.deletedLocal.push(d.filePath)
              break
            case 'conflict-resolved': {
              if (!result.conflicted.includes(d.filePath)) {
                result.conflicted.push(d.filePath)
              }
              const structuredKind = isStructuredJsonMergeSyncPath(d.filePath)
              if (structuredKind && d.ancestorEntry != null && !runOptions?.downloadOnly) {
                const mergedOk = await this.mergeStructuredJsonConflict(
                  d.filePath,
                  structuredKind,
                  lastRemoteVaults,
                  d.remoteEntry?.revision
                )
                if (mergedOk) {
                  result.uploaded.push(d.filePath)
                  result.downloaded.push(d.filePath)
                  mergedPaths.push(d.filePath)
                  break
                }
              }
              /**
               * 日记正文先按共同祖先做段落级三方合并。
               *
               * 合不了（同一段被两端改写、或没有可用基线）就把两版都保留后挂起，
               * 绝不按首次上传、设备时钟或云端对象时间直接覆盖。
               */
              if (
                isDiaryContentSyncPath(d.filePath) &&
                (this.isDiaryConflictProtectionEnabled() || d.direction === undefined) &&
                !runOptions?.downloadOnly
              ) {
                const merged = await this.mergeDiaryConflict(d.filePath)
                if (merged === 'merged') {
                  result.uploaded.push(d.filePath)
                  result.downloaded.push(d.filePath)
                  mergedPaths.push(d.filePath)
                  break
                }
                await this.hangDiaryConflict(d.filePath, d, merged === 'conflict', pendingConflicts)
                hungConflictPaths.add(d.filePath)
                unexecutedDecisionPaths.add(d.filePath)
                break
              }
              const outcome = await applyJsonlConflictResolved({
                filePath: d.filePath,
                direction: d.direction,
                lineMerge: () => this.mergeJsonlConflict(d.filePath, d.remoteEntry?.revision),
                sessionMerge: () =>
                  this.mergeSessionJsonConflict(d.filePath, d.remoteEntry?.revision),
                overwriteUpload: async () => {
                  if (d.localEntry) await this.backupFile(d.filePath, d.localEntry.hash)
                  if (
                    await this.uploadFile(d.filePath, {
                      localEntry: d.localEntry,
                      remoteEntry: d.remoteEntry
                    })
                  ) {
                    result.uploaded.push(d.filePath)
                  } else {
                    unexecutedDecisionPaths.add(d.filePath)
                    result.skipped.push(d.filePath)
                  }
                },
                overwriteDownload: async () => {
                  if (d.localEntry) await this.backupFile(d.filePath, d.localEntry.hash, 'conflict')
                  if (
                    await this.downloadFile(d.filePath, d.remoteEntry?.hash, {
                      skipPreOverwriteBackup: true
                    })
                  ) {
                    result.downloaded.push(d.filePath)
                  } else if (d.localEntry) {
                    unexecutedDecisionPaths.add(d.filePath)
                    result.skipped.push(d.filePath)
                  }
                }
              })
              if (outcome === 'merged') {
                result.uploaded.push(d.filePath)
                // 会话合并后本地文件内容已变化，需触发会话重载，否则界面仍显示合并前的消息。
                if (isSessionJsonSyncPath(d.filePath)) result.downloaded.push(d.filePath)
              }
              break
            }
            case 'skip':
              result.skipped.push(d.filePath)
              break
          }
        } catch (err) {
          if (isFileTooLargeForPlanError(err)) {
            recordOversizedFile(d, err)
            return
          }
          if (isSyncRevisionConflictError(err)) {
            await recordRevisionConflict(d, err)
            return
          }
          throw err
        } finally {
          completedCount++
          onProgress?.({
            phase: 'syncing',
            current: completedCount,
            total,
            fileName: d.filePath,
            action:
              d.type === 'skip'
                ? 'skip'
                : d.type === 'conflict-resolved'
                  ? d.direction === 'upload'
                    ? 'upload'
                    : 'download'
                  : (d.type as 'upload' | 'download' | 'delete')
          })
        }
      }

      const { assetDecisions, primaryDecisions } =
        partitionSyncDecisionsByDependencyPhase(decisions)
      const fileConcurrency = this.config.fileConcurrency || 5
      if (assetDecisions.length > 0) {
        await limitExecute(assetDecisions, fileConcurrency, syncItem)
      }
      if (primaryDecisions.length > 0) {
        await limitExecute(primaryDecisions, fileConcurrency, syncItem)
      }

      onProgress?.({ phase: 'finalizing', current: 0, total: 1 })
      const scanned = await this.buildLocalManifest()
      const excludedDecisionPaths = new Set<string>([
        ...revisionConflictPaths,
        ...unexecutedDecisionPaths,
        ...heldConflictPaths,
        ...hungConflictPaths
      ])
      const effectiveDecisions =
        excludedDecisionPaths.size > 0
          ? decisions.filter((d) => !excludedDecisionPaths.has(d.filePath))
          : decisions
      const finalManifest = finalizeIncrementalSyncManifest({
        scanned,
        baselineRemote: remoteManifest,
        decisions: effectiveDecisions,
        deviceId: this.deviceId
      })
      if (typeof this.cloudClient.getLatestSyncedState === 'function') {
        const syncedState = this.cloudClient.getLatestSyncedState()
        if (syncedState.headRevision !== undefined && revisionConflictPaths.size === 0) {
          finalManifest.headRevision = syncedState.headRevision
        }
        if (syncedState.fileRevisions) {
          for (const [filePath, rev] of syncedState.fileRevisions.entries()) {
            const existing = finalManifest.files[filePath]
            if (existing && !revisionConflictPaths.has(filePath)) {
              existing.revision = rev
            }
          }
        }
      }

      let remoteSnapshotManifest = finalManifest
      if (
        revisionConflictPaths.size > 0 ||
        heldConflictPaths.size > 0 ||
        hungConflictPaths.size > 0
      ) {
        const snapshotFiles = { ...finalManifest.files }
        let allConflictsKnownInRemote = true
        // 待裁决的冲突同样要把祖先停在这一轮之前，下一轮才能继续识别出「两端都改过」。
        for (const conflictPath of new Set([
          ...revisionConflictPaths,
          ...heldConflictPaths,
          ...hungConflictPaths
        ])) {
          if (!remoteManifest.files[conflictPath]) {
            allConflictsKnownInRemote = false
          }
          const prevAncestorEntry = ancestorSnapshot.files[conflictPath]
          if (prevAncestorEntry) {
            snapshotFiles[conflictPath] = { ...prevAncestorEntry }
          } else {
            delete snapshotFiles[conflictPath]
          }
        }
        const rollbackHead = resolvePostConflictSnapshotHeadRevision({
          ancestorHeadRevision: ancestorSnapshot.headRevision,
          baselineRemoteHeadRevision: remoteManifest.headRevision,
          allConflictsKnownInRemote
        })
        const { headRevision: _omittedHead, ...restFinal } = finalManifest
        remoteSnapshotManifest = {
          ...restFinal,
          ...(rollbackHead !== undefined ? { headRevision: rollbackHead } : {}),
          files: snapshotFiles
        }
        if (deferredWritePaths.size < revisionConflictPaths.size) {
          result.revisionConflicts = Array.from(revisionConflictPaths).filter(
            (p) => !deferredWritePaths.has(p)
          )
        }
      }

      // 一致点提交顺序须为 local → remote → ancestor（INCREMENTAL_SYNC_CHECKPOINT_COMMIT_STEPS）
      await this.saveLocalManifest(finalManifest)
      if (!runOptions?.downloadOnly) {
        await this.uploadManifest()
      }
      await this.saveRemoteSnapshot(remoteSnapshotManifest)
      const postSyncVaults = await this.loadLocalVaultIdToNameMap()
      await this.saveLastRemoteVaultsSnapshot(
        Object.keys(postSyncVaults).length > 0 ? postSyncVaults : localVaults
      )
      onProgress?.({ phase: 'finalizing', current: 1, total: 1 })

      // 本轮新发现的冲突写入待处理清单：合并写入，重启、空检查与再次手动同步都不能清掉它。
      await this.retireTransferredHolds([...result.uploaded, ...result.downloaded])
      if (pendingConflicts.length > 0) await this.savePendingSyncConflicts(pendingConflicts)
      /**
       * 仍需人工裁决的冲突单独成列：这些对象本轮既没上传也没下载，本机内容未被覆盖。
       * 界面据此显示「仍有 N 篇待处理」，不能复用「已按最新修改时间覆盖」的文案。
       */
      const stillPending = Array.from(
        new Set([...heldConflictPaths, ...pendingConflicts.map((item) => item.path)])
      )
      if (stillPending.length > 0) result.pendingConflicts = stillPending
      if (mergedPaths.length > 0) result.merged = mergedPaths
      this.lastConflicts = result.conflicted
      result.duration = Date.now() - startTime
      if (oversizedFiles.length > 0) {
        throw new SyncOversizedFilesError(oversizedFiles, result)
      }
      return result
    } catch (error) {
      if (error instanceof SyncDivergenceExceededError) throw error
      if (error instanceof SyncDivergenceConfirmationRequiredError) throw error
      if (error instanceof SyncDeletePropagationChoiceRequiredError) throw error
      if (error instanceof SyncDeletePropagationBlockedError) throw error
      if (error instanceof SyncOversizedFilesError) throw error
      throw new S3SyncError('Three-way sync failed', error instanceof Error ? error : undefined)
    } finally {
      this.invalidatePreparedManifests()
    }
  }

  async planSync(
    context: {
      registeredVaults: string[]
      diskVaultNames: string[]
      activeVaultName: string | null
    },
    runOptions?: IncrementalSyncRunOptions
  ): Promise<IncrementalSyncPlanPreview> {
    await this.loadConfig()
    if (!this.config.enabled) throw new S3NotConfiguredError()

    // 每次规划都必须基于当前最新本地/远端清单（或本轮刚写入的 planManifestCache），
    // 禁止复用上一次规划残留的 preparedManifests（尤其上轮无变更未进入 sync() 时）。
    this.clearPreparedManifestOnly()

    const {
      localManifest,
      remoteManifest: remoteRaw,
      ancestorSnapshot: ancestorRaw,
      previousLocalManifest,
      storageHistory,
      needsRemoteSnapshotHeal
    } = await this.prepareSyncManifests()

    let requiresHighDivergenceConfirm = false
    let divergencePercent: number | undefined
    let maxDivergencePercent: number | undefined

    try {
      assertBidirectionalSyncDivergenceAllowed(localManifest, remoteRaw, this.config, {
        storageHistory,
        highDivergenceConfirmed: runOptions?.highDivergenceConfirmed
      })
    } catch (error) {
      if (isSyncDivergenceConfirmationRequiredError(error)) {
        requiresHighDivergenceConfirm = true
        divergencePercent = error.divergencePercent
        maxDivergencePercent = error.maxDivergencePercent
      } else {
        throw error
      }
    }

    const localVaults = await this.loadLocalVaultIdToNameMap()
    const lastRemoteVaults = (await this.getLastRemoteVaultsSnapshot()).vaults
    const renamePass = prepareVaultRenamePassForPlan({
      localVaults,
      lastRemoteVaults,
      remoteManifest: remoteRaw,
      ancestorSnapshot: ancestorRaw
    })
    const remoteManifest = renamePass.remoteManifest
    const ancestorSnapshot = renamePass.ancestorSnapshot
    const allowedVaultDirNames = await this.resolveEffectiveSyncAllowedVaultDirs(
      localManifest,
      remoteManifest,
      lastRemoteVaults
    )

    const { decisions: rawPlanDecisions, deleteBlock } = buildIncrementalSyncPlanMergeResult(
      localManifest,
      remoteManifest,
      ancestorSnapshot,
      previousLocalManifest,
      {
        ...runOptions,
        ignoreDeleteRemotePaths: renamePass.protectedDeleteRemotePaths,
        allowedVaultDirNames,
        protectDiaryConflicts: this.isDiaryConflictProtectionEnabled()
      }
    )
    /**
     * 已被挂起、等待人工裁决的对象在计划里一律显示为冲突，且不带方向：
     * 普通「确认同步」不能替用户选边，确认框里也不会出现可执行的覆盖动作。
     */
    const heldPlanPaths = await this.resolveHeldConflictPaths(rawPlanDecisions)
    const decisions = rawPlanDecisions.map((d) => {
      if (d.type === 'skip') return d
      if (heldPlanPaths.has(d.filePath)) {
        return { ...d, type: 'conflict-resolved' as const, direction: undefined }
      }
      // 日记冲突不带方向：确认框里不出现「以本机/云端为准」的覆盖动作。
      if (
        d.type === 'conflict-resolved' &&
        isDiaryContentSyncPath(d.filePath) &&
        (this.isDiaryConflictProtectionEnabled() || d.direction === undefined)
      ) {
        return { ...d, direction: undefined }
      }
      return d
    })

    const preview: IncrementalSyncPlanPreview = {
      ...buildIncrementalSyncPlanPreview({
        decisions,
        registeredVaults: context.registeredVaults,
        diskVaultNames: context.diskVaultNames,
        activeVaultName: context.activeVaultName,
        manifestVaultScopes: collectManifestVaultScopes(localManifest, remoteManifest),
        requiresHighDivergenceConfirm,
        divergencePercent,
        maxDivergencePercent,
        deletePropagationBlocked: deleteBlock != null,
        deletePropagationReason: deleteBlock?.reason,
        blockedDeleteCount: deleteBlock?.deleteCount,
        blockedDeleteDirection: deleteBlock?.direction,
        extraWarnings: isLegacyRemoteManifest(remoteRaw)
          ? ['data_sync.plan_warning_legacy_remote_writer']
          : [],
        renamedFileCount: renamePass.renamedFileCount,
        isFirstSync: storageHistory !== 'match'
      }),
      planReuseBaseline: buildIncrementalSyncPlanReuseBaseline(localManifest, remoteRaw)
    }

    if (
      this.config.target === 'baishou-cloud' &&
      storageHistory === 'match' &&
      !requiresHighDivergenceConfirm &&
      deleteBlock == null &&
      renamePass.renamedFileCount === 0 &&
      shouldAdvanceNoOpRemoteHeadRevision({
        changeCount: preview.changeCount,
        warningCount: preview.warnings.length,
        localKnownHeadRevision: ancestorRaw.headRevision,
        remoteHeadRevision: remoteRaw.headRevision,
        forceHealBaseline: needsRemoteSnapshotHeal
      })
    ) {
      await this.saveRemoteSnapshot(remoteRaw).catch(() => {})
    }

    return preview
  }

  /**
   * 汇总严格白名单模式下的有效同步小窝目录集合：
   * 本地注册表 ∪ 上次同步快照工作区 ∪ 远端 `vault.json` 元数据目录 ∪ 远端 `vault_registry.json`。
   * 若本机尚无 `vault_registry.json`（如测试夹具或未初始化目录）则返回 `null`，保持兼容。
   */
  protected async resolveEffectiveSyncAllowedVaultDirs(
    localManifest: SyncManifest,
    remoteManifest: SyncManifest,
    lastRemoteVaults: Record<string, string>
  ): Promise<Set<string> | null> {
    const localAllowed = await this.loadRegisteredSyncVaultDirNames()
    if (localAllowed === null) return null

    const allowed = new Set<string>(localAllowed)
    for (const vaultName of Object.values(lastRemoteVaults)) {
      if (vaultName?.trim()) allowed.add(vaultName.trim())
    }
    for (const vaultDir of extractVaultDirNamesFromManifestVaultMeta(remoteManifest.files)) {
      allowed.add(vaultDir)
    }

    const remoteRegEntry = remoteManifest.files?.[VAULT_REGISTRY_FILENAME]
    const localRegEntry = localManifest.files?.[VAULT_REGISTRY_FILENAME]
    if (remoteRegEntry && remoteRegEntry.hash !== localRegEntry?.hash) {
      const metaDir = await this.getSyncMetaDirectory()
      const tempPath = path.join(
        metaDir,
        `temp-remote-registry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
      )
      try {
        await fs.promises.mkdir(metaDir, { recursive: true })
        await this.cloudClient.downloadFile(VAULT_REGISTRY_FILENAME, tempPath)
        const raw = await fs.promises.readFile(tempPath, 'utf8')
        const parsed = JSON.parse(raw)
        for (const dirName of extractVaultDirNamesFromRegistryRaw(parsed)) {
          allowed.add(dirName)
        }
      } catch {
        // 远端注册表暂不可读时回退已收集的本地 + 远端 vault.json 集合
      } finally {
        try {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
        } catch {
          // ignore
        }
      }
    }

    return allowed
  }

  /**
   * 对 `vault_registry.json` 与 `.baishou/settings/vault_overrides.json` 执行三向结构化 JSON 合并，
   * 避免双端各自离线新建小窝或修改不同小窝的覆写模型时互相整文件覆盖。
   */
  protected async mergeStructuredJsonConflict(
    relPath: string,
    kind: 'vault_registry' | 'vault_overrides',
    lastRemoteVaults: Record<string, string>,
    remoteRevision?: number
  ): Promise<boolean> {
    const localFullPath = await this.resolveSyncFullPath(relPath)
    if (!fs.existsSync(localFullPath)) return false

    const metaDir = await this.getSyncMetaDirectory()
    const tempPath = path.join(
      metaDir,
      `temp-merge-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
    )
    try {
      await fs.promises.mkdir(metaDir, { recursive: true })
      await this.cloudClient.downloadFile(relPath, tempPath)
      const [localRaw, remoteRaw] = await Promise.all([
        fs.promises.readFile(localFullPath, 'utf8'),
        fs.promises.readFile(tempPath, 'utf8')
      ])
      const ancestorRaw =
        kind === 'vault_registry'
          ? JSON.stringify(Object.entries(lastRemoteVaults).map(([id, name]) => ({ id, name })))
          : null
      const mergedText =
        kind === 'vault_registry'
          ? mergeVaultRegistryJsonText(localRaw, remoteRaw, ancestorRaw)
          : mergeVaultSettingsOverridesJsonText(localRaw, remoteRaw)
      if (!mergedText) return false

      const localHash = await this.computeFileHash(localFullPath)
      await this.backupFile(relPath, localHash)
      await fs.promises.writeFile(localFullPath, mergedText, 'utf8')
      const uploaded = await this.uploadFile(relPath, {
        remoteEntry:
          remoteRevision !== undefined
            ? { hash: '', size: 0, lastModified: 0, revision: remoteRevision }
            : null
      })
      return uploaded
    } catch (err) {
      if (isSyncRevisionConflictError(err) || isFileTooLargeForPlanError(err)) throw err
      console.warn(`[ThreeWaySync] Structured JSON merge failed for ${relPath}, falling back:`, err)
      return false
    } finally {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath)
      } catch {
        // ignore
      }
    }
  }

  /**
   * Line-level LWW for Memory monthly shards + Notebooks structure JSONL.
   * Vault Graph and notebook-graph shards overwrite as a whole file.
   */
  protected async mergeJsonlConflict(relPath: string, remoteRevision?: number): Promise<boolean> {
    return mergeDesktopJsonlConflict({
      relPath,
      remoteRevision,
      resolveSyncFullPath: (p) => this.resolveSyncFullPath(p),
      cloudClient: this.cloudClient,
      uploadFile: (p, opts) => this.uploadFile(p, opts),
      backupFile: (p, h) => this.backupFile(p, h),
      getRawDataSourceManager: () => this.getRawDataSourceManager?.() ?? null
    })
  }

  /** 会话（聊天）文件冲突：按消息 id 合并，避免并发发言互相覆盖。 */
  protected async mergeSessionJsonConflict(
    relPath: string,
    remoteRevision?: number
  ): Promise<boolean> {
    return mergeDesktopSessionJsonConflict({
      groupChatTurns: this.config.target === 'baishou-cloud',
      relPath,
      remoteRevision,
      resolveSyncFullPath: (p) => this.resolveSyncFullPath(p),
      cloudClient: this.cloudClient,
      uploadFile: (p, opts) => this.uploadFile(p, opts),
      backupFile: (p, h) => this.backupFile(p, h)
    })
  }

  private readonly shardDirManifestQueues = new Map<string, Promise<void>>()

  /** Invalidate pending-index for a rewritten Memory/Graph monthly shard. */
  protected async markMonthlyJsonlPendingAfterExternalWrite(
    relPath: string,
    absoluteShardPath: string,
    knownContentHash?: string
  ): Promise<void> {
    const classified = classifyMonthlyJsonlPath(relPath)
    if (!classified) return
    const rootDir = path.dirname(absoluteShardPath)
    const dirKey = rootDir.replace(/\\/g, '/')
    const prev = this.shardDirManifestQueues.get(dirKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        const store = new MonthlyJsonlStore({
          fs: createNodeFileSystem(),
          rootDir,
          isValidShardKey: shardKeyValidatorForJsonlKind(classified.kind)
        })
        await store.refreshShardHashAfterExternalWrite(classified.shardMonth, knownContentHash)
      })
    this.shardDirManifestQueues.set(dirKey, next)
    try {
      await next
    } catch (e) {
      console.warn(
        `[ThreeWaySync] refreshShardHashAfterExternalWrite failed for ${relPath}:`,
        e instanceof Error ? e.message : e
      )
    } finally {
      if (this.shardDirManifestQueues.get(dirKey) === next) {
        this.shardDirManifestQueues.delete(dirKey)
      }
    }
    if (classified.kind === 'graph' && classified.collection === 'nodes') {
      try {
        await this.getRawDataSourceManager?.()?.getGraphManager()?.rebuildIdmap()
      } catch (e) {
        console.warn(`[ThreeWaySync] rebuildIdmap after external write failed for ${relPath}:`, e)
      }
    }
  }
}
