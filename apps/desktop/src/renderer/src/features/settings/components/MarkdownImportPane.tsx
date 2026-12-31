import React, { useState, useRef } from 'react'
import { Button, SettingsPageChrome } from '@baishou/ui'
import { FileArchive, FolderOpen } from 'lucide-react'
import type {
  ImportPreview,
  ImportResult,
  ImportStatus
} from '../../../../../markdown-import.types'
import { flushActiveDiaryEditorBeforeSync } from '../../../lib/active-diary-editor-sync-bridge'
import pane from './GeneralSettingsPane.module.css'
import layout from './DeepSeekImportPane.module.css'
import styles from './MarkdownImportPane.module.css'

const labels: Record<ImportStatus, string> = {
  ready: '可新增',
  empty: '空白',
  invalid: '无效日期或编码',
  duplicate: '来源重复',
  conflict: '同日冲突',
  existing: '已有相同内容',
  different: '已有日记',
  imported: '已新增'
}
const pageSize = 30

export function MarkdownImportPane() {
  const api = window.api.markdownImport
  const stopRequested = useRef(false)
  const [preview, setPreview] = useState<ImportPreview>()
  const [busy, setBusy] = useState<'scan' | 'run' | 'cancel'>()
  const [result, setResult] = useState<ImportResult>()
  const [error, setError] = useState('')
  const [count, setCount] = useState(0)
  const [page, setPage] = useState(0)
  const [filter, setFilter] = useState('all')
  const [confirmed, setConfirmed] = useState(false)
  const rows = preview?.rows ?? []
  const ready = rows.filter((r) => r.status === 'ready')
  const done = new Set(ready.slice(0, count).map((r) => r.date))
  const filtered = rows.filter((r) => filter === 'all' || filter === r.status)
  async function choose(kind: 'folder' | 'zip') {
    setBusy('scan')
    setError('')
    try {
      await api.recover()
      const scan = await api.choose(kind)
      if (!scan) return
      setPreview(scan)
      setCount(0)
      setResult(undefined)
      setPage(0)
      setFilter('all')
      setConfirmed(false)
    } catch (e) {
      setPreview(undefined)
      setError(String(e))
    } finally {
      setBusy(undefined)
    }
  }
  async function run() {
    if (!preview || busy || !confirmed) return
    stopRequested.current = false
    setBusy('run')
    setError('')
    const off = api.progress(() => setCount((v) => v + 1))
    try {
      if ((await flushActiveDiaryEditorBeforeSync()) === 'failed')
        throw new Error('编辑中的日记未能保存，已停止导入')
      if (stopRequested.current) return
      const response = await api.run(preview.token)
      setResult(response)
      setCount(response.added)
      setError(response.error ?? '')
    } catch (e) {
      setError(String(e))
      setPreview(undefined)
    } finally {
      off()
      setBusy(undefined)
    }
  }
  return (
    <div className={layout.pane + ' settings-pane settings-pane-full'}>
      <SettingsPageChrome title="导入 Markdown 日记" scrollClassName={layout.scroll}>
        <div className={pane.stack}>
          <section className={pane.cardSection}>
            <div className={layout.cardBody}>
              <h4 className={layout.heroTitle}>选择日记来源</h4>
              <p className={layout.heroDesc}>
                支持思源导出的 ZIP 或文件夹。按 YYYY-MM-DD.md
                识别日期，自动扫描子目录。只新增日记，跳过已有日期、空白和冲突。
              </p>
              <div className={styles.actions}>
                <Button disabled={!!busy} onClick={() => choose('zip')}>
                  <FileArchive size={16} />
                  选择 ZIP
                </Button>
                <Button disabled={!!busy} onClick={() => choose('folder')}>
                  <FolderOpen size={16} />
                  选择文件夹
                </Button>
                {busy === 'scan' && <span>正在扫描…</span>}
              </div>
              {error && (
                <p role="alert" className={layout.errorText}>
                  {error}。请核对后重新扫描。
                </p>
              )}
            </div>
          </section>
          {preview && (
            <section className={pane.cardSection}>
              <div className={layout.cardBody}>
                <h4 className={layout.heroTitle}>
                  {preview.source} → {preview.vault}
                </h4>
                <p className={layout.heroDesc}>
                  共 {rows.length} 篇，预计新增 {ready.length} 篇，跳过 {rows.length - ready.length}{' '}
                  篇。另忽略 {preview.ignored} 个非日记文件。
                  {ready.length > 0 && (
                    <>
                      {' '}
                      日期范围 {ready[0]?.date} 至 {ready.at(-1)?.date}。
                    </>
                  )}
                  清理独立占位符 {rows.filter((r) => r.cleaned).length}{' '}
                  篇。保留段落，白守会去除正文开头的空白。
                </p>
                {!result && !busy && ready.length > 0 && (
                  <>
                    <label className={styles.check}>
                      <input
                        type="checkbox"
                        checked={confirmed}
                        onChange={(e) => setConfirmed(e.target.checked)}
                      />
                      我已核对工作区和同步状态。导入前将备份本地日记，完成后按原有设置同步。
                    </label>
                    <div>
                      <Button disabled={!confirmed} onClick={run}>
                        确认新增 {ready.length} 篇
                      </Button>
                    </div>
                  </>
                )}
                {(busy === 'run' || busy === 'cancel') && (
                  <dialog
                    className={styles.dialog}
                    aria-label="正在导入日记"
                    ref={(element) => {
                      if (element && !element.open) element.showModal()
                    }}
                    onCancel={(e) => e.preventDefault()}
                    onKeyDown={(e) => e.stopPropagation()}
                  >
                    <div className={styles.actions} role="status">
                      <progress value={count} max={ready.length} />
                      {count === 0 ? '正在复核、备份和写入…' : '已核验'} {count} / {ready.length}
                      <Button
                        disabled={busy === 'cancel'}
                        onClick={() => {
                          stopRequested.current = true
                          setBusy('cancel')
                          void api.cancel()
                        }}
                      >
                        {busy === 'cancel' ? '正在停止…' : '停止导入'}
                      </Button>
                    </div>
                  </dialog>
                )}
                {result && (
                  <div className={styles.result} role="status">
                    <strong>
                      {result.error ? '导入中断' : result.stopped ? '已停止' : '本地导入完成'} ·
                      已核验 {result.added} 篇
                    </strong>
                    <div>已新增的日记会保留。云端进度请查看「同步概况」。</div>
                    <div>
                      报告路径（同目录的 before 文件夹存放备份）
                      <br />
                      {result.report}
                    </div>
                  </div>
                )}
                {rows.length > 0 && (
                  <>
                    <div className={styles.actions}>
                      <select
                        aria-label="按扫描结果筛选"
                        value={filter}
                        onChange={(e) => {
                          setFilter(e.target.value)
                          setPage(0)
                        }}
                      >
                        <option value="all">全部扫描结果</option>
                        {Object.entries(labels).map(([key, title]) => {
                          const total = rows.filter((r) => r.status === key).length
                          return total ? (
                            <option key={key} value={key}>
                              {title}（{total}）
                            </option>
                          ) : null
                        })}
                      </select>
                      {filtered.length > pageSize && (
                        <>
                          <Button disabled={!page} onClick={() => setPage(page - 1)}>
                            上一页
                          </Button>
                          {page + 1} / {Math.ceil(filtered.length / pageSize)}
                          <Button
                            disabled={(page + 1) * pageSize >= filtered.length}
                            onClick={() => setPage(page + 1)}
                          >
                            下一页
                          </Button>
                        </>
                      )}
                    </div>
                    {filtered.slice(page * pageSize, (page + 1) * pageSize).map((row, i) => (
                      <details className={styles.entry} key={row.path + i}>
                        <summary>
                          <strong>{row.date}</strong> ·{' '}
                          {row.status === 'ready' && done.has(row.date)
                            ? labels.imported
                            : labels[row.status]}{' '}
                          {row.cleaned ? ' · 清理占位符' : ''}{' '}
                          {row.misplaced ? ' · 目录年月不符' : ''}
                        </summary>
                        <div>{row.path}</div>
                        {row.content !== row.original && (
                          <>
                            <b>原文</b>
                            <pre>{row.original}</pre>
                            <b>预计正文</b>
                          </>
                        )}
                        <pre>{row.content}</pre>
                      </details>
                    ))}
                  </>
                )}
              </div>
            </section>
          )}
        </div>
      </SettingsPageChrome>
    </div>
  )
}
