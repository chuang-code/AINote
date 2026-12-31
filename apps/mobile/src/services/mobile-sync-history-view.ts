/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 纯展示辅助：中文仅作为 t(key, fallback) 的兜底文案与对象可读名，翻译仍走 i18n key */
import { sessionIdFromSyncPath } from './mobile-chat-fast'
import type { MobileSyncHistoryRecord } from './mobile-sync-history'

/** 界面翻译函数：key + 中文兜底 + 可选插值。 */
export type HistoryTranslate = (
  key: string,
  fallback: string,
  options?: Record<string, unknown>
) => string

const TRIGGER_LABELS: Record<string, [string, string]> = {
  edit: ['data_sync.s3_trigger_edit', '文件保存后同步'],
  startup: ['data_sync.s3_trigger_startup', '启动时检查'],
  foreground: ['data_sync.s3_trigger_foreground', '回到前台时检查'],
  online: ['data_sync.s3_trigger_online', '网络恢复时检查'],
  poll: ['data_sync.s3_trigger_poll', '前台定时检查'],
  exit: ['data_sync.s3_trigger_exit', '退出前尝试同步'],
  background: ['data_sync.s3_trigger_background', '系统后台检查'],
  chat: ['data_sync.s3_trigger_chat', '伙伴聊天快速同步'],
  manual: ['data_sync.s3_history_trigger_manual', '手动同步'],
  conflict: ['data_sync.s3_history_trigger_conflict', '冲突处理'],
  reconcile: ['data_sync.s3_history_trigger_reconcile', '重新核对'],
  auto: ['data_sync.s3_history_trigger_auto', '自动同步']
}

/** 触发原因一律显示中文；不认识的触发只显示「同步」，不把英文原值露给用户。 */
export function historyTriggerLabel(record: MobileSyncHistoryRecord, t: HistoryTranslate): string {
  const entry = TRIGGER_LABELS[record.trigger]
  return entry ? t(entry[0], entry[1]) : t('data_sync.s3_history_trigger_other', '同步')
}

export function normalizeHistoryPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '')
}

const READABLE_SEGMENTS: Array<[RegExp, string]> = [
  [/(?:^|\/)Sessions(?:\/|$)/i, '伙伴会话'],
  [/(?:^|\/)Memory(?:\/|$)/i, '记忆'],
  [/(?:^|\/)Graph(?:\/|$)/i, '图谱'],
  [/(?:^|\/)Notebooks(?:\/|$)/i, '笔记本'],
  [/(?:^|\/)Assistants(?:\/|$)/i, '伙伴配置'],
  [/(?:^|\/)(?:Summaries|Archives)(?:\/|$)/i, '总结'],
  [/(?:^|\/)(?:Attachments|attachment)(?:\/|$)/i, '附件']
]

/**
 * 可读对象名：日记显示日期，伙伴会话优先显示会话名，其余按目录语义加文件名。
 * 会话名解析不出来时退回友好文案，技术路径由界面另起一行小字展示，不作为主标题。
 */
export function readableSyncObjectName(path: string, sessionTitle?: string | null): string {
  const normalized = normalizeHistoryPath(path)
  const diary = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(normalized)
  if (diary) return `${diary[1]} 日记`
  const base = normalized.split('/').pop() ?? normalized
  const name = base.replace(/\.[a-z0-9]+$/i, '')
  for (const [pattern, label] of READABLE_SEGMENTS) {
    if (!pattern.test(normalized)) continue
    if (label === '伙伴会话' && sessionIdFromSyncPath(normalized)) {
      const title = sessionTitle?.trim()
      return title ? `${label} ${title}` : `${label}（未命名）`
    }
    return `${label} ${name}`
  }
  if (normalized.startsWith('.baishou/')) return '同步配置'
  return name || normalized
}

/** 历史明细里出现的会话 ID（去重），供界面解析可读会话名。 */
export function collectHistorySessionIds(records: readonly MobileSyncHistoryRecord[]): string[] {
  const ids = new Set<string>()
  for (const record of records) {
    const paths = [
      ...(record.uploadedPaths ?? []),
      ...(record.downloadedPaths ?? []),
      ...(record.mergedPaths ?? []),
      ...(record.skippedPaths ?? []),
      ...(record.pendingPaths ?? [])
    ]
    for (const path of paths) {
      const id = sessionIdFromSyncPath(path)
      if (id) ids.add(id)
    }
  }
  return [...ids]
}

export interface HistoryCounts {
  uploaded: number
  downloaded: number
  merged: number
  skipped: number
  pending: number
  failed: number
}

/** 摘要只保留非零项，零项统计、原始路径与诊断文字都不进摘要。 */
export function historyResultParts(
  record: MobileSyncHistoryRecord,
  t: HistoryTranslate,
  options: { stillPending?: boolean }
): string[] {
  const parts: string[] = []
  if (record.uploaded > 0) {
    parts.push(
      t('data_sync.s3_history_result_uploaded', '上传 {{count}} 项', { count: record.uploaded })
    )
  }
  if (record.downloaded > 0) {
    parts.push(
      t('data_sync.s3_history_result_downloaded', '下载 {{count}} 项', { count: record.downloaded })
    )
  }
  if (record.merged > 0) {
    parts.push(
      t('data_sync.s3_history_result_merged', '合并 {{count}} 篇', { count: record.merged })
    )
  }
  if (record.skipped > 0) {
    parts.push(
      t('data_sync.s3_history_result_skipped', '跳过 {{count}} 项', { count: record.skipped })
    )
  }
  if (record.failed > 0) {
    parts.push(
      t('data_sync.s3_history_result_failed', '失败 {{count}} 项', { count: record.failed })
    )
  }
  const pending = record.pending > 0
  if (pending && options.stillPending === false) {
    parts.push(t('data_sync.s3_history_result_resolved', '已处理'))
  } else if (pending) {
    parts.push(
      t('data_sync.s3_history_result_pending', '待处理 {{count}} 项', { count: record.pending })
    )
  }
  if (parts.length) return parts
  switch (record.outcome) {
    case 'no-change':
      return [t('data_sync.s3_history_outcome_no_change', '无变化')]
    case 'waiting':
      return [t('data_sync.s3_history_outcome_waiting', '等待上传')]
    case 'handled':
      return [t('data_sync.s3_history_outcome_handled', '已处理')]
    case 'failed':
      return [t('data_sync.s3_history_outcome_failed', '未成功')]
    default:
      return [t('data_sync.s3_history_outcome_no_change', '无变化')]
  }
}

export function historyResultText(
  record: MobileSyncHistoryRecord,
  t: HistoryTranslate,
  options: { stillPending?: boolean } = {}
): string {
  return historyResultParts(record, t, options).join(' · ')
}

/** 失败与部分完成才给处理建议；成功记录不显示建议。 */
export function historyNextStep(
  record: MobileSyncHistoryRecord,
  t: HistoryTranslate
): string | null {
  if (record.outcome !== 'failed' && record.outcome !== 'partial') return null
  if (record.errorCode === 'S3 403') {
    return t('data_sync.s3_history_next_403', '检查自建 S3 的访问密钥与桶权限后重试')
  }
  return t('data_sync.s3_history_next_retry', '稍后重试；持续失败请展开查看原因')
}

/** 该记录是否还有可展开的明细；没有明细的行不放假箭头。 */
export function historyRecordHasDetails(
  record: MobileSyncHistoryRecord,
  options: { stillPending?: boolean } = {}
): boolean {
  if (record.detail || record.errorCode) return true
  if (
    record.uploadedPaths?.length ||
    record.downloadedPaths?.length ||
    record.mergedPaths?.length ||
    record.skippedPaths?.length ||
    record.pendingPaths?.length
  )
    return true
  if (record.uploaded + record.downloaded + record.merged + record.skipped + record.failed > 0)
    return true
  if (record.pending > 0 && options.stillPending !== false) return true
  return historyNextStep(record, () => '') !== null
}

/** 记录里仍存在的挂起对象：只有这些才允许在历史里直接处理。 */
export function liveHistoryPendingPaths(
  record: MobileSyncHistoryRecord,
  livePending: ReadonlySet<string>
): string[] {
  return (record.pendingPaths ?? []).filter((path) => livePending.has(normalizeHistoryPath(path)))
}

export function isHistoryRecordStillPending(
  record: MobileSyncHistoryRecord,
  livePending: ReadonlySet<string>
): boolean {
  if (record.pending <= 0) return false
  const paths = record.pendingPaths ?? []
  if (!paths.length) return true
  return paths.some((path) => livePending.has(normalizeHistoryPath(path)))
}

export function formatHistoryClock(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
