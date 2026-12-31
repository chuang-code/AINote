type SessionChangeListener = (payload: {
  sessionId: string
  newTitle?: string
  /** 该会话刚由同步从另一端导入（下载或自动合并），当前打开的会话需要就地刷新 */
  imported?: boolean
}) => void

const listeners = new Set<SessionChangeListener>()

/**
 * 订阅移动端会话变更事件（如命名模型更新标题）
 */
export function subscribeMobileSessionChanged(listener: SessionChangeListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * 广播会话变更（如命名模型更新标题或删除/重建会话）
 */
export function notifyMobileSessionChanged(sessionId: string, newTitle?: string): void {
  for (const listener of listeners) {
    try {
      listener({ sessionId, newTitle })
    } catch (e) {
      console.warn('[MobileSessionEvents] listener execution failed:', e)
    }
  }
}

/**
 * 广播「会话由同步导入」：文件与数据库已更新，界面需要就地刷新，不必切页。
 * 导入不是本机变更，不会触发回传。
 */
export function notifyMobileSessionImported(sessionId: string): void {
  for (const listener of listeners) {
    try {
      listener({ sessionId, imported: true })
    } catch (e) {
      console.warn('[MobileSessionEvents] listener execution failed:', e)
    }
  }
}
