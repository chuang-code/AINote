/* eslint-disable max-lines -- 自动同步、手动同步与冲突裁决共用同一份配置与收尾流程，拆开会重复读取配置 */
import {
  describeMobileS3AutoBlock,
  mobileAutoFetch,
  mobileS3Scope,
  MobileS3AutoBlockedError,
  preflightMobileS3Auto,
  runMobileS3,
  type MobileS3AutoBlockInfo
} from './mobile-s3-auto'
import { signalMobileS3 } from './mobile-s3-events'
import i18n from 'i18next'
import {
  guardedS3Transport,
  checkSelfHostedS3RemoteVersion,
  migrateLegacyIncrementalSyncConfig,
  normalizeSyncObjectPath,
  sanitizeIncrementalSyncConfigForDisk,
  applySyncConfirmDelayFromConfig,
  type S3PendingItem,
  type S3SyncConfig,
  type IncrementalSyncRunOptions,
  type IncrementalSyncPlanPreview
} from '@baishou/shared'
import type {
  IFileSystem,
  IArchiveService,
  SettingsManagerService,
  AssistantManagerService,
  SessionManagerService,
  RawDataSourceManager,
  VaultService,
  IStoragePathService
} from '@baishou/core-mobile'
import {
  MobileIncrementalEngine,
  type MobileIncrementalProgress
} from './mobile-incremental-engine'
import { MobileIncrementalEngineWorker } from './mobile-incremental-engine.worker'
import {
  getMobileS3ConflictContents,
  resolveMobileS3Conflict,
  type MobileS3ConflictContents,
  type MobileS3ConflictDeps
} from './mobile-s3-conflicts'
import {
  adoptMobileS3UnknownIdentityPending,
  annotateMobileS3PendingConflicts,
  quarantineMobileS3LocalStore,
  readMobileS3PendingConflicts,
  readMobileS3ResolvedConflictEvents,
  saveMobileS3PendingConflicts,
  type MobileS3QuarantineTarget
} from './mobile-s3-local-store'
import { getMobileS3WriteFailures, type MobileS3WriteFailure } from './mobile-s3-store-diagnostics'
import { runMobileS3StorageSelfCheck, type MobileS3SelfCheckResult } from './mobile-s3-selfcheck'
import {
  reconcileMobileS3PendingConflicts,
  type MobileS3ReconcileResult
} from './mobile-s3-pending-reconcile'
import {
  appendMobileSyncHistory,
  buildMobileSyncHistoryRecord,
  readMobileSyncHistory,
  resolveAutoSyncHistoryOutcome,
  type MobileSyncHistoryRecord
} from './mobile-sync-history'
import {
  buildAutoS3RefreshOutcome,
  type ConflictResolutionExpectation
} from './mobile-s3-sync.util'
import { MobileIncrementalCloudClient } from './mobile-incremental-cloud.client'
import { hasRemoteManifestDrift } from './mobile-incremental-plan-reuse.util'
import type { MobileDataBootstrapper } from './mobile-bootstrapper.service'
import { emitSyncMutation } from '../cache/mobile-cache-coordinator'
import type { MobileIncrementalSyncOutcome } from './mobile-incremental-engine.types'
import {
  isConfigReady,
  normalizeVaultConfig,
  testS3,
  testWebDav,
  type VaultSyncConfig
} from './mobile-incremental-sync-config.util'
import { runMobileIncrementalAfterSync } from './mobile-incremental-sync-after.util'
import { vaultFileWatcher } from './vault-file-watcher.service'
import {
  executeMobileZipUploadBackup,
  prepareMobileSessionsForSyncScan
} from './mobile-incremental-sync-session-flush.util'

export type IncrementalSyncProgress = MobileIncrementalProgress

export type IncrementalSyncResult = {
  uploaded: number
  downloaded: number
  conflicts: number
  skipped: number
  failed: number
  deletedLocal?: number
  deletedRemote?: number
  duration?: number
  uploadedPaths?: string[]
  downloadedPaths?: string[]
  deletedLocalPaths?: string[]
  deletedRemotePaths?: string[]
  conflictedPaths?: string[]
  revisionConflicts?: string[]
}

export class MobileIncrementalSyncService {
  private readonly engine: MobileIncrementalEngine
  private onAfterSyncComplete?: () => void
  private postSyncMaintenancePromise: Promise<void> | null = null
  private postSyncProgressListener: ((progress: IncrementalSyncProgress) => void) | null = null
  private readonly pendingPreRegisteredVaults = new Set<string>()
  private lastAutoBlock: MobileS3AutoBlockInfo | null = null

  constructor(
    private readonly settingsManager: SettingsManagerService,
    private readonly archiveService: IArchiveService,
    private readonly pathService: IStoragePathService,
    private readonly fileSystem: IFileSystem,
    private readonly bootstrapper?: MobileDataBootstrapper,
    deviceId: string = `mobile-${Date.now()}`,
    onAfterSyncComplete?: () => void,
    private readonly assistantManager?: AssistantManagerService,
    private readonly sessionManager?: SessionManagerService,
    getRawDataSourceManager?: () => RawDataSourceManager | null,
    private readonly vaultService?: VaultService,
    private readonly ensureDiaryStackAligned?: () => Promise<boolean | void>,
    private readonly vaultAdoptionHooks?: {
      onVaultRegistryUpdated?: () => void
      switchVault?: (vaultName: string) => Promise<void>
    }
  ) {
    void this.assistantManager
    this.engine = new MobileIncrementalEngine(
      pathService,
      fileSystem,
      deviceId,
      getRawDataSourceManager
    )
    this.onAfterSyncComplete = onAfterSyncComplete
  }

  notePreRegisteredVaults(vaultNames: Iterable<string>): void {
    for (const name of vaultNames) {
      const trimmed = name.trim()
      if (trimmed) this.pendingPreRegisteredVaults.add(trimmed)
    }
  }

  notifyVaultRegistryUpdated(): void {
    this.vaultAdoptionHooks?.onVaultRegistryUpdated?.()
  }

  private consumePreRegisteredVaults(): string[] {
    if (this.pendingPreRegisteredVaults.size === 0) return []
    const items = [...this.pendingPreRegisteredVaults]
    this.pendingPreRegisteredVaults.clear()
    return items
  }

  setOnAfterSyncComplete(handler?: () => void): void {
    this.onAfterSyncComplete = handler
  }

  setPostSyncProgressListener(
    listener: ((progress: IncrementalSyncProgress) => void) | null
  ): void {
    this.postSyncProgressListener = listener
  }

  private reportPostSync(statusText: string, current: number, total: number): void {
    this.postSyncProgressListener?.({
      phase: 'finalizing',
      statusText,
      current,
      total
    })
  }

  private afterSyncComplete(
    outcome: MobileIncrementalSyncOutcome,
    releaseRagSuspend?: () => void,
    automaticS3 = false
  ): void {
    emitSyncMutation('complete', 'incremental-sync')

    this.postSyncMaintenancePromise = runMobileIncrementalAfterSync(outcome, {
      settingsManager: this.settingsManager,
      pathService: this.pathService,
      fileSystem: this.fileSystem,
      vaultService: this.vaultService,
      bootstrapper: this.bootstrapper,
      sessionManager: this.sessionManager,
      reportPostSync: (statusText, current, total) =>
        this.reportPostSync(statusText, current, total),
      // 自动任务收尾写入只能留给下一次有条件检查，禁止走手动无条件上传。
      refreshCheckpointForPaths: automaticS3
        ? async () => {}
        : (relPaths) => this.refreshCheckpointForPaths(relPaths),
      resolveActiveUserProfileSyncRelPath: () => this.resolveActiveUserProfileSyncRelPath(),
      ensureDiaryStackAligned: this.ensureDiaryStackAligned,
      onVaultRegistryUpdated: this.vaultAdoptionHooks?.onVaultRegistryUpdated,
      switchVault: this.vaultAdoptionHooks?.switchVault,
      preRegisteredVaults: this.consumePreRegisteredVaults(),
      onAfterSyncComplete: this.onAfterSyncComplete,
      releaseRagSuspend
    })
  }

  /** 收尾若写了同步树内文件，重算 hash 并更新 local/ancestor/远端 manifest */
  async refreshCheckpointForPaths(relPaths: string[]): Promise<void> {
    const config = await this.getConfig()
    if (!isConfigReady(config)) return
    await this.engine.refreshCheckpointForPaths(config, relPaths)
  }

  private async resolveActiveUserProfileSyncRelPath(): Promise<string | null> {
    try {
      const syncRoot = (await this.pathService.getRootDirectory()).replace(/\\/g, '/')
      const settingsDir = (await this.pathService.getGlobalSettingsDirectory()).replace(/\\/g, '/')
      const full = `${settingsDir.replace(/\/$/, '')}/user_profile.json`
      const root = syncRoot.replace(/\/$/, '')
      if (full === root || !full.startsWith(`${root}/`)) return null
      return full.slice(root.length + 1)
    } catch {
      return null
    }
  }

  /** 等待后台 resync / 头像等对账完成（传输已结束） */
  async awaitPostSyncMaintenance(): Promise<void> {
    const promise = this.postSyncMaintenancePromise
    if (!promise) return
    await promise
    if (this.postSyncMaintenancePromise === promise) {
      this.postSyncMaintenancePromise = null
    }
  }

  private async rootConfigPath(): Promise<string> {
    const root = await this.pathService.getRootDirectory()
    const vault = await this.pathService.getActiveVaultPath()
    return migrateLegacyIncrementalSyncConfig(root, vault, {
      exists: (p) => this.fileSystem.exists(p),
      read: (p) => this.fileSystem.readFile(p),
      write: (p, content) => this.fileSystem.writeFile(p, content),
      unlink: (p) => this.fileSystem.unlink(p)
    })
  }

  async getConfig(): Promise<S3SyncConfig> {
    const { mobileBaiShouCloudSessionStore } = await import('./mobile-baishou-cloud-session.store')
    const cloudSession = await mobileBaiShouCloudSessionStore.ensureLoaded()
    const guardStore = mobileBaiShouCloudSessionStore as unknown as {
      isPersonalBuild?: () => boolean
      isPersonalEndpointBlocked?: () => boolean
    }
    const personal = guardStore.isPersonalBuild?.() === true
    const personalBlocked = personal && guardStore.isPersonalEndpointBlocked?.() === true
    const hydrate = (cfg: S3SyncConfig): S3SyncConfig => {
      applySyncConfirmDelayFromConfig(cfg)
      // 自用版：S3 / WebDAV 配置原样返回，不注入云端地址与凭据（否则保存时会被隐式改写）
      if (personal && cfg.target !== 'baishou-cloud') return normalizeVaultConfig(cfg)
      // 自用版：同步配置只暴露用户显式保存的地址，未确认时留空，绝不回填默认上游
      const url = personal
        ? personalBlocked
          ? ''
          : cloudSession.apiBaseUrl
        : cfg.cloudApiBaseUrl || cloudSession.apiBaseUrl
      return normalizeVaultConfig({
        ...cfg,
        cloudApiBaseUrl: url,
        cloudAccessToken: cloudSession.accessToken,
        cloudDekHex: cloudSession.dekHex,
        cloudReady: personalBlocked ? false : mobileBaiShouCloudSessionStore.isSyncReady(url)
      })
    }

    const configPath = await this.rootConfigPath()
    try {
      if (await this.fileSystem.exists(configPath)) {
        const raw = await this.fileSystem.readFile(configPath)
        const fromVault = JSON.parse(raw) as VaultSyncConfig
        return hydrate(normalizeVaultConfig(fromVault))
      }
    } catch {
      // fall through to defaults
    }
    return hydrate(normalizeVaultConfig(null))
  }

  private async readRawDiskConfig(): Promise<Partial<S3SyncConfig> | null> {
    try {
      const configPath = await this.rootConfigPath()
      if (!(await this.fileSystem.exists(configPath))) return null
      return JSON.parse(await this.fileSystem.readFile(configPath)) as Partial<S3SyncConfig>
    } catch {
      return null
    }
  }

  async saveConfig(config: Partial<S3SyncConfig>): Promise<void> {
    const merged = normalizeVaultConfig({ ...(await this.getConfig()), ...config })
    applySyncConfirmDelayFromConfig(merged)
    const { mobileBaiShouCloudSessionStore } = await import('./mobile-baishou-cloud-session.store')
    const guardStore = mobileBaiShouCloudSessionStore as unknown as {
      isPersonalBuild?: () => boolean
    }
    const personal = guardStore.isPersonalBuild?.() === true
    if (merged.target === 'baishou-cloud' && merged.cloudApiBaseUrl && !personal) {
      await mobileBaiShouCloudSessionStore.setApiBaseUrl(merged.cloudApiBaseUrl)
    }
    if (personal && merged.target === 'baishou-cloud') {
      // 自用版：磁盘上的旧地址与账号归属属于用户历史数据，不能被会话投影覆盖
      const raw = await this.readRawDiskConfig()
      if (typeof raw?.cloudApiBaseUrl === 'string') merged.cloudApiBaseUrl = raw.cloudApiBaseUrl
      if (typeof raw?.cloudUserId === 'string') merged.cloudUserId = raw.cloudUserId
    }
    const configPath = await this.rootConfigPath()
    await this.fileSystem.writeFile(
      configPath,
      JSON.stringify(sanitizeIncrementalSyncConfigForDisk(merged), null, 2)
    )
    signalMobileS3('configuration')
  }

  async s3Scope(): Promise<string> {
    return mobileS3Scope(this.engine, this.vaultService, await this.getConfig())
  }

  /**
   * 轻量检查远端清单版本：只发一次条件 GET，不列举对象、不扫描工作区。
   *
   * 304 表示远端没变化；返回 changed=true 只说明「有东西要拉」，
   * 真正落地仍由 autoSyncS3 完成，忙或失败时由调用方保留待补查标记。
   */
  async checkS3RemoteVersion(): Promise<{ changed: boolean }> {
    const config = await this.getConfig()
    if (config.target !== 's3' || !config.enabled) return { changed: false }
    return checkSelfHostedS3RemoteVersion(config, mobileAutoFetch)
  }

  async autoSyncS3(
    scope: string,
    valid: () => boolean,
    trigger = 'auto',
    options?: { shouldDeferPath?: (path: string) => boolean; quietWhenNoChange?: boolean }
  ): Promise<import('@baishou/shared').S3Report> {
    const current = async () => valid() && !!scope && scope === (await this.s3Scope())
    if (!this.vaultService || !(await current())) return { outcome: 'review' }
    await this.awaitPostSyncMaintenance()
    const release = vaultFileWatcher.suspendRagSync()
    const startedAt = Date.now()
    const root = await this.pathService.getRootDirectory()
    try {
      const config = await this.getConfig()
      // 保护判断必须先于任何云端写入：范围、存储标识或残留会话没确认前，
      // 连「重新核对旧挂起项」都不能跑（它会提交云端清单）。
      const blocked = await preflightMobileS3Auto(this.engine, config, current)
      if (blocked) {
        this.lastAutoBlock = blocked
        await this.recordSyncHistory({
          kind: 'auto',
          trigger,
          scope,
          startedAt,
          outcome: 'failed',
          detail: describeMobileS3AutoBlock(blocked)
        })
        throw new MobileS3AutoBlockedError(blocked)
      }
      this.lastAutoBlock = null
      // 升级后的旧挂起项先重新核对：只有两端内容一致、版本稳定、清单可对齐才解除。
      if (config.target === 's3') {
        await this.reconcileS3PendingConflicts().catch(() => undefined)
      }
      const { report, uploaded, downloaded, merged } = await runMobileS3(
        this.engine,
        this.vaultService,
        this.sessionManager,
        config,
        current,
        scope,
        options?.shouldDeferPath ? { shouldDeferPath: options.shouldDeferPath } : undefined
      )
      // 待处理冲突落到设备本地清单：重启、空检查与再次同步都不能清掉它。
      // roundStartedAt 之前的旧检查结果若与本轮之后的裁决重叠，会被丢弃。
      // 非 s3 目标不会走到这里（runMobileS3 会先失败），这里只做类型收窄。
      if (config.target) {
        await saveMobileS3PendingConflicts(this.fileSystem, root, {
          target: config.target,
          scope,
          incoming: report.pending ?? [],
          completedPaths: report.outcome === 'ok' ? [...uploaded, ...downloaded] : [],
          roundStartedAt: startedAt
        })
      }
      const { shouldRefresh, outcome } = buildAutoS3RefreshOutcome({
        uploaded,
        downloaded,
        merged
      })
      if (shouldRefresh && (await current())) {
        this.afterSyncComplete(outcome, undefined, true)
        await this.awaitPostSyncMaintenance()
      }
      const historyOutcome = resolveAutoSyncHistoryOutcome(
        report,
        uploaded.length + downloaded.length,
        merged.length
      )
      // 聊天快速通道的无变化轮次不写历史：轻查与空跑都不该刷屏。
      if (!(options?.quietWhenNoChange && historyOutcome === 'no-change')) {
        await this.recordSyncHistory({
          kind: 'auto',
          trigger,
          scope,
          startedAt,
          outcome: historyOutcome,
          uploaded: uploaded.length,
          downloaded: downloaded.length,
          merged: merged.length,
          pending: report.pending?.length ?? 0,
          uploadedPaths: uploaded,
          downloadedPaths: downloaded,
          mergedPaths: merged,
          pendingPaths: report.pending?.map((item) => item.path),
          detail: report.detail
        })
      }
      return report
    } catch (error) {
      if (!(error instanceof MobileS3AutoBlockedError)) {
        await this.recordSyncHistory({
          kind: 'auto',
          trigger,
          scope,
          startedAt,
          outcome: 'failed',
          detail: error instanceof Error ? error.message : String(error)
        })
      }
      throw error
    } finally {
      release()
    }
  }

  private async recordSyncHistory(
    input: Parameters<typeof buildMobileSyncHistoryRecord>[0]
  ): Promise<void> {
    try {
      // 记录所属的「目标 + 工作区」：历史分组只合并同一范围内的同类检查。
      const scope = input.scope ?? (await this.s3Scope().catch(() => ''))
      await appendMobileSyncHistory(
        this.fileSystem,
        await this.pathService.getRootDirectory(),
        buildMobileSyncHistoryRecord({ ...input, scope: scope || undefined })
      )
    } catch {
      // 历史只用于观察，写不进去不影响同步本身；
      // 失败阶段与脱敏错误码已记入存储诊断，同步概况里可见。
    }
  }

  private async persistNewlyFoundConflicts(
    conflictedPaths: readonly string[],
    roundStartedAt: number
  ): Promise<void> {
    const config = await this.getConfig()
    if (config.target !== 's3') return
    const scope = await this.s3Scope()
    const root = await this.pathService.getRootDirectory()
    const existing = new Set(
      (await this.getS3PendingConflicts()).map((item) => normalizeSyncObjectPath(item.path))
    )
    const incoming = conflictedPaths
      .filter((path) => !existing.has(normalizeSyncObjectPath(path)))
      .map((path) => ({
        path,
        // eslint-disable-next-line i18n-chinese/no-hardcoded-chinese -- 写入本机待处理清单的原因，界面原样展示
        reason: '手动同步发现两端都改过，需人工裁决',
        category: 'conflict' as const,
        date: /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(path)?.[1]
      }))
    if (!incoming.length) return
    await saveMobileS3PendingConflicts(this.fileSystem, root, {
      target: config.target,
      scope,
      incoming,
      roundStartedAt
    })
    signalMobileS3('pending')
  }

  /** 保存后尚未真正尝试上传时记一条「等待」，让用户看得到等待与原因。 */
  async recordSyncWaiting(trigger: string, detail: string): Promise<void> {
    await this.recordSyncHistory({
      kind: 'auto',
      trigger,
      startedAt: Date.now(),
      outcome: 'waiting',
      detail
    })
  }

  /** 同步历史（本机保存，不含正文与密钥）。 */
  async getSyncHistory(): Promise<MobileSyncHistoryRecord[]> {
    return readMobileSyncHistory(this.fileSystem, await this.pathService.getRootDirectory())
  }

  /** 重新核对首包遗留与仍需人工处理的条目；只解除能证明安全的那部分。 */
  async reconcileS3PendingConflicts(): Promise<MobileS3ReconcileResult> {
    const items = (await this.getS3PendingConflicts()).filter(
      (item) => item.category === undefined || item.category === 'conflict'
    )
    if (!items.length) return { cleared: [], kept: [] }
    const deps = await this.s3ConflictDeps()
    const result = await reconcileMobileS3PendingConflicts(deps, items)
    if (result.kept.length) {
      await annotateMobileS3PendingConflicts(
        this.fileSystem,
        await this.pathService.getRootDirectory(),
        { target: deps.target, scope: deps.scope },
        new Map(result.kept.map((entry) => [normalizeSyncObjectPath(entry.path), entry.reason]))
      )
    }
    return result
  }

  /** 已处理过的冲突留痕（仅用于展示「已处理」，不再提供操作）。 */
  async getS3ResolvedConflictEvents(): Promise<
    import('@baishou/shared').SyncConflictResolvedEvent[]
  > {
    return readMobileS3ResolvedConflictEvents(
      this.fileSystem,
      await this.pathService.getRootDirectory()
    )
  }

  /** 人工确认后另存**已确认损坏**的本机清单，保留现场并恢复读写；只动点名的那几份。 */
  async quarantineS3LocalStore(targets: readonly MobileS3QuarantineTarget[]): Promise<string[]> {
    return quarantineMobileS3LocalStore(
      this.fileSystem,
      await this.pathService.getRootDirectory(),
      targets
    )
  }

  /** 用户明确确认后，把归属不明的首包遗留条目并入当前同步目标（只改归属，不删条目）。 */
  async adoptS3UnknownIdentityPending(): Promise<number> {
    const config = await this.getConfig()
    if (config.target !== 's3') return 0
    return adoptMobileS3UnknownIdentityPending(
      this.fileSystem,
      await this.pathService.getRootDirectory(),
      { target: config.target, scope: await this.s3Scope() }
    )
  }

  /** 最近一次自动同步被拦下的具体原因（没有则为空）。 */
  getLastAutoSyncBlock(): MobileS3AutoBlockInfo | null {
    return this.lastAutoBlock
  }

  /** 本机元数据写入失败记录（脱敏：只有清单类型、阶段与错误码）。 */
  getStoreWriteFailures(): MobileS3WriteFailure[] {
    return getMobileS3WriteFailures()
  }

  /** 真实文件系统自检：连续两次更新同一份探针文件，验证当前设备的替换机制。 */
  async runStorageSelfCheck(): Promise<MobileS3SelfCheckResult> {
    return runMobileS3StorageSelfCheck(this.fileSystem, await this.pathService.getRootDirectory())
  }

  /** 当前工作区与同步目标下仍需人工处理的条目。 */
  async getS3PendingConflicts(): Promise<S3PendingItem[]> {
    const config = await this.getConfig()
    if (config.target !== 's3') return []
    return readMobileS3PendingConflicts(
      this.fileSystem,
      await this.pathService.getRootDirectory(),
      {
        target: config.target,
        scope: await this.s3Scope()
      }
    )
  }

  private async s3ConflictDeps(): Promise<MobileS3ConflictDeps> {
    const config = await this.getConfig()
    if (config.target !== 's3') {
      throw new Error(
        i18n.t('data_sync.s3_conflict_target_unsupported', '当前同步目标不支持冲突裁决')
      )
    }
    const root = await this.pathService.getRootDirectory()
    const worker = new MobileIncrementalEngineWorker(this.engine)
    return {
      fs: this.fileSystem,
      root,
      target: config.target,
      scope: await this.s3Scope(),
      resolveFullPath: (relPath) => worker.resolveSyncFullPath(root, relPath),
      readLocalManifest: () => worker.readLocalManifestFile(),
      saveLocalManifest: (manifest) => worker.saveLocalManifest(manifest),
      readAncestor: () => worker.loadRemoteSnapshot(config),
      saveAncestor: (manifest) => worker.saveRemoteSnapshot(manifest, config),
      backupLocal: (relPath) => worker.backupLocalFile(root, relPath),
      transport: guardedS3Transport(config, async () => {}, mobileAutoFetch)
    }
  }

  /** 手机与云端两版内容，供界面并排查看。 */
  async getS3ConflictContents(filePath: string): Promise<MobileS3ConflictContents> {
    return getMobileS3ConflictContents(await this.s3ConflictDeps(), filePath)
  }

  /** 采用人工裁决结果：条件上传、写回本地、刷新清单并清除该条目。 */
  async resolveS3Conflict(
    filePath: string,
    content: string,
    expected?: ConflictResolutionExpectation
  ): Promise<void> {
    const startedAt = Date.now()
    try {
      await resolveMobileS3Conflict(await this.s3ConflictDeps(), filePath, content, expected)
      await this.recordSyncHistory({
        kind: 'conflict',
        trigger: 'conflict',
        startedAt,
        outcome: 'handled',
        pendingPaths: [filePath],
        // eslint-disable-next-line i18n-chinese/no-hardcoded-chinese -- 写入本机同步历史的说明，界面原样展示
        detail: '冲突已裁决并解除'
      })
    } catch (error) {
      await this.recordSyncHistory({
        kind: 'conflict',
        trigger: 'conflict',
        startedAt,
        outcome: 'failed',
        pendingPaths: [filePath],
        detail: error instanceof Error ? error.message : String(error)
      })
      throw error
    }
    // 裁决后的正文要立刻进库与界面，否则界面仍显示冲突前的版本。
    this.afterSyncComplete(
      {
        uploaded: 0,
        downloaded: 0,
        uploadedPaths: [],
        downloadedPaths: [filePath],
        conflicts: 0,
        skipped: 0,
        failed: 0,
        deletedLocal: 0,
        deletedRemote: 0,
        failedPaths: [],
        deletedLocalPaths: [],
        deletedRemotePaths: []
      },
      undefined,
      true
    )
    await this.awaitPostSyncMaintenance()
  }

  async isConfigured(): Promise<boolean> {
    const config = await this.getConfig()
    return isConfigReady(config)
  }

  async testConnection(configOverride?: Partial<S3SyncConfig>): Promise<void> {
    const config = normalizeVaultConfig({ ...(await this.getConfig()), ...configOverride })
    if (config.target === 'baishou-cloud') {
      const { testBaiShouCloudMobile } = await import('./mobile-incremental-cloud-baishou.ops')
      await testBaiShouCloudMobile(config)
      return
    }
    if (config.target === 'webdav') {
      const syncRoot = await this.pathService.getRootDirectory()
      await testWebDav(config, this.fileSystem, syncRoot)
    } else {
      await testS3(config)
    }
  }

  async prepareSessionsForSyncScan(
    activeVaultName?: string | null,
    diskVaultNames?: string[] | null,
    options?: { mode?: 'full' | 'pending-only' }
  ): Promise<{
    flushed: number
    pendingFlushed: boolean
    diskChanged: boolean
  }> {
    return prepareMobileSessionsForSyncScan({
      sessionManager: this.sessionManager,
      pathService: this.pathService,
      fileSystem: this.fileSystem,
      activeVaultName,
      diskVaultNames,
      mode: options?.mode
    })
  }

  async planSync(
    context: {
      registeredVaults: string[]
      diskVaultNames: string[]
      activeVaultName: string | null
    },
    onProgress?: (progress: IncrementalSyncProgress) => void,
    runOptions?: IncrementalSyncRunOptions
  ): Promise<IncrementalSyncPlanPreview> {
    const config = await this.getConfig()
    if (!isConfigReady(config)) {
      throw new Error(
        i18n.t(
          'auto.apps.mobile.src.services.mobile.incremental.sync.service.L331',
          '增量同步未配置或已禁用'
        )
      )
    }
    await this.prepareSessionsForSyncScan(context.activeVaultName, context.diskVaultNames, {
      mode: 'pending-only'
    })
    // 已保护对象单列展示，不计入将传输的数量与字节。
    const heldItems =
      config.target === 's3'
        ? (await this.getS3PendingConflicts()).filter(
            (item) => item.category === undefined || item.category === 'conflict'
          )
        : []
    return this.engine.planSync(config, context, runOptions, (progress) => onProgress?.(progress), {
      heldItems
    })
  }

  async collectManifestVaultScopes(): Promise<Set<string>> {
    const config = await this.getConfig()
    if (!isConfigReady(config)) {
      return new Set()
    }
    return this.engine.collectManifestVaultScopes(config)
  }

  beginPlanSession(): void {
    this.engine.beginPlanSession()
  }

  endPlanSession(): void {
    this.engine.endPlanSession()
  }

  discardPendingLocalManifest(): void {
    this.engine.discardPendingLocalManifest()
  }

  finalizePlanSession(): void {
    this.engine.finalizePlanSession()
  }

  peekPendingSyncPlanLocalManifest() {
    return this.engine.peekPendingSyncLocalManifest()
  }

  peekPendingSyncPlanRemoteManifest() {
    return this.engine.peekPendingSyncRemoteManifest()
  }

  /** 确认同步前检测远端 manifest 是否在弹窗期间发生变化 */
  async detectRemoteManifestDrift(): Promise<boolean> {
    const baseline = this.engine.peekPendingSyncRemoteManifest()
    if (!baseline) return false

    const config = await this.getConfig()
    if (!isConfigReady(config)) return false

    const syncRoot = await this.pathService.getRootDirectory()
    const client = new MobileIncrementalCloudClient(config, this.fileSystem)
    client.setVaultPath(syncRoot)
    const fresh = await this.engine.getRemoteManifest(client)
    return hasRemoteManifestDrift(baseline, fresh)
  }

  /**
   * 三向合并增量同步（对齐桌面 ThreeWaySyncService.sync）
   */
  async sync(
    onProgress?: (progress: IncrementalSyncProgress) => void,
    runOptions?: IncrementalSyncRunOptions,
    abortSignal?: AbortSignal
  ): Promise<IncrementalSyncResult> {
    const config = await this.getConfig()
    if (!isConfigReady(config)) {
      throw new Error(
        i18n.t(
          'auto.apps.mobile.src.services.mobile.incremental.sync.service.L389',
          '增量同步未配置或已禁用'
        )
      )
    }

    const startedAt = Date.now()
    try {
      const prep = await this.prepareSessionsForSyncScan(undefined, undefined, {
        mode: 'pending-only'
      })
      if (prep.diskChanged) {
        this.engine.discardPendingLocalManifest()
      }
    } catch {
      // ignore pre-sync session flush warning
    }

    const releaseRagSuspend = vaultFileWatcher.suspendRagSync()
    let result: MobileIncrementalSyncOutcome
    try {
      // 仍待人工裁决的冲突：手动「确认同步」也不能替用户选边。
      const heldPaths =
        config.target === 's3'
          ? new Set(
              (await this.getS3PendingConflicts())
                .filter((item) => item.category === undefined || item.category === 'conflict')
                .map((item) => item.path)
            )
          : undefined
      result = await this.engine.syncThreeWay(
        config,
        (progress) => {
          onProgress?.(progress)
        },
        runOptions,
        { signal: abortSignal, heldPaths }
      )
    } catch (err) {
      await this.recordSyncHistory({
        kind: 'manual',
        trigger: 'manual',
        startedAt,
        outcome: 'failed',
        detail: err instanceof Error ? err.message : String(err)
      })
      const partialOutcome = (err as { partialResult?: MobileIncrementalSyncOutcome })
        ?.partialResult
      if (partialOutcome) {
        this.afterSyncComplete(partialOutcome, releaseRagSuspend)
      } else {
        releaseRagSuspend()
      }
      throw err
    }

    this.afterSyncComplete(result, releaseRagSuspend)
    if (
      config.target === 's3' &&
      (result.uploadedPaths?.length || result.downloadedPaths?.length)
    ) {
      await saveMobileS3PendingConflicts(
        this.fileSystem,
        await this.pathService.getRootDirectory(),
        {
          target: config.target,
          scope: await this.s3Scope(),
          incoming: [],
          roundStartedAt: startedAt,
          completedPaths: [...(result.uploadedPaths ?? []), ...(result.downloadedPaths ?? [])]
        }
      )
    }
    // 手动同步首次发现的冲突也要落到本机清单：之后自动同步与手动同步都继续保护它。
    if (config.target === 's3' && result.conflictedPaths?.length) {
      await this.persistNewlyFoundConflicts(result.conflictedPaths, startedAt)
    }
    await this.recordSyncHistory({
      kind: 'manual',
      trigger: 'manual',
      startedAt,
      outcome: result.failed
        ? 'failed'
        : result.conflictedPaths?.length
          ? result.uploaded + result.downloaded > 0
            ? 'partial'
            : 'skipped-conflict'
          : result.uploaded + result.downloaded > 0
            ? 'transferred'
            : 'no-change',
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      skipped: result.skipped,
      failed: result.failed,
      pending: result.conflictedPaths?.length ?? 0,
      uploadedPaths: result.uploadedPaths,
      downloadedPaths: result.downloadedPaths,
      pendingPaths: result.conflictedPaths
    })
    if (config.target === 's3' && !result.failed && !abortSignal?.aborted) signalMobileS3('aligned')

    return {
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      conflicts: result.conflicts,
      skipped: result.skipped,
      failed: result.failed,
      deletedLocal: result.deletedLocal,
      deletedRemote: result.deletedRemote,
      duration: Math.max(0, Date.now() - startedAt),
      uploadedPaths: result.uploadedPaths,
      downloadedPaths: result.downloadedPaths,
      deletedLocalPaths: result.deletedLocalPaths,
      deletedRemotePaths: result.deletedRemotePaths,
      conflictedPaths: result.conflictedPaths ?? [],
      ...(result.revisionConflicts?.length ? { revisionConflicts: result.revisionConflicts } : {})
    }
  }

  getLastSyncConflicts(): string[] {
    return this.engine.getLastConflicts()
  }

  async syncUpload(
    onProgress?: (progress: IncrementalSyncProgress) => void
  ): Promise<IncrementalSyncResult> {
    const config = await this.getConfig()
    if (!isConfigReady(config)) {
      throw new Error(
        i18n.t(
          'auto.apps.mobile.src.services.mobile.incremental.sync.service.L430',
          '增量同步未配置或已禁用'
        )
      )
    }
    return executeMobileZipUploadBackup({
      config,
      archiveService: this.archiveService,
      pathService: this.pathService,
      fileSystem: this.fileSystem,
      onProgress
    })
  }
}
