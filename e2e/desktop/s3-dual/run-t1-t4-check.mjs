#!/usr/bin/env node
/**
 * T1（构建一致 / 旧配置与历史仍在）与 T4（状态可追溯、重启不丢队列）验证。
 *
 * 用法：node e2e/desktop/s3-dual/run-t1-t4-check.mjs
 *
 * 覆盖：
 * - T1：两端标题栏显示同一构建号；S3 旧配置仍在；同步历史仍有记录；
 * - T4：悬停右上角同步按钮可读到「最近检查」「最近成功传输」「当前原因」「待处理」；
 *      「同步历史」抽屉可打开并有条目（触发原因 / 结果 / 数量）；
 *      重启一端后待处理与历史不丢。
 */
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT, ensureDir, readPackBuildInfo } from './paths.mjs'

const runId = `t1t4-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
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

async function shoot(instance, name) {
  await instance.window.screenshot({ path: join(reports, `${name}.png`) })
}

/** 读取标题栏里的实例与构建号（页面未就绪时重试）。 */
async function readTitleBar(window, timeout = 20000) {
  const deadline = Date.now() + timeout
  let result = { label: '', buildTag: '' }
  while (Date.now() < deadline) {
    result = await window.evaluate(() => {
      const text = (document.body.innerText || '').replace(/\s+/g, ' ')
      const match = /测试端\s*([AB])\s*·\s*#([0-9a-zA-Z-]+)/.exec(text)
      return match ? { label: match[1], buildTag: match[2] } : { label: '', buildTag: '' }
    })
    if (result.buildTag) return result
    await window.waitForTimeout(1000)
  }
  return result
}

/** 悬停同步按钮并读取浮层文本。 */
async function readPopover(window) {
  const button = window.locator('button[class*="syncButton"]').first()
  if (!(await button.isVisible().catch(() => false))) return ''
  await button.hover().catch(() => {})
  await window.waitForTimeout(700)
  return window.evaluate(() => {
    const el = document.querySelector('[class*="detailPopover"]')
    if (!el) return ''
    const style = window.getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden') return ''
    return (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 400)
  })
}

/** 读取设置页「同步历史」区块文本。 */
async function readHistorySection(window) {
  await dismissOverlays(window)
  await navigateTo(window, '增量同步')
  await window.waitForTimeout(1200)
  return window.evaluate(() => {
    const lists = [...document.querySelectorAll('[class*="historyList"]')]
    if (lists.length) {
      return lists
        .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
        .join(' | ')
        .slice(0, 800)
    }
    const empty = document.querySelector('[class*="historyEmpty"]')
    if (empty) return (empty.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200)
    return ''
  })
}

const packInfo = readPackBuildInfo()
step('打包构建信息', JSON.stringify(packInfo))

let a = null
let b = null
let closeAll = async () => {}

async function launch() {
  const launched = await launchDualInstances({
    instanceA: join(PERSISTENT_ROOT, 'instance-a'),
    instanceB: join(PERSISTENT_ROOT, 'instance-b')
  })
  a = launched.a
  b = launched.b
  closeAll = launched.closeAll
}

try {
  await launch()

  // ── T1 ────────────────────────────────────────────────
  const titleA = await readTitleBar(a.window)
  const titleB = await readTitleBar(b.window)
  step('标题栏-A', JSON.stringify(titleA))
  step('标题栏-B', JSON.stringify(titleB))
  const sameTag = !!titleA.buildTag && titleA.buildTag === titleB.buildTag
  record('T1-01 两端同一构建号', 'A/B 显示同一构建号', `${titleA.buildTag} / ${titleB.buildTag}`, sameTag ? 'PASS' : 'FAIL')
  record(
    'T1-02 构建号与安装包一致',
    '界面构建号与 win-unpacked/build-info.json 一致',
    `界面=${titleA.buildTag}；安装包=${packInfo?.buildTag ?? '未知'}`,
    titleA.buildTag === (packInfo?.buildTag ?? '') ? 'PASS' : 'FAIL'
  )

  const historyA = await readHistorySection(a.window)
  const historyB = await readHistorySection(b.window)
  step('同步历史区块-A', historyA || '（无）')
  step('同步历史区块-B', historyB || '（无）')
  const historyHasEntries = /上传|下载|自动|auto/.test(historyA) && historyA.length > 40
  record('T1-03 旧同步历史仍在', '设置页同步历史仍有记录', historyHasEntries ? '有记录' : '无记录', historyHasEntries ? 'PASS' : 'FAIL', { historyA })
  record('T1-04 两端历史一致存在', 'B 端同步历史也有记录', historyB.length > 40 ? '有记录' : '无记录', historyB.length > 40 ? 'PASS' : 'FAIL', { historyB })

  const configPresent = await a.window.evaluate(() => {
    const text = document.body.innerText || ''
    return /127\.0\.0\.1:9000|ainote-test|Endpoint|存储桶|Bucket/.test(text)
  })
  record('T1-05 旧 S3 配置仍在', '无需初始化即可看到已保存的 S3 配置', configPresent ? '可见' : '不可见', configPresent ? 'PASS' : 'FAIL')
  await shoot(a, 'A-settings')

  // ── T4 ────────────────────────────────────────────────
  for (const [instance, label] of [
    [a, 'A'],
    [b, 'B']
  ]) {
    await dismissOverlays(instance.window)
    const popover = await readPopover(instance.window)
    step(`同步浮层-${label}`, popover || '（未读到浮层文本）')
    await shoot(instance, `${label}-popover`)
    const hasCheck = /最近检查/.test(popover)
    const hasSuccess = /最近成功传输/.test(popover)
    const hasReason = /当前原因/.test(popover)
    record(
      `T4-01 浮层可读-${label}`,
      '悬停可读到最近检查、最近成功传输、当前原因',
      `最近检查=${hasCheck}；最近成功传输=${hasSuccess}；当前原因=${hasReason}`,
      hasCheck && hasSuccess && hasReason ? 'PASS' : 'FAIL',
      { popover }
    )
  }

  // 同步历史抽屉
  const syncButton = a.window.locator('button[class*="syncButton"]').first()
  await syncButton.hover().catch(() => {})
  await a.window.waitForTimeout(500)
  const historyTrigger = a.window.getByRole('button', { name: /同步历史/ }).first()
  const drawerOpened = await historyTrigger.isVisible().catch(() => false)
  if (drawerOpened) await historyTrigger.click().catch(() => {})
  await a.window.waitForTimeout(900)
  const drawerText = await a.window.evaluate(() => {
    const el = document.querySelector('aside')
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 500) : ''
  })
  await shoot(a, 'A-history-drawer')
  record(
    'T4-02 同步历史抽屉',
    '可打开同步历史并看到条目',
    drawerOpened ? (drawerText || '（空抽屉）') : '未找到入口',
    drawerOpened && drawerText.length > 10 ? 'PASS' : 'FAIL',
    { drawerText }
  )
  await a.window.keyboard.press('Escape').catch(() => {})

  // ── T4 重启不丢队列 ──────────────────────────────────
  const pendingBefore = await a.window.evaluate(() => {
    const el = document.querySelector('[class*="pendingBox"]')
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  })
  step('重启前待处理对象', pendingBefore || '（无待处理对象）')
  await closeAll()
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await launch()
  const pendingAfter = await a.window.evaluate(() => {
    const el = document.querySelector('[class*="pendingBox"]')
    return el ? (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  })
  const historyAfter = await readHistorySection(a.window)
  step('重启后待处理对象', pendingAfter || '（无待处理对象）')
  step('重启后同步历史', historyAfter.slice(0, 200) || '（无）')
  const queueKept = pendingBefore === pendingAfter
  const historyKept = historyAfter.length > 40
  record('T4-03 重启不丢待处理', '重启前后待处理对象一致', queueKept ? '一致' : `不一致（前：${pendingBefore.slice(0, 60)}）`, queueKept ? 'PASS' : 'FAIL')
  record('T4-04 重启不丢历史', '重启后同步历史仍可读', historyKept ? '可读' : '不可读', historyKept ? 'PASS' : 'FAIL')
  const titleAfter = await readTitleBar(a.window)
  record('T4-05 重启后构建号不变', '重启后构建号一致', `${titleA.buildTag} → ${titleAfter.buildTag}`, titleA.buildTag === titleAfter.buildTag ? 'PASS' : 'FAIL')
} catch (error) {
  record('运行', '用例正常结束', error instanceof Error ? error.message : String(error), 'FAIL')
} finally {
  await closeAll()
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(
    join(reports, 'results.json'),
    JSON.stringify({ runId, at: new Date().toISOString(), results }, null, 2),
    'utf8'
  )
  console.log(`[run] 报告：${join(reports, 'results.json')}`)
  const failed = results.filter((r) => r.status !== 'PASS')
  console.log(`[run] 统计：${results.length - failed.length} 通过 / ${failed.length} 失败`)
}
