/** 顶栏「同步历史」快捷入口 → 设置页同步历史视图的定位请求 */
export const SYNC_HISTORY_FOCUS_EVENT = 'desktop:sync-history-focus'

const PENDING_KEY = 'desktop_sync_history_focus_pending'

/** 记录一次「需要定位到同步历史」的请求（跨页面切换时保留） */
export function requestSyncHistoryFocus(): void {
  try {
    sessionStorage.setItem(PENDING_KEY, '1')
  } catch {
    // sessionStorage 不可用时忽略
  }
  window.dispatchEvent(new CustomEvent(SYNC_HISTORY_FOCUS_EVENT))
}

/** 读取并清除待处理的定位请求 */
export function consumeSyncHistoryFocusPending(): boolean {
  try {
    if (sessionStorage.getItem(PENDING_KEY) !== '1') return false
    sessionStorage.removeItem(PENDING_KEY)
    return true
  } catch {
    return false
  }
}

/** 订阅定位请求 */
export function subscribeSyncHistoryFocus(handler: () => void): () => void {
  const onFocus = () => handler()
  window.addEventListener(SYNC_HISTORY_FOCUS_EVENT, onFocus)
  return () => window.removeEventListener(SYNC_HISTORY_FOCUS_EVENT, onFocus)
}
