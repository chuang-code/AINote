import React, { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ChevronRight } from 'lucide-react'
import { Checkbox, Select } from '@baishou/ui'
import {
  describeSyncPathForUser,
  s3Label,
  type S3Trigger,
  type SyncSessionLog
} from '@baishou/shared'
import { buildHistoryRows, describeLog, redactLogText } from './sync-history-rows.util'
import styles from './SyncHistoryPanel.module.css'

/** 当前冲突清单的读取状态：读取中与读取失败都不能显示成「已解决」。 */
export type SyncConflictReadState = 'loading' | 'error' | 'ready'

export interface SyncHistoryPanelProps {
  logs: SyncSessionLog[]
  /** 当前仍待人工裁决的冲突路径，用于标注「当时冲突，现已解决」。 */
  currentConflictPaths: Set<string>
  /** 当前冲突清单的读取状态。 */
  conflictState?: SyncConflictReadState
  /** 打开某一天的日记。 */
  onOpenDiary: (dateStr: string) => void
  /** 打开某一条冲突的处理抽屉。 */
  onHandleConflict: (path: string) => void
}

type StatusFilter = 'all' | 'success' | 'failed' | 'pending'

type DetailKind = 'upload' | 'download' | 'merge' | 'conflict' | 'skip'

interface DetailEntry {
  key: string
  kind: DetailKind
  action: string
  path: string
  category: string
  title: string
  date: string | null
  reason?: string
  /** 当前是否仍在等待裁决 */
  stillPending: boolean
}

function dateOfPath(path: string): string | null {
  const match = /(\d{4}-\d{2}-\d{2})\.md$/i.exec(path.replace(/\\/g, '/'))
  return match ? match[1] : null
}

function localDateKey(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function clockOf(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString()
}

export const SyncHistoryPanel: React.FC<SyncHistoryPanelProps> = ({
  logs,
  currentConflictPaths,
  conflictState = 'ready',
  onOpenDiary,
  onHandleConflict
}) => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [dateFilter, setDateFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [pendingOnly, setPendingOnly] = useState(false)

  const filtered = useMemo(() => {
    return logs.filter((log) => {
      if (dateFilter && localDateKey(log.completedAt) !== dateFilter) return false
      const pendingCount = log.pendingItems?.length ?? log.pending ?? 0
      if (statusFilter === 'success' && (!log.success || pendingCount > 0)) return false
      if (statusFilter === 'failed' && log.success) return false
      if (statusFilter === 'pending' && pendingCount === 0) return false
      if (pendingOnly && pendingCount === 0) return false
      return true
    })
  }, [logs, dateFilter, statusFilter, pendingOnly])

  const rows = useMemo(() => buildHistoryRows(filtered), [filtered])

  const toggle = (key: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const buildEntries = (
    log: SyncSessionLog
  ): {
    entries: DetailEntry[]
    hasDetail: boolean
    hasDetailFields: boolean
  } => {
    const entries: DetailEntry[] = []
    const push = (
      key: string,
      kind: DetailKind,
      action: string,
      path: string,
      reason?: string,
      stillPending = false
    ): void => {
      const display = describeSyncPathForUser(path)
      entries.push({
        key,
        kind,
        action,
        path,
        category: display.group,
        title: display.title,
        date: dateOfPath(path),
        reason: reason ? redactLogText(reason) : undefined,
        stillPending
      })
    }

    for (const op of log.operations ?? []) {
      if (op.type === 'upload') {
        push(
          `upload-${op.filePath}`,
          'upload',
          t('data_sync.s3_history_action_upload', '上传'),
          op.filePath
        )
      } else if (op.type === 'download') {
        push(
          `download-${op.filePath}`,
          'download',
          t('data_sync.s3_history_action_download', '下载'),
          op.filePath
        )
      } else if (op.type === 'merge') {
        push(
          `merge-${op.filePath}`,
          'merge',
          t('data_sync.s3_history_action_merge', '自动合并'),
          op.filePath
        )
      } else if (op.type === 'conflict-resolved') {
        // 老版本把待处理冲突也写在 operations 里，这里只做展示，不再重复计数。
        push(
          `conflict-${op.filePath}`,
          'conflict',
          t('data_sync.s3_history_action_conflict', '待裁决'),
          op.filePath,
          undefined,
          currentConflictPaths.has(op.filePath)
        )
      } else if (op.type === 'skip') {
        push(
          `skip-${op.filePath}`,
          'skip',
          t('data_sync.s3_history_action_skip', '跳过'),
          op.filePath
        )
      }
    }

    for (const item of log.pendingItems ?? []) {
      push(
        `pending-${item.path}`,
        'conflict',
        t('data_sync.s3_history_action_conflict', '待裁决'),
        item.path,
        item.reason,
        currentConflictPaths.has(item.path)
      )
    }

    for (const path of log.skippedPaths ?? []) {
      push(`skipped-${path}`, 'skip', t('data_sync.s3_history_action_skip', '跳过'), path)
    }

    const hasDetailFields =
      Array.isArray(log.operations) ||
      Array.isArray(log.pendingItems) ||
      Array.isArray(log.skippedPaths)

    return { entries, hasDetail: entries.length > 0, hasDetailFields }
  }

  if (filtered.length === 0) {
    return <p className={styles.empty}>{t('data_sync.s3_history_empty', '还没有同步记录')}</p>
  }

  return (
    <div className={styles.panel}>
      <div className={styles.filters}>
        <label className={styles.filterField}>
          <span>{t('data_sync.s3_history_filter_date', '日期')}</span>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className={styles.dateInput}
          />
        </label>
        <label className={styles.filterField}>
          <span>{t('data_sync.s3_history_filter_status', '状态')}</span>
          <Select
            size="small"
            value={statusFilter}
            options={[
              { value: 'all', label: t('data_sync.s3_history_status_all', '全部') },
              { value: 'success', label: t('data_sync.s3_history_status_success', '已完成') },
              { value: 'failed', label: t('data_sync.s3_history_status_failed', '失败') },
              { value: 'pending', label: t('data_sync.s3_history_status_pending', '待裁决') }
            ]}
            onChange={(e) => setStatusFilter(e.target.value as StatusFilter)}
          />
        </label>
        <label className={styles.checkboxField}>
          <Checkbox checked={pendingOnly} onChange={(e) => setPendingOnly(e.target.checked)} />
          <span>{t('data_sync.s3_history_pending_only', '仅看待处理')}</span>
        </label>
        {dateFilter || statusFilter !== 'all' || pendingOnly ? (
          <button
            type="button"
            className={styles.clearButton}
            onClick={() => {
              setDateFilter('')
              setStatusFilter('all')
              setPendingOnly(false)
            }}
          >
            {t('diary.clear_filter', '清除')}
          </button>
        ) : null}
      </div>

      <ul className={styles.list}>
        {rows.map((row) => {
          const newest = row.logs[0]!
          const oldest = row.logs[row.logs.length - 1]!
          const shape = describeLog(newest)
          const isGroup = row.logs.length > 1
          const range = isGroup
            ? `${clockOf(oldest.completedAt)}–${clockOf(newest.completedAt)}`
            : ''

          // 只有成功且真正无变化、无待处理、无异常的记录才显示不可展开的摘要。
          if (shape.plain) {
            return (
              <li key={row.key} className={styles.idleRow}>
                <span className={styles.time}>{new Date(newest.completedAt).toLocaleString()}</span>
                <span className={styles.counts}>
                  {isGroup
                    ? `${range} · ${t('data_sync.s3_history_group_checks', '检查 {{n}} 次', {
                        n: row.logs.length
                      })} · ${t('data_sync.s3_history_no_change_short', '无变化')}`
                    : t('data_sync.s3_history_no_change', '连续 {{n}} 次无变化', {
                        n: row.logs.length
                      })}
                </span>
                <span className={styles.outcome}>
                  {t('data_sync.s3_history_result_ok', '已完成')}
                </span>
              </li>
            )
          }

          const pendingLabels = (newest.pendingItems ?? [])
            .map((item) => describeSyncPathForUser(item.path).label)
            .join('、')
          const failed = !newest.success || Boolean(newest.error)
          const reason = redactLogText(newest.error ?? newest.detail ?? '')
          const nextStep = failed
            ? newest.outcome === 'network'
              ? t('data_sync.s3_history_next_network', '下一步：请检查网络后重试同步')
              : newest.outcome === 'auth'
                ? t('data_sync.s3_history_next_auth', '下一步：请检查同步凭据后重试同步')
                : t('data_sync.s3_history_next_retry', '下一步：请重试同步')
            : shape.pendingCount > 0
              ? t('data_sync.s3_history_next_pending', '下一步：请在「待处理冲突」中处理')
              : ''
          const outcomeLabel = failed
            ? newest.outcome === 'network'
              ? t('data_sync.s3_history_result_network', '网络异常')
              : t('data_sync.s3_history_result_review', '需人工确认')
            : shape.pendingCount > 0
              ? shape.transferred > 0
                ? t('data_sync.s3_history_result_partial', '部分完成')
                : t('data_sync.s3_history_result_pending', '待处理')
              : t('data_sync.s3_history_result_ok', '已完成')
          const { entries, hasDetail, hasDetailFields } = buildEntries(newest)
          const isOpen = expanded.has(row.key)

          return (
            <li key={row.key} className={styles.item}>
              <button
                type="button"
                className={styles.row}
                onClick={() => toggle(row.key)}
                aria-expanded={isOpen}
              >
                <span className={styles.time}>{new Date(newest.completedAt).toLocaleString()}</span>
                <span className={styles.trigger}>
                  {newest.trigger ? s3Label(newest.trigger as S3Trigger) : newest.direction}
                </span>
                <span className={styles.counts}>
                  {isGroup
                    ? [
                        range,
                        t('data_sync.s3_history_group_checks', '检查 {{n}} 次', {
                          n: row.logs.length
                        }),
                        pendingLabels
                          ? t('data_sync.s3_history_group_pending_still', '{{items}} 仍待处理', {
                              items: pendingLabels
                            })
                          : ''
                      ]
                        .filter(Boolean)
                        .join(' · ')
                    : `${t('data_sync.s3_history_uploaded', '上传 {{n}} 项', {
                        n: newest.summary?.uploaded ?? 0
                      })} · ${t('data_sync.s3_history_downloaded', '下载 {{n}} 项', {
                        n: newest.summary?.downloaded ?? 0
                      })}${
                        shape.pendingCount > 0
                          ? ` · ${t('data_sync.s3_history_pending', '待处理 {{n}} 项', {
                              n: shape.pendingCount
                            })}`
                          : ''
                      }`}
                </span>
                <span className={styles.outcome}>{outcomeLabel}</span>
                <ChevronRight
                  size={14}
                  className={`${styles.chevron}${isOpen ? ` ${styles.chevronOpen}` : ''}`}
                />
              </button>

              {reason || nextStep ? (
                <p className={styles.reasonNote}>
                  {reason ? <span>{reason}</span> : null}
                  {nextStep ? <span className={styles.nextStep}>{nextStep}</span> : null}
                </p>
              ) : null}

              {isOpen ? (
                <div className={styles.detail}>
                  {isGroup ? (
                    <p className={styles.groupNote}>
                      {t(
                        'data_sync.s3_history_group_note',
                        '合并了 {{n}} 次检查（{{from}}–{{to}}），以下为最新一次的记录',
                        { n: row.logs.length, from: clockOf(oldest.completedAt), to: clockOf(newest.completedAt) }
                      )}
                    </p>
                  ) : null}
                  {!hasDetail ? (
                    <p className={styles.legacyNote}>
                      {hasDetailFields
                        ? t('data_sync.s3_history_no_entries', '本轮没有可展示的对象明细')
                        : t('data_sync.s3_history_legacy_no_detail', '旧版本未记录明细')}
                    </p>
                  ) : (
                    <ul className={styles.detailList}>
                      {entries.map((entry) => (
                        <li key={entry.key} className={styles.detailItem}>
                          <span className={styles.detailAction}>{entry.action}</span>
                          <span className={styles.detailCategory}>{entry.category}</span>
                          <span className={styles.detailTitle} title={entry.path}>
                            {entry.title}
                          </span>
                          {entry.date ? (
                            <span className={styles.detailDate}>{entry.date}</span>
                          ) : null}
                          {entry.reason ? (
                            <span className={styles.detailReason}>{entry.reason}</span>
                          ) : null}
                          {entry.kind === 'conflict' ? (
                            <span className={styles.detailStatus}>
                              {conflictState === 'loading'
                                ? t('data_sync.s3_history_conflict_checking', '正在确认当前状态……')
                                : conflictState === 'error'
                                  ? t(
                                      'data_sync.s3_history_conflict_unknown',
                                      '无法确认当前状态，请重新读取'
                                    )
                                  : entry.stillPending
                                    ? t('data_sync.s3_history_conflict_open', '仍待裁决')
                                    : t(
                                        'data_sync.s3_history_conflict_resolved',
                                        '当时冲突，现已解决'
                                      )}
                            </span>
                          ) : null}
                          {entry.kind === 'conflict' &&
                          (entry.stillPending || conflictState === 'error') ? (
                            <button
                              type="button"
                              className={styles.detailActionButton}
                              onClick={() => onHandleConflict(entry.path)}
                            >
                              {t('data_sync.s3_history_handle_conflict', '处理冲突')}
                            </button>
                          ) : null}
                          {entry.date ? (
                            <button
                              type="button"
                              className={styles.detailActionButton}
                              onClick={() => onOpenDiary(entry.date!)}
                            >
                              {t('data_sync.s3_history_open_diary', '打开日记')}
                            </button>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  )}
                  {newest.error ? (
                    <p className={styles.errorNote}>
                      <AlertTriangle size={12} aria-hidden /> {redactLogText(newest.error)}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
