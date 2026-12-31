import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, Check, X } from 'lucide-react'
import { buildKeepBothContent, diffJournalParagraphs, type S3PendingItem } from '@baishou/shared'
import styles from './SyncConflictDrawer.module.css'
import { refreshSyncConflicts } from '../../lib/sync-conflict-store'

export interface SyncConflictDrawerProps {
  open: boolean
  onClose: () => void
  /** 冲突裁决完成后的回调（用于刷新待处理数量并触发一轮同步）。 */
  onResolved?: (filePath: string) => void
  /** 打开时预选中的冲突条目（相对路径）。 */
  initialPath?: string
}

interface ConflictContent {
  local: string
  remote: string
  localHash: string
  remoteHash: string
  remoteTag?: string
  /** 云端正文来自本地可校验副本（此刻读不到云端） */
  remoteFromCopy?: boolean
  /** 副本保存时间（毫秒） */
  remoteCopyAt?: number
}

/** 裁决期间轮询当前冲突清单的间隔：用于发现「云端又有新版本」。 */
const REMOTE_WATCH_INTERVAL_MS = 15000

/** 云端版本已变化的提示（保存被拒或轮询发现时共用）。 */
function isRemoteChangedMessage(message: string): boolean {
  return message.includes('云端版本已更新')
}

/** 待处理冲突的展示标题：优先用日期，其次用文件名。 */
function conflictTitle(item: S3PendingItem): string {
  const name = item.path.split('/').pop() ?? item.path
  return item.date ? `${item.date} · ${name}` : name
}

export const SyncConflictDrawer: React.FC<SyncConflictDrawerProps> = ({
  open,
  onClose,
  onResolved,
  initialPath
}) => {
  const { t } = useTranslation()
  const [items, setItems] = useState<S3PendingItem[]>([])
  const [activePath, setActivePath] = useState<string>('')
  const [content, setContent] = useState<ConflictContent | null>(null)
  const [draft, setDraft] = useState<string>('')
  const [notice, setNotice] = useState<string>('')
  /** 界面上展示的云端版本已经不是最新：提示重新比较，但不重置用户输入。 */
  const [remoteStale, setRemoteStale] = useState(false)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  // 快速切换冲突项时，旧请求的返回必须丢弃，否则会把上一个对象的版本写进来。
  const loadSeqRef = useRef(0)

  const loadItems = useCallback(async (): Promise<void> => {
    const list = (await window.api.incrementalSync.s3Conflicts()) ?? []
    setItems(list)
    await refreshSyncConflicts()
    if (list.length === 0) {
      setActivePath('')
      setContent(null)
      return
    }
    const preferred =
      initialPath && list.some((item) => item.path === initialPath) ? initialPath : ''
    if (!list.some((item) => item.path === activePath)) {
      setActivePath(preferred || list[0].path)
    } else if (preferred) {
      setActivePath(preferred)
    }
  }, [activePath, initialPath])

  useEffect(() => {
    if (!open) return undefined
    setError('')
    void loadItems()
    return undefined
  }, [open, loadItems])

  /** 切换到下一条待裁决冲突，支持「逐条处理」。 */
  const goNext = useCallback((): void => {
    if (items.length === 0) return
    const index = items.findIndex((item) => item.path === activePath)
    const next = items[(index + 1 + items.length) % items.length]
    if (next) setActivePath(next.path)
  }, [items, activePath])

  /**
   * 读取两版内容。
   *
   * preserveDraft 用于「云端有新版本，重新比较」：重新比较只刷新差异与云端版本，
   * 用户已经写了一半的内容必须原样保留。
   */
  const loadContent = useCallback(
    async (filePath: string, options?: { preserveDraft?: boolean }): Promise<void> => {
      if (!filePath) return
      const seq = ++loadSeqRef.current
      setLoading(true)
      setError('')
      try {
        const result = await window.api.incrementalSync.s3ConflictContent(filePath)
        if (seq !== loadSeqRef.current) return
        setContent(result)
        if (!options?.preserveDraft) setDraft(result.local)
        setNotice('')
        setRemoteStale(false)
      } catch (e) {
        if (seq !== loadSeqRef.current) return
        setError(String((e as Error)?.message ?? e))
        setContent(null)
      } finally {
        if (seq === loadSeqRef.current) setLoading(false)
      }
    },
    []
  )

  const activeCategory = items.find((item) => item.path === activePath)?.category
  const batchHold = activeCategory === 'divergence' || activeCategory === 'batch'
  useEffect(() => {
    if (!open || !activePath) return
    if (batchHold) {
      loadSeqRef.current++
      setContent(null)
      setLoading(false)
      setError('')
      return
    }
    void loadContent(activePath)
  }, [open, activePath, loadContent, batchHold])

  /**
   * 裁决期间云端可能再次更新：定时重读清单，发现当前条目的远端版本变了就只提示。
   *
   * 只提示、不自动替换：用户正在编辑的内容与正在比较的版本都不能被后台悄悄换掉。
   */
  useEffect(() => {
    if (!open || !activePath) return undefined
    const timer = window.setInterval(() => {
      void (async () => {
        try {
          const list = (await window.api.incrementalSync.s3Conflicts()) ?? []
          setItems(list)
          const active = list.find((item) => item.path === activePath)
          const knownHash = content?.remoteHash
          if (!active?.remote?.hash || !knownHash) return
          if (content?.remoteFromCopy) return
          if (active.remote.hash !== knownHash) setRemoteStale(true)
        } catch {
          // 读取失败不改变当前状态：不能把读不到当成「云端没变」
        }
      })()
    }, REMOTE_WATCH_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [open, activePath, content?.remoteHash, content?.remoteFromCopy])

  const rows = useMemo(() => {
    if (!content) return []
    return diffJournalParagraphs(content.local, content.remote)
  }, [content])

  const useLocal = useCallback(() => {
    if (content) setDraft(content.local)
  }, [content])
  const useRemote = useCallback(() => {
    if (content) setDraft(content.remote)
  }, [content])
  const useBoth = useCallback(() => {
    if (!content) return
    const result = buildKeepBothContent(activePath, content.local, content.remote, {
      local: t('data_sync.s3_conflict_local', '本地版本'),
      remote: t('data_sync.s3_conflict_remote', '云端版本')
    })
    setDraft(result.text)
    setNotice(result.notice ?? '')
  }, [activePath, content, t])

  const save = useCallback(async (): Promise<void> => {
    if (!activePath) return
    setSaving(true)
    setError('')
    try {
      // 绑定到界面上展示的那一版：保存前主进程会核对远端版本、远端内容哈希与本地哈希。
      await window.api.incrementalSync.s3ConflictResolve(activePath, draft, {
        remoteTag: content?.remoteTag,
        remoteHash: content?.remoteHash,
        localHash: content?.localHash
      })
      await loadItems()
      onResolved?.(activePath)
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      // 过期提交被拒绝：保留输入，提示重新比较。
      if (isRemoteChangedMessage(message)) setRemoteStale(true)
    } finally {
      setSaving(false)
    }
  }, [activePath, content, draft, loadItems, onResolved])

  if (!open) return null

  return (
    <div className={styles.backdrop} role="presentation" onClick={onClose}>
      <aside
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-label={t('data_sync.s3_conflict_drawer_title', '待处理冲突')}
        onClick={(e) => e.stopPropagation()}
      >
        <header className={styles.header}>
          <AlertTriangle size={16} aria-hidden />
          <h2 className={styles.title}>
            {t('data_sync.s3_conflict_drawer_title', '待处理冲突')}
            {items.length > 0 ? ` · ${items.length}` : ''}
          </h2>
          <button
            type="button"
            className={styles.close}
            onClick={onClose}
            aria-label={t('common.close', '关闭')}
          >
            <X size={14} aria-hidden />
          </button>
        </header>

        {items.length === 0 ? (
          <p className={styles.empty}>
            {t('data_sync.s3_conflict_empty', '当前没有需要人工处理的冲突')}
          </p>
        ) : (
          <>
            <ul className={styles.list}>
              {items.map((item) => (
                <li key={item.path}>
                  <button
                    type="button"
                    className={`${styles.item}${item.path === activePath ? ` ${styles.itemActive}` : ''}`}
                    onClick={() => setActivePath(item.path)}
                  >
                    <span className={styles.itemTitle}>{conflictTitle(item)}</span>
                    <span className={styles.itemReason}>{item.reason}</span>
                    <span className={styles.itemMeta}>
                      {t('data_sync.s3_conflict_first_detected', '首次发现')}:
                      {item.firstDetectedAt
                        ? new Date(item.firstDetectedAt).toLocaleString()
                        : t('data_sync.s3_conflict_unknown_time', '未知')}
                      {item.versions?.length
                        ? ` · ${t('data_sync.s3_conflict_version_count', '关联 {{n}} 个版本', {
                            n: item.versions.length
                          })}`
                        : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            <section className={styles.detail}>
              {batchHold ? (
                <p className={styles.hint}>
                  这项变更正在等待批量同步，可能只有一端有文件。请在「同步概况」中点击「同步」核对传输方向，无需逐篇选版本。
                </p>
              ) : loading ? (
                <p className={styles.hint}>{t('common.loading', '加载中…')}</p>
              ) : content ? (
                <>
                  {remoteStale ? (
                    <div className={styles.staleBanner} role="alert">
                      <span>
                        {t('data_sync.s3_conflict_remote_updated', '云端有新版本，重新比较')}
                      </span>
                      <button
                        type="button"
                        className={styles.action}
                        onClick={() => void loadContent(activePath, { preserveDraft: true })}
                      >
                        {t('data_sync.s3_conflict_recompare', '重新比较')}
                      </button>
                    </div>
                  ) : null}
                  {content.remoteFromCopy ? (
                    <p className={styles.hint}>
                      {t(
                        'data_sync.s3_conflict_remote_from_copy',
                        '当前读不到云端，显示的是 {{time}} 保存的可校验冲突副本，可能已过期。',
                        {
                          time: content.remoteCopyAt
                            ? new Date(content.remoteCopyAt).toLocaleString()
                            : t('data_sync.s3_conflict_unknown_time', '未知')
                        }
                      )}
                    </p>
                  ) : null}
                  <div className={styles.diffHeader}>
                    <span className={styles.diffColumnTitle}>
                      {t('data_sync.s3_conflict_local', '本地版本')}
                    </span>
                    <span className={styles.diffColumnTitle}>
                      {t('data_sync.s3_conflict_remote', '云端版本')}
                    </span>
                  </div>
                  <div className={styles.diffBody}>
                    {rows.map((row, index) => (
                      <div key={index} className={styles.diffRow}>
                        <div
                          className={`${styles.diffCell}${row.left ? ` ${styles.cellLocal}` : ''}${
                            row.type === 'changed' ? ` ${styles.cellChanged}` : ''
                          }`}
                        >
                          {row.left ?? ''}
                        </div>
                        <div
                          className={`${styles.diffCell}${row.right ? ` ${styles.cellRemote}` : ''}${
                            row.type === 'changed' ? ` ${styles.cellChanged}` : ''
                          }`}
                        >
                          {row.right ?? ''}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className={styles.actions}>
                    <button type="button" className={styles.action} onClick={useLocal}>
                      {t('data_sync.s3_conflict_use_local', '用本地')}
                    </button>
                    <button type="button" className={styles.action} onClick={useRemote}>
                      {t('data_sync.s3_conflict_use_remote', '用云端')}
                    </button>
                    <button type="button" className={styles.action} onClick={useBoth}>
                      {t('data_sync.s3_conflict_use_both', '保留两段')}
                    </button>
                  </div>

                  {notice ? <p className={styles.hint}>{notice}</p> : null}

                  <label className={styles.draftLabel}>
                    {t('data_sync.s3_conflict_draft', '最终内容（可编辑）')}
                    <textarea
                      className={styles.draft}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      spellCheck={false}
                    />
                  </label>

                  {error ? <p className={styles.error}>{error}</p> : null}

                  <div className={styles.footer}>
                    <button type="button" className={styles.later} onClick={onClose}>
                      {t('data_sync.s3_conflict_later', '稍后处理')}
                    </button>
                    <button type="button" className={styles.later} onClick={goNext}>
                      {t('data_sync.s3_conflict_next', '下一条')}
                    </button>
                    <button
                      type="button"
                      className={styles.save}
                      onClick={() => void save()}
                      disabled={saving}
                    >
                      <Check size={14} aria-hidden />
                      {t('data_sync.s3_conflict_save', '保存并同步')}
                    </button>
                  </div>
                </>
              ) : (
                <p className={styles.hint}>
                  {error || t('data_sync.s3_conflict_empty', '当前没有需要人工处理的冲突')}
                </p>
              )}
            </section>
          </>
        )}
      </aside>
    </div>
  )
}
