#!/usr/bin/env node
/**
 * 第 20 次包：长期 A/B 升级后核验 + 聊天快速同步回归。
 *
 * 用法：node e2e/desktop/s3-dual/run-round20-ab-verify.mjs [--mark 0824Z] [--wait 120]
 *
 * 覆盖：
 * - A1 两端构建号 = 升级后的包（旧设置、历史、构建号都保留）；
 * - A2 两端旧 S3 配置与同步设置（保存等待、定时间隔、快速同步开关）仍在；
 * - A3 两端旧同步历史仍可读；
 * - C1 聊天双向：A 的短消息在 B 端自动出现且只出现一次，B 的回声在 A 端自动出现且只出现一次。
 *
 * 约束：只使用合成短标记；报告只写相对路径、构建号、耗时与状态，不写正文与密钥。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { readSyncLogs } from './helpers/inspect.mjs'
import { PERSISTENT_ROOT, ensureDir, readPackBuildInfo } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  const inline = args.find((item) => item.startsWith(`${name}=`))
  return inline ? inline.slice(name.length + 1) : fallback
}
const mark = argValue('--mark', `0824${new Date().toISOString().slice(8, 10)}${new Date().getHours()}`)
const waitSeconds = Number(argValue('--wait', '120'))
const settleSeconds = Number(argValue('--settle', '25'))
const runId = `round20-ab-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const results = []
const timeline = []
function step(detail) {
  const line = `[${new Date().toISOString()}] ${detail}`
  timeline.push(line)
  console.log(line)
}
function record(id, expected, actual, status, evidence = null) {
  results.push({ id, expected, actual, status, evidence })
  console.log(`[${status}] ${id}｜预期：${expected}｜实际：${actual}`)
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/* ────────────────────────── 界面助手 ────────────────────────── */

/** 标题栏上的实例与构建号（形如「测试端 A · #ab3e996-20261224T094228」）。 */
async function readBuildBadge(window) {
  const text = await window.evaluate(() => document.body.innerText || '')
  const hit = /测试端\s*([AB])\s*·\s*#([^\s]+)/.exec(text)
  return hit ? { label: hit[1], buildTag: hit[2] } : null
}

/** 读取某个标签旁下拉框的回显文本。 */
async function readSelectEcho(window, labelText) {
  return window.evaluate((keyword) => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    for (const label of document.querySelectorAll('label')) {
      if (!visible(label)) continue
      if (!(label.textContent || '').includes(keyword)) continue
      const combo = label.querySelector('[role="combobox"]')
      if (combo) return (combo.textContent || '').replace(/\s+/g, ' ').trim()
    }
    return ''
  }, labelText)
}

/** 读取某个标签旁开关的勾选状态。 */
async function readSwitchState(window, labelText) {
  return window.evaluate((keyword) => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const hasBox = (label) => !!label.querySelector('input[type="checkbox"]')
    const candidates = [...document.querySelectorAll('label')]
    for (const label of candidates) {
      if (!visible(label)) continue
      if (!hasBox(label)) continue
      if ((label.textContent || '').trim() !== keyword) continue
      return label.querySelector('input[type="checkbox"]').checked ? 'on' : 'off'
    }
    for (const label of candidates) {
      if (!visible(label)) continue
      if (!hasBox(label)) continue
      const owner = label.parentElement
      const ownerText = (owner?.textContent || '').trim()
      if (ownerText !== keyword) continue
      return label.querySelector('input[type="checkbox"]').checked ? 'on' : 'off'
    }
    return 'missing'
  }, labelText)
}

/** 读取 S3 表单里的端点/桶/前缀（只判断是否仍在，不落报告原文）。 */
async function readS3FormState(window) {
  return window.evaluate(() => {
    const texts = [...document.querySelectorAll('input[type="text"]')]
      .filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      .map((el) => el.value)
    const passwords = [...document.querySelectorAll('input[type="password"]')].filter((el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
    return {
      endpointFilled: (texts[0] || '').trim().length > 0,
      bucketFilled: (texts[1] || '').trim().length > 0,
      prefixFilled: (texts[3] || '').trim().length > 0,
      secretFilled: passwords.length > 0 && (passwords[0]?.value || '').length > 0
    }
  })
}

/** 打开同步历史面板，统计可见条目数。 */
async function readHistoryPanel(window) {
  await dismissOverlays(window)
  const trigger = window.getByRole('button', { name: /同步历史/ }).first()
  if (!(await trigger.isVisible().catch(() => false))) return { opened: false, count: 0, text: '' }
  await trigger.click().catch(() => {})
  await window.waitForTimeout(1200)
  const text = await window.evaluate(() => {
    const nodes = [...document.querySelectorAll('aside,div,section')].filter((el) =>
      /同步历史/.test(el.textContent || '')
    )
    const hit = nodes.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)[0]
    return hit ? (hit.textContent || '').replace(/\s+/g, ' ').trim() : ''
  })
  const count = await window.evaluate(() => {
    const panels = [...document.querySelectorAll('aside,div')].filter((el) =>
      /同步历史/.test(el.textContent || '')
    )
    const hit = panels.sort((a, b) => (b.textContent || '').length - (a.textContent || '').length)[0]
    if (!hit) return 0
    return hit.querySelectorAll('li,button').length
  })
  await window.keyboard.press('Escape').catch(() => {})
  return { opened: true, count, text: text.slice(0, 200) }
}

/* ────────────────────────── 聊天助手 ────────────────────────── */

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
  // 输入区是 contenteditable 的 textbox（CSS 模块类名会被 hash 化，只用结构属性定位）
  const editor = window
    .locator('[data-desktop-input-bar] [role="textbox"][contenteditable="true"]:visible')
    .first()
  const textarea = window.locator('textarea:visible').first()
  if (await editor.count()) {
    await editor.click()
    await window.keyboard.type(text, { delay: 10 })
  } else if (await textarea.count()) {
    await textarea.click()
    await window.keyboard.type(text, { delay: 10 })
  } else {
    throw new Error('未找到伙伴页输入框')
  }
  await window.waitForTimeout(300)
  const sentAt = Date.now()
  await window.getByRole('button', { name: '发送', exact: true }).click()
  return sentAt
}

/** 统计页面上标记出现的次数（用于「只出现一次」判定）。 */
async function countMarker(window, needle) {
  return window.evaluate((text) => {
    const body = document.body.innerText || ''
    const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const hits = body.match(new RegExp(escaped, 'g'))
    return hits ? hits.length : 0
  }, needle)
}

async function waitForMarker(window, needle, timeout, interval = 1500) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const count = await countMarker(window, needle)
    if (count > 0) return { at: Date.now(), count }
    await window.waitForTimeout(interval)
  }
  return { at: 0, count: 0 }
}

/** 等页面同时出现多个标记（AutoTitler 会把标点与空格去掉，单一 needle 会误判）。 */
async function waitForAllMarkers(window, needles, timeout, interval = 1500) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const counts = []
    for (const needle of needles) counts.push(await countMarker(window, needle))
    if (counts.every((c) => c > 0)) return { at: Date.now(), counts }
    await window.waitForTimeout(interval)
  }
  return { at: 0, counts: [] }
}

/**
 * 只读核验：会话正文里带该标记的「用户消息」条数。
 * 会话标题会被 AutoTitler 改写（去掉标点与空格），所以去重判定必须落在消息正文上。
 */
function countUserMessagesWithMarker(userDataDir, needle) {
  const root = join(userDataDir, 'Vaults')
  let total = 0
  let sessions = 0
  try {
    for (const vault of readdirSync(root, { withFileTypes: true })) {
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
        try {
          const json = JSON.parse(readFileSync(join(dir, file), 'utf8'))
          const msgs = json.messages || []
          const hits = msgs.filter(
            (m) =>
              m.role === 'user' &&
              (m.parts || []).some((p) => String(p.data?.text || '').includes(needle))
          )
          if (hits.length) {
            sessions += 1
            total += hits.length
          }
        } catch {
          /* 文件正在写入 */
        }
      }
    }
  } catch {
    return { total: 0, sessions: 0 }
  }
  return { total, sessions }
}

/** 只读核验：本端资料目录里是否已经出现带该标记的会话文件（数据是否真的跨端到了）。 */
function sessionFileHasMarker(userDataDir, needle) {
  const root = join(userDataDir, 'Vaults')
  try {
    for (const vault of readdirSync(root, { withFileTypes: true })) {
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
        try {
          if (readFileSync(join(dir, file), 'utf8').includes(needle)) return true
        } catch {
          /* 文件正在写入 */
        }
      }
    }
  } catch {
    return false
  }
  return false
}

/** 等数据跨端到达本端。 */
async function waitForMarkerInFiles(userDataDir, needle, timeout, interval = 1000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (sessionFileHasMarker(userDataDir, needle)) return { at: Date.now() }
    await sleep(interval)
  }
  return { at: 0 }
}

/** 打开「历史记录」面板。 */
async function openHistoryPanel(window) {
  const btn = window.getByRole('button', { name: /历史记录/ }).first()
  if (!(await btn.isVisible().catch(() => false))) return false
  await btn.click().catch(() => {})
  await window.waitForTimeout(1000)
  return true
}

/** 只读核验：最新会话文件里是否已有非空助手回复。 */
async function waitForAssistantReply(userDataDir, timeout) {
  const deadline = Date.now() + timeout
  const root = join(userDataDir, 'Vaults')
  while (Date.now() < deadline) {
    let best = null
    try {
      for (const vault of readdirSync(root, { withFileTypes: true })) {
        if (!vault.isDirectory()) continue
        const dir = join(root, vault.name, 'Sessions')
        // 每个小窝单独兜底：像 `.agents` 这样的目录没有 Sessions 子目录，
        // 一次未捕获的 readdir 异常会中断整轮扫描，导致永远观测不到回复。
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
    } catch {
      /* 目录可能还没建好 */
    }
    if (best) {
      try {
        const json = JSON.parse(readFileSync(best.full, 'utf8'))
        const texts = (json.messages || [])
          .filter((m) => m.role === 'assistant')
          .map((m) => (m.parts || []).map((p) => p.data?.text || '').join(''))
          .filter((text) => text.trim().length > 0)
        if (texts.length) return { at: Date.now(), chars: texts[texts.length - 1].length }
      } catch {
        /* 文件正在写入 */
      }
    }
    await sleep(1500)
  }
  return null
}

/* ────────────────────────── 主流程 ────────────────────────── */

const packInfo = readPackBuildInfo()
step(`runId=${runId}`)
step(`包构建信息=${JSON.stringify(packInfo)}`)

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

try {
  /* ── A1：两端构建号 ── */
  for (const instance of [a, b]) {
    await instance.window.waitForTimeout(2500)
    const badge = await readBuildBadge(instance.window)
    const expected = packInfo?.buildTag ?? ''
    record(
      `A1 构建号-${instance.label}`,
      `标题栏显示当前包构建号 #${expected}`,
      badge ? `#${badge.buildTag}` : '未读到构建号',
      badge?.buildTag === expected ? 'PASS' : 'FAIL'
    )
  }

  /* ── A2：旧设置仍在 ── */
  for (const instance of [a, b]) {
    await navigateTo(instance.window, '增量同步')
    await instance.window.waitForTimeout(1200)
    const s3Button = instance.window.getByRole('button', { name: 'S3', exact: true })
    if (await s3Button.isVisible().catch(() => false)) {
      await s3Button.click()
      await instance.window.waitForTimeout(800)
    }
    const form = await readS3FormState(instance.window)
    record(
      `A2 旧 S3 配置-${instance.label}`,
      '端点/桶/前缀/密钥仍在（不回显原文）',
      `端点=${form.endpointFilled ? '有' : '无'} 桶=${form.bucketFilled ? '有' : '无'} 前缀=${form.prefixFilled ? '有' : '无'} 密钥=${form.secretFilled ? '有' : '无'}`,
      form.endpointFilled && form.bucketFilled && form.prefixFilled && form.secretFilled
        ? 'PASS'
        : 'FAIL'
    )
    const delayEcho = await readSelectEcho(instance.window, '普通文件保存后等待')
    const pollEcho = await readSelectEcho(instance.window, '常规定时检查间隔')
    const autoState = await readSwitchState(instance.window, '此设备自动同步 S3')
    const chatFastState = await readSwitchState(instance.window, '伙伴聊天快速同步')
    record(
      `A2 同步设置回显-${instance.label}`,
      '保存等待/定时间隔/自动同步/聊天快速同步四项均可读',
      `等待=${delayEcho || '（空）'} 间隔=${pollEcho || '（空）'} 自动=${autoState} 聊天快速=${chatFastState}`,
      delayEcho && pollEcho && autoState !== 'missing' && chatFastState !== 'missing'
        ? 'PASS'
        : 'FAIL'
    )
  }

  /* ── A3：旧同步历史仍在 ── */
  for (const instance of [a, b]) {
    const panel = await readHistoryPanel(instance.window)
    const logCount = readSyncLogs(instance.userDataDir).length
    record(
      `A3 同步历史保留-${instance.label}`,
      '升级后旧同步历史仍可读',
      `面板条目=${panel.count}，落盘日志=${logCount} 轮`,
      panel.opened && logCount > 0 ? 'PASS' : 'FAIL'
    )
  }

  /* ── C1：聊天双向（真实模型，只发短标记） ── */
  const message = `同步验证 ${mark}，请只回复收到`
  const echo = `同步验证 ${mark} 回声，请只回复收到`
  if (settleSeconds > 0) {
    step(`静置 ${settleSeconds}s（避开冷启动阶段）`)
    await a.window.waitForTimeout(settleSeconds * 1000)
  }

  const sentAt = await sendMessage(a, message)
  step(`A 发送消息：${mark}`)
  const aSeen = await waitForMarker(a.window, mark, 30000, 500)
  record(
    'C1 A 端自己的消息上屏',
    'A 端立刻看到自己发出的消息',
    aSeen.at ? `${aSeen.at - sentAt} ms` : '未观测到',
    aSeen.at ? 'PASS' : 'FAIL'
  )
  const reply = await waitForAssistantReply(a.userDataDir, 120000)
  record(
    'C1 A 端收到模型回复',
    '模型回复写入会话',
    reply ? `耗时=${reply.at - sentAt} ms` : '120s 内未观测到回复',
    reply ? 'PASS' : 'FAIL'
  )

  await dismissOverlays(b.window)
  await navigateTo(b.window, '伙伴')
  await b.window.waitForTimeout(1500)
  // 先等数据落到 B 端，再开面板：
  // 「历史记录」面板是打开那一刻的列表快照，先开面板的话后到的会话不在列表里。
  const bData = await waitForMarkerInFiles(b.userDataDir, mark, waitSeconds * 1000)
  record(
    'C1 B 端收到会话数据',
    'A 端的消息文件同步到 B 端资料目录',
    bData.at ? `到达耗时=${bData.at - sentAt} ms` : `${waitSeconds}s 内未到达`,
    bData.at ? 'PASS' : 'FAIL'
  )
  await openHistoryPanel(b.window)
  const bList = await waitForMarker(b.window, mark, waitSeconds * 1000, 1500)
  record(
    'C1 B 端自动看到会话',
    'B 端不刷新页面即可自动出现该会话',
    bList.at ? `可见耗时=${bList.at - sentAt} ms` : `${waitSeconds}s 内未自动出现`,
    bList.at ? 'PASS' : 'FAIL'
  )
  if (bList.at) {
    const entry = b.window.getByText(mark, { exact: false }).first()
    await entry.click().catch(() => {})
    const bBody = await waitForMarker(b.window, mark, 20000, 1000)
    const dedup = countUserMessagesWithMarker(b.userDataDir, mark)
    record(
      'C1 B 端会话正文可见',
      'B 端打开同步过来的会话后能看到该标记',
      bBody.at ? `可见耗时=${bBody.at - sentAt} ms` : '20s 内正文未出现该标记',
      bBody.at ? 'PASS' : 'FAIL'
    )
    record(
      'C1 B 端消息只出现一次',
      'B 端会话正文里该消息只出现一次（按会话文件里的用户消息条数判定）',
      `出现 ${dedup.total} 次（分布在 ${dedup.sessions} 个会话文件）`,
      dedup.total === 1 && dedup.sessions === 1 ? 'PASS' : 'FAIL'
    )
    const bSentAt = await sendMessage(b, echo)
    await dismissOverlays(a.window)
    // 先等数据真的落到 A 端，再打开面板：
    // 「历史记录」面板是打开那一刻的列表快照，远端后到的会话不会自己补进来。
    const aData = await waitForMarkerInFiles(a.userDataDir, `${mark} 回声`, waitSeconds * 1000)
    record(
      'C1 A 端收到回声数据',
      'B 端的新会话文件同步到 A 端资料目录',
      aData.at ? `到达耗时=${aData.at - bSentAt} ms` : `${waitSeconds}s 内未到达`,
      aData.at ? 'PASS' : 'FAIL'
    )
    await navigateTo(a.window, '伙伴')
    await a.window.waitForTimeout(800)
    await openHistoryPanel(a.window)
    // 会话标题会被 AutoTitler 改写（去掉空格与标点），所以同时要求出现标记与「回声」。
    const aGot = await waitForAllMarkers(a.window, [mark, '回声'], 30000, 1500)
    record(
      'C1 A 端自动看到回声会话',
      'A 端界面里能看到 B 的新会话',
      aGot.at ? `可见耗时=${aGot.at - bSentAt} ms` : '数据到达后 30s 内未在界面出现',
      aGot.at ? 'PASS' : 'FAIL'
    )
  }

  for (const instance of [a, b]) {
    const logs = readSyncLogs(instance.userDataDir)
    const recent = logs.slice(-5).map((log) => ({
      at: log.completedAt ?? log.startedAt,
      trigger: log.trigger ?? log.direction,
      uploaded: log.summary?.uploaded ?? 0,
      downloaded: log.summary?.downloaded ?? 0
    }))
    step(`同步日志-${instance.label}=${JSON.stringify(recent)}`)
  }
} catch (error) {
  record('运行', '用例正常结束', error instanceof Error ? error.message : String(error), 'FAIL')
} finally {
  await closeAll()
  writeFileSync(
    join(reports, 'results.json'),
    JSON.stringify({ runId, mark, build: packInfo, at: new Date().toISOString(), results }, null, 2),
    'utf8'
  )
  writeFileSync(join(reports, 'timeline.txt'), timeline.join('\n'), 'utf8')
  console.log(`[run] 报告：${join(reports, 'results.json')}`)
  const failed = results.filter((r) => r.status !== 'PASS')
  console.log(`[run] 统计：${results.length - failed.length} 通过 / ${failed.length} 失败`)
}
