/**
 * 同步历史刷新通知。
 *
 * 日志服务在工厂里创建，而工厂模块会被单测直接导入，
 * 所以这里不引入 electron；真正的窗口广播由主进程启动时注册。
 */
export const SYNC_HISTORY_UPDATED_CHANNEL = 'incrementalSync:history-updated'

type SyncHistoryUpdatedListener = (sessionId: string) => void

let listener: SyncHistoryUpdatedListener | null = null

export function setSyncHistoryUpdatedListener(next: SyncHistoryUpdatedListener | null): void {
  listener = next
}

/** 日志写入完成后调用；通知失败不能影响日志本身。 */
export function notifySyncHistoryUpdated(sessionId: string): void {
  try {
    listener?.(sessionId)
  } catch {
    // 忽略：没有窗口或广播出错时，页面仍有低频兜底刷新
  }
}
