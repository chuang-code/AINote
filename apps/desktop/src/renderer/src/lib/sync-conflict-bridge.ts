/** 日记页 / 同步历史 → 顶栏冲突抽屉的打开请求 */
export const SYNC_CONFLICT_OPEN_EVENT = 'desktop:sync-conflict-open'

export interface SyncConflictOpenDetail {
  /** 预选中的冲突文件相对路径 */
  path?: string
}

/** 请求打开冲突抽屉，可指定要定位到的条目。 */
export function requestOpenSyncConflict(path?: string): void {
  window.dispatchEvent(
    new CustomEvent<SyncConflictOpenDetail>(SYNC_CONFLICT_OPEN_EVENT, {
      detail: { path }
    })
  )
}

/** 订阅打开冲突抽屉的请求。 */
export function subscribeOpenSyncConflict(
  handler: (detail: SyncConflictOpenDetail) => void
): () => void {
  const onOpen = (event: Event): void => {
    const detail = (event as CustomEvent<SyncConflictOpenDetail>).detail
    handler(detail ?? {})
  }
  window.addEventListener(SYNC_CONFLICT_OPEN_EVENT, onOpen)
  return () => window.removeEventListener(SYNC_CONFLICT_OPEN_EVENT, onOpen)
}
