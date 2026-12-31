import type {
  S3PendingItem,
  S3PendingVersion,
  S3PendingVersionRef
} from './self-hosted-s3-scheduler'

/**
 * 冲突事件：一个对象从首次发现到解决始终是同一个事件。
 *
 * 重复轮询不能新增待办、不能改首次发现时间、不能重复写同一快照；
 * 任一侧版本更新时只追加不同版本并更新「最近变更」，解决后再发生才开新事件。
 */

/** 规范化对象路径：统一分隔符、去掉前导 `./` 与重复斜杠。 */
export function normalizeSyncObjectPath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
}

/** 稳定事件标识：存储目标 + 工作区 + 规范化对象路径。 */
export function buildSyncConflictEventId(params: {
  target: string
  scope: string
  path: string
}): string {
  return [params.target || 'unknown', params.scope || 'unknown', normalizeSyncObjectPath(params.path)]
    .map((part) => part.replace(/\|/g, '%7C'))
    .join('|')
}

function sameVersion(a?: S3PendingVersion, b?: S3PendingVersion): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.hash === b.hash && a.size === b.size
}

/** 两个待处理条目是否是「同一份未变快照」。 */
export function isSamePendingSnapshot(a: S3PendingItem, b: S3PendingItem): boolean {
  return (
    normalizeSyncObjectPath(a.path) === normalizeSyncObjectPath(b.path) &&
    a.category === b.category &&
    sameVersion(a.local, b.local) &&
    sameVersion(a.remote, b.remote)
  )
}

/** 追加版本引用：按「侧 + 内容哈希 + 大小」去重。 */
export function appendConflictVersionRefs(
  existing: readonly S3PendingVersionRef[] | undefined,
  item: Pick<S3PendingItem, 'local' | 'remote'>,
  observedAt: number
): S3PendingVersionRef[] {
  const out: S3PendingVersionRef[] = [...(existing ?? [])]
  const push = (side: 'local' | 'remote', version?: S3PendingVersion): void => {
    if (!version?.hash) return
    if (out.some((ref) => ref.side === side && ref.hash === version.hash && ref.size === version.size))
      return
    out.push({
      side,
      hash: version.hash,
      size: version.size,
      lastModified: version.lastModified,
      observedAt
    })
  }
  push('local', item.local)
  push('remote', item.remote)
  return out
}

/**
 * 为新事件挑一个没被用过的标识。
 *
 * 同一路径解决后再次冲突必须开新事件：基础标识已被已解决事件占用时追加序号。
 */
function nextEventId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}#${n}`)) n += 1
  return `${base}#${n}`
}

export interface MergePendingConflictsResult {
  items: S3PendingItem[]
  /** 清单内容是否真的变了；没变时调用方不应重写文件（避免重复写同一快照）。 */
  changed: boolean
}

/**
 * 合并本轮发现的待处理对象与上一轮清单。
 *
 * - 上一轮有、本轮没提到的条目原样保留（普通空检查不能清掉未解决项）。
 * - 同一路径重复出现只保留一条，不新增待办。
 * - 已存在的事件沿用原 eventId 与 firstDetectedAt；老记录缺首次时间时保持为空。
 * - 版本没变时不改 lastVersionChangeAt，也不追加重复版本。
 */
export function mergePendingConflictItems(params: {
  previous: readonly S3PendingItem[]
  incoming: readonly S3PendingItem[]
  now: number
  target: string
  scope: string
  /** 已解决事件占用过的标识；同一路径再次冲突时不能复用。 */
  avoidEventIds?: readonly string[]
}): MergePendingConflictsResult {
  const { previous, incoming, now, target, scope } = params
  const taken = new Set(params.avoidEventIds ?? [])
  const byPath = new Map<string, S3PendingItem>()
  for (const item of previous) {
    if (!item?.path) continue
    const key = normalizeSyncObjectPath(item.path)
    if (!byPath.has(key)) byPath.set(key, item)
  }

  let changed = false
  const seen = new Set<string>()
  const merged: S3PendingItem[] = []

  for (const item of incoming) {
    if (!item?.path) continue
    const key = normalizeSyncObjectPath(item.path)
    if (seen.has(key)) continue
    seen.add(key)
    const prev = byPath.get(key)
    const baseId = buildSyncConflictEventId({ target, scope, path: item.path })
    if (!prev) {
      merged.push({
        ...item,
        eventId: item.eventId ?? nextEventId(baseId, taken),
        firstDetectedAt: item.firstDetectedAt ?? now,
        lastVersionChangeAt: item.lastVersionChangeAt ?? now,
        versions: appendConflictVersionRefs(item.versions, item, now)
      })
      changed = true
      continue
    }

    const versionsChanged = !sameVersion(prev.local, item.local) || !sameVersion(prev.remote, item.remote)
    const next: S3PendingItem = {
      ...prev,
      ...item,
      eventId: prev.eventId ?? nextEventId(baseId, taken),
      // 首次发现时间只认第一次：老记录没有就保持未知。
      firstDetectedAt: prev.firstDetectedAt,
      lastVersionChangeAt: versionsChanged
        ? now
        : (prev.lastVersionChangeAt ?? prev.firstDetectedAt),
      versions: appendConflictVersionRefs(prev.versions, item, versionsChanged ? now : (prev.lastVersionChangeAt ?? now))
    }
    if (!isSamePendingSnapshot(prev, item) || prev.reason !== item.reason || !prev.eventId)
      changed = true
    merged.push(next)
  }

  for (const [key, item] of byPath) {
    if (seen.has(key)) continue
    merged.push(item)
  }

  return { items: merged, changed }
}

/** 已解决的冲突事件：待办里移除后仍要在历史里保留结果。 */
export interface SyncConflictResolvedEvent {
  eventId: string
  path: string
  firstDetectedAt?: number
  resolvedAt: number
  /** 关联过的版本 */
  versions?: S3PendingVersionRef[]
}

/** 找出某个路径当前仍未解决的事件。 */
export function findPendingConflictByPath(
  items: readonly S3PendingItem[],
  path: string
): S3PendingItem | undefined {
  const key = normalizeSyncObjectPath(path)
  return items.find((item) => normalizeSyncObjectPath(item.path) === key)
}
