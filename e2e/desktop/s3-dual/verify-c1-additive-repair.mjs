#!/usr/bin/env node
/**
 * C1 回归：在「合成测试会话」上复现「文件比库多 2 条」的状态，验证存量修复只补不删。
 *
 * 用法：node e2e/desktop/s3-dual/verify-c1-additive-repair.mjs --session <id> [--label b]
 *
 * 步骤：
 * 1. 记录会话文件里的消息 id、库里已有的 id、远端对象内容（作为「零远程变更」的判据）；
 * 2. 正常退出实例 → 直接在 B 端本地库里删掉最后两条消息（用户消息 + 其助手回复），
 *    并清掉该会话的本机同步水位（模拟用户现场：文件 6 条、库 4 条）；
 * 3. 重新启动实例，等待启动后的存量修复；
 * 4. 校验：库里补齐到与文件一致、原有消息一条都没被删、远端对象逐字节未变。
 *
 * 只操作合成测试会话（`同步验证 08xx*`），不触碰用户既有内容。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { fetchRemoteObject } from './helpers/remote-object.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const sessionId = argValue('--session')
const label = argValue('--label', 'b')
if (!sessionId) throw new Error('缺少 --session <sessionId>')

const runId = `c1-additive-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const log = []
function step(id, detail) {
  const line = `[${new Date().toISOString()}] ${id}｜${detail}`
  log.push(line)
  console.log(line)
}
const vaultRoot = join(PERSISTENT_ROOT, `instance-${label}`, 'Vaults')
const dbPath = join(vaultRoot, 'baishou_agent.db')
const sessionFile = join(vaultRoot, 'Personal', 'Sessions', `${sessionId}.json`)

function fileIds() {
  const json = JSON.parse(readFileSync(sessionFile, 'utf8'))
  return (json.messages || []).map((m) => m.id)
}
function dbIds() {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db
      .prepare(
        'select id from agent_messages where session_id = ? order by order_index, created_at, id'
      )
      .all(sessionId)
      .map((r) => r.id)
  } finally {
    db.close()
  }
}

/** 正常退出后做库内手术：删掉最后两条消息，并清掉该会话的本机同步水位。 */
function simulateMissingRows() {
  const db = new DatabaseSync(dbPath)
  try {
    const ids = dbIds()
    const removed = ids.slice(-2)
    for (const id of removed) {
      db.prepare('delete from agent_parts where message_id = ?').run(id)
      db.prepare('delete from agent_messages where id = ?').run(id)
    }
    const row = db.prepare('select value from system_settings where key = ?').get('__session_sync_mtime_v1')
    let hit = null
    if (row?.value) {
      const map = JSON.parse(row.value)
      for (const key of Object.keys(map)) {
        if (key.endsWith(`/${sessionId}`)) {
          hit = key
          break
        }
      }
      if (hit) {
        delete map[hit]
        db.prepare('update system_settings set value = ? where key = ?').run(
          JSON.stringify(map),
          '__session_sync_mtime_v1'
        )
      }
    }
    return { removed, watermarkCleared: !!hit }
  } finally {
    db.close()
  }
}

const before = {
  fileIds: fileIds(),
  dbIds: dbIds()
}
step(
  'before',
  `文件 ${before.fileIds.length} 条，库 ${before.dbIds.length} 条`
)
if (before.fileIds.length < 4) throw new Error('会话消息太少，不适合做这个验证')
if (before.dbIds.length !== before.fileIds.length)
  throw new Error('实验前提不成立：库与文件条数已不一致')

const remoteBefore = await fetchRemoteObject(`Personal/Sessions/${sessionId}.json`, `instance-${label}`)
step('remote-before', `远端对象：ok=${remoteBefore.ok} 长度=${remoteBefore.text.length}`)

// 1) 先正常退出实例，确保数据库没有进程在写
let instance = await launchPackagedInstance({
  label: label.toUpperCase(),
  userDataDir: join(PERSISTENT_ROOT, `instance-${label}`)
})
await instance.window.waitForTimeout(8000)
await instance.close()
await new Promise((r) => setTimeout(r, 3000))

// 2) 库内手术
const surgery = simulateMissingRows()
step('surgery', `已从库里删除 ${surgery.removed.length} 条消息，水位清除=${surgery.watermarkCleared}`)
const afterSurgery = dbIds()
step('after-surgery', `库里剩 ${afterSurgery.length} 条，文件仍是 ${fileIds().length} 条`)

// 3) 重启，等待启动后的存量修复
instance = await launchPackagedInstance({
  label: label.toUpperCase(),
  userDataDir: join(PERSISTENT_ROOT, `instance-${label}`)
})
await instance.window.waitForTimeout(10000)
await instance.window.bringToFront().catch(() => {})

const deadline = Date.now() + 120000
let repaired = false
while (Date.now() < deadline) {
  if (dbIds().length === before.fileIds.length) {
    repaired = true
    break
  }
  await new Promise((r) => setTimeout(r, 2000))
}
step('repair', repaired ? '存量修复已把缺失消息补回' : '120s 内未补齐')

const after = {
  fileIds: fileIds(),
  dbIds: dbIds()
}
const remoteAfter = await fetchRemoteObject(`Personal/Sessions/${sessionId}.json`, `instance-${label}`)
step('remote-after', `远端对象：ok=${remoteAfter.ok} 长度=${remoteAfter.text.length}`)

const restored = before.fileIds.every((id) => after.dbIds.includes(id))
const kept = before.fileIds.every((id) => after.dbIds.includes(id))
const noExtra = after.dbIds.length === before.fileIds.length
const remoteUnchanged = remoteBefore.ok === remoteAfter.ok && remoteBefore.text === remoteAfter.text
const result = {
  sessionId,
  label,
  removedIds: surgery.removed,
  fileCount: before.fileIds.length,
  dbBefore: before.dbIds.length,
  dbAfter: after.dbIds.length,
  restored,
  kept,
  noExtra,
  remoteUnchanged,
  pass: repaired && restored && kept && noExtra && remoteUnchanged
}
step('result', JSON.stringify(result))
writeFileSync(join(reports, 'timeline.txt'), log.join('\n'), 'utf8')
writeFileSync(join(reports, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
step('report', `报告目录：${reports}`)
await instance.close()
