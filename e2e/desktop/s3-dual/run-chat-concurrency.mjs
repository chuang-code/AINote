#!/usr/bin/env node
/**
 * C2 聊天并发同步验证（长期 A/B，真实界面 + 真实同步链路）。
 *
 * 用法：node e2e/desktop/s3-dual/run-chat-concurrency.mjs [--mark 0824C]
 *
 * 流程：
 * 1. A 端新建对话并发第一条消息（含唯一标记），等模型回复；
 * 2. 等 B 端通过同步拿到同一会话并能打开；
 * 3. 两端在同一会话里「几乎同时」各发一条（A2 / B1），制造并发分叉；
 * 4. 观察两端是否自动合并：文件逐字节一致、库里消息 id 一致、消息不重复。
 *
 * 只用合成短标记，不改用户既有内容。
 */
import { readdirSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const mark = argValue('--mark', `0824${new Date().toISOString().slice(5, 10).replace('-', '')}C`)
const runId = `chat-concurrency-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}

const vaultRoot = (label) => join(PERSISTENT_ROOT, `instance-${label}`, 'Vaults')

function allSessionFiles(label) {
  const root = vaultRoot(label)
  let out = []
  let vaults = []
  try {
    vaults = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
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
      out.push({ full, id: file.replace(/\.json$/, ''), mtime: statSync(full).mtimeMs })
    }
  }
  return out
}

function readSession(label, id) {
  for (const f of allSessionFiles(label)) {
    if (f.id !== id) continue
    try {
      return JSON.parse(readFileSync(f.full, 'utf8'))
    } catch {
      return null
    }
  }
  return null
}

/**
 * 含标记的会话 id（两端都要能定位到同一会话）。
 * 以数据库为准：会话文件写入滞后于数据库落库，文件里可能还查不到刚发的消息。
 */
function findSessionByMark(label, needle) {
  const dbPath = join(vaultRoot(label), 'baishou_agent.db')
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return null
  }
  try {
    const rows = db
      .prepare(
        `select distinct p.session_id as id from agent_parts p
         join agent_sessions s on s.id = p.session_id
         where p.data like ?`
      )
      .all(`%${needle}%`)
    return rows.length > 0 ? rows[0].id : null
  } catch {
    return null
  } finally {
    db.close()
  }
}

function messageText(m) {
  if (typeof m?.text === 'string') return m.text
  return (m?.parts || [])
    .map((p) => (typeof p?.text === 'string' ? p.text : p?.data?.text || ''))
    .join('')
}

/** 库里的消息（含角色与文本），按 (order_index, created_at, id) 排序。 */
function dbMessages(label, sessionId) {
  const dbPath = join(vaultRoot(label), 'baishou_agent.db')
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch {
    return []
  }
  try {
    const rows = db
      .prepare(
        `select m.id as id, m.role as role, m.order_index as orderIndex, m.created_at as createdAt,
                (select group_concat(json_extract(p.data, '$.text'), '')
                   from agent_parts p
                  where p.message_id = m.id and json_extract(p.data, '$.text') is not null) as text
           from agent_messages m
          where m.session_id = ?
          order by m.order_index asc, m.created_at asc, m.id asc`
      )
      .all(sessionId)
    return rows.map((r) => ({ id: r.id, role: r.role, orderIndex: r.orderIndex, text: r.text || '' }))
  } catch {
    return []
  } finally {
    db.close()
  }
}

function dbMessageIds(label, sessionId) {
  return dbMessages(label, sessionId).map((m) => m.id)
}

/** 两端会话文件是否逐字节一致（文件缺失视为不一致）。 */
function sameSessionFile(labelA, labelB, sessionId) {
  try {
    const a = readFileSync(
      join(vaultRoot(labelA), 'Personal', 'Sessions', `${sessionId}.json`),
      'utf8'
    )
    const b = readFileSync(
      join(vaultRoot(labelB), 'Personal', 'Sessions', `${sessionId}.json`),
      'utf8'
    )
    return a === b
  } catch {
    return false
  }
}

async function waitUntil(fn, { timeout = 90000, interval = 1500, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, interval))
  }
  step('timeout', `等待超时：${label}`)
  return false
}

/** 在伙伴页新建对话并发送一条消息。 */
async function sendNewSession(instance, text) {
  const { window } = instance
  await dismissOverlays(window)
  await navigateTo(window, '伙伴')
  await window.waitForTimeout(1200)
  const newChat = window.getByRole('button', { name: /新建对话|新对话/ }).first()
  if (await newChat.isVisible().catch(() => false)) {
    await newChat.click()
    await window.waitForTimeout(1500)
  }
  return typeAndSend(window, text)
}

/** 在当前已打开的会话里发送一条消息（不新建会话）。 */
async function sendInCurrentSession(instance, text) {
  const { window } = instance
  await dismissOverlays(window)
  await navigateTo(window, '伙伴')
  await window.waitForTimeout(1000)
  return typeAndSend(window, text)
}

/** 只输入不发送，便于两端真正同时点击发送。 */
async function typeOnly(window, text) {
  const textarea = window.locator('textarea:visible').first()
  const editable = window.locator('[contenteditable="true"]:visible').last()
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await textarea.count()) {
      await textarea.click()
      await window.keyboard.type(text, { delay: 8 })
    } else {
      await editable.click()
      await window.keyboard.type(text, { delay: 8 })
    }
    await window.waitForTimeout(300)
    const read = await (await textarea.count()
      ? textarea.inputValue()
      : editable.innerText()
    ).catch(() => '')
    if ((read || '').includes(text.trim())) return true
    // 键入过程中编辑器可能被重建（新建会话时），清空后重打
    await window.keyboard.press('Control+A').catch(() => {})
    await window.keyboard.press('Delete').catch(() => {})
    await window.waitForTimeout(300)
  }
  return false
}

async function clickSend(window) {
  await window.getByRole('button', { name: '发送', exact: true }).click()
}

async function typeAndSend(window, text) {
  const typed = await typeOnly(window, text)
  const sentAt = Date.now()
  await clickSend(window)
  return { typed, sentAt }
}

/**
 * 打开指定会话。
 * 「伙伴」页侧栏只列最近会话，同步来的会话常常不在里面；
 * 顶栏「历史记录」弹层（会话管理）列出全部会话，标题元素点击后冒泡到列表项容器。
 * 以地址栏里的会话 id（#/chat/<id>）作为「确实打开了」的判据。
 */
async function openSessionById(instance, sessionId, needle) {
  const { window } = instance
  await dismissOverlays(window)
  await navigateTo(window, '伙伴')
  await window.waitForTimeout(1500)

  const hrefHasSession = async () => {
    const href = await window.evaluate(() => location.href)
    return href.includes(sessionId)
  }
  if (await hrefHasSession()) return true

  const history = window.getByRole('button', { name: /历史记录/ }).first()
  if (await history.isVisible().catch(() => false)) {
    await history.click()
    await window.waitForTimeout(1500)
  }
  // 弹层内的搜索框（注意别选到日记页的「搜索记忆」）
  const search = window.locator('input[placeholder*="搜索历史"]').first()
  if (await search.isVisible().catch(() => false)) {
    await search.fill(needle).catch(() => {})
    await window.waitForTimeout(1200)
  }

  for (let attempt = 0; attempt < 30; attempt += 1) {
    const clicked = await window.evaluate((text) => {
      const nodes = [...document.querySelectorAll('span,div,p,a,button')].filter((n) => {
        const own = (n.textContent || '').trim()
        if (!own.includes(text) || own.length > 60) return false
        const cls = n.className?.toString?.() || ''
        // 排除「时间/摘要」这类整行文本，只点标题
        return /title/i.test(cls) || own.length <= 20
      })
      if (nodes.length === 0) return false
      nodes.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)
      nodes[0].click()
      return true
    }, needle)
    if (clicked) {
      await window.waitForTimeout(1200)
      if (await hrefHasSession()) {
        await window.keyboard.press('Escape').catch(() => {})
        await window.waitForTimeout(800)
        return true
      }
    }
    await window.waitForTimeout(1500)
  }
  await window.keyboard.press('Escape').catch(() => {})
  return false
}

function summarize(json) {
  const messages = json?.messages || []
  const users = messages.filter((m) => m.role === 'user')
  const assistants = messages.filter((m) => m.role === 'assistant')
  return {
    total: messages.length,
    users: users.length,
    assistants: assistants.length,
    ids: messages.map((m) => m.id)
  }
}

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

const results = {}

try {
  step('launch', `A/B 已启动，标记=${mark}`)

  // 1) A 端新建会话并发送第一条
  // 每条消息只带一个 ASCII 标记（合成标记之间不插入第二个英文词），
  // 避免输入法在两个英文词之间吞字。
  const m1 = `同步验证 ${mark}1，请只回复收到`
  const first = await sendNewSession(a, m1)
  const typed1 = first.typed
  step('a1-sent', `A 端已发送：${m1}（键入校验=${typed1}）`)

  const aGotReply = await waitUntil(
    () => {
      const id = findSessionByMark('a', `${mark}1`)
      if (!id) return false
      return dbMessages('a', id).some(
        (m) => m.role === 'assistant' && m.text.trim().length > 0
      )
    },
    { timeout: 120000, label: 'A 端模型回复' }
  )
  step('a1-reply', aGotReply ? 'A 端已收到模型回复' : 'A 端未收到模型回复')

  // 2) 等 B 端同步到同一会话
  const bHasSession = await waitUntil(() => !!findSessionByMark('b', `${mark}1`), {
    timeout: 120000,
    label: 'B 端同步到该会话'
  })
  step('b-synced', bHasSession ? 'B 端已同步到该会话' : 'B 端未同步到该会话')

  // 3) B 端打开该会话
  const sessionId = findSessionByMark('a', `${mark}1`)
  step('session-id', `会话 id=${sessionId}`)
  const opened = await openSessionById(b, sessionId, `${mark}1`)
  step('b-opened', opened ? 'B 端已打开该会话' : 'B 端未能打开该会话')

  // 4) 两端在同一会话里几乎同时发送
  const mA2 = `同步验证 ${mark}2，请只回复收到`
  const mB1 = `同步验证 ${mark}3，请只回复收到`
  const typedA = await typeOnly(a.window, mA2)
  const typedB = await typeOnly(b.window, mB1)
  step('typed', `两端输入校验：A=${typedA} B=${typedB}`)
  // lead: 'a' 表示 A 领先 3 秒，'b' 表示 B 领先，'none' 表示近同时
  const lead = argValue('--lead', 'none')
  const leadMs = Number(argValue('--lead-ms', '3000'))
  const sentAt = Date.now()
  if (lead === 'a') {
    await clickSend(a.window)
    await new Promise((r) => setTimeout(r, leadMs))
    await clickSend(b.window)
  } else if (lead === 'b') {
    await clickSend(b.window)
    await new Promise((r) => setTimeout(r, leadMs))
    await clickSend(a.window)
  } else {
    await Promise.all([clickSend(a.window), clickSend(b.window)])
  }
  step('concurrent-sent', `并发发送完成（lead=${lead}），耗时 ${Date.now() - sentAt}ms`)

  // 5) 等两端收敛：文件逐字节一致，且库里消息 id 一致
  const converged = await waitUntil(
    () => {
      const dbA = dbMessages('a', sessionId)
      const dbB = dbMessages('b', sessionId)
      const ta = dbA.map((m) => m.text).join('\n')
      const tb = dbB.map((m) => m.text).join('\n')
      return (
        ta.includes(`${mark}2`) &&
        tb.includes(`${mark}2`) &&
        ta.includes(`${mark}3`) &&
        tb.includes(`${mark}3`)
      )
    },
    { timeout: 180000, interval: 2000, label: '两端合并收敛' }
  )
  step('converged', converged ? '两端库里都已包含双方消息' : '两端尚未同时包含双方消息')

  // 可选：续聊阶段（B 端再发一条 → A 端再发一条），验证旧消息与回复不消失
  const follow = args.includes('--follow')
  const followState = { enabled: follow, bReplied: null, converged: null, rowsA: null, rowsB: null }
  if (follow) {
    const mB2 = `同步验证 ${mark}4，请只回复收到`
    const mA3 = `同步验证 ${mark}5，请只回复收到`
    const typedB2 = await typeOnly(b.window, mB2)
    await clickSend(b.window)
    step('b-follow-sent', `B 端续聊已发送（键入校验=${typedB2}）`)
    const bReplied = await waitUntil(
      () => {
        const id = findSessionByMark('b', `${mark}4`)
        if (!id) return false
        return dbMessages('b', id).some(
          (m) => m.role === 'assistant' && m.text.trim().length > 0
        )
      },
      { timeout: 120000, label: 'B 端续聊的模型回复' }
    )
    step('b-follow-reply', bReplied ? 'B 端续聊已收到模型回复' : 'B 端续聊未收到模型回复')
    followState.bReplied = bReplied

    const typedA3 = await typeOnly(a.window, mA3)
    await clickSend(a.window)
    step('a-follow-sent', `A 端续聊已发送（键入校验=${typedA3}）`)

    const followConverged = await waitUntil(
      () => {
        const dbA = dbMessages('a', sessionId)
        const dbB = dbMessages('b', sessionId)
        const ta = dbA.map((m) => m.text).join('\n')
        const tb = dbB.map((m) => m.text).join('\n')
        return (
          ta.includes(`${mark}4`) &&
          tb.includes(`${mark}4`) &&
          ta.includes(`${mark}5`) &&
          tb.includes(`${mark}5`)
        )
      },
      { timeout: 180000, interval: 2000, label: '续聊后两端收敛' }
    )
    step('follow-converged', followConverged ? '续聊后两端都已包含双方新消息' : '续聊后两端未收敛')
    followState.converged = followConverged
    await new Promise((r) => setTimeout(r, 15000))
    const followRowsA = dbMessages('a', sessionId)
    const followRowsB = dbMessages('b', sessionId)
    step(
      'follow-count',
      `续聊后消息数：A 文件= ${JSON.stringify(summarize(readSession('a', sessionId)).total)} 库=${
        followRowsA.length
      }，B 文件= ${JSON.stringify(summarize(readSession('b', sessionId)).total)} 库=${followRowsB.length}`
    )
    followState.rowsA = followRowsA.length
    followState.rowsB = followRowsB.length
  }

  // 再等一轮同步，让库也跟着补齐
  await new Promise((r) => setTimeout(r, 20000))

  // UI 层核对：两端当前页面上双方的消息都在，且各出现一次
  const uiMarkers = {}
  for (const [label, instance] of [
    ['A', a],
    ['B', b]
  ]) {
    const text = await instance.window
      .evaluate(() => document.body.innerText || '')
      .catch(() => '')
    const count = (needle) => text.split(needle).length - 1
    uiMarkers[label] = {
      A1: count(`${mark}1`),
      A2: count(`${mark}2`),
      B1: count(`${mark}3`)
    }
  }
  step('ui-markers', `界面上的标记出现次数：${JSON.stringify(uiMarkers)}`)

  const jsonA = readSession('a', sessionId)
  const jsonB = readSession('b', sessionId)
  const sumA = summarize(jsonA)
  const sumB = summarize(jsonB)
  const dbRowsA = dbMessages('a', sessionId)
  const dbRowsB = dbMessages('b', sessionId)
  const dbA = dbRowsA.map((m) => m.id)
  const dbB = dbRowsB.map((m) => m.id)

  const userTextsA = dbRowsA.filter((m) => m.role === 'user').map((m) => m.text)
  const userTextsB = dbRowsB.filter((m) => m.role === 'user').map((m) => m.text)
  const countMarker = (list, needle) => list.filter((t) => t.includes(needle)).length
  const dbUserA = dbRowsA.filter((m) => m.role === 'user').length
  const dbAssistantA = dbRowsA.filter((m) => m.role === 'assistant').length
  const dbUserB = dbRowsB.filter((m) => m.role === 'user').length
  const dbAssistantB = dbRowsB.filter((m) => m.role === 'assistant').length

  const resultsObj = {
    sessionId,
    converged,
    fileA: sumA,
    fileB: sumB,
    dbA: dbA.length,
    dbB: dbB.length,
    dbUsersA: dbUserA,
    dbAssistantsA: dbAssistantA,
    dbUsersB: dbUserB,
    dbAssistantsB: dbAssistantB,
    dbIdsEqual:
      dbA.length === dbB.length &&
      dbA.every((id) => dbB.includes(id)) &&
      dbA.length === sumA.ids.length,
    filesIdentical: sameSessionFile('a', 'b', sessionId),
    userMarkersA: {
      A1: countMarker(userTextsA, `${mark}1`),
      A2: countMarker(userTextsA, `${mark}2`),
      B1: countMarker(userTextsA, `${mark}3`)
    },
    userMarkersB: {
      A1: countMarker(userTextsB, `${mark}1`),
      A2: countMarker(userTextsB, `${mark}2`),
      B1: countMarker(userTextsB, `${mark}3`)
    },
    uiMarkers
  }
  resultsObj.follow = followState
  resultsObj.pass =
    resultsObj.converged &&
    resultsObj.filesIdentical &&
    resultsObj.dbIdsEqual &&
    resultsObj.userMarkersA.A2 === 1 &&
    resultsObj.userMarkersA.B1 === 1 &&
    resultsObj.userMarkersB.A2 === 1 &&
    resultsObj.userMarkersB.B1 === 1 &&
    dbUserA === dbAssistantA &&
    dbUserB === dbAssistantB &&
    uiMarkers.A.A2 >= 1 &&
    uiMarkers.A.B1 >= 1 &&
    uiMarkers.B.A2 >= 1 &&
    uiMarkers.B.B1 >= 1 &&
    (!followState.enabled || (followState.bReplied && followState.converged))
  Object.assign(results, resultsObj)
  step('result', JSON.stringify(resultsObj))

  await a.window.screenshot({ path: join(reports, 'a.png') })
  await b.window.screenshot({ path: join(reports, 'b.png') })
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(join(reports, 'result.json'), JSON.stringify(results, null, 2), 'utf8')
  step('report', `报告目录：${reports}`)
} catch (e) {
  step('error', String(e))
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  throw e
} finally {
  await closeAll()
}
