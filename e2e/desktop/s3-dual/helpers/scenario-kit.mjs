import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { navigateTo } from './navigation.mjs'
import { waitForAppReady } from './onboarding.mjs'
import { dismissOverlays } from './overlay.mjs'
import { readSyncLogs } from './inspect.mjs'

/**
 * 场景共用工具：全部带耗时记录，便于定位「时间花在哪一步」。
 *
 * 约定：
 * - 打开设置页时复用已经就绪的页面，不重复做无意义的遮罩等待；
 * - 每个动作都记录起止时间与退出原因，超时是显式失败而不是静默拉长。
 */

/** 记录一次调用的起止与退出原因。 */
export async function timed(label, fn) {
  const startedAt = Date.now()
  try {
    const value = await fn()
    return { label, ok: true, value, elapsedMs: Date.now() - startedAt, exit: 'done' }
  } catch (error) {
    const wrapped = new Error(`${label} 失败（${Date.now() - startedAt} ms）：${error instanceof Error ? error.message : String(error)}`)
    wrapped.cause = error
    wrapped.timing = { label, ok: false, elapsedMs: Date.now() - startedAt, exit: 'error' }
    throw wrapped
  }
}

/** 通过下拉框选择选项，返回 { echo, elapsedMs }。 */
export async function setSelectValue(window, labelText, optionText) {
  const startedAt = Date.now()
  const overlay = await dismissOverlays(window)
  const handle = await window.evaluateHandle((keyword) => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    for (const label of document.querySelectorAll('label')) {
      if (!visible(label)) continue
      if (!(label.textContent || '').includes(keyword)) continue
      const combo = label.querySelector('[role="combobox"]')
      if (combo) return combo
    }
    return null
  }, labelText)
  const element = handle.asElement()
  if (!element) throw new Error(`未找到「${labelText}」的下拉控件`)
  await element.scrollIntoViewIfNeeded()
  await element.click({ timeout: 10000 })
  await window.waitForTimeout(400)
  const option = window.getByRole('option', { name: optionText }).first()
  await option.waitFor({ state: 'visible', timeout: 15000 })
  await option.click({ timeout: 10000 })
  await window.waitForTimeout(600)
  const echo = ((await element.textContent()) || '').trim()
  return { echo, elapsedMs: Date.now() - startedAt, overlayReason: overlay.reason }
}

/** 读取渲染进程持久化的设备偏好。 */
export async function readPrefs(window) {
  return window.evaluate(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('ainote.s3.device.v1') || '{}')
      return raw.preferences || {}
    } catch {
      return {}
    }
  })
}

/** 读取设备状态（作用域、对齐状态、阶段）。 */
export async function readDeviceState(window) {
  return window.evaluate(() => {
    try {
      return JSON.parse(localStorage.getItem('ainote.s3.device.v1') || '{}')
    } catch {
      return {}
    }
  })
}

/** 页面上的同步状态行。 */
export async function readStatusText(window) {
  return window.evaluate(() => {
    const nodes = [...document.querySelectorAll('[role="status"]')]
    return nodes
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' | ')
      .slice(0, 300)
  })
}

/**
 * 场景前置条件：工作区作用域、首次对齐、自动同步开关。
 * 返回问题清单（空数组表示前置条件都满足）。
 */
/**
 * 等待设备进入「已对齐」状态。
 * 主进程在同步成功后发 'aligned' 事件，渲染进程比对作用域后才置位，
 * 换过作用域后需要一点时间，这里轮询等它到位。
 */
export async function waitForAligned(window, { timeout = 20000, interval = 500 } = {}) {
  const deadline = Date.now() + timeout
  let last = null
  while (Date.now() < deadline) {
    last = await readDeviceState(window)
    if (last?.aligned === true) return last
    await sleep(interval)
  }
  return last
}

/** 等待渲染进程接受新的同步作用域（作用域非空且连续两次一致）。 */
export async function waitForScopeStable(window, { timeout = 20000, interval = 500 } = {}) {
  const deadline = Date.now() + timeout
  let previous = null
  while (Date.now() < deadline) {
    const current = (await readDeviceState(window))?.scope ?? ''
    if (current && current === previous) return current
    previous = current
    await sleep(interval)
  }
  return previous
}

/**
 * 场景前置条件：工作区作用域、首次对齐、自动同步开关。
 * 返回问题清单（空数组表示前置条件都满足）。
 */
export function checkPreconditions(deviceState, prefs) {
  const issues = []
  if (!deviceState?.scope) issues.push('工作区作用域为空')
  if (deviceState?.aligned === false) issues.push('尚未完成首次对齐')
  if (prefs && prefs.enabled === false) issues.push('「此设备自动同步 S3」未开启')
  return issues
}

/** 主进程诊断日志行（打包版是 GUI 可执行文件，没有控制台）。 */
export function readDiagnosticLog(userDataDir) {
  const file = join(userDataDir, 'baishou_logs', 'baishou_diagnostic.log')
  if (!existsSync(file)) return []
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim())
  } catch {
    return []
  }
}

/** 主进程最近一次收到的偏好。 */
export function lastAppliedPrefs(userDataDir) {
  const lines = readDiagnosticLog(userDataDir).filter((line) => line.includes('prefs applied'))
  if (!lines.length) return null
  const hit = /prefs applied (\{.*\})/.exec(lines[lines.length - 1])
  if (!hit) return null
  try {
    return JSON.parse(hit[1])
  } catch {
    return null
  }
}

/** 诊断日志里某类远程检查触发的次数。 */
export function countRemoteChecks(userDataDir, trigger = 'poll') {
  return readDiagnosticLog(userDataDir).filter(
    (line) => line.includes('[S3Auto] remote check') && line.includes(`trigger=${trigger}`)
  ).length
}

/**
 * 打开设置页的 S3 自动同步区。
 * 已就绪时不重复导航，只确认控件存在。
 */
export async function openSyncSettings(window, { timeout = 30000 } = {}) {
  const startedAt = Date.now()
  const navStart = Date.now()
  await waitForAppReady(window)
  await navigateTo(window, '增量同步')
  const navMs = Date.now() - navStart

  const selectStart = Date.now()
  const s3Button = window.getByRole('button', { name: 'S3', exact: true })
  await s3Button.waitFor({ state: 'visible', timeout })
  await s3Button.click({ timeout: 10000 })
  await window.waitForTimeout(400)
  const selectMs = Date.now() - selectStart

  const overlayStart = Date.now()
  const overlay = await dismissOverlays(window)
  const overlayMs = Date.now() - overlayStart

  return {
    totalMs: Date.now() - startedAt,
    navMs,
    selectMs,
    overlayMs,
    overlayReason: overlay.reason,
    overlayDismissed: overlay.dismissed,
    remaining: overlay.remaining?.filter((o) => o.blocking) ?? []
  }
}

/**
 * 打开「同步概况」页（同步状态、待处理冲突、同步历史）。
 *
 * 侧栏项带角标时文案会变，这里优先按侧栏结构定位，找不到再退回按文案导航。
 */
export async function openSyncOverview(window, { timeout = 30000 } = {}) {
  const startedAt = Date.now()
  await waitForAppReady(window)
  const navButton = window
    .locator('button:has(.settings-nav-label)')
    .filter({ hasText: '同步概况' })
    .first()
  if (await navButton.isVisible().catch(() => false)) {
    await navButton.click({ timeout: 10000 })
    await window.waitForTimeout(900)
  } else {
    await navigateTo(window, '同步概况')
  }
  await dismissOverlays(window)
  await window
    .getByRole('heading', { name: /同步历史/ })
    .first()
    .waitFor({ state: 'visible', timeout })
  return { totalMs: Date.now() - startedAt }
}

/** 同步概况页的可见文本（用于断言待处理冲突与历史区）。 */
export async function readOverviewText(window) {
  return window.evaluate(() => (document.body.innerText || '').replace(/\u00a0/g, ' '))
}

/* ────────────────────────── 资料文件助手 ────────────────────────── */

/** 同步根目录：<实例目录>/Vaults。 */
export const vaultRoot = (instanceDir) => join(instanceDir, 'Vaults')

export function journalRel(date) {
  return `Personal/Journals/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.md`
}

export function writeJournal(instanceDir, date, content) {
  const rel = journalRel(date)
  const file = join(vaultRoot(instanceDir), ...rel.split('/'))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
  return { rel, file, at: Date.now() }
}

export function readJournal(instanceDir, date) {
  const file = join(vaultRoot(instanceDir), ...journalRel(date).split('/'))
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

export function readPending(instanceDir) {
  const file = join(vaultRoot(instanceDir), '.baishou', 'sync-pending.json')
  if (!existsSync(file)) return []
  try {
    return JSON.parse(readFileSync(file, 'utf8')).pending ?? []
  } catch {
    return []
  }
}

export function listConflictBackups(instanceDir) {
  const dir = join(vaultRoot(instanceDir), '.baishou', 'sync-conflict-backups')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/* ────────────────────────── 同步日志助手 ────────────────────────── */

export function findUploadLog(instanceDir, fileName, sinceMs = 0) {
  for (const log of readSyncLogs(instanceDir)) {
    const started = new Date(log.startedAt).getTime()
    if (started < sinceMs) continue
    const operations = log.operations || []
    if (operations.some((op) => op.type === 'upload' && String(op.filePath || '').endsWith(fileName))) {
      return log
    }
  }
  return null
}

export function findDownloadLog(instanceDir, fileName, sinceMs = 0) {
  for (const log of readSyncLogs(instanceDir)) {
    const started = new Date(log.startedAt).getTime()
    if (started < sinceMs) continue
    const operations = log.operations || []
    if (operations.some((op) => op.type === 'download' && String(op.filePath || '').endsWith(fileName))) {
      return log
    }
  }
  return null
}

export function findLogByTrigger(instanceDir, trigger, sinceMs = 0) {
  for (const log of readSyncLogs(instanceDir)) {
    const started = new Date(log.startedAt).getTime()
    if (started < sinceMs) continue
    if (log.trigger === trigger) return log
  }
  return null
}

/** 等待可观察条件；超时显式返回 null 并说明等待点。 */
export async function waitFor(fn, { timeout = 60000, interval = 500, label = '条件' } = {}) {
  const startedAt = Date.now()
  const deadline = startedAt + timeout
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await sleep(interval)
  }
  throw new Error(`等待超时（${timeout} ms）：${label}`)
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* ────────────────────────── 冲突抽屉助手 ────────────────────────── */

/** 顶栏「同步」→「处理冲突」入口。 */
export async function openConflictDrawer(window) {
  await dismissOverlays(window)
  const syncButton = window.getByRole('button', { name: '同步', exact: true }).first()
  const appeared = await waitFor(
    async () => {
      await syncButton.hover().catch(() => {})
      await window.waitForTimeout(500)
      return await window
        .getByRole('button', { name: /处理冲突/ })
        .first()
        .isVisible()
        .catch(() => false)
    },
    { timeout: 45000, interval: 2000, label: '顶栏出现「处理冲突」入口' }
  )
  if (!appeared) return false
  await window.getByRole('button', { name: /处理冲突/ }).first().click()
  await window.waitForTimeout(1200)
  return true
}

/**
 * 关闭已打开的冲突抽屉。
 *
 * 抽屉的关闭按钮只有图标、没有可访问名称，因此不能用「按名字找按钮」的方式点它，
 * 只能按结构定位：抽屉头部里的第一个按钮。
 */
export async function closeConflictDrawer(window) {
  const dialog = window.locator('[role="dialog"]').first()
  if (!(await dialog.isVisible().catch(() => false))) return false
  await dialog.locator('header button').first().click({ timeout: 8000 }).catch(() => {})
  await window.waitForTimeout(800)
  return !(await dialog.isVisible().catch(() => false))
}

export async function readConflictItems(window) {
  return window.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    if (!dialog) return []
    return [...dialog.querySelectorAll('li button')].map((b) =>
      (b.textContent || '').replace(/\s+/g, ' ').trim()
    )
  })
}

export async function readDrawerText(window) {
  return window.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    return (dialog?.textContent || '').replace(/\s+/g, ' ')
  })
}
