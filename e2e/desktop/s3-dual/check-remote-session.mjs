#!/usr/bin/env node
/**
 * 核对远端 S3 上的会话对象与两端本地文件/数据库的消息 id 是否一致。
 *
 * 用法：node e2e/desktop/s3-dual/check-remote-session.mjs --session <sessionId>
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fetchRemoteObject } from './helpers/remote-object.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  return fallback
}
const sessionId = argValue('--session')
if (!sessionId) throw new Error('缺少 --session <sessionId>')

const runId = `remote-session-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const vaultRoot = (label) => join(PERSISTENT_ROOT, `instance-${label}`, 'Vaults')

function localIds(label) {
  const file = join(vaultRoot(label), 'Personal', 'Sessions', `${sessionId}.json`)
  const json = JSON.parse(readFileSync(file, 'utf8'))
  const ids = (json.messages || []).map((m) => m.id)
  const dbPath = join(vaultRoot(label), 'baishou_agent.db')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const rows = db
      .prepare('select id from agent_messages where session_id = ? order by order_index, created_at, id')
      .all(sessionId)
    return { file: ids, db: rows.map((r) => r.id) }
  } finally {
    db.close()
  }
}

const remote = await fetchRemoteObject(`Personal/Sessions/${sessionId}.json`, 'instance-a')
const remoteIds = remote.ok
  ? (JSON.parse(remote.text).messages || []).map((m) => m.id)
  : []

const a = localIds('a')
const b = localIds('b')
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i])
const result = {
  sessionId,
  remoteStatus: remote.status,
  remoteOk: remote.ok,
  remoteCount: remoteIds.length,
  localFileA: a.file.length,
  localFileB: b.file.length,
  localDbA: a.db.length,
  localDbB: b.db.length,
  remoteEqualsFileA: same(remoteIds, a.file),
  remoteEqualsFileB: same(remoteIds, b.file),
  remoteEqualsDbA: same(remoteIds, a.db),
  remoteEqualsDbB: same(remoteIds, b.db),
  fileAEqualsFileB: same(a.file, b.file),
  dbAEqualsDbB: same(a.db, b.db),
  order: {
    fileA: a.file,
    fileB: b.file,
    dbA: a.db,
    dbB: b.db,
    remote: remoteIds
  }
}
result.pass =
  result.remoteOk &&
  result.remoteEqualsFileA &&
  result.remoteEqualsFileB &&
  result.remoteEqualsDbA &&
  result.remoteEqualsDbB &&
  result.fileAEqualsFileB &&
  result.dbAEqualsDbB

console.log(JSON.stringify({ ...result, order: undefined }, null, 2))
writeFileSync(join(reports, 'result.json'), JSON.stringify(result, null, 2), 'utf8')
console.log(`报告目录：${reports}`)
