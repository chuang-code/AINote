import test from 'node:test'
import { request } from 'node:http'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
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
    env: {
      ...process.env,
      PUBLIC_URL: '',
      AINOTE_LAN_IP: '192.168.1.20',
      AINOTE_LAN_FORWARD: '1',
      AINOTE_DATA: root,
      PORT: String(port)
    }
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
  const health = (ip, origin) =>
    new Promise((resolve, reject) => {
      const headers = { host: ip + ':' + port }
      if (origin) headers.origin = origin
      request(base + '/health', { headers }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
        .on('error', reject)
        .end()
    })
  assert.equal(await health('192.168.1.20', 'http://192.168.1.20:' + port), 200)
  assert.equal(await health('192.168.1.20', base), 403)
  assert.equal(await health('192.168.1.21'), 403)
  assert.equal(await health('203.0.113.1'), 403)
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
  assert.equal((await api('', 'auth/setup')).required, false)
  await api('', 'auth/setup', {}, 409)
  await api('', 'account/me', undefined, 401)
  const login = async (name, deviceId) =>
    api('', 'auth/login-password', { email: name + '@example.com', device: { deviceId }, password })
  const a = await login('a', 'windows'),
    b = await login('b', 'mobile')
  const x = a.accessToken,
    y = b.accessToken
  await t.test(
    'admin manages ordinary accounts without exposing credentials or granting privileges',
    async () => {
      const users = 'admin/users'
      const email = 'new@example.local'
      const creds = { email, password, device: { deviceId: 'test-user' } }
      assert.equal(a.user.isAdmin, true)
      assert.equal(b.user.isAdmin, false)
      await api('', users, undefined, 401)
      await api(y, users, undefined, 403)
      await api(y, users, creds, 403)
      await api(x, users, { email, password: 'short' }, 400)
      await api(x, users, { ...creds, storageQuotaBytes: -1 }, 400)
      await api(x, users, {
        ...creds,
        isAdmin: true,
        storageQuotaBytes: 512,
        historyQuotaBytes: 256
      })
      await api(x, users, { ...creds, email: email.toUpperCase() }, 409)
      const list = (await api(x, users)).users
      const member = list.find((row) => row.email === email)
      assert.deepEqual(Object.keys(member).sort(), [
        'createdAt',
        'disabled',
        'email',
        'historyQuotaBytes',
        'historyUsedBytes',
        'id',
        'isAdmin',
        'storageQuotaBytes',
        'storageUsedBytes'
      ])
      assert.equal(member.isAdmin, false)
      assert.equal(member.storageQuotaBytes, 512)
      assert.equal(member.historyQuotaBytes, 256)
      const loggedIn = await api('', 'auth/login-password', creds)
      const reset = users + '/' + member.id + '/reset-password'
      await api(y, reset, creds, 403)
      await api(x, users + '/' + a.user.id + '/reset-password', creds, 403)
      await api(x, reset, { password: password + '2' })
      await api(loggedIn.accessToken, 'account/me', undefined, 401)
      await api('', 'auth/refresh', { refreshToken: loggedIn.refreshToken }, 401)
      await api('', 'auth/login-password', creds, 401)
      const updated = await api('', 'auth/login-password', { ...creds, password: password + '2' })
      assert.equal(updated.user.id, member.id)
      assert.equal(updated.user.isAdmin, false)
    }
  )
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
  await t.test(
    'per-account limits survive restart and guard file and archive growth independently',
    async () => {
      const quotas = 'admin/users/' + b.user.id + '/quotas'
      const head = () => api(y, 'sync/head')
      const before = await head()
      const initial = {
        storageQuotaBytes: before.storageQuotaBytes,
        historyQuotaBytes: before.historyQuotaBytes
      }
      assert.equal(initial.storageQuotaBytes, 10 * 1024 ** 3)
      assert.equal(initial.historyQuotaBytes, initial.storageQuotaBytes)
      const created = (await api(x, 'admin/users')).users.find(
        (row) => row.email === 'new@example.local'
      )
      assert.equal(created.storageQuotaBytes, 512)
      assert.equal(created.historyQuotaBytes, 256)
      await api(y, quotas, initial, 403)
      for (const invalid of [0, -1, 2.5, null, Number.MAX_SAFE_INTEGER + 1, '10']) {
        await api(x, quotas, { ...initial, historyQuotaBytes: invalid }, 400)
      }
      await api(x, quotas, {}, 400)
      const quotaFile = { ...info, filePath: 'quota/test.bin' }
      const staged = await api(y, 'sync/upload-prepare', quotaFile)
      assert.equal((await put(staged, bytes)).status, 200)
      const limits = {
        storageQuotaBytes: before.storageUsedBytes - 1,
        historyQuotaBytes: before.historyUsedBytes
      }
      await api(x, quotas, limits)
      assert.deepEqual(await head(), { ...before, ...limits })
      assert.equal((await api(x, 'sync/head')).storageQuotaBytes, initial.storageQuotaBytes)
      await api(y, 'sync/upload-prepare', quotaFile, 413)
      await api(y, 'sync/upload-complete', staged, 413)
      const filePath = 'Lab/Attachments/recovery.bin'
      await api(y, 'sync/delete', { filePath }, 413)
      await api(y, 'sync/rename', { oldFilePath: filePath, newFilePath: 'moved.bin' }, 413)
      assert.deepEqual(await head(), { ...before, ...limits })
      const exact = { ...limits, storageQuotaBytes: before.storageUsedBytes + bytes.length }
      await api(x, quotas, exact)
      await api(y, 'sync/upload-complete', staged)
      const replace = await api(y, 'sync/upload-prepare', { ...quotaFile, expectedRevision: 1 })
      assert.equal((await put(replace, bytes)).status, 200)
      await api(y, 'sync/upload-complete', replace, 413)
      await api(x, quotas, { ...exact, historyQuotaBytes: exact.historyQuotaBytes + bytes.length })
      await api(y, 'sync/upload-complete', replace)
      await api(x, quotas, initial)
      const own = 'admin/users/' + a.user.id + '/quotas'
      await api(x, own, limits)
      assert.equal(
        (await api(x, 'account/me')).subscription.historyQuotaBytes,
        limits.historyQuotaBytes
      )
      await api(x, own, initial)
    }
  )
  await t.test(
    'server overview is admin-only and counts storage and unique authorized devices',
    async () => {
      const route = 'admin/overview'
      await api('', route, undefined, 401)
      await api(y, route, undefined, 403)
      const summary = await api(x, route)
      const { users } = await api(x, 'admin/users')
      assert.equal(summary.accountCount, users.length)
      assert.equal(summary.disabledCount, 0)
      for (const field of ['storageUsedBytes', 'historyUsedBytes']) {
        assert.equal(
          summary[field],
          users.reduce((sum, user) => sum + user[field], 0)
        )
      }
      assert.equal(summary.totalUsedBytes, summary.storageUsedBytes + summary.historyUsedBytes)
      const disk = summary.disk
      assert.ok(disk.totalBytes > 0 && disk.usedBytes > 0 && disk.availableBytes >= 0)
      assert.equal(disk.totalBytes, disk.usedBytes + disk.availableBytes + disk.reservedBytes)
      const duplicate = await login('a', 'mobile')
      const after = await api(x, route)
      assert.ok(summary.deviceCount >= 2)
      assert.equal(after.deviceCount, summary.deviceCount)
      assert.equal(after.sessionCount, summary.sessionCount + 1)
      await api(duplicate.accessToken, 'auth/logout', {})
    }
  )
  await t.test(
    'admin revokes only the selected session across accounts and token rotation',
    async () => {
      const allDevices = async () => (await api(x, 'admin/devices')).devices
      await api('', 'admin/devices', undefined, 401)
      await api(y, 'admin/devices', undefined, 403)
      const other = await api('', 'auth/login-password', {
        email: b.user.email,
        password,
        device: {
          deviceId: 'windows',
          deviceName: 'Laptop',
          platform: 'windows',
          appVersion: '2.3.4'
        }
      })
      const list = await allDevices()
      const own = list.find((d) => d.isCurrentDevice)
      const target = list.find((d) => d.email === b.user.email && d.deviceId === 'windows')
      assert.equal(own.email, a.user.email)
      assert.equal(own.deviceId, target.deviceId)
      assert.equal(target.deviceName, 'Laptop')
      assert.equal(target.platform, 'windows')
      assert.equal(target.loginIp, '127.0.0.1')
      assert.equal(target.appVersion, '2.3.4')
      assert.equal(target.online, true)
      assert.ok(Date.parse(target.loginAt) > 0)
      assert.ok(!('access' in target) && !('refresh' in target))
      assert.ok((await api(y, 'account/devices')).devices.every((d) => d.email === b.user.email))
      await api(y, 'admin/sessions/' + own.sessionId + '/revoke', {}, 403)
      await api(y, 'account/sessions/' + own.sessionId + '/revoke', {}, 404)
      const rotated = await api('', 'auth/refresh', { refreshToken: other.refreshToken })
      await wait(1050)
      await api(rotated.accessToken, 'sync/head')
      const same = (await allDevices()).find((d) => d.sessionId === target.sessionId)
      assert.equal(same.loginAt, target.loginAt)
      assert.equal(same.loginIp, target.loginIp)
      assert.ok(Date.parse(same.lastActiveAt) > Date.parse(target.lastActiveAt))
      const stream = await fetch(base + '/v1/sync/events', {
        headers: { authorization: 'Bearer ' + rotated.accessToken },
        signal: AbortSignal.timeout(4000)
      })
      const reader = stream.body.getReader()
      await reader.read()
      const revoke = 'admin/sessions/' + target.sessionId + '/revoke'
      await api(x, revoke, {})
      assert.equal((await reader.read()).done, true)
      await api(rotated.accessToken, 'sync/head', undefined, 401)
      await api('', 'auth/refresh', { refreshToken: rotated.refreshToken }, 401)
      await api(x, 'sync/head')
      await api(y, 'sync/head')
      const newer = await login('b', 'windows')
      await api(x, revoke, {}, 404)
      await api(newer.accessToken, 'sync/head')
      const replacement = (await allDevices()).find(
        (d) => d.email === b.user.email && d.deviceId === 'windows'
      )
      await api(y, 'account/sessions/' + replacement.sessionId + '/revoke', {})
      await api(newer.accessToken, 'sync/head', undefined, 401)
    }
  )
  await t.test(
    'disable, enable and confirmed deletion isolate user data and invalidate all sessions',
    async () => {
      const route = 'admin/users/' + b.user.id + '/'
      const findMember = async () =>
        (await api(x, 'admin/users')).users.find((row) => row.id === b.user.id)
      const member = await findMember()
      assert.equal(member.disabled, false)
      const usage = (await api(y, 'account/me')).subscription
      assert.ok(usage.storageUsedBytes > 0 && usage.historyUsedBytes > 0)
      for (const field of [
        'storageUsedBytes',
        'storageQuotaBytes',
        'historyUsedBytes',
        'historyQuotaBytes'
      ]) {
        assert.equal(member[field], usage[field])
      }
      for (const action of ['disable', 'enable', 'delete']) {
        await api(y, route + action, { confirmEmail: b.user.email }, 403)
        await api(x, 'admin/users/' + a.user.id + '/' + action, { confirmEmail: a.user.email }, 403)
      }
      const other = await login('b', 'another-device')
      const events = await fetch(base + '/v1/sync/events', {
        headers: { authorization: 'Bearer ' + y },
        signal: AbortSignal.timeout(4000)
      })
      const reader = events.body.getReader()
      assert.equal((await reader.read()).done, false)
      const pending = await api(y, 'sync/upload-prepare', info)
      const oldDownload = await api(y, 'sync/download-url', {
        filePath: 'Lab/Attachments/recovery.bin'
      })
      const beforeDisable = await api(x, 'admin/overview')
      await api(x, route + 'disable', {})
      const disabled = await api(x, 'admin/overview')
      assert.equal(disabled.disabledCount, 1)
      assert.equal(disabled.deviceCount, beforeDisable.deviceCount - 2)
      assert.equal(disabled.totalUsedBytes, beforeDisable.totalUsedBytes)
      assert.equal((await reader.read()).done, true)
      assert.equal((await findMember()).disabled, true)
      for (const device of [b, other]) {
        await api(device.accessToken, 'account/me', undefined, 401)
        await api('', 'auth/refresh', { refreshToken: device.refreshToken }, 401)
      }
      assert.equal((await put(pending, bytes)).status, 403)
      assert.equal((await fetch(oldDownload.downloadUrl)).status, 403)
      await api(
        '',
        'auth/login-password',
        { email: b.user.email, password, device: { deviceId: 'disabled' } },
        403
      )
      await api(x, route + 'enable', {})
      assert.deepEqual(await findMember(), member)
      await api(y, 'sync/head', undefined, 401)
      await api('', 'auth/refresh', { refreshToken: b.refreshToken }, 401)
      const enabled = await login('b', 'mobile')
      await api(x, route + 'delete', {}, 400)
      await api(x, route + 'delete', { confirmEmail: a.user.email }, 400)
      await api(enabled.accessToken, 'sync/head')
      await api(enabled.accessToken, 'sync/upload-prepare', info)
      await api(x, route + 'delete', { confirmEmail: b.user.email })
      await api(enabled.accessToken, 'sync/head', undefined, 401)
      await api('', 'auth/refresh', { refreshToken: enabled.refreshToken }, 401)
      assert.equal(await findMember(), undefined)
      const afterDelete = await api(x, 'admin/overview')
      assert.equal(afterDelete.accountCount, beforeDisable.accountCount - 1)
      assert.equal(
        afterDelete.totalUsedBytes,
        beforeDisable.totalUsedBytes - member.storageUsedBytes - member.historyUsedBytes
      )
      const db = new DatabaseSync(join(root, 'cloud.sqlite'), { readOnly: true })
      try {
        for (const table of ['sessions', 'pending', 'files', 'versions']) {
          assert.equal(
            db.prepare('SELECT count(*) n FROM ' + table + ' WHERE uid=?').get(b.user.id).n,
            0
          )
        }
        assert.ok(db.prepare('SELECT count(*) n FROM versions WHERE uid=?').get(a.user.id).n > 0)
      } finally {
        db.close()
      }
    }
  )
  await t.test('bulk sign-out is admin-only, scoped and rejects stale device lists', async () => {
    const loginMember = (deviceId) =>
      api('', 'auth/login-password', {
        email: 'new@example.local',
        password: password + '2',
        device: { deviceId }
      })
    const first = await loginMember('test-user')
    const second = await loginMember('second')
    const id = first.user.id
    const path = 'admin/users/' + id + '/revoke-sessions'
    const db = new DatabaseSync(join(root, 'cloud.sqlite'))
    try {
      db.prepare('UPDATE sessions SET last_active=? WHERE uid=?').run(Date.now() - 180000, id)
    } finally {
      db.close()
    }
    const { devices, accounts } = await api(x, 'admin/devices')
    assert.ok(accounts.some((a) => a.id === id))
    const selected = devices.filter((d) => d.accountId === id)
    assert.equal(selected.length, 2)
    assert.ok(selected.every((d) => !d.online))
    const sessionIds = selected.map((d) => d.sessionId)
    await api(first.accessToken, path, { sessionIds }, 403)
    await api(x, path, { sessionIds: sessionIds.slice(1) }, 409)
    const own = await api(second.accessToken, 'account/devices')
    assert.equal(own.accounts, undefined)
    assert.ok(own.devices.every((d) => d.accountId === id))
    const events = await fetch(base + '/v1/sync/events', {
      headers: { authorization: 'Bearer ' + first.accessToken },
      signal: AbortSignal.timeout(5000)
    })
    const reader = events.body.getReader()
    await reader.read()
    assert.equal((await api(x, path, { sessionIds })).revoked, 2)
    assert.equal((await reader.read()).done, true)
    for (const device of [first, second]) {
      await api(device.accessToken, 'account/me', undefined, 401)
      await api('', 'auth/refresh', { refreshToken: device.refreshToken }, 401)
    }
    await api(x, 'account/me')
    const back = await loginMember('second')
    await api(back.accessToken, 'account/me')
  })
  await t.test(
    'password policy applies only to new passwords and survives new database connections',
    async () => {
      const path = 'admin/password-policy'
      const policy = { minLength: 8, letters: true, digits: true, symbols: true }
      const original = (await api(x, 'account/me')).passwordPolicy
      assert.equal(original.minLength, 12)
      const email = 'policy@example.local'
      const credentials = { email, password: 'abc1234!', device: { deviceId: 'policy-test' } }
      await api(x, 'admin/users', credentials, 400)
      for (const invalid of [7, 129, 9.5, '12'])
        await api(x, path, { ...policy, minLength: invalid }, 400, 'PUT')
      await api(x, path, { ...policy, digits: 1 }, 400, 'PUT')
      assert.deepEqual(await api(x, path, policy, 200, 'PUT'), policy)
      assert.deepEqual((await api(x, 'admin/users')).passwordPolicy, policy)
      for (const invalid of ['abc123!', '1234567!', 'abcdefg!', 'abc12345', ' abc123!']) {
        await api(x, 'admin/users', { email, password: invalid }, 400)
      }
      await api(x, 'admin/users', credentials)
      const member = await api('', 'auth/login-password', credentials)
      await api(member.accessToken, path, original, 403, 'PUT')
      const reset = 'admin/users/' + member.user.id + '/reset-password'
      await api(x, reset, { password: 'abc12345' }, 400)
      await api(
        member.accessToken,
        'account/password',
        {
          mode: 'current_password',
          currentPassword: credentials.password,
          newPassword: 'abcdefg!'
        },
        400,
        'PUT'
      )
      await api(x, path, { ...policy, minLength: 20 }, 200, 'PUT')
      await api('', 'auth/login-password', credentials)
      const cliResult = spawnSync(process.execPath, ['server.mjs', 'reset', email], {
        ...opts,
        input: credentials.password,
        encoding: 'utf8'
      })
      assert.notEqual(cliResult.status, 0)
      assert.match(cliResult.stderr, /20–128/)
      await api(x, path, original, 200, 'PUT')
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

for (const secure of [false, true]) {
  test(
    secure ? 'public setup requires a single-use code' : 'local setup allows one account',
    async (t) => {
      const root = mkdtempSync(join(tmpdir(), 'ainote-first-'))
      const reservation = createServer().listen(0, '127.0.0.1')
      await once(reservation, 'listening')
      const port = reservation.address().port
      reservation.close()
      const origin = secure ? 'https://cloud.example' : 'http://127.0.0.1:' + port
      const codeFile = join(root, 'setup-code')
      const server = spawn(process.execPath, ['server.mjs', 'serve'], {
        cwd: import.meta.dirname,
        stdio: 'inherit',
        env: {
          ...process.env,
          PORT: String(port),
          PUBLIC_URL: origin,
          AINOTE_DATA: root,
          AINOTE_SETUP_FILE: codeFile
        }
      })
      t.after(async () => {
        if (server.exitCode === null && server.signalCode === null) {
          const closed = once(server, 'exit')
          server.kill()
          await closed
        }
        rmSync(root, { recursive: true, force: true })
      })
      function call(body, headers = {}, path = '/v1/auth/setup') {
        return new Promise((resolve, reject) => {
          const req = request(
            {
              hostname: '127.0.0.1',
              port,
              path,
              method: body ? 'POST' : 'GET',
              headers: {
                host: new URL(origin).host,
                origin,
                'content-type': 'application/json',
                ...headers
              }
            },
            async (res) => {
              let raw = ''
              for await (const part of res) raw += part
              resolve({
                status: res.statusCode,
                cookie: res.headers['set-cookie']?.[0],
                ...JSON.parse(raw)
              })
            }
          )
          req.on('error', reject)
          req.end(JSON.stringify(body))
        })
      }
      for (let i = 0; i < 50; i++) {
        try {
          await call()
          break
        } catch {
          await wait(100)
        }
      }
      assert.deepEqual((await call()).data, {
        required: true,
        codeRequired: secure,
        passwordPolicy: { minLength: 12, letters: false, digits: false, symbols: false }
      })
      const body = {
        email: 'First@example.local',
        password: randomBytes(16).toString('hex'),
        deviceId: 'web-test'
      }
      if (secure) {
        assert.equal((await call(body)).status, 403)
        assert.equal((await call({ ...body, code: 'invalid' })).status, 403)
        body.code = readFileSync(codeFile, 'utf8').trim()
      }
      assert.equal((await call(body, { origin: 'https://wrong.example' })).status, 403)
      assert.equal((await call({ ...body, password: 'short' })).status, 400)
      assert.equal((await call({ ...body, email: 'invalid' })).status, 400)
      const results = await Promise.all([
        call(body),
        call({ ...body, email: 'second@example.local' })
      ])
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409])
      const winner = results.find((r) => r.status === 200).data
      const me = await call(
        undefined,
        { authorization: 'Bearer ' + winner.accessToken },
        '/v1/account/me'
      )
      assert.equal(winner.user.isAdmin, true)
      assert.equal(me.data.user.isAdmin, true)
      assert.equal(me.data.user.id, winner.user.id)
      assert.equal(me.data.user.email, winner.user.email.toLowerCase())
      assert.equal(existsSync(codeFile), false)
      assert.deepEqual((await call()).data, { required: false, codeRequired: false })
      assert.equal((await call(body)).status, 409)
      await t.test(
        'browser sessions require both credentials and cannot return after logout or revocation',
        async () => {
          const auth = { authorization: 'Bearer ' + winner.accessToken }
          for (const remember of [false, true]) {
            const result = await call(
              {
                email: winner.user.email,
                password: body.password,
                remember,
                device: { deviceId: 'remember-test', platform: 'web' }
              },
              { 'x-ainote-web': 'login' },
              '/v1/auth/login-password'
            )
            assert.equal(result.status, 200)
            assert.equal(result.data.accessToken, undefined)
            assert.equal(result.data.refreshToken, undefined)
            assert.match(result.cookie, /HttpOnly; SameSite=Strict/)
            assert.equal(result.cookie.includes('; Secure'), secure)
            assert.equal(result.cookie.includes('Max-Age=2592000'), remember)
            if (!remember) assert.doesNotMatch(result.cookie, /Max-Age/)
            const cookie = result.cookie.split(';')[0]
            const key = { 'x-ainote-web': result.data.webKey }
            const headers = { cookie, ...key }
            const restore = (headers) => call(undefined, headers, '/v1/account/me')
            assert.equal((await restore({ cookie })).status, 401)
            assert.equal((await restore(key)).status, 401)
            assert.equal((await restore(headers)).data.user.id, winner.user.id)
            if (remember) {
              const list = await call(undefined, auth, '/v1/admin/devices')
              const device = list.data.devices.find((d) => d.deviceId === 'remember-test')
              assert.equal(
                (await call({}, auth, '/v1/admin/sessions/' + device.sessionId + '/revoke')).status,
                200
              )
            } else {
              const logout = await call({}, headers, '/v1/auth/logout')
              assert.equal(logout.status, 200)
              assert.match(logout.cookie, /Max-Age=0/)
            }
            const stale = await restore(headers)
            assert.equal(stale.status, 401)
            assert.match(stale.cookie, /Max-Age=0/)
          }
        }
      )
      const db = new DatabaseSync(join(root, 'cloud.sqlite'), { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 1)
      } finally {
        db.close()
      }
    }
  )
}

test('legacy migration assigns a single administrator once', (t) => {
  for (const nominated of ['', 'owner@example.local']) {
    const root = mkdtempSync(join(tmpdir(), 'ainote-legacy-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const db = new DatabaseSync(join(root, 'cloud.sqlite'))
    try {
      db.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, email TEXT UNIQUE);
        INSERT INTO users VALUES ('a','lab@example.local'),('b','owner@example.local');
        CREATE TABLE sessions(access TEXT PRIMARY KEY,refresh TEXT UNIQUE,uid TEXT,device TEXT,expires INTEGER,until INTEGER);
        INSERT INTO sessions VALUES ('abc','def','a','{}',3600001,7200000);`)
      for (const email of [nominated, nominated ? 'lab@example.local' : 'owner@example.local']) {
        execFileSync(process.execPath, ['store.mjs'], {
          cwd: import.meta.dirname,
          env: { ...process.env, AINOTE_DATA: root, AINOTE_INITIAL_ADMIN: email }
        })
        const legacy = db.prepare('SELECT * FROM sessions').get()
        assert.equal(legacy.login_ip, null)
        assert.equal(legacy.logged_in, null)
        assert.equal(legacy.last_active, 1)
        assert.match(legacy.session_id, /^[0-9a-f]{32}$/)
        assert.deepEqual(
          db
            .prepare('SELECT email FROM users WHERE is_admin=1')
            .all()
            .map((row) => row.email),
          [nominated || 'lab@example.local']
        )
      }
    } finally {
      db.close()
    }
  }
})
