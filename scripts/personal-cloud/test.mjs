import test from 'node:test'
import { request } from 'node:http'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:net'
test('isolated two-account cloud integration', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ainote-sql-'))
  const reservation = createServer().listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  reservation.close()
  const base = 'http://127.0.0.1:' + port
  const opts = {
    cwd: import.meta.dirname,
    env: { ...process.env, AINOTE_DATA: root, PORT: String(port) }
  }
  const password = randomBytes(20).toString('hex')
  const cli = (...args) =>
    execFileSync(process.execPath, ['server.mjs', ...args], {
      ...opts,
      input: password,
      encoding: 'utf8'
    }).trim()
  for (const name of ['a', 'b']) cli('create', name + '@example.com')
  const start = () =>
    spawn(process.execPath, ['server.mjs', 'serve'], { ...opts, stdio: 'inherit' })
  let server = start()
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const closed = once(server, 'exit')
      server.kill()
      await closed
    }
    rmSync(root, { recursive: true, force: true })
  })
  for (let i = 0; i < 50; i++) {
    try {
      await fetch(base + '/health')
      break
    } catch {
      await wait(100)
    }
  }
  for (const [path, type] of [
    ['/', 'text/html'],
    ['/app.js', 'text/javascript'],
    ['/style.css', 'text/css']
  ]) {
    const response = await fetch(base + path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), new RegExp(type))
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  }
  assert.notEqual((await fetch(base + '/web/server.mjs')).status, 200)
  assert.equal(
    (await fetch(base + '/', { headers: { origin: 'https://other.example' } })).status,
    403
  )
  async function api(key, route, body, status = 200, method = body ? 'POST' : 'GET') {
    const res = await fetch(base + '/v1/' + route, {
      method,
      headers: { authorization: 'Bearer ' + key },
      body: JSON.stringify(body)
    })
    const json = await res.json()
    assert.equal(res.status, status, route + ' ' + JSON.stringify(json.error))
    return json.data
  }
  await api('', 'account/me', undefined, 401)
  const login = async (name, deviceId) =>
    api('', 'auth/login-password', { email: name + '@example.com', device: { deviceId }, password })
  const a = await login('a', 'windows'),
    b = await login('b', 'mobile')
  const x = a.accessToken,
    y = b.accessToken
  const secondary = await login('a', 'tablet-1')
  assert.ok((await api(x, 'account/devices')).devices.some((d) => d.deviceId === 'tablet-1'))
  assert.equal((await api(x, 'account/devices/tablet-1/revoke', {})).revokedDeviceId, 'tablet-1')
  await api(secondary.accessToken, 'sync/head', undefined, 401)
  assert.ok((await api(y, 'account/devices')).devices.some((d) => d.deviceId === 'mobile'))
  await api(x, 'account/devices/mobile/revoke', {})
  await api(y, 'sync/head')
  const legacy = await login('a', 'legacy-device')
  await api(x, 'account/devices/legacy-device', undefined, 200, 'DELETE')
  await api(legacy.accessToken, 'sync/head', undefined, 401)
  const key = {
    kdfAlgorithm: 'pbkdf2-sha256',
    kdfParams: { iterations: 210000 },
    kdfSaltHex: randomBytes(32).toString('hex'),
    masterKeyNonceHex: randomBytes(12).toString('hex'),
    encryptedMasterKeyBase64: randomBytes(48).toString('base64'),
    keyVerifyHash: randomBytes(32).toString('hex')
  }
  await api(x, 'account/e2ee-key', key, 200, 'PUT')
  await api(x, 'account/e2ee-key', key, 409, 'PUT')
  assert.equal((await api(y, 'account/e2ee-key')).envelope, null)
  await api(y, 'account/e2ee-key', key, 200, 'PUT')
  await api('', 'sync/head', undefined, 401)
  const bytes = randomBytes(128),
    info = {
      filePath: 'one/a.md',
      sizeBytes: 128,
      contentSha256: createHash('sha256').update(bytes).digest('hex'),
      encryptionIvHex: 'a'.repeat(24),
      expectedRevision: 0
    }
  await api(x, 'sync/upload-prepare', { ...info, filePath: '../a' }, 400)
  const events = await fetch(base + '/v1/sync/events', {
    headers: { authorization: 'Bearer ' + x },
    signal: AbortSignal.timeout(8000)
  })
  const reader = events.body.pipeThrough(new TextDecoderStream()).getReader()
  assert.match((await reader.read()).value, /sync-connected/)
  const prepare = async () => api(x, 'sync/upload-prepare', info)
  const p = await prepare(),
    q = await prepare()
  const put = (p, body) => fetch(p.uploadUrl, { method: 'PUT', body })
  assert.equal((await put(p, randomBytes(128))).status, 400)
  for (const v of [p, q]) assert.equal((await put(v, bytes)).status, 200)
  await api(y, 'sync/upload-complete', p, 404)
  await api(x, 'sync/upload-complete', p)
  assert.match((await reader.read()).value, /sync-head/)
  await reader.cancel()
  await api(x, 'sync/upload-complete', q, 409)
  assert.equal((await api(y, 'sync/files')).files.length, 0)
  await api(y, 'sync/download-url', info, 404)
  const download = await api(x, 'sync/download-url', info)
  assert.deepEqual(Buffer.from(await (await fetch(download.downloadUrl)).arrayBuffer()), bytes)
  await api(x, 'sync/rename-prefix', { oldPrefix: 'one/', newPrefix: 'two/' })
  assert.equal((await api(x, 'sync/files?sinceRevision=1')).files.length, 2)
  await api(x, 'sync/delete', { filePath: 'two/a.md', expectedRevision: 1 })
  const copy = new DatabaseSync(cli('backup'))
  assert.equal(copy.prepare('select count(*) n from sessions').get().n, 0)
  assert.equal(copy.prepare('select count(*) n from versions').get().n, 2)
  copy.close()
  await t.test(
    'interrupted PUT, client exit and service restart preserve committed data',
    async () => {
      const path = { filePath: 'Lab/Attachments/recovery.bin' }
      const head = async () => (await api(y, 'sync/head')).headRevision
      const readCurrent = async () => {
        const { downloadUrl } = await api(y, 'sync/download-url', path)
        const response = await fetch(downloadUrl)
        assert.equal(response.status, 200)
        return Buffer.from(await response.arrayBuffer())
      }
      const old = await api(y, 'sync/upload-prepare', { ...info, ...path })
      assert.equal((await put(old, bytes)).status, 200)
      await api(y, 'sync/upload-complete', old)
      const previous = await head()
      const large = randomBytes(8 * 1024 * 1024 + 91)
      const next = {
        ...info,
        ...path,
        expectedRevision: 1,
        sizeBytes: large.length,
        contentSha256: createHash('sha256').update(large).digest('hex')
      }
      const interrupted = await api(y, 'sync/upload-prepare', next)
      const req = request(interrupted.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Length': large.length }
      })
      req.on('error', () => {})
      await new Promise((resolve, reject) =>
        req.write(large.subarray(0, 2 * 1024 * 1024), (err) => (err ? reject(err) : resolve()))
      )
      await wait(100)
      req.destroy()
      await wait(100)
      await api(y, 'sync/upload-complete', interrupted, 404)
      assert.equal(await head(), previous)
      assert.deepEqual(await readCurrent(), bytes)
      // The next client exits after its PUT, before committing the revision.
      const staged = await api(y, 'sync/upload-prepare', next)
      assert.equal((await put(staged, large)).status, 200)
      assert.deepEqual(await readCurrent(), bytes)
      const closed = once(server, 'exit')
      server.kill('SIGKILL')
      await closed
      server = start()
      for (let i = 0; i < 60; i++) {
        try {
          if ((await fetch(base + '/health')).ok) break
        } catch {}
        await wait(100)
      }
      assert.equal(await head(), previous)
      assert.deepEqual(await readCurrent(), bytes)
      const retry = await api(y, 'sync/upload-prepare', next)
      assert.equal((await put(retry, large)).status, 200)
      await api(y, 'sync/upload-complete', retry)
      await api(y, 'sync/upload-complete', staged, 409)
      assert.equal(await head(), previous + 1)
      assert.deepEqual(await readCurrent(), large)
    }
  )
  await api(x, 'account/verify-identity', { mode: 'password', password })
  await api(
    x,
    'account/password',
    { mode: 'current_password', currentPassword: password, newPassword: password + '1' },
    200,
    'PUT'
  )
  const refreshed = await api('', 'auth/refresh', { refreshToken: a.refreshToken })
  await api('', 'auth/refresh', { refreshToken: a.refreshToken }, 401)
  await api(refreshed.accessToken, 'auth/logout', {})
  await api(refreshed.accessToken, 'sync/head', undefined, 401)
  assert.equal((await fetch(download.downloadUrl)).status, 403)
})
