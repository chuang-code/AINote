import React, { useState, useCallback, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { advanceMonotonicSyncPercent, type SyncProgressEvent } from '@baishou/shared'
import { formatSyncProgressSummary } from '../../utils/formatSyncProgress'
import { useToast } from '../Toast/useToast'
import styles from './IncrementalSyncPanel.module.css'

export interface SyncProgress {
  uploaded: number
  downloaded: number
  deletedRemote: number
  deletedLocal: number
  conflicts: number
  skipped: number
  duration: number
  sessionId: string
}

export interface IncrementalSyncAutoStatus {
  /** 自动同步阶段（idle/running/review/...） */
  phase?: string
  /** 需要人工处理的对象数量 */
  pendingCount?: number
  /** 最近一次检查时间 */
  lastCheck?: number
  /** 最近一次成功传输时间 */
  lastSuccess?: number
  /** 最近一次成功传输的上传/下载数量 */
  lastTransfer?: { uploaded: number; downloaded: number; merged?: number }
  /** 当前原因（失败或待处理的可读说明） */
  detail?: string
}

export interface IncrementalSyncHistoryItem {
  id: string
  time: number
  /** 触发原因 */
  trigger?: string
  /** 方向 */
  direction?: string
  uploaded: number
  downloaded: number
  pending: number
  outcome?: string
  detail?: string
}

export interface IncrementalSyncPanelProps {
  onSync: () => Promise<SyncProgress | null>
  isConfigured: boolean
  onSyncProgress?: (callback: (event: SyncProgressEvent) => void) => () => void
  /** When provided, the panel reflects global sync state instead of local state. */
  isSyncing?: boolean
  progress?: SyncProgressEvent | null
  progressPercent?: number | null
  /** 自动同步状态（右上角展示待处理数量、检查时间与原因） */
  autoStatus?: IncrementalSyncAutoStatus
  /** 同步历史记录（默认倒序） */
  historyItems?: IncrementalSyncHistoryItem[]
  /** 有待人工裁决的冲突时，点击「处理冲突」打开裁决面板 */
  onOpenConflicts?: () => void
  /** 待人工裁决的冲突数量 */
  conflictCount?: number
  /** 打开顶栏历史抽屉时同步通知外部（用于定位设置页的同步历史视图） */
  onOpenHistory?: () => void
}

export const IncrementalSyncPanel: React.FC<IncrementalSyncPanelProps> = ({
  onSync,
  isConfigured,
  onSyncProgress,
  isSyncing: externalIsSyncing,
  progress: externalProgress,
  progressPercent: externalProgressPercent,
  autoStatus,
  historyItems = [],
  onOpenConflicts,
  conflictCount = 0,
  onOpenHistory
}) => {
  const { t } = useTranslation()
  const toast = useToast()
  const isControlled = externalIsSyncing !== undefined
  const [localIsSyncing, setLocalIsSyncing] = useState(false)
  const [localProgress, setLocalProgress] = useState<SyncProgressEvent | null>(null)
  const [localProgressPercent, setLocalProgressPercent] = useState<number | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  /**
   * 详情浮层由状态控制，不再靠纯 CSS :hover。
   *
   * 按钮与浮层之间有一段空隙：鼠标穿过空隙时没有任何元素被悬停，
   * 纯 :hover 会立刻把浮层收起来，用户永远移不进去。
   */
  const [popoverOpen, setPopoverOpen] = useState(false)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const openPopover = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = undefined
    setPopoverOpen(true)
  }, [])

  const scheduleClosePopover = useCallback(() => {
    if (closeTimer.current) clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => setPopoverOpen(false), 180)
  }, [])

  useEffect(() => () => closeTimer.current && clearTimeout(closeTimer.current), [])

  useEffect(() => {
    if (!popoverOpen) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPopoverOpen(false)
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target && wrapRef.current?.contains(target)) return
      setPopoverOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('mousedown', onPointerDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('mousedown', onPointerDown)
    }
  }, [popoverOpen])

  const wrapRef = useRef<HTMLDivElement>(null)
  const pendingCount = autoStatus?.pendingCount ?? 0
  const autoRunning = autoStatus?.phase === 'running'
  const autoFailed = autoStatus?.phase === 'failed' || autoStatus?.phase === 'auth'
  const autoReview = autoStatus?.phase === 'review'

  const isSyncing = isControlled ? externalIsSyncing : localIsSyncing
  const progress = isControlled ? (externalProgress ?? null) : localProgress
  const effectiveProgressPercent =
    externalProgressPercent !== undefined ? externalProgressPercent : localProgressPercent

  useEffect(() => {
    if (isControlled || !onSyncProgress) return undefined
    const unsub = onSyncProgress((event) => {
      setLocalProgress(event)
      setLocalProgressPercent((prev) => advanceMonotonicSyncPercent(prev, event))
    })
    return unsub
  }, [isControlled, onSyncProgress])

  useEffect(() => {
    if (!isControlled || externalProgressPercent !== undefined) return
    if (!isSyncing || !progress) {
      setLocalProgressPercent(null)
      return
    }
    setLocalProgressPercent((prev) => advanceMonotonicSyncPercent(prev, progress))
  }, [externalProgressPercent, isControlled, isSyncing, progress])

  const friendlySyncError = useCallback(
    (msg: string): string => {
      if (!msg) return t('data_sync.sync_failed', '同步失败')
      let cleanMsg = msg.replace(/^Error:\s*/i, '')
      cleanMsg = cleanMsg.replace(/^Error invoking remote method '.*?':\s*/i, '')

      if (cleanMsg.includes('SyncInProgressError') || cleanMsg.includes('already in progress')) {
        return t('data_sync.error_in_progress', '同步操作正在进行中，请勿重复操作')
      }
      if (cleanMsg.includes('not initialized') || cleanMsg.includes('Please update config first')) {
        return t(
          'data_sync.error_not_initialized',
          '同步服务尚未初始化，请先配置并保存您的连接信息'
        )
      }
      if (cleanMsg.includes('S3NotConfiguredError')) {
        return t('data_sync.error_not_configured', '同步服务尚未启用或配置不完整')
      }
      if (cleanMsg.includes('InvalidAccessKeyId')) {
        return t(
          'data_sync.error_invalid_access_key',
          'Access Key 无效或已过期，请在设置中更新您的密钥'
        )
      }
      if (
        cleanMsg.includes('SignatureDoesNotMatch') ||
        (cleanMsg.includes('signature') && cleanMsg.includes('does not match'))
      ) {
        return t('data_sync.error_invalid_secret', 'Secret Key 无效，请在设置中更新您的密钥')
      }
      if (cleanMsg.includes('AccessDenied')) {
        return t('data_sync.error_access_denied', '访问被拒绝，请检查 Bucket 权限或密钥配置')
      }
      if (cleanMsg.includes('NoSuchBucket')) {
        return t('data_sync.error_no_bucket', 'Bucket 不存在，请检查 Bucket 名称配置')
      }
      if (cleanMsg.includes('ENOTFOUND') || cleanMsg.includes('getaddrinfo')) {
        return t('data_sync.error_dns', '无法解析域名，请检查 Endpoint 地址和网络连接')
      }
      if (cleanMsg.includes('ECONNREFUSED')) {
        return t('data_sync.error_conn_refused', '连接被拒绝，请检查 Endpoint 地址和服务是否在线')
      }
      const tpl = t('data_sync.sync_failed', '同步失败: $e')
      return tpl.includes('$e') ? tpl.replace('$e', cleanMsg) : `${tpl}: ${cleanMsg}`
    },
    [t]
  )

  const handleSync = useCallback(async () => {
    if (isSyncing || !isConfigured) return
    if (!isControlled) {
      setLocalIsSyncing(true)
      setLocalProgress(null)
      setLocalProgressPercent(null)
    }

    try {
      await onSync()
      if (!isControlled) {
        setLocalProgress(null)
        setLocalProgressPercent(null)
        toast.showSuccess(t('data_sync.sync_completed', '同步成功'))
      }
    } catch (e: any) {
      if (!isControlled) {
        toast.showError(friendlySyncError(e?.message || ''))
        setLocalProgress(null)
        setLocalProgressPercent(null)
      }
    } finally {
      if (!isControlled) {
        setLocalIsSyncing(false)
      }
    }
  }, [isControlled, isConfigured, isSyncing, onSync, friendlySyncError, t, toast])

  return (
    <>
      <div className={styles.container}>
        <div
          className={styles.statusWrap}
          ref={wrapRef}
          onMouseEnter={openPopover}
          onMouseLeave={scheduleClosePopover}
          onFocus={openPopover}
        >
          <button
            type="button"
            className={`${styles.syncButton}${isSyncing ? ` ${styles.syncing}` : ''}${
              !isConfigured ? ` ${styles.disabled}` : ''
            }${autoFailed || autoReview ? ` ${styles.warn}` : ''}`}
            onClick={handleSync}
            disabled={!isConfigured || isSyncing}
            title={
              isConfigured ? t('data_sync.sync_now', '同步') : t('common.not_configured', '未配置')
            }
            aria-label={
              isConfigured ? t('data_sync.sync_now', '同步') : t('common.not_configured', '未配置')
            }
          >
            <RefreshCw
              className={`${styles.syncIcon}${isSyncing || autoRunning ? ` ${styles.spinning}` : ''}`}
              size={14}
              strokeWidth={2}
              aria-hidden
            />
            <span className={styles.syncLabel}>{t('data_sync.sync_now', '同步')}</span>
          </button>

          {pendingCount > 0 &&
            (onOpenConflicts ? (
              <button
                type="button"
                className={styles.pendingBadge}
                onClick={onOpenConflicts}
                aria-label={t('data_sync.s3_conflict_open', '处理冲突')}
                title={t('data_sync.s3_conflict_open', '处理冲突')}
              >
                {pendingCount}
              </button>
            ) : (
              <span
                className={styles.pendingBadge}
                aria-label={t('data_sync.s3_pending_title', '待处理对象')}
              >
                {pendingCount}
              </span>
            ))}

          {/* 包裹层自带内边距：按钮与浮层之间的空隙属于悬停区域，移入时不会收起。 */}
          <div className={`${styles.detailPopoverWrap}${popoverOpen ? ` ${styles.open}` : ''}`}>
            <div className={styles.detailPopover} role="status">
            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>
                {t('data_sync.s3_status_pending_label', '待处理')}
              </span>
              <span className={styles.detailValue}>
                {pendingCount > 0
                  ? t('data_sync.s3_status_pending_items', { count: pendingCount })
                  : t('data_sync.s3_pending_empty', '没有待处理对象')}
              </span>
            </div>
            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>
                {t('data_sync.s3_history_last_check', '最近检查')}
              </span>
              <span className={styles.detailValue}>
                {autoStatus?.lastCheck
                  ? new Date(autoStatus.lastCheck).toLocaleString()
                  : t('data_sync.s3_status_no_record', '尚未同步')}
              </span>
            </div>
            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>
                {t('data_sync.s3_history_last_transfer', '最近成功传输')}
              </span>
              <span className={styles.detailValue}>
                {autoStatus?.lastSuccess
                  ? `${new Date(autoStatus.lastSuccess).toLocaleString()} · ${t(
                      'data_sync.s3_history_transfer_counts',
                      {
                        uploaded: autoStatus.lastTransfer?.uploaded ?? 0,
                        downloaded: autoStatus.lastTransfer?.downloaded ?? 0
                      }
                    )}`
                  : t('data_sync.s3_status_no_record', '尚未同步')}
              </span>
            </div>
            {(autoStatus?.lastTransfer?.merged ?? 0) > 0 && (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>
                  {t('data_sync.s3_merged_label', '已自动合并')}
                </span>
                <span className={styles.detailValue}>
                  {t('data_sync.s3_merged_items', { count: autoStatus?.lastTransfer?.merged ?? 0 })}
                </span>
              </div>
            )}
            <div className={styles.detailRow}>
              <span className={styles.detailLabel}>
                {t('data_sync.s3_history_reason', '当前原因')}
              </span>
              <span className={styles.detailValue}>
                {autoStatus?.detail ||
                  (pendingCount > 0
                    ? t('data_sync.s3_history_reason_pending', '部分对象待处理，其余已同步')
                    : t('data_sync.s3_history_reason_ok', '已对齐'))}
              </span>
            </div>
            {onOpenConflicts && conflictCount > 0 ? (
              <div className={styles.detailRow}>
                <span className={styles.detailLabel}>
                  {t('data_sync.s3_conflict_label', '待裁决冲突')}
                </span>
                <span className={styles.detailValue}>
                  <button type="button" className={styles.conflictBtn} onClick={onOpenConflicts}>
                    {t('data_sync.s3_conflict_open', '处理冲突')} · {conflictCount}
                  </button>
                </span>
              </div>
            ) : null}
            <button
              type="button"
              className={styles.historyBtn}
              onClick={() => {
                setPopoverOpen(false)
                // 外部提供了入口时只走一次导航，不再同时弹出旧的历史抽屉。
                if (onOpenHistory) onOpenHistory()
                else setHistoryOpen(true)
              }}
            >
              {t('data_sync.s3_history_title', '同步历史')}
            </button>
            </div>
          </div>
        </div>

        <AnimatePresence>
          {isSyncing && progress && (
            <motion.div
              className={styles.progressBarContainer}
              initial={{ opacity: 0, y: 8, scale: 0.95 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.95 }}
              transition={{ duration: 0.15 }}
            >
              {(() => {
                const summary = formatSyncProgressSummary(progress, t)
                const monotonicPct =
                  typeof effectiveProgressPercent === 'number' &&
                  Number.isFinite(effectiveProgressPercent)
                    ? Math.min(99, Math.max(1, Math.round(effectiveProgressPercent)))
                    : (advanceMonotonicSyncPercent(null, progress) ?? 12)
                return (
                  <>
                    <div className={styles.progressTrack}>
                      <div className={styles.progressFill} style={{ width: `${monotonicPct}%` }} />
                    </div>
                    <div className={styles.progressText}>
                      {summary.headline}
                      {summary.detail ? ` · ${summary.detail}` : ''}
                    </div>
                  </>
                )
              })()}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {historyOpen && (
        <>
          <div className={styles.overlay} onClick={() => setHistoryOpen(false)} />
          <aside
            className={styles.historyPanel}
            aria-label={t('data_sync.s3_history_title', '同步历史')}
          >
            <div className={styles.dialogHeader}>
              <h3>{t('data_sync.s3_history_title', '同步历史')}</h3>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setHistoryOpen(false)}
                aria-label={t('common.close', '关闭')}
              >
                ×
              </button>
            </div>
            {historyItems.length === 0 ? (
              <div className={styles.emptyHistory}>
                {t('data_sync.s3_history_empty', '还没有同步记录')}
              </div>
            ) : (
              <div className={styles.historyList}>
                {historyItems.map((item) => (
                  <div key={item.id} className={styles.historyItem}>
                    <div className={styles.historyItemHeader}>
                      <span className={styles.historyTime}>
                        {new Date(item.time).toLocaleString()}
                      </span>
                      <span className={styles.historyDuration}>
                        {item.trigger || item.direction || ''}
                      </span>
                    </div>
                    <div className={styles.historySummary}>
                      <span>
                        {t('data_sync.s3_history_uploaded', '上传 {{n}} 项', {
                          n: item.uploaded
                        })}
                      </span>
                      <span>
                        {t('data_sync.s3_history_downloaded', '下载 {{n}} 项', {
                          n: item.downloaded
                        })}
                      </span>
                      {item.pending > 0 && (
                        <span className={styles.warnText}>
                          {t('data_sync.s3_history_pending', '待处理 {{n}} 项', {
                            n: item.pending
                          })}
                        </span>
                      )}
                    </div>
                    {(item.detail || item.outcome) && (
                      <div className={styles.historyError}>{item.detail || item.outcome}</div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </aside>
        </>
      )}
    </>
  )
}
