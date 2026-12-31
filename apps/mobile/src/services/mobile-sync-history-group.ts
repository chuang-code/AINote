import type { MobileSyncHistoryRecord } from './mobile-sync-history'

/**
 * 同步历史分组：只折叠「相邻、同目标、同工作区、同类」的重复检查，
 * 每条原始记录都保留在组里，展开即可逐条查看。
 *
 * - 无变化检查：结果为无变化、无任何计数、无说明与错误码的记录才能合并。
 * - 相同挂起项：结果、挂起对象、原因都相同且本轮没有传输的记录才能合并。
 * - 有传输、有变化、失败、启动异常一律单独成组，避免把异常混进「无变化」。
 * - 老记录没有 scope（无法确认目标与工作区），不参与聚合。
 */
export type MobileSyncHistoryGroupKind = 'single' | 'no-change' | 'pending'

export interface MobileSyncHistoryGroup {
  /** 稳定键：新记录插入组首时保持不变，展开状态不会被打断 */
  key: string
  kind: MobileSyncHistoryGroupKind
  /** 组内记录，按时间从新到旧 */
  records: MobileSyncHistoryRecord[]
}

const transferredCount = (record: MobileSyncHistoryRecord): number =>
  record.uploaded + record.downloaded + record.merged

const hasCounts = (record: MobileSyncHistoryRecord): boolean =>
  transferredCount(record) + record.skipped + record.failed > 0

const isPlainNoChange = (record: MobileSyncHistoryRecord): boolean =>
  record.outcome === 'no-change' &&
  !hasCounts(record) &&
  record.pending === 0 &&
  !record.errorCode &&
  !record.detail

const pendingSignature = (record: MobileSyncHistoryRecord): string =>
  [
    record.outcome,
    [...(record.pendingPaths ?? [])].sort().join(','),
    record.detail ?? '',
    record.errorCode ?? ''
  ].join('|')

const isGroupablePending = (record: MobileSyncHistoryRecord): boolean =>
  record.outcome === 'pending' && !hasCounts(record) && record.pending > 0

const groupKindOf = (record: MobileSyncHistoryRecord): MobileSyncHistoryGroupKind | null => {
  if (!record.scope) return null
  if (isPlainNoChange(record)) return 'no-change'
  if (isGroupablePending(record)) return 'pending'
  return null
}

const sameGroup = (
  kind: MobileSyncHistoryGroupKind,
  head: MobileSyncHistoryRecord,
  next: MobileSyncHistoryRecord
): boolean => {
  if (head.scope !== next.scope) return false
  if (kind === 'no-change') return isPlainNoChange(next)
  return isGroupablePending(next) && pendingSignature(head) === pendingSignature(next)
}

/** 记录是否可与相邻同类记录合并（供界面判断是否显示「共 N 次」）。 */
export function isGroupableHistoryRecord(record: MobileSyncHistoryRecord): boolean {
  return groupKindOf(record) !== null
}

/**
 * 把按时间倒序的历史切成组。相邻判断以输入顺序为准：
 * 中间夹了有传输或有变化的记录，后面的同类记录必须重新开组。
 */
export function groupMobileSyncHistory(
  records: readonly MobileSyncHistoryRecord[]
): MobileSyncHistoryGroup[] {
  const groups: MobileSyncHistoryGroup[] = []
  for (const record of records) {
    const last = groups[groups.length - 1]
    const kind = groupKindOf(record)
    if (last && kind && last.kind === kind && sameGroup(kind, last.records[0]!, record)) {
      last.records.push(record)
      continue
    }
    groups.push({
      key: '',
      kind: kind ?? 'single',
      records: [record]
    })
  }
  // 键取组内最旧一条：组首插入新记录时键不变，展开状态不会被打断。
  return groups.map((group) => ({
    ...group,
    key:
      group.kind === 'single'
        ? `single:${group.records[0]!.id}`
        : `${group.kind}:${group.records[0]!.scope}:${group.records[group.records.length - 1]!.id}`
  }))
}

export function groupTimeRange(group: MobileSyncHistoryGroup): {
  newestAt: number
  oldestAt: number
} {
  const times = group.records.map((record) => record.startedAt)
  return { newestAt: Math.max(...times), oldestAt: Math.min(...times) }
}
