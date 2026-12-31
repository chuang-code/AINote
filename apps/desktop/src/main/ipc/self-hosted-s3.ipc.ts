/* eslint-disable max-lines -- 自建 S3 同步的主进程编排（计时、冲突、偏好）集中在本文件，拆分会把状态拆散 */
import { handleWorkspaceWrite, verifyInterruptedImport } from '../services/markdown-import-guard'
import { ipcMain, BrowserWindow, type WebContents, type IpcMainInvokeEvent } from 'electron'
import { basename, relative } from 'node:path'
import * as fs from 'fs'
import * as path from 'path'
import * as chokidar from 'chokidar'
import { ThreeWaySyncService } from '@baishou/core-desktop'
import {
  selfHostedScope,
  shouldIncludeIncrementalSyncFileWithExternalConfig,
  isSessionJsonSyncPath,
  md5HexCrossPlatform,
  s3Defaults,
  describeFailure,
  logger,
  type S3PendingItem,
  type S3Preferences,
  type S3Report
} from '@baishou/shared'
import i18n from 'i18next'
import { pathService, vaultService } from './vault.ipc'
import {
  getSyncService,
  peekSyncService,
  ensureSyncServicesInitialized
} from './incremental-sync-service.factory'
import { diaryWatcher } from '../services/diary-watcher.service'
import { summaryWatcher } from '../services/summary-watcher.service'

let locked = false
let owner: WebContents | undefined
let watcher: chokidar.FSWatcher | undefined
let generation = 0
let onExit = false
/** 监听根目录：与同步相对路径同根，便于按版本识别同步自身的写入。 */
let watchRoot = ''
/** 同步执行中的标记：同一时刻只允许一轮自动同步。 */
let autoRunning = false
/**
 * 自动同步写入本地的版本：按内容哈希识别同步自身的回写。
 *
 * 旧实现按路径忽略 10 秒，会把用户紧接着的修改一起吞掉；
 * 这里改成比对内容哈希：内容仍是同步写进去的那一版才视为回写。
 */
const selfWrites = new Map<string, { hash: string; at: number }>()
/** 本地有尚未上传的改动。远端版本检查只看远端，漏掉本地改动会导致「保存了但没上传」。 */
let localDirty = false
/** Group verified import paths under one edit deadline, including missed watcher events. */
export function markImportedJournalsDirty(files: string[]) {
  if (!files.length) return
  localDirty = true
  const service = peekSyncService()
  service?.clearPlanManifestCache()
  service?.clearPreparedManifestCache()
  if (!watchRoot || !autoPrefs.enabled || !autoPrefs.edit) return
  const now = Date.now()
  for (const file of files) {
    const rel = relative(watchRoot, file).replace(/\\/g, '/')
    if (rel.startsWith('../') || path.isAbsolute(rel)) continue
    pendingSaves.set(rel, { savedAt: now, dueAt: now + delayForPath(rel) })
  }
  scheduleDue()
}

/**
 * 主进程掌握的同步偏好。
 *
 * 界面只负责配置、显示与请求，计时与执行统一在主进程完成：
 * 这里读取用户的开关与等待时间，不再使用固定的 1.2 秒 / 5 秒触发。
 */
let autoPrefs: S3Preferences = { ...s3Defaults }
/** 尚未到「保存后等待」时限的对象：相对路径 → 保存时刻与到期时刻。 */
const pendingSaves = new Map<string, { savedAt: number; dueAt: number }>()
/** 到期队列定时器：同一时刻只有一个，按最早到期时间重排。 */
let dueTimer: ReturnType<typeof setTimeout> | undefined
/** 常规定时检查（用户设置「常规定时检查间隔」）。 */
let pollTimer: ReturnType<typeof setInterval> | undefined
let pollIntervalMs = 0
/** 伙伴聊天快速通道：活跃时每隔几秒检查一次新消息。 */
let chatTimer: ReturnType<typeof setInterval> | undefined
/** 失败重试的退避计数。 */
let dueRetries = 0

/** 伙伴聊天快速同步：本地保存后多久开始上传（保留现有快速体验）。 */
const CHAT_FAST_DELAY_MS = 700
/** 伙伴聊天快速通道的远端检查间隔。 */
const CHAT_FAST_CHECK_MS = 3000
/** 自写回识别的有效期：超过这个时间不再认为是同步自身的写入。 */
const SELF_WRITE_TTL_MS = 10 * 60 * 1000
/** 撞车（另一轮正在跑）后的重试间隔：忙碌不是失败，不该占用失败退避。 */
const BUSY_RETRY_MS = 1000
/** 连续撞车上限：超过后按 5 秒重排，避免目标长期不可用时空转刷日志。 */
const BUSY_SKIP_LIMIT = 5
let busySkips = 0

/** 聊天会话文件走快速通道，其余对象按普通文件的等待时间。 */
function isChatSyncPath(rel: string): boolean {
  return isSessionJsonSyncPath(rel)
}

/** 某个对象「保存后等待」的时长（毫秒）。 */
function delayForPath(rel: string): number {
  if (autoPrefs.chatFast && isChatSyncPath(rel)) return CHAT_FAST_DELAY_MS
  return Math.max(0, Math.round(autoPrefs.delaySeconds)) * 1000
}

/**
 * 记录一次真实本地保存。
 *
 * 普通文件从最后一次真实保存起计时，连续保存会把该文件的到期时间往后推；
 * 聊天文件在快速通道开启时按快速时长计时。
 */
function markLocalSave(rel: string): void {
  // 「保存后同步」关闭时不排队：本机保存不触发上传，也不会有别的定时器绕过它。
  if (!autoPrefs.enabled || !autoPrefs.edit) return
  const now = Date.now()
  pendingSaves.set(rel, { savedAt: now, dueAt: now + delayForPath(rel) })
  scheduleDue()
}

/** 仍在等待中的对象：本轮不得提前上传，也不得用远端内容覆盖本地草稿。 */
function waitingPaths(now = Date.now()): Set<string> {
  const waiting = new Set<string>()
  for (const [rel, item] of pendingSaves) if (item.dueAt > now) waiting.add(rel)
  return waiting
}

/** 到期队列：只保留一个定时器，按最早到期时间重排。 */
function scheduleDue(): void {
  if (dueTimer) clearTimeout(dueTimer)
  dueTimer = undefined
  if (!autoPrefs.enabled || pendingSaves.size === 0) return
  const now = Date.now()
  let earliest = Number.POSITIVE_INFINITY
  for (const item of pendingSaves.values()) earliest = Math.min(earliest, item.dueAt)
  const wait = Math.max(0, earliest - now)
  dueTimer = setTimeout(() => {
    dueTimer = undefined
    void flushDue()
  }, wait)
}

/** 到期执行：把已经等够的对象一起上传，等待中的对象按对象推迟。 */
async function flushDue(): Promise<void> {
  if (!autoPrefs.enabled) {
    pendingSaves.clear()
    return
  }
  const now = Date.now()
  const due = [...pendingSaves.entries()].filter(([, item]) => item.dueAt <= now)
  if (!due.length) {
    scheduleDue()
    return
  }
  const run = await runAutoFromMain('edit', waitingPaths(now))
  if (run.kind === 'ok') {
    dueRetries = 0
    busySkips = 0
    // 本轮是完整扫描：到期对象要么已上传，要么已作为待处理冲突挂起。
    for (const [rel] of due) pendingSaves.delete(rel)
  } else if (run.kind === 'busy') {
    // 另一轮正在跑（或此刻没有可用服务/作用域）：稍后重试即可。
    // 之前把这种「没跑起来」也当成失败退避，一次撞车就能把上传推迟到几十秒后。
    busySkips = Math.min(busySkips + 1, BUSY_SKIP_LIMIT + 1)
    const delay = busySkips > BUSY_SKIP_LIMIT ? 5000 : BUSY_RETRY_MS
    logger.info(
      `[S3Auto] edit round deferred busy=${run.reason} retryInMs=${delay} nextTrigger=edit-due`
    )
    for (const [rel] of due)
      pendingSaves.set(rel, { savedAt: Date.now(), dueAt: Date.now() + delay })
  } else {
    busySkips = 0
    dueRetries = Math.min(dueRetries + 1, 3)
    const backoff = [5000, 15000, 60000][dueRetries - 1]!
    logger.warn(
      `[S3Auto] edit round stopped outcome=${run.report.outcome} detail=${run.report.detail ?? ''} retryInMs=${backoff} nextTrigger=edit-due`
    )
    for (const [rel] of due)
      pendingSaves.set(rel, { savedAt: Date.now(), dueAt: Date.now() + backoff })
  }
  scheduleDue()
}

/**
 * 每轮同步结束后的存量修复：把「磁盘会话文件已更新、库里仍是旧内容」的会话重新入库。
 * 修复失败只记录日志，不影响本轮同步结果。
 */
async function repairSessionsAfterRound(source: string): Promise<void> {
  try {
    const { repairSessionsAfterSync } = await import('../services/session-repair.service')
    const repair = await repairSessionsAfterSync(`post-sync-${source}`)
    if (repair.repaired.length > 0) {
      logger.warn('[S3Auto] session repair after round', {
        source,
        repaired: repair.repaired.length
      })
    }
  } catch (e) {
    logger.warn('[S3Auto] session repair after round failed:', e as Error)
  }
}

/** 记录同步自身的写入（按内容哈希），用于识别回写而不误吞用户的修改。 */
async function rememberSelfWrite(rel: string): Promise<void> {
  if (!watchRoot) return
  try {
    const bytes = await fs.promises.readFile(path.join(watchRoot, rel))
    selfWrites.set(rel, { hash: md5HexCrossPlatform(bytes), at: Date.now() })
  } catch {
    // 文件可能已被删除或移动，忽略
  }
}

/** 本次事件是否是同步自身的回写（内容仍是同步写进去的那一版）。 */
async function isSelfWrite(rel: string, filePath: string): Promise<boolean> {
  const record = selfWrites.get(rel)
  if (!record) return false
  if (Date.now() - record.at > SELF_WRITE_TTL_MS) {
    selfWrites.delete(rel)
    return false
  }
  try {
    const bytes = await fs.promises.readFile(filePath)
    if (md5HexCrossPlatform(bytes) === record.hash) return true
  } catch {
    // 读不到就按「不是同步自身的写入」处理
  }
  // 内容已经变了：用户紧接着又改了，这份记录失效。
  selfWrites.delete(rel)
  return false
}

/**
 * 一轮自动同步的结果。
 *
 * - ok：完整跑完，到期对象要么已上传、要么已作为待处理冲突挂起；
 * - busy：这一轮没跑起来（另一轮在跑、服务或作用域暂不可用），可重试，不算失败；
 * - stopped：跑了但必须人工处理（保护条件、鉴权、网络或未预期异常）。
 */
type AutoRunResult =
  | { kind: 'ok'; report: S3Report; uploaded: string[] }
  | { kind: 'busy'; reason: string }
  | { kind: 'stopped'; report: S3Report }

/** 未预期异常一律停下等人工处理，但必须留下脱敏后的阶段与原因，否则下次仍无法判定。 */
function stoppedReport(stage: string, error: unknown): S3Report {
  const cause = describeFailure(error)
  return {
    outcome: 'review',
    detail: `${String(i18n.t('data_sync.s3_detail_main_review', '请检查编辑器保存状态和工作区'))}（stage=${stage}，reason=${cause}）`
  }
}

/**
 * 执行一轮自动同步。
 *
 * deferPaths 是仍在等待「保存后等待」时限的对象：本轮既不上传也不下载它们。
 */
async function runAutoFromMain(
  reason: string,
  deferPaths?: ReadonlySet<string>
): Promise<AutoRunResult> {
  if (locked || autoRunning) {
    // 已有同步在跑，稍后重试，避免并发写同一批远端对象。
    const busy = locked ? 'locked' : 'running'
    logger.info(`[S3Auto] run skipped busy=${busy} trigger=${reason}`)
    return { kind: 'busy', reason: busy }
  }
  autoRunning = true
  locked = true
  const startedAt = Date.now()
  let stage = 'prepare'
  try {
    await verifyInterruptedImport()
    const service = await getSyncService()
    if (!(service instanceof ThreeWaySyncService)) {
      logger.info(`[S3Auto] run skipped busy=service-unavailable trigger=${reason}`)
      return { kind: 'busy', reason: 'service-unavailable' }
    }
    const expected = await scope()
    if (!expected) {
      logger.info(`[S3Auto] run skipped busy=scope-empty trigger=${reason}`)
      return { kind: 'busy', reason: 'scope-empty' }
    }
    const { resolveSyncPlanContext, flushPendingAgentSessionsBeforeSync, afterIncrementalSync } =
      await import('./incremental-sync-plan.ipc')
    stage = 'flush-sessions'
    await flushPendingAgentSessionsBeforeSync('pending-only', true)
    const resumeDiary = diaryWatcher.suspendRagSync()
    const resumeSummary = summaryWatcher.suspendSyncEcho()
    try {
      // 本轮开始前的本地改动会被这一轮一起上传，先清标记。
      localDirty = false
      logger.info(`[S3Auto] run start trigger=${reason} source=main`)
      stage = 'auto-sync'
      const result = await service.autoSyncS3(
        async () => (await scope()) === expected,
        resolveSyncPlanContext,
        { deferPaths }
      )
      stage = 'after-sync'
      for (const key of result.downloaded) {
        await rememberSelfWrite(key)
      }
      // 自动合并会改写本地会话文件，这属于同步自身的写入，不再回传触发。
      for (const key of result.merged ?? []) {
        await rememberSelfWrite(key)
      }
      // 合并过的本地文件内容已经变了，必须走一次「文件 → 库」的入库，
      // 否则库里仍是合并前的内容，界面只显示本端这一轮。
      if (result.downloaded.length || (result.merged ?? []).length)
        await afterIncrementalSync({ ...result, deletedLocal: [] })
      // 每轮都做一次存量修复：本轮没有下载也没有合并时（例如升级前就存在的
      // 「文件已合并、库没跟上」），靠水位比对把缺失消息补齐，否则永远无变化、永远不修复。
      stage = 'repair-sessions'
      await repairSessionsAfterRound('main')
      stage = 'write-log'
      await writeAutoSyncLog(result.report, reason, startedAt, {
        uploaded: result.uploaded,
        downloaded: result.downloaded,
        merged: result.merged ?? [],
        pending: result.report.pending ?? []
      })
      logger.info(
        `[S3Auto] run done outcome=${result.report.outcome} ms=${Date.now() - startedAt} trigger=${reason} source=main`
      )
      // 把本轮结果回传给渲染进程，避免界面停留在上一轮的传输统计。
      if (owner && !owner.isDestroyed()) owner.send('s3Auto:report', result.report)
      if (result.report.outcome === 'busy') return { kind: 'busy', reason: 'engine-busy' }
      return result.report.outcome === 'ok'
        ? { kind: 'ok', report: result.report, uploaded: result.uploaded }
        : { kind: 'stopped', report: result.report }
    } finally {
      resumeDiary()
      resumeSummary()
    }
  } catch (error) {
    const report = stoppedReport(stage, error)
    logger.warn(`[S3Auto] run failed stage=${stage} trigger=${reason} detail=${report.detail}`)
    await writeAutoSyncLog(report, reason, startedAt)
    return { kind: 'stopped', report }
  } finally {
    locked = false
    autoRunning = false
  }
}

/**
 * 远端轻量检查。
 *
 * - poll：常规定时检查，间隔由用户设置决定；
 * - chat：伙伴聊天快速通道，只为尽快看到对端的新消息。
 *
 * 两者都只发一次条件 GET，发现远端确有变化才执行完整同步。
 */
async function pollAutoFromMain(reason: 'poll' | 'chat'): Promise<void> {
  if (locked || autoRunning) return
  if (!autoPrefs.enabled) return
  try {
    if (reason === 'chat') {
      // 快速通道只在窗口可见（活跃）时检查新消息：后台不活跃时不产生请求。
      const win = owner ? BrowserWindow.fromWebContents(owner) : null
      if (!win || !win.isVisible()) return
    }
    const service = await getSyncService()
    if (!(service instanceof ThreeWaySyncService)) return
    if (!(await scope())) return
    const startedAt = Date.now()
    const remote = await service.checkS3RemoteVersion()
    logger.info(`[S3Auto] remote check trigger=${reason} changed=${!!remote?.changed}`)
    if (!remote?.changed) {
      // 常规定时检查即使没有变化也要留痕：用户能在同步历史里看到「检查了、没变化」。
      // 聊天快速通道每几秒一次，不写历史，否则历史会被刷屏。
      if (reason === 'poll') {
        await writeAutoSyncLog({ outcome: 'ok', uploaded: 0, downloaded: 0 }, 'poll', startedAt, {
          uploaded: [],
          downloaded: [],
          merged: [],
          pending: []
        })
      }
      return
    }
    await runAutoFromMain(reason, waitingPaths())
  } catch (error) {
    // 轮询失败不影响下一轮，但原因要留痕：否则「为什么这一轮没跑」无从查起。
    logger.warn(`[S3Auto] remote check failed trigger=${reason} reason=${describeFailure(error)}`)
  }
}

/** 停掉主进程的全部自动定时器（总开关关闭、工作区切换、窗口关闭时使用）。 */
function clearAutoTimers(): void {
  if (dueTimer) clearTimeout(dueTimer)
  dueTimer = undefined
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = undefined
  pollIntervalMs = 0
  if (chatTimer) clearInterval(chatTimer)
  chatTimer = undefined
}

/** 按当前偏好重建定时器。关闭的开关不会留下暗中的轮询。 */
function ensureAutoTimers(): void {
  if (!autoPrefs.enabled) {
    clearAutoTimers()
    return
  }
  const nextInterval = Math.max(1, Math.round(autoPrefs.pollMinutes)) * 60000
  if (!autoPrefs.poll) {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = undefined
    pollIntervalMs = 0
  } else if (!pollTimer || pollIntervalMs !== nextInterval) {
    if (pollTimer) clearInterval(pollTimer)
    pollIntervalMs = nextInterval
    pollTimer = setInterval(() => void pollAutoFromMain('poll'), nextInterval)
  }
  if (!autoPrefs.chatFast) {
    if (chatTimer) clearInterval(chatTimer)
    chatTimer = undefined
  } else if (!chatTimer) {
    chatTimer = setInterval(() => void pollAutoFromMain('chat'), CHAT_FAST_CHECK_MS)
  }
  scheduleDue()
}

/** 合并用户偏好，非法值一律回落到默认值。 */
function normalizeAutoPrefs(payload: unknown): S3Preferences {
  const next: S3Preferences = { ...s3Defaults }
  if (!payload || typeof payload !== 'object') return next
  const source = payload as Partial<S3Preferences>
  for (const key of Object.keys(next) as (keyof S3Preferences)[]) {
    const value = source[key]
    if (typeof next[key] === 'boolean') {
      if (typeof value === 'boolean') (next as Record<string, unknown>)[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      ;(next as Record<string, unknown>)[key] = Math.max(1, Math.min(1440, Math.round(value)))
    }
  }
  return next
}

/**
 * 应用界面下发的偏好。
 *
 * 总开关关闭时停止后台自动请求与排队任务，手动入口仍可用；
 * 等待时间变化时按新时限重算到期时间，已在等待中的对象不会被提前上传。
 */
function applyAutoPreferences(payload: unknown): void {
  const next = normalizeAutoPrefs(payload)
  const previous = autoPrefs
  autoPrefs = next
  // 主进程实际生效的偏好：诊断「界面显示的值」与「真正执行的等待时间」是否一致。
  logger.info('[S3Auto] prefs applied', {
    enabled: next.enabled,
    edit: next.edit,
    delaySeconds: next.delaySeconds,
    pollMinutes: next.pollMinutes,
    chatFast: next.chatFast,
    poll: next.poll,
    foreground: next.foreground
  })
  if (!next.enabled) {
    clearAutoTimers()
    pendingSaves.clear()
    return
  }
  if (previous.delaySeconds !== next.delaySeconds || previous.chatFast !== next.chatFast) {
    for (const [rel, item] of pendingSaves) {
      pendingSaves.set(rel, { savedAt: item.savedAt, dueAt: item.savedAt + delayForPath(rel) })
    }
  }
  ensureAutoTimers()
}

export function handleExclusiveSync<T extends unknown[], R>(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: T) => Promise<R>
) {
  ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: T): Promise<R> => {
    if (locked) throw new Error(String(i18n.t('data_sync.s3_sync_busy', '同步任务正在运行')))
    locked = true
    try {
      await verifyInterruptedImport()
      return await fn(event, ...args)
    } finally {
      locked = false
    }
  })
}

let lastScope = ''
/** 最近一次成功注册监听的作用域：用于判断工作区是否切换。 */
let watchedScope = ''
async function scope(): Promise<string> {
  await ensureSyncServicesInitialized()
  const service = peekSyncService()
  const vault = vaultService.getActiveVault()
  if (!service || !vault) {
    if (lastScope !== '') {
      logger.info(`[S3Auto] scope cleared (${lastScope} -> empty)`)
      lastScope = ''
    }
    return ''
  }
  const next = selfHostedScope(
    await service.getConfig(),
    JSON.stringify([await pathService.getRootDirectory(), vault.id, vault.name])
  )
  if (next !== lastScope) {
    // 作用域变化会让调度器失去对齐、自动同步静默停摆，这里必须留痕。
    logger.info(`[S3Auto] scope changed ${lastScope || '(empty)'} -> ${next || '(empty)'}`)
    lastScope = next
  }
  return next
}

/**
 * 同步自身的本机状态与日志。每次同步都会重写这些文件，若参与监听会形成
 * 「同步 → 写状态 → 再触发同步」的自激循环，把上传延迟和同步历史全部污染。
 */
const DEVICE_LOCAL_SYNC_FILES = new Set([
  'manifest.json',
  'last-remote-manifest.json',
  'last-remote-vaults.json',
  'sync-storage-id.txt',
  'sync-device-id.txt'
])

/**
 * 版本库与运行时库文件不参与增量同步，却会在每次保存时产生大量事件。
 * 不排除它们会让监听队列积压，拖慢「本地保存 → 上传」的投递延迟。
 */
function isWatchNoise(rel: string): boolean {
  const segs = rel.split('/')
  for (const seg of segs) {
    if (
      seg === '.git' ||
      seg === 'node_modules' ||
      seg === 'snapshots' ||
      seg === 'temp' ||
      seg === '.snapshots'
    )
      return true
  }
  const base = segs[segs.length - 1] ?? ''
  if (/\.db-(wal|shm|journal)$/.test(base)) return true
  if (base === 'baishou_agent.db') return true
  // 注册表里存的是本机绝对目录，各设备互不相同，改写它不代表内容变了。
  if (base === 'vault_registry.json') return true
  // 图谱是由日记/会话抽取出的派生索引，各设备本地重建，不参与同步，写它也不必触发同步。
  if (segs.includes('Graph')) return true
  if (segs[0] === '.baishou') {
    // .baishou/settings 是真正参与同步的对象，不能整体排除。
    if (segs[1] === 'sync-log' || segs[1] === 'sync-conflict-backups') return true
    // 共同祖先正文是同步的中间产物，写入它不应再触发一轮同步。
    if (segs[1] === 'baseline') return true
    if (DEVICE_LOCAL_SYNC_FILES.has(base)) return true
  }
  return false
}

export function bindS3Close(win: BrowserWindow): void {
  let closing = false
  let done = false
  win.on('close', (e) => {
    if (done || !onExit || owner !== win.webContents) return
    e.preventDefault()
    if (closing) return
    closing = true
    const finish = (): void => {
      clearTimeout(timer)
      ipcMain.removeListener('s3Auto:exited', finish)
      done = true
      generation++
      if (!win.isDestroyed()) win.close()
    }
    const timer = setTimeout(finish, 6000)
    ipcMain.once('s3Auto:exited', finish)
    win.webContents.send('s3Auto:event', 'exit')
  })
}
export function registerAutoS3(): void {
  ipcMain.handle('s3Auto:scope', scope)
  ipcMain.handle('s3Auto:trace', (_event, payload: unknown) => {
    try {
      logger.info(`[S3Auto] trace ${JSON.stringify(payload)}`)
    } catch {
      // 埋点失败不影响同步
    }
  })
  ipcMain.on('s3Auto:prefs', (_event, payload: unknown) => {
    applyAutoPreferences(payload)
  })
  ipcMain.on('s3Auto:watch', async (event, expected: string, exit: boolean) => {
    const id = ++generation
    const previousScope = watchedScope
    watcher?.close()
    watcher = undefined
    owner = undefined
    onExit = false
    if (!expected) {
      // 目标关闭：停掉后台自动请求与排队任务，手动入口仍可用。
      if (previousScope) {
        clearAutoTimers()
        pendingSaves.clear()
      }
      watchedScope = ''
      return
    }
    try {
      const root = await pathService.getRootDirectory()
      if ((await scope()) !== expected || id !== generation || event.sender.isDestroyed()) return
      if (expected !== previousScope) {
        // 工作区或目标变了：旧任务必须取消，不能把上一个工作区的改动带过去。
        clearAutoTimers()
        pendingSaves.clear()
        selfWrites.clear()
      }
      watchedScope = expected
      owner = event.sender
      onExit = exit
      watchRoot = root
      // 作用域切换会清掉旧定时器，这里必须按当前偏好重新建起来。
      // 启动时渲染进程是「先下发偏好、后切换作用域」，只清不建会让常规定时检查
      // 与聊天快速通道从此再也不会触发（只有一次性到期上传还活着）。
      ensureAutoTimers()
      const notify = (reason: string): void => {
        logger.info(`[S3Auto] notify ${reason}`)
        if (id === generation && !event.sender.isDestroyed())
          event.sender.send('s3Auto:event', reason)
      }
      // 用 chokidar 而非 fs.watch(recursive)：后者在 Windows 上对深层目录的事件延迟可达数十秒，
      // 会把「本地保存 → 上传」的延迟放大到 40s 以上。chokidar 5 默认递归监听整棵树。
      watcher = chokidar.watch(root, {
        ignoreInitial: true,
        ignored: (target: string) => {
          const rel = relative(root, target).replace(/\\/g, '/')
          return rel ? isWatchNoise(rel) : false
        }
      })
      watcher.on('all', (_event, filePath) => {
        if (!filePath) return
        const rel = relative(root, filePath).replace(/\\/g, '/')
        if (!rel) return
        if (isWatchNoise(rel)) return
        void handleWatchEvent(rel, filePath, id, notify)
      })
      watcher.on('error', () => notify('watchError'))
    } catch {
      if (!event.sender.isDestroyed()) event.sender.send('s3Auto:event', 'watchError')
    }
  })
  ipcMain.handle(
    's3Auto:check',
    async (
      event,
      expected: string
    ): Promise<{ changed: boolean; remoteChanged: boolean; localChanged: boolean }> => {
      try {
        if (locked) return { changed: false, remoteChanged: false, localChanged: false }
        const service = await getSyncService()
        if (!(service instanceof ThreeWaySyncService))
          return { changed: false, remoteChanged: false, localChanged: false }
        if (!expected || owner !== event.sender || event.sender.isDestroyed())
          return { changed: false, remoteChanged: false, localChanged: false }
        if (expected !== (await scope()))
          return { changed: false, remoteChanged: false, localChanged: false }
        const remote = await service.checkS3RemoteVersion()
        const localChanged = localDirty
        return {
          changed: remote.changed || localChanged,
          remoteChanged: remote.changed,
          localChanged
        }
      } catch {
        return { changed: false, remoteChanged: false, localChanged: false }
      }
    }
  )
  ipcMain.handle(
    's3Auto:run',
    async (event, expected: string, trigger?: string): Promise<S3Report> => {
      if (locked) {
        logger.warn(`[S3Auto] run busy(locked) trigger=${trigger ?? 'auto'}`)
        return { outcome: 'busy' }
      }
      locked = true
      const id = generation
      const startedAt = Date.now()
      let stage = 'prepare'
      logger.info(`[S3Auto] run start trigger=${trigger ?? 'auto'}`)
      try {
        await verifyInterruptedImport()
        const service = await getSyncService()
        const currentReason = async (): Promise<string | null> => {
          if (!expected) return 'expected-empty'
          if (owner !== event.sender) return 'owner-mismatch'
          if (owner.isDestroyed()) return 'owner-destroyed'
          if (expected !== (await scope())) return 'scope-mismatch'
          if (service !== peekSyncService()) return 'service-replaced'
          if (id !== generation) return 'generation-changed'
          return null
        }
        const reason = await currentReason()
        if (!(service instanceof ThreeWaySyncService) || reason) {
          logger.warn(
            `[S3Auto] run skipped reason=${reason ?? 'service-unavailable'} trigger=${trigger ?? 'auto'}`
          )
          // 监听注册被重建、同步服务被替换等瞬时不一致按繁忙处理，2 秒后重试；
          // 只有作用域真的变了才需要人工复核。
          return { outcome: reason === 'scope-mismatch' ? 'review' : 'busy' }
        }
        const {
          resolveSyncPlanContext,
          flushPendingAgentSessionsBeforeSync,
          afterIncrementalSync
        } = await import('./incremental-sync-plan.ipc')
        await flushPendingAgentSessionsBeforeSync('pending-only', true)
        const resumeDiary = diaryWatcher.suspendRagSync()
        const resumeSummary = summaryWatcher.suspendSyncEcho()
        try {
          // 本轮开始前的本地改动会被这一轮一起上传，先清标记；
          // 运行期间的新改动会由文件监听重新置位，下一轮继续上传。
          localDirty = false
          // 仍在等待「保存后等待」时限的对象本轮不参与：自动轮询、
          // 回到前台或远端变化都不能提前上传等待中的日记。
          stage = 'auto-sync'
          const result = await service.autoSyncS3(
            async () => !(await currentReason()),
            resolveSyncPlanContext,
            { deferPaths: waitingPaths() }
          )
          stage = 'after-sync'
          for (const key of result.downloaded) await rememberSelfWrite(key)
          for (const key of result.merged ?? []) await rememberSelfWrite(key)
          // 合并过的本地文件内容已经变了，必须走一次「文件 → 库」的入库。
          if (
            (result.downloaded.length || (result.merged ?? []).length) &&
            !(await currentReason())
          )
            await afterIncrementalSync({ ...result, deletedLocal: [] })
          stage = 'repair-sessions'
          await repairSessionsAfterRound('scheduler')
          stage = 'write-log'
          await writeAutoSyncLog(result.report, trigger, startedAt, {
            uploaded: result.uploaded,
            downloaded: result.downloaded,
            merged: result.merged ?? [],
            pending: result.report.pending ?? []
          })
          logger.info(
            `[S3Auto] run done outcome=${result.report.outcome} ms=${Date.now() - startedAt} trigger=${trigger ?? 'auto'}`
          )
          return result.report
        } finally {
          resumeDiary()
          resumeSummary()
        }
      } catch (error) {
        const report = stoppedReport(stage, error)
        logger.warn(
          `[S3Auto] run failed stage=${stage} trigger=${trigger ?? 'auto'} detail=${report.detail}`
        )
        await writeAutoSyncLog(report, trigger, startedAt)
        return report
      } finally {
        locked = false
      }
    }
  )
  ipcMain.handle('s3Auto:conflicts', async (): Promise<S3PendingItem[]> => {
    try {
      const service = await getSyncService()
      if (!(service instanceof ThreeWaySyncService)) return []
      return await service.getPendingSyncConflicts()
    } catch {
      return []
    }
  })
  ipcMain.handle(
    's3Auto:conflictContent',
    async (
      _event,
      filePath: string
    ): Promise<{
      local: string
      remote: string
      localHash: string
      remoteHash: string
      remoteTag?: string
      remoteFromCopy?: boolean
      remoteCopyAt?: number
    }> => {
      const service = await getSyncService()
      if (!(service instanceof ThreeWaySyncService)) {
        throw new Error(i18n.t('data_sync.error_not_initialized', '同步服务尚未初始化'))
      }
      return await service.getSyncConflictContents(filePath)
    }
  )
  handleWorkspaceWrite(
    's3Auto:conflictResolve',
    async (
      _event,
      filePath: string,
      content: string,
      expected?: { remoteTag?: string; remoteHash?: string; localHash?: string }
    ): Promise<{ ok: boolean }> => {
      const service = await getSyncService()
      if (!(service instanceof ThreeWaySyncService)) {
        throw new Error(i18n.t('data_sync.error_not_initialized', '同步服务尚未初始化'))
      }
      await service.resolveSyncConflict(filePath, content, expected)
      return { ok: true }
    }
  )
}

/**
 * 文件监听事件：本地真实保存。
 *
 * 这里只登记「待上传」与到期时间，真正的执行由到期队列按用户设置触发，
 * 不再使用固定的 1.2 秒延迟。
 */
async function handleWatchEvent(
  rel: string,
  filePath: string,
  id: number,
  notify: (reason: string) => void
): Promise<void> {
  if (await isSelfWrite(rel, filePath)) return
  if (
    !shouldIncludeIncrementalSyncFileWithExternalConfig(
      basename(rel),
      rel,
      vaultService.getAllVaults().map((v) => v.name)
    )
  )
    return
  if (id !== generation) return
  // 记下本地改动：远端版本检查只能发现远端变化，本地改动必须单独上报，
  // 否则「渲染进程没收到事件」时这次保存会一直留在本地不上传。
  localDirty = true
  notify('edit')
  markLocalSave(rel)
  logger.info(`[S3Auto] local save queued path=${rel}`)
}

/** 自动同步每次执行都写入同步历史，供「同步历史」列表追溯触发原因与结果。 */
async function writeAutoSyncLog(
  report: S3Report,
  trigger: string | undefined,
  startedAt: number,
  details?: {
    uploaded?: string[]
    downloaded?: string[]
    merged?: string[]
    pending?: S3PendingItem[]
  }
): Promise<void> {
  try {
    const { getSyncLogService } = await import('./incremental-sync-service.factory')
    const logService = getSyncLogService()
    if (!logService) return
    const completedAt = Date.now()
    const timestamp = new Date(completedAt).toISOString()
    const uploaded = details?.uploaded ?? []
    const downloaded = details?.downloaded ?? []
    const merged = details?.merged ?? []
    const pending = details?.pending ?? report.pending ?? []
    /**
     * 历史明细只记录相对路径、动作与时间，不写正文、密钥或签名链接。
     * 上传、下载、自动合并分别成条；待处理冲突单独放在 pendingItems，
     * 不再写进 operations，避免同一对象在摘要与明细里重复统计。
     */
    const operations = [
      ...uploaded.map((filePath) => ({
        id: `upload-${filePath}`,
        type: 'upload' as const,
        filePath,
        hashBefore: null,
        hashAfter: null,
        size: 0,
        timestamp
      })),
      ...downloaded.map((filePath) => ({
        id: `download-${filePath}`,
        type: 'download' as const,
        filePath,
        hashBefore: null,
        hashAfter: null,
        size: 0,
        timestamp
      })),
      ...merged.map((filePath) => ({
        id: `merge-${filePath}`,
        type: 'merge' as const,
        filePath,
        hashBefore: null,
        hashAfter: null,
        size: 0,
        timestamp
      }))
    ]
    await logService.writeLog({
      sessionId: `auto-${completedAt}-${Math.random().toString(36).slice(2, 8)}`,
      deviceId: 'auto',
      direction: 'auto-sync',
      startedAt: new Date(startedAt).toISOString(),
      completedAt: timestamp,
      success: report.outcome === 'ok',
      operations,
      summary: {
        uploaded: report.uploaded ?? uploaded.length,
        downloaded: report.downloaded ?? downloaded.length,
        deletedRemote: 0,
        deletedLocal: 0,
        conflicts: pending.length,
        skipped: 0
      },
      trigger: trigger ?? 'auto',
      outcome: report.outcome,
      pending: pending.length,
      pendingItems: pending.map((item) => ({
        path: item.path,
        reason: item.reason,
        category: item.category,
        date: item.date
      })),
      detail: report.detail
    })
  } catch {
    // 日志写入失败不影响同步结果
  }
}
