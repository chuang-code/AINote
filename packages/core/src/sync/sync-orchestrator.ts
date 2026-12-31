import i18n from 'i18next'
import type {
  IncrementalSyncResult,
  SyncSessionLog,
  S3SyncConfig,
  SyncSummary,
  SyncProgressCallback,
  IncrementalSyncRunOptions,
  SyncOperationEntry,
  SyncOperationType,
  SyncPendingItemDetail
} from '@baishou/shared'
import type { ISyncOrchestrator } from './sync-orchestrator.interface'
import type { IIncrementalSyncService } from './incremental-sync.interface'
import type { IOperationLogService } from './operation-log.interface'
import type { IGitSyncService } from './git-sync.interface'
import { SyncInProgressError } from './sync.errors'

/** 生成跨平台唯一 ID */
let _counter = 0
function generateId(): string {
  _counter++
  return `${Date.now().toString(36)}-${_counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 同步编排器实现
 *
 * 桌面端：git commit → 三向合并同步 → 操作日志
 * 移动端：三向合并同步 → 操作日志
 */
export class SyncOrchestrator implements ISyncOrchestrator {
  private isSyncing = false

  constructor(
    private readonly syncService: IIncrementalSyncService,
    private readonly logService: IOperationLogService,
    private readonly gitService?: IGitSyncService,
    private readonly deviceId?: string
  ) {}

  private acquireLock(): void {
    if (this.isSyncing) {
      throw new SyncInProgressError()
    }
    this.isSyncing = true
  }

  private releaseLock(): void {
    this.isSyncing = false
  }

  private async tryGitCommit(onProgress?: SyncProgressCallback): Promise<void> {
    if (!this.gitService) return

    try {
      const isInit = await this.gitService.isInitialized()
      if (!isInit) return

      const status = await this.gitService.getStatus()
      if (!status.hasChanges) return

      onProgress?.({
        phase: 'comparing',
        current: 0,
        total: 1,
        statusText: 'data_sync.progress_git_commit'
      })
      await this.gitService.commitAll(
        i18n.t('auto.packages.core.src.sync.sync.orchestrator.L65', 'sync: 同步前自动保存')
      )
    } catch {
      // git 预提交失败不阻塞同步
    }
  }

  /**
   * 把同步结果转换成历史明细条目。
   *
   * 只记录相对路径、动作与时间，不写正文、密钥或签名链接。
   * 冲突单独放进 pendingItems，避免和 operations 重复统计。
   */
  private buildOperations(
    result: IncrementalSyncResult,
    timestamp: string
  ): SyncOperationEntry[] {
    const entries: SyncOperationEntry[] = []
    const push = (type: SyncOperationType, filePath: string): void => {
      entries.push({
        id: `${type}-${filePath}-${entries.length}`,
        type,
        filePath,
        hashBefore: null,
        hashAfter: null,
        size: 0,
        timestamp
      })
    }
    for (const filePath of result.uploaded) push('upload', filePath)
    for (const filePath of result.downloaded) push('download', filePath)
    for (const filePath of result.deletedRemote) push('delete-remote', filePath)
    for (const filePath of result.deletedLocal) push('delete-local', filePath)
    for (const filePath of result.conflicted) push('conflict-resolved', filePath)
    return entries
  }

  /** 读取仍待人工裁决的冲突明细；服务不支持时退回本轮冲突路径。 */
  private async collectPendingItems(
    result: IncrementalSyncResult
  ): Promise<SyncPendingItemDetail[]> {
    const details = await this.syncService.getPendingSyncConflicts?.().catch(() => [])
    if (details && details.length > 0) {
      return details.map((item) => ({
        path: item.path,
        reason: item.reason,
        category: item.category,
        date: item.date
      }))
    }
    return result.conflicted.map((path) => ({
      path,
      reason: '两端内容冲突，需人工裁决保留哪一版'
    }))
  }

  private async doSync(
    operation: (onProgress?: SyncProgressCallback) => Promise<IncrementalSyncResult>,
    direction: 'full-sync',
    onProgress?: SyncProgressCallback
  ): Promise<IncrementalSyncResult> {
    this.acquireLock()

    const sessionId = generateId()
    const startedAt = new Date().toISOString()

    try {
      await this.tryGitCommit(onProgress)
      onProgress?.({ phase: 'comparing', current: 1, total: 1 })

      const result = await operation(onProgress)
      result.sessionId = sessionId

      const completedAt = new Date().toISOString()

      const summary: SyncSummary = {
        uploaded: result.uploaded.length,
        downloaded: result.downloaded.length,
        deletedRemote: result.deletedRemote.length,
        deletedLocal: result.deletedLocal.length,
        conflicts: result.conflicted.length,
        skipped: result.skipped.length
      }

      const pendingItems = await this.collectPendingItems(result)

      const log: SyncSessionLog = {
        sessionId,
        deviceId: this.deviceId ?? 'unknown',
        direction,
        startedAt,
        completedAt,
        success: true,
        operations: this.buildOperations(result, completedAt),
        summary,
        pending: pendingItems.length,
        pendingItems,
        skippedPaths: result.skipped
      }

      await this.logService.writeLog(log)
      void this.logService.cleanupOldLogs().catch(() => {})
      return result
    } catch (e) {
      const completedAt = new Date().toISOString()
      const partial = (e as { partialResult?: IncrementalSyncResult })?.partialResult

      const log: SyncSessionLog = {
        sessionId,
        deviceId: this.deviceId ?? 'unknown',
        direction,
        startedAt,
        completedAt,
        success: false,
        operations: partial ? this.buildOperations(partial, completedAt) : [],
        summary: {
          uploaded: partial?.uploaded.length ?? 0,
          downloaded: partial?.downloaded.length ?? 0,
          deletedRemote: partial?.deletedRemote.length ?? 0,
          deletedLocal: partial?.deletedLocal.length ?? 0,
          conflicts: partial?.conflicted.length ?? 0,
          skipped: partial?.skipped.length ?? 0
        },
        error: e instanceof Error ? e.message : String(e)
      }

      try {
        await this.logService.writeLog(log)
        void this.logService.cleanupOldLogs().catch(() => {})
      } catch {
        // 日志写入失败不重新抛出
      }

      throw e
    } finally {
      this.releaseLock()
    }
  }

  async sync(
    onProgress?: SyncProgressCallback,
    runOptions?: IncrementalSyncRunOptions
  ): Promise<IncrementalSyncResult> {
    return this.doSync((p) => this.syncService.sync(p, runOptions), 'full-sync', onProgress)
  }

  async getSyncHistory(limit?: number): Promise<SyncSessionLog[]> {
    return this.logService.getRecentLogs(limit)
  }

  async testConnection(): Promise<boolean> {
    return this.syncService.testConnection()
  }

  async getConfig(): Promise<S3SyncConfig> {
    return this.syncService.getConfig()
  }

  async updateConfig(config: Partial<S3SyncConfig>): Promise<void> {
    await this.syncService.updateConfig(config)
  }
}
