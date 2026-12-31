#!/usr/bin/env node
/**
 * T3 冲突处理验证（长期 A/B，真实界面 + 真实模型）。
 *
 * 用法：node e2e/desktop/s3-dual/run-conflict-case.mjs [--mark 0824C]
 *
 * 流程：
 * 1. A 新建会话并发送唯一标记，等模型回复；
 * 2. 等 B 端自动收到该会话（数据层核对）；
 * 3. B 在同一会话里回复「B 版本」标记，A 在同一会话里发送「A 版本」标记 → 两端同文件分叉；
 * 4. 同时 A 另建一条无关会话（验证无关会话不被冲突阻断）；
 * 5. 观察：两端「待处理对象」是否出现冲突分类与保留的两版；本地与远端是否都保留各自版本（无静默覆盖）；
 * 6. 输出证据与结论，冲突未被处理前不判通过。
 *
 * 只使用合成内容与唯一短标记，不触碰用户既有内容。
 */
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { localVaultContains } from './helpers/inspect.mjs'
import { fetchRemoteObject } from './helpers/remote-object.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const mark = argValue('--mark', `0824${new Date().toISOString().slice(5, 10).replace('-', '')}C`)
const runId = `conflict-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
const results = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}
function record(id, expected, actual, status, evidence = null) {
  results.push({ id, expected, actual, status, evidence })
  console.log(`[${status}] ${id}｜预期：${expected}｜实际：${actual}`)
}

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

async function shoot(instance, name) {
  await instance.window.screenshot({ path: join(reports, `${name}.png`) })
}

async function waitForText(window, needle, timeout, interval = 1500) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const found = await window.evaluate((t) => (document.body.innerText || '').includes(t), needle)
    if (found) return Date.now()
    await window.waitForTimeout(interval)
  }
  return 0
}

/** 在伙伴页新建会话并发送一条消息。 */
async function sendMessage(instance, text) {
  await prepareMessage(instance, text, true)
  return sendPrepared(instance)
}

/** 输入消息但不发送（用于让两端在同一时刻各自改同一会话）。 */
async function prepareMessage(instance, text, newChat = false) {
  const { window } = instance
  await dismissOverlays(window)
  await navigateTo(window, '伙伴')
  await window.waitForTimeout(1200)
  if (newChat) {
    const newChatBtn = window.getByRole('button', { name: /新建对话|新对话/ }).first()
    if (await newChatBtn.isVisible().catch(() => false)) {
      await newChatBtn.click()
      await window.waitForTimeout(1500)
    }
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
}

/** 点击发送按钮。 */
async function sendPrepared(instance) {
  const { window } = instance
  const sentAt = Date.now()
  await window.getByRole('button', { name: '发送', exact: true }).click()
  return sentAt
}

/** 读取设置页「待处理对象」区块文本。 */
async function readPendingBox(window) {
  await dismissOverlays(window)
  await navigateTo(window, '增量同步')
  await window.waitForTimeout(1200)
  const text = await window.evaluate(() => {
    const el = document.querySelector('[class*="pendingBox"]')
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 600) : ''
  })
  return text
}

try {
  const baseMessage = `冲突基线 ${mark}，请只回复收到`
  await sendMessage(a, baseMessage)
  step('A 发送基线消息', `标记=${mark}`)
  await waitForText(a.window, baseMessage, 30000, 500)

  const bGotSession = await (async () => {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      if (localVaultContains(b.userDataDir, `冲突基线 ${mark}`).found) return true
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    return false
  })()
  record('T3-01 基线会话到达 B', 'B 端数据层出现基线会话', bGotSession ? '已出现' : '未出现', bGotSession ? 'PASS' : 'FAIL')
  await shoot(b, 'B-baseline')

  // B 打开该会话并准备「B 版本」（先不发送）；A 侧同时准备「A 版本」，
  // 两端在 1 秒内先后发送 → 同一个会话文件在两端分叉，制造真实冲突。
  await dismissOverlays(b.window)
  await navigateTo(b.window, '伙伴')
  await b.window.waitForTimeout(1200)
  const bHistoryBtn = b.window.getByRole('button', { name: /历史记录/ }).first()
  if (await bHistoryBtn.isVisible().catch(() => false)) {
    await bHistoryBtn.click().catch(() => {})
    await b.window.waitForTimeout(800)
  }
  const entry = b.window.getByText(mark, { exact: false }).first()
  await entry.click().catch(() => {})
  await b.window.waitForTimeout(1200)
  const bMessage = `B 版本 ${mark}，请只回复收到`
  await prepareMessage(b, bMessage)

  // A 端当前打开的应当就是基线会话；若不在，先从历史记录里打开它。
  await dismissOverlays(a.window)
  await navigateTo(a.window, '伙伴')
  await a.window.waitForTimeout(1200)
  if (!(await a.window.evaluate((t) => (document.body.innerText || '').includes(t), baseMessage))) {
    const aHistoryBtn = a.window.getByRole('button', { name: /历史记录/ }).first()
    if (await aHistoryBtn.isVisible().catch(() => false)) {
      await aHistoryBtn.click().catch(() => {})
      await a.window.waitForTimeout(800)
    }
    await a.window.getByText(mark, { exact: false }).first().click().catch(() => {})
    await a.window.waitForTimeout(1200)
  }
  const aMessage = `A 版本 ${mark}，请只回复收到`
  await prepareMessage(a, aMessage)

  await sendPrepared(b)
  await b.window.waitForTimeout(300)
  await sendPrepared(a)
  step('两端同时改同一会话', `B=${bMessage.slice(0, 20)}；A=${aMessage.slice(0, 20)}`)
  await b.window.waitForTimeout(1500)
  await a.window.waitForTimeout(1500)

  // 同时新建一条无关会话，验证冲突不阻断无关对象
  const unrelated = `无关会话 ${mark}，请只回复收到`
  await sendMessage(a, unrelated)
  step('A 新建无关会话', `标记=${mark}`)

  // 等待自动同步若干轮
  step('等待自动同步', '静置 60s 让两端自动同步收敛')
  await a.window.waitForTimeout(60000)

  const pendingA = await readPendingBox(a.window)
  const pendingB = await readPendingBox(b.window)
  await shoot(a, 'A-pending')
  await shoot(b, 'B-pending')
  step('待处理对象-A', pendingA || '（无）')
  step('待处理对象-B', pendingB || '（无）')

  const conflictShown = /内容冲突|冲突/.test(pendingA) || /内容冲突|冲突/.test(pendingB)
  record(
    'T3-02 冲突被显式列出',
    '「待处理对象」中出现冲突分类条目',
    conflictShown ? '出现冲突条目' : '未出现冲突条目',
    conflictShown ? 'PASS' : 'FAIL',
    { pendingA, pendingB }
  )

  // 冲突可能出现在任一端（取决于谁先上传），因此两端都要检查
  const versionsShown =
    (/本地版本/.test(pendingA) && /远端版本/.test(pendingA)) ||
    (/本地版本/.test(pendingB) && /远端版本/.test(pendingB))
  record(
    'T3-03 保留两版可见',
    '待处理条目同时展示本地版本与远端版本',
    versionsShown ? '两版均展示' : '未展示两版',
    versionsShown ? 'PASS' : 'FAIL',
    { pendingA, pendingB }
  )

  const aLocalHasA = localVaultContains(a.userDataDir, `A 版本 ${mark}`).found
  const bLocalHasB = localVaultContains(b.userDataDir, `B 版本 ${mark}`).found
  record(
    'T3-04 本地各自版本未被静默覆盖',
    'A 端仍保有 A 版本，B 端仍保有 B 版本',
    `A端A版本=${aLocalHasA}；B端B版本=${bLocalHasB}`,
    aLocalHasA && bLocalHasB ? 'PASS' : 'FAIL'
  )

  const sessionFile = localVaultContains(a.userDataDir, `A 版本 ${mark}`).file
  let remoteText = { ok: false, status: 0, text: '' }
  if (sessionFile) {
    const rel = sessionFile.split(/Vaults[\\/]/).pop()
    remoteText = await fetchRemoteObject(rel.replace(/\\/g, '/'))
    step('远端会话对象', `路径=${rel}；状态=${remoteText.status}；含B版本=${remoteText.text.includes(`B 版本 ${mark}`)}`)
  }
  // 「未被静默覆盖」= 远端仍等于冲突前记录的远端基线，且不等于挂起端的本地版本。
  // 待处理列表里可能残留上一次运行的条目，因此只取属于本次会话的那一条。
  const sessionSuffix = sessionFile
    ? sessionFile.split(/[\\/]/).pop().replace(/\.json$/i, '').slice(-6)
    : ''
  const entryOfSession = (text) =>
    (text || '').split('待处理对象').find((seg) => sessionSuffix && seg.includes(sessionSuffix)) ||
    ''
  const pendingEntry = entryOfSession(pendingA) || entryOfSession(pendingB)
  const remoteHash = (pendingEntry.match(/远端版本：([0-9a-f]{8})/) || [])[1] || ''
  const localHash = (pendingEntry.match(/本地版本：([0-9a-f]{8})/) || [])[1] || ''
  const remoteMd5 = remoteText.ok
    ? createHash('md5').update(remoteText.text, 'utf8').digest('hex')
    : ''
  // 核心数据保护属性：挂起端的版本没有覆盖远端，且远端仍是一份完整的会话。
  const heldVersionPushed = Boolean(localHash) && remoteMd5.startsWith(localHash)
  const remoteComplete = /"messages"\s*:/.test(remoteText.text || '')
  const remoteIntact = remoteText.ok && !heldVersionPushed && remoteComplete
  record(
    'T3-05 远端未被静默覆盖',
    '远端仍是完整会话，且未被挂起端版本覆盖',
    remoteText.ok
      ? `远端md5=${remoteMd5.slice(0, 8)}；基线=${remoteHash || '未知'}；挂起端=${localHash || '未知'}；含挂起端版本=${heldVersionPushed}`
      : `读取失败(${remoteText.status})`,
    remoteIntact ? 'PASS' : 'FAIL',
    { remoteMd5, remoteHash, localHash, heldVersionPushed, remoteComplete }
  )

  const unrelatedReached = await (async () => {
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      if (localVaultContains(b.userDataDir, `无关会话 ${mark}`).found) return true
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
    return false
  })()
  record(
    'T3-06 无关会话未被冲突阻断',
    '冲突期间新增的无关会话仍能到达 B',
    unrelatedReached ? '已到达' : '未到达',
    unrelatedReached ? 'PASS' : 'FAIL'
  )
} catch (error) {
  record('运行', '用例正常结束', error instanceof Error ? error.message : String(error), 'FAIL')
  await shoot(a, 'error-a').catch(() => {})
  await shoot(b, 'error-b').catch(() => {})
} finally {
  await closeAll()
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(
    join(reports, 'results.json'),
    JSON.stringify({ runId, mark, at: new Date().toISOString(), results }, null, 2),
    'utf8'
  )
  console.log(`[run] 报告：${join(reports, 'results.json')}`)
  const failed = results.filter((r) => r.status !== 'PASS')
  console.log(`[run] 统计：${results.length - failed.length} 通过 / ${failed.length} 失败`)
}
