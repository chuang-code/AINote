import type { SyncSessionLog } from '@baishou/shared'

/** 一行历史：单条记录，或连续相同结果聚合出来的一组（第一条为最新）。 */
export interface HistoryRow {
  /** 稳定键：组内最早一条的 sessionId，组继续增长时展开项不会跳到别组。 */
  key: string
  /** 新 → 旧 */
  logs: SyncSessionLog[]
  foldable: boolean
  signature: string
}

export interface LogShape {
  transferred: number
  pendingCount: number
  /** 成功且真正无变化、无待处理、无异常：只有这种记录可以显示不可展开的摘要。 */
  plain: boolean
  /** 本轮没有任何传输、删除、合并、跳过或冲突动作，才允许与相邻记录聚合。 */
  foldable: boolean
  signature: string
}

/** 异常内容脱敏：去掉签名链接的查询串、凭据键值与长令牌，只留可读原因。 */
export function redactLogText(text: string): string {
  return text
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]*/gi, '$1')
    .replace(
      /((?:access[_-]?key|secret[_-]?key|secret|token|password|passwd|signature|credential)[A-Za-z0-9_-]*\s*[:=]\s*)([^\s,;]+)/gi,
      '$1***'
    )
    .replace(/[A-Za-z0-9_-]{40,}/g, '***')
}

export function describeLog(log: SyncSessionLog): LogShape {
  const summary = log.summary
  const transferred = (summary?.uploaded ?? 0) + (summary?.downloaded ?? 0)
  const deleted = (summary?.deletedRemote ?? 0) + (summary?.deletedLocal ?? 0)
  const conflicts = summary?.conflicts ?? 0
  const pendingCount = log.pendingItems?.length ?? log.pending ?? 0
  const skipped = log.skippedPaths ?? []
  const hasNonSkipOperation = (log.operations ?? []).some((op) => op.type !== 'skip')
  const hasActivity =
    transferred > 0 ||
    deleted > 0 ||
    conflicts > 0 ||
    hasNonSkipOperation ||
    skipped.length > 0
  const plain =
    !hasActivity &&
    pendingCount === 0 &&
    log.success &&
    !log.error &&
    (log.outcome === undefined || log.outcome === 'ok')
  // 对象、原因、结果只要有一项变化就另起一组，避免把不同结果折叠成一条。
  const signature = JSON.stringify([
    log.success,
    log.outcome ?? '',
    log.error ?? '',
    log.detail ?? '',
    pendingCount,
    (log.pendingItems ?? [])
      .map((item) => `${item.path}|${item.reason ?? ''}|${item.category ?? ''}|${item.date ?? ''}`)
      .sort(),
    [...skipped].sort()
  ])
  return { transferred, pendingCount, plain, foldable: !hasActivity, signature }
}

/**
 * 连续且结果相同的检查折叠成一行。
 *
 * 只有本轮没有任何动作的记录才允许聚合；聚合出来的待处理、异常行仍可展开，
 * 只有「成功且真正无变化」的组显示不可展开的摘要。有传输的记录始终单独列出。
 */
export function buildHistoryRows(logs: SyncSessionLog[]): HistoryRow[] {
  const out: HistoryRow[] = []
  for (const log of logs) {
    const shape = describeLog(log)
    const last = out[out.length - 1]
    if (shape.foldable && last && last.foldable && last.signature === shape.signature) {
      last.logs.push(log)
      last.key = log.sessionId
      continue
    }
    out.push({
      key: log.sessionId,
      logs: [log],
      foldable: shape.foldable,
      signature: shape.signature
    })
  }
  return out
}
