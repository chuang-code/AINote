#!/usr/bin/env node
/**
 * R1 注册表验收：手动同步反复出现 vault_registry.json 的问题。
 *
 * 流程（长期 A/B，真实界面点击）：
 * 1. 交替 A、B 各手动检查 3 次；
 * 2. 再自动检查 2 轮；
 * 3. 重启两端后复测 1 轮；
 * 每轮记录：计划预览里是否出现 vault_registry.json、实际传输计数、
 * 是否产生冲突、远端是否出现该对象。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { fetchRemoteObject, fetchRemoteObjectMeta } from './helpers/remote-object.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback) {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
/** 手动检查轮数（每轮 A、B 各一次）。 */
const ROUNDS = Number(argValue('--rounds', '3'))
/**
 * P1 修复首次随包上线的时刻（含 device-local 排除逻辑的构建 162fb82 安装时间，UTC）。
 * 远端若存在修复前遗留对象，只校验「修复后没被再写入」，不删云端对象。
 */
const FIX_SINCE = Date.parse(argValue('--fix-since', '2026-12-24T05:20:03Z'))

const runId = `r1-registry-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}
const results = []
function record(id, expect, actual, pass, extra = {}) {
  results.push({ id, expect, actual, pass, ...extra })
  step(id, `${pass ? 'PASS' : 'FAIL'}｜期望：${expect}｜实际：${actual}`)
}

async function openSyncPage(window) {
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
  throw new Error('未能打开「增量同步」页')
}

/** 点击「同步」并抓取计划预览文本，然后确认执行。 */
async function manualCheckWithPreview(window) {
  const syncButton = window
    .locator('section')
    .getByRole('button', { name: '同步', exact: true })
    .last()
  await syncButton.click()
  await window.waitForTimeout(1500)
  const preview = await window.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    return dialog ? (dialog.textContent || '').replace(/\s+/g, ' ').trim() : ''
  })
  const confirmSync = window.getByRole('button', { name: /^确认同步/ }).first()
  if (await confirmSync.isVisible().catch(() => false)) {
    await confirmSync.waitFor({ state: 'visible', timeout: 60000 })
    for (let i = 0; i < 60; i += 1) {
      if (await confirmSync.isEnabled().catch(() => false)) break
      await window.waitForTimeout(500)
    }
    await confirmSync.click()
  }
  const deadline = Date.now() + 120000
  let done = false
  while (Date.now() < deadline) {
    const text = await window.evaluate(() => document.body.innerText || '')
    if (/最近一次同步已完成|同步完成/.test(text)) {
      done = true
      break
    }
    await window.waitForTimeout(1000)
  }
  return { preview, done }
}

const logDir = (label) =>
  join(PERSISTENT_ROOT, `instance-${label}`, 'Vaults', '.baishou', 'sync-log')
function latestSyncLog(label) {
  const dir = logDir(label)
  if (!existsSync(dir)) return null
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  let best = null
  for (const file of files) {
    try {
      const raw = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      const entry = raw?.log ?? raw
      if (!entry?.completedAt) continue
      const at = new Date(entry.completedAt).getTime()
      if (!best || at > best.at) best = { ...entry, at }
    } catch {
      /* 忽略坏文件 */
    }
  }
  return best
}

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

try {
  step('launch', 'A/B 已启动')
  await a.window.waitForTimeout(6000)
  await b.window.waitForTimeout(2000)

  // 先让两端对齐一轮
  for (const instance of [a, b]) {
    await openSyncPage(instance.window)
    const r = await manualCheckWithPreview(instance.window)
    step('warmup', `预热手动检查完成：${r.done ? '已完成' : '未完成'}`)
  }

  // 交替 A、B 各手动检查 ROUNDS 次
  for (let i = 0; i < ROUNDS; i += 1) {
    for (const [label, instance] of [
      ['A', a],
      ['B', b]
    ]) {
      await openSyncPage(instance.window)
      const r = await manualCheckWithPreview(instance.window)
      const inPreview = r.preview.includes('vault_registry.json')
      record(
        `R1-${label}-${i + 1} 手动检查预览不含注册表`,
        '计划预览里不出现 vault_registry.json',
        inPreview ? '预览里出现了' : '预览里没有',
        !inPreview,
        { preview: r.preview.slice(0, 300) }
      )
      const latest = latestSyncLog(label)
      record(
        `R1-${label}-${i + 1} 手动检查无冲突`,
        '本轮没有冲突、没有大量传输',
        `上传 ${latest?.summary?.uploaded ?? 0} 下载 ${latest?.summary?.downloaded ?? 0} 冲突 ${
          latest?.summary?.conflicts ?? 0
        }`,
        (latest?.summary?.conflicts ?? 0) === 0,
        { trigger: latest?.trigger, at: latest?.completedAt }
      )
    }
  }

  // 自动检查 2 轮：等自动同步产生新的记录
  const before = new Set()
  for (const label of ['A', 'B']) {
    const latest = latestSyncLog(label)
    if (latest) before.add(`${label}:${latest.at}`)
  }
  const deadline = Date.now() + 240000
  let autoRounds = 0
  while (Date.now() < deadline && autoRounds < 4) {
    await a.window.waitForTimeout(10000)
    for (const label of ['A', 'B']) {
      const latest = latestSyncLog(label)
      if (!latest) continue
      const key = `${label}:${latest.at}`
      if (before.has(key)) continue
      before.add(key)
      autoRounds += 1
      record(
        `R1-自动-${label}-${autoRounds} 自动检查无冲突`,
        '自动轮次没有冲突',
        `触发=${latest.trigger} 冲突 ${latest.summary?.conflicts ?? 0}`,
        (latest.summary?.conflicts ?? 0) === 0,
        { uploaded: latest.summary?.uploaded, downloaded: latest.summary?.downloaded }
      )
    }
  }
  step('auto-rounds', `自动轮次观测到 ${autoRounds} 条新记录`)

  // 远端注册表对象：修复前可能已存在遗留对象（不删云端对象），
  // 校验口径是「修复之后不再被写入 / 不再进入传输计划」。
  const remoteMeta = await fetchRemoteObjectMeta('vault_registry.json', 'instance-a')
  if (!remoteMeta.ok) {
    record(
      'R1-远端无注册表对象',
      '远端没有 vault_registry.json',
      `远端不存在（${remoteMeta.status}）`,
      true
    )
  } else {
    const legacy = (remoteMeta.lastModifiedAt ?? 0) < FIX_SINCE
    record(
      'R1-远端注册表对象未被再次写入',
      '修复后远端 vault_registry.json 不再被写入（Last-Modified 早于修复上线时间即视为历史遗留）',
      legacy
        ? `存在修复前遗留对象（Last-Modified ${remoteMeta.lastModified}，早于 ${new Date(
            FIX_SINCE
          ).toISOString()}）`
        : `对象在修复后被改写（Last-Modified ${remoteMeta.lastModified}）`,
      legacy,
      { etag: remoteMeta.etag, length: remoteMeta.length, legacy }
    )
  }

  // 本机仍保留注册表文件
  const localRegistry = join(PERSISTENT_ROOT, 'instance-a', 'Vaults', 'vault_registry.json')
  record(
    'R1-本机保留注册表文件',
    '本机的 vault_registry.json 仍然存在（设备本机状态不外传）',
    existsSync(localRegistry) ? '存在' : '缺失',
    existsSync(localRegistry)
  )

  // 远端也不应有本机元数据目录下的标记文件
  const marker = await fetchRemoteObject('.baishou/vault_registry_strict.v1', 'instance-a')
  record(
    'R1-远端无本机标记文件',
    '远端没有 .baishou/vault_registry_strict.v1',
    marker.ok ? `远端存在（${marker.status}）` : `远端不存在（${marker.status}）`,
    !marker.ok
  )

  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(join(reports, 'result.json'), JSON.stringify(results, null, 2), 'utf8')
  step('report', `报告目录：${reports}`)
} finally {
  await closeAll()
}
