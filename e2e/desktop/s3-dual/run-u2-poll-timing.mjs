#!/usr/bin/env node
/**
 * U2 续验：重启回显 + 实际约 180 秒的前台定时检查。
 *
 * 流程：
 * 1. 启动 A 端（长期环境），打开「增量同步」页读回「检查间隔」——验证重启回显；
 * 2. 观察 sync-log 里由 poll 触发的记录时间差，验证实际间隔约 180 秒，
 *    并与 foreground / startup 等其它触发来源区分开。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}

const runId = `u2-poll-timing-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}

async function openSyncPage(window) {
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    const clicked = await window.evaluate(() => {
      const nodes = [...document.querySelectorAll('span,div,button,a,li')].filter(
        (n) => (n.textContent || '').trim() === '增量同步'
      )
      for (const node of nodes) {
        let el = node
        for (let d = 0; d < 4 && el; d += 1, el = el.parentElement) {
          const style = window.getComputedStyle(el)
          if (el.tagName === 'BUTTON' || el.tagName === 'A' || style.cursor === 'pointer') {
            el.click()
            return true
          }
        }
      }
      return false
    })
    if (clicked) {
      const ready = await window
        .waitForFunction(
          () =>
            [...document.querySelectorAll('h3')].some(
              (h) => (h.textContent || '').trim() === '同步配置'
            ),
          undefined,
          { timeout: 20000 }
        )
        .then(() => true)
        .catch(() => false)
      if (ready) return true
    }
    await window.waitForTimeout(1000)
  }
  return false
}

async function readPollInterval(window) {
  return window.evaluate(() => {
    const row = [...document.querySelectorAll('label')].find((l) =>
      (l.textContent || '').trim().startsWith('检查间隔')
    )
    const combo = row?.querySelector('[role="combobox"]')
    return { found: !!combo, text: (combo?.textContent || '').trim() }
  })
}

/** 自动同步设置是异步加载的，等「检查间隔」出现再读。 */
async function waitPollInterval(window, timeout = 30000) {
  const deadline = Date.now() + timeout
  let last = { found: false, text: '' }
  while (Date.now() < deadline) {
    last = await readPollInterval(window)
    if (last.found) return last
    await window.waitForTimeout(1000)
  }
  return last
}

const logDir = join(PERSISTENT_ROOT, 'instance-a', 'Vaults', '.baishou', 'sync-log')
function readSyncLogs() {
  if (!existsSync(logDir)) return []
  const out = []
  for (const file of readdirSync(logDir)) {
    if (!file.endsWith('.json')) continue
    try {
      const raw = JSON.parse(readFileSync(join(logDir, file), 'utf8'))
      const entry = raw?.log ?? raw
      if (!entry?.completedAt) continue
      out.push({
        trigger: entry.trigger ?? entry.direction ?? 'unknown',
        completedAt: entry.completedAt,
        at: new Date(entry.completedAt).getTime(),
        uploaded: entry.summary?.uploaded ?? 0,
        downloaded: entry.summary?.downloaded ?? 0
      })
    } catch {
      /* 忽略坏文件 */
    }
  }
  return out.sort((x, y) => x.at - y.at)
}

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(PERSISTENT_ROOT, 'instance-a')
})
const { window } = instance
const results = {}

try {
  await window.waitForTimeout(8000)
  // 窗口必须在前台：被最小化时页面可见性为 hidden，前台定时检查不会启动。
  await window.bringToFront().catch(() => {})
  const opened = await openSyncPage(window)
  step('page', `打开「增量同步」页：${opened}`)
  const visibility = await window.evaluate(() => document.visibilityState)
  step('visibility', `页面可见性：${visibility}`)
  const interval = await waitPollInterval(window)
  step('interval', `重启后检查间隔回显：${JSON.stringify(interval)}`)
  results.restartEcho = interval.text

  // 若不是 3 分钟，先在下拉里选 3 分钟并保存
  if (!interval.text.includes('3 分钟')) {
    const combo = window.locator('[role="combobox"]').filter({ hasText: '分钟' }).first()
    if (await combo.isVisible().catch(() => false)) {
      await combo.click()
      await window.waitForTimeout(800)
      const option = window.getByRole('option', { name: '3 分钟' }).first()
      if (await option.isVisible().catch(() => false)) {
        await option.click()
        await window.waitForTimeout(1200)
        const after = await waitPollInterval(window, 15000)
        step('interval-set', `已选择 3 分钟：${JSON.stringify(after)}`)
      } else {
        const optionText = window.getByText('3 分钟', { exact: true }).first()
        if (await optionText.isVisible().catch(() => false)) {
          await optionText.click()
          await window.waitForTimeout(1200)
          const after = await waitPollInterval(window, 15000)
          step('interval-set', `已选择 3 分钟：${JSON.stringify(after)}`)
        }
      }
    }
  }

  const before = readSyncLogs()
  step('logs-before', `已有同步记录 ${before.length} 条，最新触发：${before.slice(-3).map((l) => l.trigger).join(',')}`)

  // 观察 N 秒（默认 420 秒），期望出现间隔约 180 秒的 poll 记录
  const observeSeconds = Number(argValue('--seconds', '420'))
  const marks = []
  for (let i = 0; i < Math.ceil(observeSeconds / 10); i += 1) {
    await window.waitForTimeout(10000)
    const now = readSyncLogs()
    const latest = now[now.length - 1]
    if (latest && !marks.some((m) => m.at === latest.at)) {
      marks.push(latest)
      step('log', `新记录：trigger=${latest.trigger} 于 ${latest.completedAt}`)
    }
  }
  const pollGaps = []
  for (let i = 1; i < marks.length; i += 1) {
    if (marks[i].trigger === 'poll' && marks[i - 1].trigger === 'poll') {
      pollGaps.push(Math.round((marks[i].at - marks[i - 1].at) / 1000))
    }
  }
  const inRange = pollGaps.filter((g) => g >= 165 && g <= 200)
  results.pollGapsSeconds = pollGaps
  results.pollIntervalVerified = inRange.length > 0
  step(
    'poll',
    `poll 间隔（秒）：${JSON.stringify(pollGaps)}；落在 165~200 秒的：${JSON.stringify(inRange)}`
  )

  await window.screenshot({ path: join(reports, 'u2.png') })
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(join(reports, 'result.json'), JSON.stringify(results, null, 2), 'utf8')
  step('report', `报告目录：${reports}`)
} finally {
  await instance.close()
}
