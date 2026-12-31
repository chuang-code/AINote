#!/usr/bin/env node
/**
 * T6 同段日记冲突的界面裁决验证（长期 A/B，真实界面）。
 *
 * 用法：node e2e/desktop/s3-dual/run-journal-conflict-ui.mjs [--mark 0824F] [--date 2025-11-03]
 *
 * 流程：
 * 1. A 端写入一篇专用测试日记，等 B 端自动收到（共同祖先成立）；
 * 2. 两端各自改写同一段 → 同一篇日记出现分叉；
 * 3. 校验：冲突被挂起为「待人工裁决」，两端各自保留本端内容，远端未被静默覆盖；
 * 4. 在真实界面打开「处理冲突」抽屉：应列出该冲突、显示本地/云端两版差异；
 * 5. 点「保留两段」→「保存并同步」，校验冲突消失且两端最终内容一致。
 *
 * 只使用合成内容与唯一短标记；测试文件使用专用日期，不改动用户既有日记。
 * 每轮自动挑一个两端与远端都没有的干净日期，避免上一轮遗留干扰本轮。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { fetchRemoteObject } from './helpers/remote-object.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const mark = argValue('--mark', `0824${new Date().toISOString().slice(5, 10).replace('-', '')}D`)
const runId = `journal-conflict-ui-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
const results = []
const timelineFile = join(reports, 'timeline.txt')
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
  // 边跑边落盘，中途被打断也能看到进度
  writeFileSync(timelineFile, log.join('\n'), 'utf8')
}
function record(id, expected, actual, status, evidence = null) {
  results.push({ id, expected, actual, status, evidence })
  console.log(`[${status}] ${id}｜预期：${expected}｜实际：${actual}`)
}

const vaultRoot = (label) => join(PERSISTENT_ROOT, label === 'a' ? 'instance-a' : 'instance-b', 'Vaults')
const pendingPath = (label) => join(vaultRoot(label), '.baishou', 'sync-pending.json')
const journalRel = (date) =>
  `Personal/Journals/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.md`
const journalPath = (label, rel) => join(vaultRoot(label), ...rel.split('/'))

function readPending(label) {
  const file = pendingPath(label)
  if (!existsSync(file)) return []
  try {
    return JSON.parse(readFileSync(file, 'utf8')).pending ?? []
  } catch {
    return []
  }
}
function readJournal(label, rel) {
  const file = journalPath(label, rel)
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}
function writeJournal(label, rel, content) {
  const file = journalPath(label, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
}

/** 已用过的测试日期登记，保证每轮用不同文件，上一轮的遗留不会污染下一轮。 */
const dateRegistry = join(PERSISTENT_ROOT, 'journal-conflict-dates.json')
function readUsedDates() {
  try {
    return JSON.parse(readFileSync(dateRegistry, 'utf8')).dates ?? []
  } catch {
    return []
  }
}
function rememberDate(date) {
  const used = readUsedDates()
  if (used.includes(date)) return
  used.push(date)
  ensureDir(dirname(dateRegistry))
  writeFileSync(dateRegistry, JSON.stringify({ dates: used }, null, 2), 'utf8')
}

/** 候选日期池：与用户既有日记不重叠的合成日期。 */
const DATE_POOL = [
  '2025-11-03',
  '2025-11-04',
  '2025-11-05',
  '2025-11-06',
  '2025-11-07',
  '2025-11-09',
  '2025-11-10',
  '2025-11-11',
  '2025-11-12',
  '2025-11-13'
]

/**
 * 挑一个干净日期：两端本地没有该文件、两端没有该路径的待处理项、远端也没有该对象。
 * 显式传 --date 时仍然校验，避免把用户既有日记当测试对象。
 */
async function pickTestDate() {
  const explicit = argValue('--date', '')
  const used = readUsedDates()
  const candidates = explicit ? [explicit] : DATE_POOL.filter((date) => !used.includes(date))
  const rejected = []
  for (const date of candidates) {
    const rel = journalRel(date)
    if (existsSync(journalPath('a', rel)) || existsSync(journalPath('b', rel))) {
      rejected.push(`${date}: 本地已存在`)
      continue
    }
    if (readPending('a').some((item) => item.path === rel) ||
      readPending('b').some((item) => item.path === rel)) {
      rejected.push(`${date}: 存在待处理项`)
      continue
    }
    const remote = await fetchRemoteObject(rel)
    if (remote.ok) {
      rejected.push(`${date}: 远端已存在`)
      continue
    }
    step('pick-date', `使用测试日期 ${date}（${rel}）`)
    if (rejected.length) step('pick-date-skip', `跳过的日期：${rejected.join('；')}`)
    return date
  }
  throw new Error(`没有可用的干净测试日期（候选 ${candidates.join(',')}；跳过原因：${rejected.join('；')}）`)
}

const TEST_DATE = await pickTestDate()
const JOURNAL_REL = journalRel(TEST_DATE)

async function waitUntil(fn, { timeout = 90000, interval = 1500, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  step('timeout', `等待超时：${label}`)
  return false
}

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

/**
 * 展开标题栏的同步状态浮层并点开冲突抽屉。
 * 浮层默认 display:none，需要悬停同步按钮才会显示。
 */
async function openConflictDrawer(instance) {
  await dismissOverlays(instance.window)
  const syncBtn = instance.window.getByRole('button', { name: '同步', exact: true }).first()
  const appeared = await waitUntil(
    async () => {
      await syncBtn.hover().catch(() => {})
      await instance.window.waitForTimeout(500)
      return await instance.window
        .getByRole('button', { name: /处理冲突/ })
        .first()
        .isVisible()
        .catch(() => false)
    },
    { timeout: 60000, interval: 2000, label: '顶栏出现「处理冲突」入口' }
  )
  if (!appeared) return false
  await instance.window.getByRole('button', { name: /处理冲突/ }).first().click()
  await instance.window.waitForTimeout(1500)
  return true
}

/**
 * 截图只作证据，不参与判定。
 * 打包窗口可能被另一个实例遮挡，此时 Chromium 取不到新帧会让截图一直等到超时。
 */
async function safeScreenshot(instance, name) {
  try {
    await instance.window.bringToFront().catch(() => {})
    await instance.window.screenshot({ path: join(reports, name), timeout: 15000 })
    step('screenshot', `${name} 已保存`)
  } catch (error) {
    step('screenshot-skip', `${name} 截图失败（不影响判定）：${error instanceof Error ? error.message : error}`)
  }
}

/**
 * `page.evaluate` 本身没有超时，一旦渲染进程卡住就会永久挂起整轮用例。
 * 这里统一加一层竞速超时，失败按断言失败处理。
 */
async function safeEvaluate(instance, fn, { timeout = 20000, label = 'evaluate' } = {}) {
  let timer
  try {
    return await Promise.race([
      instance.window.evaluate(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时 ${timeout}ms`)), timeout)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 在真实界面里把指定日期的待处理项裁决掉：顶栏入口 → 条目 → 取舍按钮 → 保存并同步。
 * 冲突取「保留两段」，删除传播取「用云端」（等于把远端版本取回本地）。
 */
async function resolvePendingViaUi(instance, date, action = '保留两段') {
  const opened = await openConflictDrawer(instance)
  if (!opened) return false
  const item = instance.window.getByRole('button', { name: new RegExp(date) }).first()
  if (await item.isVisible().catch(() => false)) {
    await item.click()
    await instance.window.waitForTimeout(800)
  }
  const actionBtn = instance.window.getByRole('button', { name: new RegExp(action) }).first()
  if (await actionBtn.isVisible().catch(() => false)) {
    await actionBtn.click()
    await instance.window.waitForTimeout(600)
  }
  const saveBtn = instance.window.getByRole('button', { name: /保存并同步/ }).first()
  if (await saveBtn.isVisible().catch(() => false)) {
    await saveBtn.click()
    await instance.window.waitForTimeout(3000)
  }
  return true
}

try {
  step('launch', `A/B 已启动，标记=${mark}，测试文件=${JOURNAL_REL}`)

  const base = `# 冲突验证 ${mark}\n\n待改写段落 ${mark}`
  writeJournal('a', JOURNAL_REL, base)
  step('seed', 'A 端已写入基线日记')
  const reachedB = await waitUntil(() => readJournal('b', JOURNAL_REL).includes(`待改写段落 ${mark}`), {
    label: 'B 端收到测试日记'
  })
  record(
    'T6-01 测试日记到达对端',
    'B 端自动收到 A 端新建的日记',
    reachedB ? '已收到' : '未收到',
    reachedB ? 'PASS' : 'FAIL'
  )
  if (!reachedB) throw new Error('共同祖先未建立，后续冲突用例无法执行')

  // 两端改写同一段：制造同段冲突
  const aText = `# 冲突验证 ${mark}\n\nA 端改写 ${mark}`
  const bText = `# 冲突验证 ${mark}\n\nB 端改写 ${mark}`
  writeJournal('a', JOURNAL_REL, aText)
  writeJournal('b', JOURNAL_REL, bText)
  step('diverge', '两端同时改写同一段')

  const pendingAppeared = await waitUntil(
    () =>
      readPending('a').some((item) => item.path === JOURNAL_REL) ||
      readPending('b').some((item) => item.path === JOURNAL_REL),
    { timeout: 120000, label: '冲突进入待处理清单' }
  )
  const pendingA = readPending('a')
  const pendingB = readPending('b')
  step('pending', `待处理：A=${pendingA.length} 条，B=${pendingB.length} 条`)
  record(
    'T6-02 同段冲突被显式挂起',
    '冲突出现在待处理清单且分类为 conflict',
    pendingAppeared ? '已挂起' : '未挂起',
    pendingAppeared ? 'PASS' : 'FAIL',
    {
      a: pendingA.map((item) => ({ path: item.path, reason: item.reason, category: item.category })),
      b: pendingB.map((item) => ({ path: item.path, reason: item.reason, category: item.category }))
    }
  )

  const localKept =
    readJournal('a', JOURNAL_REL).includes(`A 端改写 ${mark}`) &&
    readJournal('b', JOURNAL_REL).includes(`B 端改写 ${mark}`)
  record(
    'T6-03 两端各自保留本端内容',
    'A 端仍是 A 端改写，B 端仍是 B 端改写',
    localKept ? '均保留' : '有被覆盖',
    localKept ? 'PASS' : 'FAIL'
  )

  const remote = await fetchRemoteObject(JOURNAL_REL)
  const pendingSide = readPending('a').some((item) => item.path === JOURNAL_REL) ? 'a' : 'b'
  const heldText = pendingSide === 'a' ? `A 端改写 ${mark}` : `B 端改写 ${mark}`
  const remoteHasHeld = remote.ok && remote.text.includes(heldText)
  record(
    'T6-04 远端未被挂起端静默覆盖',
    '远端对象不含挂起端的冲突改写内容',
    remote.ok
      ? `远端含挂起端内容=${remoteHasHeld}；内容=${JSON.stringify(remote.text.slice(0, 120))}`
      : `读取失败(${remote.status})`,
    remote.ok && !remoteHasHeld ? 'PASS' : 'FAIL'
  )

  // 在真实界面打开冲突抽屉
  const holder = pendingSide === 'a' ? a : b
  const other = holder === a ? b : a
  const hasButton = await openConflictDrawer(holder)
  record(
    'T6-05 顶栏出现冲突入口',
    '标题栏出现「处理冲突」入口',
    hasButton ? '已出现' : '未出现',
    hasButton ? 'PASS' : 'FAIL'
  )
  if (!hasButton) throw new Error('顶栏没有冲突入口，界面裁决无法验证')

  const drawerText = await safeEvaluate(
    holder,
    () => {
      const el = document.querySelector('[role="dialog"]')
      return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : ''
    },
    { label: '读取抽屉文本' }
  ).catch((error) => {
    step('drawer-error', `读取抽屉文本失败：${error instanceof Error ? error.message : error}`)
    return ''
  })
  step('drawer', `抽屉文本片段：${drawerText.slice(0, 300)}`)
  const listed = drawerText.includes(TEST_DATE) || drawerText.includes('同段')
  record(
    'T6-06 抽屉列出该冲突',
    '抽屉中出现本次测试日记的冲突条目',
    listed ? '已列出' : '未列出',
    listed ? 'PASS' : 'FAIL',
    { drawerText: drawerText.slice(0, 600) }
  )

  const diffShown =
    drawerText.includes('本地版本') &&
    drawerText.includes('云端版本') &&
    (drawerText.includes(`A 端改写 ${mark}`) || drawerText.includes(`B 端改写 ${mark}`))
  record(
    'T6-07 并排差异展示两版',
    '抽屉同时显示本地版本与云端版本的改写内容',
    diffShown ? '两版均可见' : '未完整显示',
    diffShown ? 'PASS' : 'FAIL'
  )

  // 「保留两段」后保存并同步
  const keepBoth = holder.window.getByRole('button', { name: /保留两段/ }).first()
  if (await keepBoth.isVisible().catch(() => false)) {
    await keepBoth.click()
    await holder.window.waitForTimeout(600)
  }
  const draft = await safeEvaluate(
    holder,
    () => {
      const el = document.querySelector('[role="dialog"] textarea')
      return el ? el.value : ''
    },
    { label: '读取裁决草稿' }
  ).catch((error) => {
    step('draft-error', `读取裁决草稿失败：${error instanceof Error ? error.message : error}`)
    return ''
  })
  step('draft', `最终内容：${JSON.stringify(draft.slice(0, 200))}`)
  const bothKept =
    draft.includes(`A 端改写 ${mark}`) && draft.includes(`B 端改写 ${mark}`)
  record(
    'T6-08 保留两段得到两版内容',
    '最终内容同时包含两端改写',
    bothKept ? '两版都在' : '未包含两版',
    bothKept ? 'PASS' : 'FAIL'
  )

  // 合并质量：标题只保留一份，前置元信息不重复
  const titleCount = draft.split(`# 冲突验证 ${mark}`).length - 1
  const frontMatterCount = (draft.match(/^---\s*$/gm) || []).length
  const titleOnce = titleCount === 1 && frontMatterCount === 0
  record(
    'T6-08b 合并后标题只出现一次',
    '裁决草稿里标题唯一、没有重复的前置元信息块',
    `标题出现 ${titleCount} 次，前置元信息分隔 ${frontMatterCount} 处`,
    titleOnce ? 'PASS' : 'FAIL',
    { draft: draft.slice(0, 400) }
  )

  const saveBtn = holder.window.getByRole('button', { name: /保存并同步/ }).first()
  if (await saveBtn.isVisible().catch(() => false)) {
    await saveBtn.click()
    await holder.window.waitForTimeout(3000)
  }
  const cleared = await waitUntil(    () =>
      !readPending('a').some((item) => item.path === JOURNAL_REL) &&
      !readPending('b').some((item) => item.path === JOURNAL_REL),
    { timeout: 90000, label: '冲突清单清空' }
  )
  record(
    'T6-09 裁决后冲突消失',
    '待处理清单不再包含该日记',
    cleared ? '已清空' : '仍存在',
    cleared ? 'PASS' : 'FAIL'
  )

  const converged = await waitUntil(
    () => {
      const left = readJournal('a', JOURNAL_REL)
      const right = readJournal('b', JOURNAL_REL)
      return (
        left.includes(`A 端改写 ${mark}`) &&
        left.includes(`B 端改写 ${mark}`) &&
        right.includes(`A 端改写 ${mark}`) &&
        right.includes(`B 端改写 ${mark}`)
      )
    },
    { timeout: 120000, label: '两端收敛到裁决结果' }
  )
  const finalA = readJournal('a', JOURNAL_REL)
  const finalB = readJournal('b', JOURNAL_REL)
  record(
    'T6-10 两端收敛且一致',
    '两端都含两版内容且文件逐字节一致',
    converged && finalA === finalB ? '已收敛且一致' : `收敛=${converged} 一致=${finalA === finalB}`,
    converged && finalA === finalB ? 'PASS' : 'FAIL',
    { finalA: finalA.slice(0, 300), finalB: finalB.slice(0, 300) }
  )

  // 截图放在所有判定之后：打包窗口被遮挡时截图会超时，截图失败不应该影响用例结论。
  await safeScreenshot(holder, 'drawer.png')
  await safeScreenshot(holder, 'after-resolve.png')
  await safeScreenshot(other, 'other-end.png')
  rememberDate(TEST_DATE)
} catch (error) {
  record('运行', '用例正常结束', error instanceof Error ? error.message : String(error), 'FAIL')
  await safeScreenshot(a, 'error-a.png')
  await safeScreenshot(b, 'error-b.png')
} finally {
  await closeAll()
  writeFileSync(timelineFile, log.join('\n'), 'utf8')
  writeFileSync(
    join(reports, 'results.json'),
    JSON.stringify({ runId, mark, journal: JOURNAL_REL, at: new Date().toISOString(), results }, null, 2),
    'utf8'
  )
  console.log(`[run] 报告：${join(reports, 'results.json')}`)
  const failed = results.filter((r) => r.status !== 'PASS')
  console.log(`[run] 统计：${results.length - failed.length} 通过 / ${failed.length} 失败`)
}
