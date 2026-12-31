#!/usr/bin/env node
/**
 * T5 同日日记自动合并验证（长期 A/B，真实同步链路）。
 *
 * 用法：node e2e/desktop/s3-dual/run-journal-merge.mjs [--mark 0824J]
 *
 * 流程：
 * 1. 启动长期 A/B 两端，等待同步对齐；
 * 2. 在 A 端写入一篇全新的测试日记（独立日期文件，不触碰用户既有日记）；
 * 3. 等 B 端自动收到这篇日记（验证「新建 → 对端可见」）；
 * 4. 两端几乎同时各自追加一段内容（制造同一文件的分叉）；
 * 5. 观察两端是否自动合并：最终两版内容都在，且不再留下待处理冲突。
 *
 * 只使用合成内容与唯一短标记；测试文件使用专用日期，不改动用户既有日记。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const mark = argValue('--mark', `0824${new Date().toISOString().slice(5, 10).replace('-', '')}J`)
/**
 * 测试日期登记：已用过的日期不再复用，历史遗留日期也一并登记，
 * 避免新一轮测试覆盖上一轮的现场。
 */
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
const journalRel = (date) =>
  `Personal/Journals/${date.slice(0, 4)}/${date.slice(5, 7)}/${date}.md`
/** 候选日期池：合成日期，与用户既有日记不重叠。 */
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
const runId = `journal-merge-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}

const vaultRoot = (label) => join(PERSISTENT_ROOT, label === 'a' ? 'instance-a' : 'instance-b', 'Vaults')
const journalPath = (label, rel) => join(vaultRoot(label), ...rel.split('/'))
const pendingPath = (label) => join(vaultRoot(label), '.baishou', 'sync-pending.json')

function readJournal(label, rel) {
  const file = journalPath(label, rel)
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}
function writeJournal(label, rel, content) {
  const file = journalPath(label, rel)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, content, 'utf8')
}
function readPending(label) {
  const file = pendingPath(label)
  if (!existsSync(file)) return []
  try {
    return JSON.parse(readFileSync(file, 'utf8')).pending ?? []
  } catch {
    return []
  }
}
async function waitUntil(fn, { timeout = 60000, interval = 1000, label = '条件' } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await fn()) return true
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  step('timeout', `等待超时：${label}`)
  return false
}

/**
 * 挑一个干净日期：两端本地都没有该文件、登记表里也没用过。
 * 显式传 --date 时同样校验，绝不覆盖既有文件。
 */
function pickTestDate() {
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
    step('pick-date', `使用测试日期 ${date}（${rel}）`)
    if (rejected.length) step('pick-date-skip', `跳过的日期：${rejected.join('；')}`)
    return date
  }
  throw new Error(`没有可用的干净测试日期（候选 ${candidates.join(',')}；跳过原因：${rejected.join('；')}）`)
}

const TEST_DATE = pickTestDate()
const JOURNAL_REL = journalRel(TEST_DATE)
rememberDate(TEST_DATE)

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

try {
  step('launch', `A/B 已启动，标记=${mark}，测试文件=${JOURNAL_REL}`)
  // 给两端一点时间完成启动与首轮对齐
  await new Promise((resolve) => setTimeout(resolve, 8000))

  const base = `# 同步验证 ${mark}\n\n基准段落 ${mark}`
  writeJournal('a', JOURNAL_REL, base)
  step('seed-a', 'A 端写入测试日记（新建）')
  const reachedB = await waitUntil(
    () => readJournal('b', JOURNAL_REL).includes(`基准段落 ${mark}`),
    { timeout: 90000, label: 'B 端收到新建日记' }
  )
  step('seed-b', reachedB ? 'B 端已自动收到新建日记' : 'B 端未收到新建日记')

  // 两端几乎同时追加，制造同一文件分叉
  const aText = `${base}\n\nA 端追加 ${mark}`
  const bText = `${base}\n\nB 端追加 ${mark}`
  writeJournal('a', JOURNAL_REL, aText)
  writeJournal('b', JOURNAL_REL, bText)
  step('diverge', '两端同时各自追加一段内容')

  const converged = await waitUntil(
    () => {
      const left = readJournal('a', JOURNAL_REL)
      const right = readJournal('b', JOURNAL_REL)
      return (
        left.includes(`A 端追加 ${mark}`) &&
        left.includes(`B 端追加 ${mark}`) &&
        right.includes(`A 端追加 ${mark}`) &&
        right.includes(`B 端追加 ${mark}`)
      )
    },
    { timeout: 120000, interval: 1500, label: '两端合并收敛' }
  )
  step('merge', converged ? '两端已同时包含双方内容' : '两端未收敛为合并结果')

  const pendingA = readPending('a')
  const pendingB = readPending('b')
  step('pending', `待处理冲突：A=${pendingA.length} 条，B=${pendingB.length} 条`)
  step(
    'pending-detail',
    JSON.stringify({
      a: pendingA.map((item) => ({ path: item.path, reason: item.reason })),
      b: pendingB.map((item) => ({ path: item.path, reason: item.reason }))
    })
  )

  const finalA = readJournal('a', JOURNAL_REL)
  const finalB = readJournal('b', JOURNAL_REL)
  step('final-a', JSON.stringify(finalA.slice(0, 400)))
  step('final-b', JSON.stringify(finalB.slice(0, 400)))
  step('identical', finalA === finalB ? '两端文件逐字节一致' : '两端文件不一致')

  await a.window.screenshot({ path: join(reports, 'a.png') })
  await b.window.screenshot({ path: join(reports, 'b.png') })
  writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
  writeFileSync(
    join(reports, 'result.json'),
    JSON.stringify(
      {
        runId,
        mark,
        journal: JOURNAL_REL,
        reachedB,
        converged,
        identical: finalA === finalB,
        pendingA,
        pendingB
      },
      null,
      2
    ),
    'utf8'
  )
  step('report', `报告目录：${reports}`)
} finally {
  await closeAll()
}
