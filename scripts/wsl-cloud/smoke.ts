import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IncrementalBaiShouCloudClient as Client } from '../../packages/core/src/sync/incremental-baishou-cloud.client'
import { unlockEnvelopeWithMasterPassword } from '../../packages/shared/src/sync/baishou-cloud-e2ee.util'

const base = 'http://127.0.0.1:3199'
async function login() {
  const res = await fetch(base + '/v1/auth/login-password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'bob@example.com', password: 'TestPass123!' })
  })
  assert.equal(res.status, 200)
  const {
    data: { accessToken }
  } = await res.json()
  const headers = { Authorization: 'Bearer ' + accessToken }
  const key = await fetch(base + '/v1/account/e2ee-key', { headers })
  const { dekHex } = await unlockEnvelopeWithMasterPassword(
    (await key.json()).data.envelope,
    'SyncPass123!'
  )
  return { client: new Client(base, accessToken, dekHex), headers }
}

async function run(dir: string) {
  assert.equal((await fetch(base + '/__debug/stats')).status, 403)
  assert.equal((await fetch(base + '/v1/sync/head')).status, 401)
  const { client: a } = await login()
  const { client: b, headers } = await login()
  const name = process.argv[2] || 'probe-' + crypto.randomUUID() + '.md'
  assert.match(name, /^probe-[a-f0-9-]{36}\.md$/)
  const file = join(dir, 'test.md')
  if (!process.argv[2]) {
    const stream = await fetch(base + '/v1/sync/events', {
      headers,
      signal: AbortSignal.timeout(10000)
    })
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
    async function event(type: string) {
      let text = ''
      while (!text.includes('event: ' + type)) {
        const chunk = await reader.read()
        assert(!chunk.done)
        text += chunk.value
      }
    }
    await event('sync-connected')
    writeFileSync(file, '测试日记 v1')
    await a.uploadFile(file, name)
    await event('sync-head')
    await reader.cancel()
    rmSync(file)
    await b.downloadFile(name, file)
    assert.equal(readFileSync(file, 'utf8'), '测试日记 v1')
    writeFileSync(file, '测试日记 v2')
    await b.uploadFile(file, name, { expectedRevision: 1 })
    await assert.rejects(
      a.uploadFile(file, name, { expectedRevision: 1 }),
      /409|REVISION_CONFLICT|Revision conflict/
    )
    await assert.rejects(a.deleteFile(name, 1), /409|REVISION_CONFLICT|Stale delete/)
    console.log('SSE, transfer and stale writes OK', name)
    rmSync(file)
  }
  await a.downloadFile(name, file)
  assert.equal(readFileSync(file, 'utf8'), '测试日记 v2')
  const { versions } = await b.listFileVersions(name)
  assert.equal(versions.length, 2)
  assert.equal((await b.downloadFileVersion(versions[1].versionId)).toString(), '测试日记 v1')
  if (process.argv[2]) {
    await a.renameFile(name, name + '.renamed')
    await b.deleteFile(name + '.renamed', 1)
    assert(!(await a.listAllSyncFiles()).some((f) => f.filePath.startsWith(name) && !f.isDeleted))
    console.log('Recovery, rename and delete OK')
  }
  console.log('Current and archived versions OK')
}

const dir = mkdtempSync(join(tmpdir(), 'ainote-probe-'))
run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
