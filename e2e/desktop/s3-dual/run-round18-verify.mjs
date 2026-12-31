#!/usr/bin/env node
/**
 * 第 18 次包验收（长期 A/B，真实界面）：
 *   C1 存量缺失消息的自动恢复：升级前 B 端库里少 2 条，升级后应自动补齐；
 *   U1 同步历史折叠：默认收起、位于页面最后一块、展开后限高内部滚动、
 *      后台刷新不抢焦点也不重置滚动；
 *   U2 前台检查间隔 3 分钟：可选、保存后落盘、重启后回显。
 *
 * 只读不改用户既有内容；仅使用合成标记。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launchDualInstances, launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const TARGET_SESSION = 'a33cc874-4150-4a03-bcb8-2a0a385ff277'
const runId = `round18-verify-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}

const dbPath = (label) => join(PERSISTENT_ROOT, `instance-${label}`, 'Vaults', 'baishou_agent.db')

function messageCount(label, sessionId) {
  if (!existsSync(dbPath(label))) return -1
  const db = new DatabaseSync(dbPath(label), { readOnly: true })
  try {
    const row = db
      .prepare('select count(*) as c from agent_messages where session_id = ?')
      .get(sessionId)
    return Number(row?.c ?? -1)
  } finally {
    db.close()
  }
}

function sessionFileMessageCount(label, sessionId) {
  const file = join(
    PERSISTENT_ROOT,
    `instance-${label}`,
    'Vaults',
    'Personal',
    'Sessions',
    `${sessionId}.json`
  )
  if (!existsSync(file)) return -1
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(data.messages) ? data.messages.length : -1
  } catch {
    return -1
  }
}

async function waitUntil(fn, { timeout = 60000, interval = 1000, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  step('timeout', `等待超时：${label}`)
  return false
}

/** 点击侧边栏里的「增量同步」并等待设置页渲染完成。 */
async function openIncrementalSyncPage(window) {
  const deadline = Date.now() + 30000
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
          { timeout: 15000 }
        )
        .then(() => true)
        .catch(() => false)
      if (ready) return true
    }
    await window.waitForTimeout(800)
  }
  throw new Error('未能打开「增量同步」设置页')
}

async function readU1Collapsed(window) {
  return window.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').includes('同步历史') && b.hasAttribute('aria-expanded')
    )
    if (!btn) return { found: false }
    // 卡片：触发条所在的 scopeCard
    let card = btn
    while (card && !String(card.className || '').includes('scopeCard')) {
      card = card.parentElement
    }
    const parent = card?.parentElement
    const isLast = !!(card && parent && parent.lastElementChild === card)
    return {
      found: true,
      expanded: btn.getAttribute('aria-expanded'),
      badge: (btn.textContent || '').trim(),
      isLast,
      hasCard: !!card
    }
  })
}

async function clickHistoryTrigger(window) {
  return window.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').includes('同步历史') && b.hasAttribute('aria-expanded')
    )
    btn?.click()
    return !!btn
  })
}

async function readHistoryState(window) {
  return window.evaluate(() => {
    const btn = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').includes('同步历史') && b.hasAttribute('aria-expanded')
    )
    const ul = [...document.querySelectorAll('ul')].find((u) =>
      (u.textContent || '').includes('上传')
    )
    const scroller = ul?.parentElement ?? null
    const style = scroller ? getComputedStyle(scroller) : null
    return {
      expanded: btn?.getAttribute('aria-expanded') ?? null,
      rows: ul ? ul.querySelectorAll('li').length : 0,
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
      scrollTop: scroller?.scrollTop ?? 0,
      overflowY: style?.overflowY ?? '',
      maxHeight: style?.maxHeight ?? '',
      focusedTag: document.activeElement?.tagName ?? ''
    }
  })
}

async function readPollInterval(window) {
  return window.evaluate(() => {
    const row = [...document.querySelectorAll('label')].find((l) =>
      (l.textContent || '').trim().startsWith('检查间隔')
    )
    const combo = row?.querySelector('[role="combobox"]')
    return {
      found: !!combo,
      text: (combo?.textContent || '').trim(),
      label: (row?.textContent || '').trim()
    }
  })
}

async function pickPollInterval(window, optionText) {
  const opened = await window.evaluate(() => {
    const row = [...document.querySelectorAll('label')].find((l) =>
      (l.textContent || '').trim().startsWith('检查间隔')
    )
    const combo = row?.querySelector('[role="combobox"]')
    combo?.click()
    return !!combo
  })
  if (!opened) return { picked: false, available: [] }
  await window.waitForTimeout(800)
  return window.evaluate((text) => {
    const options = [...document.querySelectorAll('[role="option"]')]
    const target = options.find((o) => (o.textContent || '').trim() === text)
    if (!target) return { picked: false, available: options.map((o) => (o.textContent || '').trim()) }
    target.click()
    return { picked: true, available: options.map((o) => (o.textContent || '').trim()) }
  }, optionText)
}

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

const results = {}

try {
  step('launch', `A/B 已启动（长期测试环境），报告目录 ${reports}`)

  // ---- C1：存量缺失消息的自动恢复 ----
  const fileA = sessionFileMessageCount('a', TARGET_SESSION)
  const fileB = sessionFileMessageCount('b', TARGET_SESSION)
  const dbBeforeA = messageCount('a', TARGET_SESSION)
  const dbBeforeB = messageCount('b', TARGET_SESSION)
  step('c1-db-before', `库里消息数：A=${dbBeforeA}，B=${dbBeforeB}（文件 A=${fileA} B=${fileB}）`)

  const bRecovered = await waitUntil(() => messageCount('b', TARGET_SESSION) >= fileB, {
    timeout: 90000,
    interval: 2000,
    label: 'B 端补齐缺失消息'
  })
  const dbAfterA = messageCount('a', TARGET_SESSION)
  const dbAfterB = messageCount('b', TARGET_SESSION)
  step('c1-db-after', `库里消息数：A=${dbAfterA}，B=${dbAfterB}（文件 A=${fileA} B=${fileB}）`)
  results.c1 = {
    fileA,
    fileB,
    dbBeforeA,
    dbBeforeB,
    dbAfterA,
    dbAfterB,
    recovered: dbAfterB === fileB,
    pass: dbAfterA === fileA && dbAfterB === fileB
  }
  step('c1-result', bRecovered ? 'B 端缺失消息已自动补齐' : 'B 端未在预期时间内补齐')

  // ---- U1：同步历史折叠 ----
  await openIncrementalSyncPage(a.window)
  const u1 = await readU1Collapsed(a.window)
  step('u1-collapsed', JSON.stringify(u1))

  await clickHistoryTrigger(a.window)
  await a.window.waitForTimeout(900)
  const u1Open = await readHistoryState(a.window)
  step('u1-expanded', JSON.stringify(u1Open))

  // 滚动到底部，等一轮后台刷新（页面每 30 秒刷新一次），确认不自动收起、不重置滚动
  const scrolled = await a.window.evaluate(() => {
    const ul = [...document.querySelectorAll('ul')].find((u) =>
      (u.textContent || '').includes('上传')
    )
    const list = ul?.parentElement
    if (!list) return 0
    list.scrollTop = Math.max(0, list.scrollHeight - list.clientHeight)
    return list.scrollTop
  })
  await a.window.waitForTimeout(35000)
  const afterRefresh = await readHistoryState(a.window)
  step('u1-refresh', `刷新前 scrollTop=${scrolled}；刷新后 ${JSON.stringify(afterRefresh)}`)
  results.u1 = {
    collapsedByDefault: u1.expanded === 'false',
    isLastBlock: u1.isLast,
    badge: u1.badge,
    expandedAfterClick: u1Open.expanded === 'true',
    rows: u1Open.rows,
    scrollable: u1Open.overflowY === 'auto' || u1Open.overflowY === 'scroll',
    limitedHeight: u1Open.maxHeight !== 'none' && u1Open.maxHeight !== '',
    scrollableContent: u1Open.scrollHeight >= u1Open.clientHeight,
    staysExpanded: afterRefresh.expanded === 'true',
    scrollPreserved: afterRefresh.scrollTop > 0,
    noFocusSteal: afterRefresh.focusedTag !== 'BUTTON'
  }

  // ---- U2：前台检查间隔 3 分钟 ----
  const beforeLabel = await readPollInterval(a.window)
  step('u2-before', JSON.stringify(beforeLabel))
  const optionPicked = await pickPollInterval(a.window, '3 分钟')
  step('u2-option', JSON.stringify(optionPicked))
  await a.window.waitForTimeout(1500)
  const afterLabel = await readPollInterval(a.window)
  step('u2-after', JSON.stringify(afterLabel))

  // 重启回显：正常退出 A 端再启动，读回检查间隔
  await a.close()
  const a2 = await launchPackagedInstance({
    label: 'A',
    userDataDir: join(PERSISTENT_ROOT, 'instance-a')
  })
  await a2.window.waitForTimeout(6000)
  await openIncrementalSyncPage(a2.window)
  const afterRestart = await readPollInterval(a2.window)
  step('u2-restart', JSON.stringify(afterRestart))
  results.u2 = {
    before: beforeLabel.text,
    optionAvailable: optionPicked.picked,
    options: optionPicked.available ?? [],
    after: afterLabel.text,
    afterRestart: afterRestart.text,
    saved: afterLabel.text === '3 分钟',
    restartEcho: afterRestart.text === '3 分钟'
  }
  await a2.window.screenshot({ path: join(reports, 'u2-after-restart.png') })

  await a2.window.screenshot({ path: join(reports, 'u1-u2-settings.png') })
  await b.window.screenshot({ path: join(reports, 'b.png') })
  await a2.close()
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(join(reports, 'result.json'), JSON.stringify(results, null, 2), 'utf8')
  step('report', `报告目录：${reports}`)
} finally {
  await closeAll()
}
