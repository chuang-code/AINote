import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@baishou/ui'
import {
  describeSyncPathForUser,
  type S3PendingCategory,
  type S3PendingItem
} from '@baishou/shared'
import {
  conflictDateFromPath,
  refreshSyncConflicts,
  useSyncConflictState
} from '../../../../lib/sync-conflict-store'
import { requestOpenSyncConflict } from '../../../../lib/sync-conflict-bridge'
import styles from './SyncForms.module.css'

const categoryKeys: Record<S3PendingCategory, string> = {
  conflict: 'data_sync.s3_pending_category_conflict',
  delete: 'data_sync.s3_pending_category_delete',
  scope: 'data_sync.s3_pending_category_scope',
  size: 'data_sync.s3_pending_category_size',
  divergence: 'data_sync.s3_pending_category_divergence',
  integrity: 'data_sync.s3_pending_category_integrity',
  batch: 'data_sync.s3_pending_category_batch'
}

/** 首次发现时间升序；老记录没有首次时间时排在后面，同序按路径稳定排序。 */
function byFirstDetected(a: S3PendingItem, b: S3PendingItem): number {
  const at = a.firstDetectedAt
  const bt = b.firstDetectedAt
  if (at === undefined && bt === undefined) return a.path.localeCompare(b.path)
  if (at === undefined) return 1
  if (bt === undefined) return -1
  return at === bt ? a.path.localeCompare(b.path) : at - bt
}

export interface SyncPendingPanelProps {
  /** 打开某一天的日记。 */
  onReviewBatch?: () => void
  onOpenDiary?: (dateStr: string) => void
}

/**
 * 待处理对象常驻列表。
 *
 * 状态与入口共用同一份数据：加载中、读取失败、已挂起必须分清，
 * 读取失败不能显示成「没有冲突」。
 */
export function SyncPendingPanel({
  onOpenDiary,
  onReviewBatch
}: SyncPendingPanelProps): React.JSX.Element {
  const { t } = useTranslation()
  const state = useSyncConflictState()
  const [realigning, setRealigning] = useState(false)
  const [realignNote, setRealignNote] = useState('')

  const items = useMemo(() => [...state.items].sort(byFirstDetected), [state.items])

  const realign = useCallback(async (): Promise<void> => {
    setRealigning(true)
    setRealignNote('')
    try {
      await window.api.incrementalSync.orchestratedSync()
      await refreshSyncConflicts()
      setRealignNote(t('data_sync.s3_pending_resolve_done', '已重新对齐，请检查待处理列表'))
    } catch {
      setRealignNote(t('data_sync.s3_pending_resolve_failed', '重新对齐未完成，请稍后再试'))
    } finally {
      setRealigning(false)
    }
  }, [t])

  if (state.loading && items.length === 0) {
    return (
      <div className={styles.pendingBox} role="status">
        <div className={styles.pendingTitle}>
          {t('data_sync.s3_pending_loading', '正在读取待处理对象……')}
        </div>
      </div>
    )
  }

  if (state.error) {
    return (
      <div className={styles.pendingBox} role="alert">
        <div className={styles.pendingTitle}>
          {t('data_sync.s3_pending_read_failed', '待处理对象读取失败')}
        </div>
        <div className={styles.pendingNote}>
          {t('data_sync.s3_pending_read_failed_hint', '读取失败不代表冲突已解决，请重试后再判断。')}
        </div>
        <div className={styles.pendingReason}>{state.error}</div>
        <Button size="small" variant="outlined" onClick={() => void refreshSyncConflicts()}>
          {t('common.retry', '重试')}
        </Button>
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className={styles.pendingBox} role="status">
        <div className={styles.pendingTitle}>
          {t('data_sync.s3_pending_empty', '没有待处理对象')}
        </div>
      </div>
    )
  }

  return (
    <div className={styles.pendingBox}>
      <div className={styles.pendingTitle}>
        {t('data_sync.s3_pending_title_count', '待处理对象（{{count}}）', { count: items.length })}
      </div>
      <div className={styles.pendingNote}>
        {t(
          'data_sync.s3_pending_protect_note',
          '这些对象本轮既没有上传也没有下载，本机内容未被覆盖；其余日记与聊天照常同步。'
        )}
      </div>
      <ul className={styles.pendingList}>
        {items.map((item) => {
          const display = describeSyncPathForUser(item.path)
          const batch = item.category === 'divergence' || item.category === 'batch'
          const date = conflictDateFromPath(item.path, item)
          return (
            <li key={item.eventId ?? item.path} className={styles.pendingItem}>
              <div className={styles.pendingMain}>
                <span className={styles.pendingLabel}>{display.label}</span>
                <span className={styles.pendingMeta}>
                  {item.category ? t(categoryKeys[item.category], item.category) : ''}
                  {item.date ? ` · ${item.date}` : ''}
                </span>
                <span className={styles.pendingVersions}>
                  {t('data_sync.s3_conflict_first_detected', '首次发现')}：
                  {item.firstDetectedAt
                    ? new Date(item.firstDetectedAt).toLocaleString()
                    : t('data_sync.s3_conflict_unknown_time', '未知')}
                </span>
                {item.lastVersionChangeAt ? (
                  <span className={styles.pendingVersions}>
                    {t('data_sync.s3_conflict_last_change', '最近版本变化')}：
                    {new Date(item.lastVersionChangeAt).toLocaleString()}
                  </span>
                ) : null}
                {item.versions?.length ? (
                  <span className={styles.pendingVersions}>
                    {t('data_sync.s3_conflict_version_count', '关联 {{n}} 个版本', {
                      n: item.versions.length
                    })}
                  </span>
                ) : null}
              </div>
              <span className={styles.pendingReason}>{item.reason}</span>
              <div className={styles.pendingActions}>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() =>
                    batch && onReviewBatch ? onReviewBatch() : requestOpenSyncConflict(item.path)
                  }
                >
                  {batch
                    ? '重新检查同步计划'
                    : t('data_sync.s3_summary_view_both', '查看两版并处理')}
                </Button>
                {date && onOpenDiary ? (
                  <Button size="small" variant="outlined" onClick={() => onOpenDiary(date)}>
                    {t('data_sync.s3_history_open_diary', '打开日记')}
                  </Button>
                ) : null}
              </div>
            </li>
          )
        })}
      </ul>
      <div className={styles.pendingActions}>
        <Button
          size="small"
          variant="outlined"
          onClick={() => {
            const next = items.find(
              (item) => item.category !== 'divergence' && item.category !== 'batch'
            )
            if (next) requestOpenSyncConflict(next.path)
            else onReviewBatch?.()
          }}
        >
          {t('data_sync.s3_conflict_next', '处理下一条')}
        </Button>
        <Button
          size="small"
          variant="outlined"
          isLoading={realigning}
          onClick={() => void realign()}
        >
          {realigning
            ? t('data_sync.s3_pending_resolving', '正在重新对齐……')
            : t('data_sync.s3_pending_resolve_now', '重新对齐（处理待处理对象）')}
        </Button>
        <Button size="small" variant="outlined" onClick={() => void refreshSyncConflicts()}>
          {t('common.refresh', '刷新')}
        </Button>
      </div>
      {realignNote ? <div className={styles.pendingNote}>{realignNote}</div> : null}
    </div>
  )
}
