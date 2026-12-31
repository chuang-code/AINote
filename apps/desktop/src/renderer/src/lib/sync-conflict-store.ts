import { useSyncExternalStore } from 'react'
import type { S3PendingItem } from '@baishou/shared'
import { subscribeDesktopVaultScope } from '../cache/desktop-vault-scope'

/**
 * 同步冲突的共享状态。
 *
 * 日记列表、日记编辑页、同步历史、同步概况与顶栏抽屉都从这里读取同一份待裁决列表，
 * 任一处处理完冲突后调用 refreshSyncConflicts() 即可让所有入口同步更新。
 */
export interface SyncConflictState {
  items: S3PendingItem[]
  /** 正在读取；此时不能显示「没有冲突」。 */
  loading: boolean
  /** 读取失败说明；读取失败不等于冲突已解决，列表保持上一份内容。 */
  error?: string
  loadedAt?: number
}

let state: SyncConflictState = { items: [], loading: false }
let loaded = false
let bound = false
/** 读取序号：只有最后一次读取的结果可以落到状态上。 */
let seq = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/**
 * 绑定自动刷新来源：自动同步每轮结束后与工作区切换后都要重读清单。
 *
 * 只绑定一次；解绑由窗口生命周期负责，避免多个页面重复订阅同一份主进程事件。
 */
function bindAutoRefresh(): void {
  if (bound) return
  bound = true
  const api = window.api?.incrementalSync
  api?.onS3Report?.(() => {
    void refreshSyncConflicts()
  })
  subscribeDesktopVaultScope(() => {
    void refreshSyncConflicts()
  })
}

export async function refreshSyncConflicts(): Promise<S3PendingItem[]> {
  const id = ++seq
  state = { ...state, loading: true }
  emit()
  try {
    const list = await window.api.incrementalSync.s3Conflicts()
    if (id !== seq) return state.items
    state = { items: Array.isArray(list) ? list : [], loading: false, loadedAt: Date.now() }
  } catch (err) {
    if (id !== seq) return state.items
    // 读取失败时保留上一份清单：把失败当成「没有冲突」会让用户误以为已经解决。
    state = {
      ...state,
      loading: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
  loaded = true
  emit()
  return state.items
}

export function subscribeSyncConflicts(listener: () => void): () => void {
  listeners.add(listener)
  bindAutoRefresh()
  if (!loaded) void refreshSyncConflicts()
  return () => {
    listeners.delete(listener)
  }
}

export function getSyncConflictSnapshot(): S3PendingItem[] {
  return state.items
}

export function getSyncConflictState(): SyncConflictState {
  return state
}

/** 订阅当前待人工裁决的冲突列表。 */
export function useSyncConflicts(): S3PendingItem[] {
  return useSyncExternalStore(
    subscribeSyncConflicts,
    getSyncConflictSnapshot,
    getSyncConflictSnapshot
  )
}

/** 订阅冲突列表及其加载 / 失败状态（列表页与同步概况用它区分「加载中 / 读取失败 / 已挂起」）。 */
export function useSyncConflictState(): SyncConflictState {
  return useSyncExternalStore(subscribeSyncConflicts, getSyncConflictState, getSyncConflictState)
}

/** 从同步路径中取出日记日期：`.../2026-12-24.md` → `2026-12-24`。 */
export function conflictDateFromPath(path: string, item?: S3PendingItem): string | null {
  const fromItem = item?.date
  if (fromItem && /^\d{4}-\d{2}-\d{2}$/.test(fromItem)) return fromItem
  const match = /(\d{4}-\d{2}-\d{2})\.md$/i.exec(path.replace(/\\/g, '/'))
  return match ? match[1] : null
}

/** 找出某个日期对应的冲突条目。 */
export function findConflictByDate(
  items: S3PendingItem[],
  dateStr: string
): S3PendingItem | undefined {
  return items.find((item) => conflictDateFromPath(item.path, item) === dateStr)
}

/** 把冲突列表按日记日期分组，便于列表页按日期打标。 */
export function groupConflictsByDate(items: S3PendingItem[]): Map<string, S3PendingItem[]> {
  const map = new Map<string, S3PendingItem[]>()
  for (const item of items) {
    const date = conflictDateFromPath(item.path, item)
    if (!date) continue
    const list = map.get(date)
    if (list) list.push(item)
    else map.set(date, [item])
  }
  return map
}
