#!/usr/bin/env node
/**
 * 长期 A/B 真实聊天验证（T2 / W1 核心）+ T3 状态可见性抽查。
 *
 * 用法：node e2e/desktop/s3-dual/run-longterm-chat.mjs [--mark 0821A] [--wait 90]
 *
 * 流程（全部真实点击，不手动点同步、不切页刷新）：
 * 1. 启动长期 A/B（复用已配置好的 S3 与在线模型）；
 * 2. 记录两端「增量同步」页的自动同步状态；
 * 3. A 在伙伴入口新建对话，发送唯一短标记消息，等待模型回复（数据层核验，避免用户消息自身含关键词造成误判）；
 * 4. B 停在「伙伴」页，观察会话列表是否自动出现该会话（记录可见耗时），点开会话核对消息正文；
 * 5. 若 B 已看到，B 回复一句，观察 A 当前会话是否自动更新；
 * 6. 抽查右上角同步浮层与同步历史抽屉（T3）。
 */
import { mkdirSync, writeFileSync, readdirSync, statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { readS3StatusText, readSyncLogs } from './helpers/inspect.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const mark = argValue('--mark', `0821${new Date().toISOString().slice(5, 10).replace('-', '')}`)
const waitSeconds = Number(argValue('--wait', '90'))
/**
 * 启动后先静置的秒数。冷启动阶段（首次扫描、首次对齐、页面初始化）会占用主线程，
 * 在这段时间内发送的消息不代表稳定期体验，因此默认留出静置窗口。
 */
const settleSeconds = Number(argValue('--settle', '30'))
const runId = `longterm-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}

console.log(`[run] runId=${runId} 标记=${mark} 等待窗=${waitSeconds}s`)

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

async function shoot(instance, name) {
  await instance.window.screenshot({ path: join(reports, `${name}.png`) })
}

async function readS3State(instance) {
  await navigateTo(instance.window, '增量同步')
  await instance.window.waitForTimeout(800)
  const text = await readS3StatusText(instance.window)
  return text
}

/** 在伙伴页新建对话并发送一条消息，返回发送时刻。 */
async function sendMessage(instance, text) {
  const { window } = instance
  await dismissOverlays(window)
  await navigateTo(window, '伙伴')
  await window.waitForTimeout(1200)
  const newChat = window.getByRole('button', { name: /新建对话|新对话/ }).first()
  if (await newChat.isVisible().catch(() => false)) {
    await newChat.click()
    await window.waitForTimeout(1500)
  }
  const textarea = window.locator('textarea:visible').first()
  const editable = window.locator('[contenteditable="true"]:visible').last()
  if (await textarea.count()) {
    await textarea.click()
    await window.keyboard.type(text, { delay: 10 })
  } else {
    await editable.click()
    await window.keyboard.type(text, { delay: 10 })
  }
  await window.waitForTimeout(300)
  const sentAt = Date.now()
  await window.getByRole('button', { name: '发送', exact: true }).click()
  return sentAt
}

/** 等待页面出现指定文本。 */
async function waitForText(window, needle, timeout, interval = 1500) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const found = await window.evaluate(
      (text) => (document.body.innerText || '').includes(text),
      needle
    )
    if (found) return Date.now()
    await window.waitForTimeout(interval)
  }
  return 0
}

/** 忽略空白差异的等待（会话标题里空格可能被去掉，如「同步验证0824E回声」）。 */
async function waitForTextLoose(window, needle, timeout, interval = 1500) {
  const deadline = Date.now() + timeout
  const target = needle.replace(/\s+/g, '')
  while (Date.now() < deadline) {
    const found = await window.evaluate(
      (text) => (document.body.innerText || '').replace(/\s+/g, '').includes(text),
      target
    )
    if (found) return Date.now()
    await window.waitForTimeout(interval)
  }
  return 0
}

/** 最新的会话文件（按修改时间），用于只读核验模型是否真的回复。 */
function latestSessionFile(userDataDir) {
  const root = join(userDataDir, 'Vaults')
  let best = null
  let vaults = []
  try {
    vaults = readdirSync(root, { withFileTypes: true })
  } catch {
    return null
  }
  for (const vault of vaults) {
    if (!vault.isDirectory()) continue
    const dir = join(root, vault.name, 'Sessions')
    let files = []
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      const full = join(dir, file)
      const mtime = statSync(full).mtimeMs
      if (!best || mtime > best.mtime) best = { full, mtime }
    }
  }
  return best?.full ?? null
}

/** 只读核验：最新会话里是否已有非空助手回复。 */
async function waitForAssistantReply(userDataDir, timeout) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const file = latestSessionFile(userDataDir)
    if (file) {
      try {
        const json = JSON.parse(readFileSync(file, 'utf8'))
        const texts = (json.messages || [])
          .filter((m) => m.role === 'assistant')
          .map((m) => (m.parts || []).map((p) => p.data?.text || '').join(''))
          .filter((text) => text.trim().length > 0)
        if (texts.length) return { at: Date.now(), text: texts[texts.length - 1].slice(0, 120) }
      } catch {
        /* 文件可能正在写入，下一轮再读 */
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  return null
}

/** T3：读取右上角同步浮层文本（悬停展开）。 */
async function readSyncPopover(window) {
  const button = window.locator('button[class*="syncButton"]').first()
  if (!(await button.isVisible().catch(() => false))) return ''
  await button.hover().catch(() => {})
  await window.waitForTimeout(600)
  const text = await window.evaluate(() => {
    const nodes = [...document.querySelectorAll('div')].filter((el) => {
      const style = window.getComputedStyle(el)
      return style.display !== 'none' && style.visibility !== 'hidden' && /最近检查|当前原因|待处理/.test(el.textContent || '')
    })
    const hit = nodes.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0]
    return hit ? (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  })
  return text
}

/** T3：打开同步历史抽屉并读取条目数。 */
async function readHistoryDrawer(window) {
  const syncButton = window.locator('button[class*="syncButton"]').first()
  await syncButton.hover().catch(() => {})
  await window.waitForTimeout(400)
  const trigger = window.getByRole('button', { name: /同步历史/ }).first()
  if (!(await trigger.isVisible().catch(() => false))) return { opened: false, text: '' }
  await trigger.click().catch(() => {})
  await window.waitForTimeout(800)
  const text = await window.evaluate(() => {
    const nodes = [...document.querySelectorAll('aside,div')].filter((el) =>
      /同步历史/.test(el.textContent || '')
    )
    const hit = nodes.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0]
    return hit ? (hit.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400) : ''
  })
  return { opened: true, text }
}

try {
  for (const instance of [a, b]) {
    const state = await readS3State(instance)
    step(`S3 状态-${instance.label}`, state || '（无状态文本）')
    await shoot(instance, `${instance.label}-s3-state`)
  }

  const message = `同步验证 ${mark}，请只回复收到`
  if (settleSeconds > 0) {
    step('静置等待', `${settleSeconds}s（避开冷启动阶段）`)
    await a.window.waitForTimeout(settleSeconds * 1000)
  }
  const sentAt = await sendMessage(a, message)
  step('A 发送消息', `标记=${mark}`)
  await shoot(a, 'A-sent')

  const visibleAt = await waitForText(a.window, message, 30000, 500)
  step('A 消息上屏', visibleAt ? `可见耗时=${visibleAt - sentAt}ms` : '未观测到消息上屏')

  const reply = await waitForAssistantReply(a.userDataDir, 120000)
  step('A 模型回复', reply ? `耗时=${reply.at - sentAt}ms；内容片段=${reply.text}` : '120s 内未观测到回复')

  // B 停留在「伙伴」页，打开「历史记录」观察新会话是否自动出现（不刷新页面）
  await dismissOverlays(b.window)
  await navigateTo(b.window, '伙伴')
  await b.window.waitForTimeout(1500)
  const historyBtn = b.window.getByRole('button', { name: /历史记录/ }).first()
  if (await historyBtn.isVisible().catch(() => false)) {
    await historyBtn.click().catch(() => {})
    await b.window.waitForTimeout(1000)
    step('B 打开历史记录', '已进入会话历史列表')
  } else {
    step('B 打开历史记录', '未找到「历史记录」入口')
  }
  const listSeenAt = await waitForText(b.window, mark, waitSeconds * 1000, 2000)
  step(
    'B 会话列表自动出现',
    listSeenAt ? `可见耗时=${listSeenAt - sentAt}ms` : `等待 ${waitSeconds}s 内未自动出现`
  )
  await shoot(b, 'B-observed')

  if (listSeenAt) {
    const entry = b.window.getByText(mark, { exact: false }).first()
    await entry.click().catch(() => {})
    await b.window.waitForTimeout(1500)
    const bodySeenAt = await waitForText(b.window, message, 30000, 1000)
    step('B 会话正文可见', bodySeenAt ? `可见耗时=${bodySeenAt - sentAt}ms` : '未观测到正文')
    await shoot(b, 'B-opened')

    const echo = `同步验证 ${mark} 回声，请只回复收到`
    const bSentAt = await sendMessage(b, echo)
    step('B 回复', `标记=${mark} 回声`)
    // B 端这次是新会话，A 端当前打开的是另一个会话，不会自动变内容；
    // W1 的要求是「新会话在对端自动出现」，因此检查 A 的会话历史列表。
    await dismissOverlays(a.window)
    await navigateTo(a.window, '伙伴')
    await a.window.waitForTimeout(800)
    const aHistoryBtn = a.window.getByRole('button', { name: /历史记录/ }).first()
    if (await aHistoryBtn.isVisible().catch(() => false)) {
      await aHistoryBtn.click().catch(() => {})
      await a.window.waitForTimeout(800)
    }
    const aGotAt = await waitForTextLoose(a.window, `${mark} 回声`, waitSeconds * 1000, 2000)
    step(
      'A 会话列表自动出现(B 新会话)',
      aGotAt ? `可见耗时=${aGotAt - bSentAt}ms` : `等待 ${waitSeconds}s 内未自动出现`
    )
    await shoot(a, 'A-got-b-reply')
    await a.window.keyboard.press('Escape').catch(() => {})
  }

  for (const instance of [a, b]) {
    const state = await readS3State(instance)
    step(`S3 状态(后)-${instance.label}`, state || '（无状态文本）')
  }

  // 同步日志：定位该会话文件首次落地到对端的时间
  for (const [instance, dir] of [
    [a, a.userDataDir],
    [b, b.userDataDir]
  ]) {
    const logs = readSyncLogs(dir)
    const recent = logs.slice(-6).map((log) => ({
      at: log.completedAt ?? log.startedAt,
      trigger: log.trigger ?? log.direction,
      uploaded: log.summary?.uploaded ?? 0,
      downloaded: log.summary?.downloaded ?? 0,
      outcome: log.outcome ?? (log.success ? 'ok' : 'failed')
    }))
    step(`同步日志-${instance.label}`, JSON.stringify(recent))
  }

  for (const instance of [a, b]) {
    await dismissOverlays(instance.window)
    const popover = await readSyncPopover(instance.window)
    step(`同步浮层-${instance.label}`, popover || '（未读到浮层文本）')
    await shoot(instance, `${instance.label}-popover`)
    const history = await readHistoryDrawer(instance.window)
    step(`同步历史-${instance.label}`, history.opened ? history.text || '（空）' : '（未找到入口）')
    await shoot(instance, `${instance.label}-history`)
    await instance.window.keyboard.press('Escape').catch(() => {})
  }
} catch (error) {
  step('运行', error instanceof Error ? error.message : String(error))
  await shoot(a, 'error-a').catch(() => {})
  await shoot(b, 'error-b').catch(() => {})
} finally {
  await closeAll()
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  console.log(`[run] 时间线：${join(reports, 'timeline.txt')}`)
}
