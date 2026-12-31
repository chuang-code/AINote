import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import { describeS3State, type SyncSessionLog } from '@baishou/shared'
import { Button, SettingsPageChrome } from '@baishou/ui'
import { SyncHistoryPanel } from './components/sync/SyncHistoryPanel'
import { SyncPendingPanel } from './components/sync/SyncPendingPanel'
import { useS3State } from '../../hooks/useSelfHostedS3'
import { useOrchestratedSync } from '../../hooks/useOrchestratedSync'
import { useSyncConflictState } from '../../lib/sync-conflict-store'
import { requestOpenSyncConflict } from '../../lib/sync-conflict-bridge'
import {
  consumeSyncHistoryFocusPending,
  subscribeSyncHistoryFocus
} from '../../lib/sync-history-focus'
import { settingsPathForScope, settingsScopeFromPath } from './settings-route.util'
import styles from './IncrementalSyncPage.module.css'
import pane from './components/GeneralSettingsPane.module.css'

/** 同步概况：同步状态、待处理冲突与同步历史集中在一页。 */
export const SyncOverviewPage: React.FC = () => {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const location = useLocation()
  const s3State = useS3State()
  const { isSyncing, isPlanning, startSync } = useOrchestratedSync()
  const conflictState = useSyncConflictState()
  const [logs, setLogs] = useState<SyncSessionLog[]>([])
  const [historyError, setHistoryError] = useState('')
  const [historyLoading, setHistoryLoading] = useState(true)
  const historyRef = useRef<HTMLDivElement>(null)
  const requestSeq = useRef(0)

  const loadHistory = useCallback(async (): Promise<void> => {
    const seq = requestSeq.current + 1
    requestSeq.current = seq
    try {
      const next = (await window.api.incrementalSync.getSyncHistory(200)) as SyncSessionLog[]
      // 只读取本地历史；旧请求的结果不能覆盖更新的结果。
      if (seq !== requestSeq.current) return
      setLogs(Array.isArray(next) ? next : [])
      setHistoryError('')
    } catch (err) {
      if (seq !== requestSeq.current) return
      // 读取失败必须如实显示，不能让空列表冒充「没有记录」。
      setHistoryError(err instanceof Error ? err.message : String(err))
    } finally {
      if (seq === requestSeq.current) setHistoryLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadHistory()
    // 低频兜底：只在页面可见时重读本地历史。
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadHistory()
    }, 30000)
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') void loadHistory()
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [loadHistory])

  // 日志写入完成后主进程通知：短时间内的连续通知合并成一次读取。
  useEffect(() => {
    let timer: number | null = null
    const schedule = (): void => {
      if (timer !== null) return
      timer = window.setTimeout(() => {
        timer = null
        void loadHistory()
      }, 250)
    }
    const unsubscribe = window.api.incrementalSync.onHistoryUpdated(schedule)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      unsubscribe()
    }
  }, [loadHistory])

  // 顶栏「同步历史」入口：读取最新记录并定位到本页的历史区。
  useEffect(() => {
    const locate = () => {
      void loadHistory()
      window.requestAnimationFrame(() => {
        historyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
    const unsubscribe = subscribeSyncHistoryFocus(locate)
    if (consumeSyncHistoryFocusPending()) locate()
    return unsubscribe
  }, [loadHistory])

  const currentConflictPaths = useMemo(
    () => new Set(conflictState.items.map((item) => item.path)),
    [conflictState.items]
  )

  const handleOpenDiary = useCallback(
    (dateStr: string) => {
      sessionStorage.setItem('desktop_last_nav', '/diary')
      navigate(`/diary/${dateStr}`)
    },
    [navigate]
  )

  const pendingCount = conflictState.items.length

  return (
    <SettingsPageChrome title={t('data_sync.sync_overview', '同步概况')}>
      <div className={pane.stack}>
        <div className={pane.stackGroup}>
          <div className={pane.sectionLabelRow}>
            <h3 className={pane.sectionLabel}>{t('data_sync.s3_status_section', '同步状态')}</h3>
          </div>
          <section className={pane.cardSection}>
            <div className={styles.sectionBody}>
              <div role="status" className={styles.statusLine}>
                {describeS3State(s3State)}
              </div>
              <div className={styles.statusMeta}>
                <span>
                  {t('data_sync.s3_history_last_check', '最近检查')}：
                  {s3State.lastCheck
                    ? new Date(s3State.lastCheck).toLocaleString()
                    : t('data_sync.s3_status_no_record', '尚未同步')}
                </span>
                <span>
                  {t('data_sync.s3_history_last_transfer', '最近成功传输')}：
                  {s3State.lastSuccess
                    ? new Date(s3State.lastSuccess).toLocaleString()
                    : t('data_sync.s3_status_no_record', '尚未同步')}
                </span>
              </div>
              <div className={styles.statusActions}>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  isLoading={isSyncing || isPlanning}
                  onClick={() => void startSync()}
                >
                  {t('data_sync.sync_now', '同步')}
                </Button>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  onClick={() =>
                    navigate(
                      settingsPathForScope(
                        settingsScopeFromPath(location.pathname),
                        'incremental-sync'
                      )
                    )
                  }
                >
                  {t('data_sync.sync_overview_open_config', '前往同步配置')}
                </Button>
              </div>
            </div>
          </section>
        </div>

        <div className={pane.stackGroup}>
          <div className={pane.sectionLabelRow}>
            <h3 className={pane.sectionLabel}>
              {t('data_sync.s3_pending_section', '待处理冲突')}
              {pendingCount > 0 ? `（${pendingCount}）` : ''}
            </h3>
          </div>
          <section className={pane.cardSection}>
            <div className={styles.sectionBody}>
              <SyncPendingPanel
                onOpenDiary={handleOpenDiary}
                onReviewBatch={() => void startSync()}
              />
            </div>
          </section>
        </div>

        <div className={pane.stackGroup} ref={historyRef}>
          <div className={pane.sectionLabelRow}>
            <h3 className={pane.sectionLabel}>{t('data_sync.s3_history_title', '同步历史')}</h3>
          </div>
          <section className={pane.cardSection}>
            <div className={styles.sectionBody}>
              {historyError ? (
                <div className={styles.statusLine} role="alert">
                  {t('data_sync.s3_history_read_failed', '同步历史读取失败：{{error}}', {
                    error: historyError
                  })}
                  <Button size="small" variant="outlined" onClick={() => void loadHistory()}>
                    {t('common.retry', '重试')}
                  </Button>
                </div>
              ) : historyLoading ? (
                <div className={styles.statusLine} role="status">
                  {t('common.loading', '加载中…')}
                </div>
              ) : (
                <SyncHistoryPanel
                  logs={logs}
                  currentConflictPaths={currentConflictPaths}
                  conflictState={
                    conflictState.loading ? 'loading' : conflictState.error ? 'error' : 'ready'
                  }
                  onOpenDiary={handleOpenDiary}
                  onHandleConflict={(path) => requestOpenSyncConflict(path)}
                />
              )}
            </div>
          </section>
        </div>
      </div>
    </SettingsPageChrome>
  )
}
