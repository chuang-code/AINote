import http from 'node:http'
import {
  one,
  all,
  run,
  transaction,
  token,
  hash,
  verify,
  iso,
  account,
  backup,
  changePassword
} from './store.mjs'
import { check, sync, usage, maxFile, saveKey } from './sync.mjs'
import { serveManagementPage } from './web-server.mjs'
const [command, email] = process.argv.slice(2)
if (command === 'backup') {
  backup()
  process.exit(0)
}
if (command === 'create' || command === 'reset') {
  let password = ''
  for await (const chunk of process.stdin) password += chunk
  await account(command, email.trim().toLowerCase(), password.trim())
  process.exit(0)
}
if (command !== 'serve') throw Error('Expected serve/create/reset/backup')
const port = Number(process.env.PORT || 3100)
const origin = new URL(process.env.PUBLIC_URL || 'http://127.0.0.1:' + port)
if (origin.protocol !== 'https:' && origin.origin !== 'http://127.0.0.1:' + port)
  throw Error('HTTPS required')
const tickets = new Map(),
  streams = new Map()
const session = (access) =>
  one('SELECT * FROM sessions WHERE access=? AND expires>?', access, Date.now())
function user(u) {
  return {
    id: u.id,
    email: u.email,
    nickname: u.email.split('@')[0],
    avatarUrl: null,
    hasPassword: true,
    hasE2eeMasterKey: !!u.envelope,
    createdAt: u.created,
    deletionRequestedAt: null,
    deletionScheduledAt: null
  }
}
function issue(uid, device) {
  const accessToken = token(),
    refreshToken = token()
  run(
    'INSERT INTO sessions VALUES(?,?,?,?,?,?)',
    hash(accessToken),
    hash(refreshToken),
    uid,
    JSON.stringify(device),
    Date.now() + 3600000,
    Date.now() + 90 * 86400000
  )
  return { accessToken, refreshToken, expiresInSeconds: 3600 }
}
function cleanup() {
  run('DELETE FROM pending WHERE expires<=?', Date.now())
  run('DELETE FROM sessions WHERE until<=?', Date.now())
  for (const [key, t] of tickets) if (t.until <= Date.now()) tickets.delete(key)
  for (const [res, s] of streams)
    if (!session(s.access)) res.end()
    else res.write(': ping\n\n')
}
cleanup()
setInterval(cleanup, 20000).unref()
async function read(req, max) {
  check(
    !req.headers['content-length'] || Number(req.headers['content-length']) <= max,
    413,
    'TOO_LARGE'
  )
  const parts = []
  let size = 0
  for await (const part of req) {
    size += part.length
    check(size <= max, 413, 'TOO_LARGE')
    parts.push(part)
  }
  return Buffer.concat(parts)
}
let attempts = 0,
  busy = 0,
  transfers = 0
setInterval(() => {
  attempts = 0
}, 60000).unref()
async function handle(req, res) {
  const url = new URL(req.url, origin),
    path = url.pathname,
    method = req.method
  check(
    req.headers.host === origin.host &&
      url.origin === origin.origin &&
      (!req.headers.origin || req.headers.origin === origin.origin) &&
      req.headers['sec-fetch-site'] !== 'cross-site',
    403,
    'LOCAL_ONLY'
  )
  if (path === '/health') return { ok: true, service: 'ainote-cloud' }
  if (serveManagementPage(method, path, res)) return
  if (path.startsWith('/blob/')) {
    const key = path.slice(6),
      t = tickets.get(key)
    check(
      t && t.method === method && t.until > Date.now() && session(t.access),
      403,
      'TICKET_EXPIRED'
    )
    check(transfers < 4, 429, 'BUSY')
    transfers++
    try {
      if (method === 'PUT') {
        const row = one('SELECT meta FROM pending WHERE uid=? AND id=?', t.uid, t.id)
        check(row, 404, 'UPLOAD_SESSION_NOT_FOUND')
        const meta = JSON.parse(row.meta),
          bytes = await read(req, meta.sizeBytes)
        check(
          bytes.length === meta.sizeBytes && hash(bytes) === meta.contentSha256,
          400,
          'INVALID_CONTENT'
        )
        check(
          run(
            'UPDATE pending SET bytes=? WHERE uid=? AND id=? AND bytes IS NULL AND expires>?',
            bytes,
            t.uid,
            t.id,
            Date.now()
          ).changes,
          409,
          'INVALID_UPLOAD'
        )
        tickets.delete(key)
        res.writeHead(200)
        res.end()
        return
      }
      const v = one('SELECT bytes FROM versions WHERE id=? AND uid=?', t.id, t.uid)
      check(v, 404, 'VERSION_NOT_FOUND')
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': v.bytes.length
      })
      await new Promise((resolve) => {
        res.once('close', resolve)
        res.end(v.bytes, resolve)
      })
      return
    } finally {
      transfers--
    }
  }
  const raw = await read(req, 65536)
  const b = raw.length ? JSON.parse(raw.toString()) : {}
  check(b && typeof b === 'object' && !Array.isArray(b))
  const route = method + ' ' + path
  if (route === 'GET /v1/legal/agreement')
    return {
      version: '1',
      updatedAt: '2026-12-30T00:00:00Z',
      title: '自建同步服务',
      markdown:
        '个人自建服务。文件内容由客户端加密，路径与设备信息保存在自建服务器。请妥善保管应急恢复密钥。'
    }
  if (route === 'GET /v1/billing/plans') return { plans: [] }
  if (route === 'POST /v1/auth/login-password') {
    check(++attempts <= 20 && busy < 2, 429, 'LOGIN_LIMIT')
    check(
      typeof b.email === 'string' &&
        typeof b.password === 'string' &&
        b.password.length <= 128 &&
        typeof b.device?.deviceId === 'string' &&
        b.device.deviceId.length > 0
    )
    const u = one('SELECT * FROM users WHERE email=?', b.email.trim().toLowerCase())
    busy++
    try {
      check(await verify(u, b.password), 401, 'AUTH_INVALID_CREDENTIALS', '邮箱或密码错误')
    } finally {
      busy--
    }
    return transaction(() => {
      check(
        one('SELECT salt FROM users WHERE id=?', u.id)?.salt === u.salt,
        401,
        'AUTH_UNAUTHORIZED'
      )
      const { deviceId, deviceName, platform, appVersion } = b.device
      run(
        "DELETE FROM sessions WHERE uid=? AND json_extract(device,'$.deviceId')=?",
        u.id,
        deviceId
      )
      check(one('SELECT count(*) n FROM sessions WHERE uid=?', u.id).n < 20, 403, 'DEVICE_LIMIT')
      return { ...issue(u.id, { deviceId, deviceName, platform, appVersion }), user: user(u) }
    })
  }
  if (route === 'POST /v1/auth/refresh')
    return transaction(() => {
      const s = one(
        'SELECT * FROM sessions WHERE refresh=? AND until>?',
        hash(b.refreshToken),
        Date.now()
      )
      check(
        s && (!b.deviceId || b.deviceId === JSON.parse(s.device).deviceId),
        401,
        'AUTH_REFRESH_TOKEN_INVALID'
      )
      run('DELETE FROM sessions WHERE access=?', s.access)
      return issue(s.uid, JSON.parse(s.device))
    })
  const access = hash(/^Bearer (.+)$/i.exec(req.headers.authorization)?.[1] || '')
  const s = session(access)
  check(s, 401, 'AUTH_TOKEN_EXPIRED')
  const uid = s.uid,
    device = JSON.parse(s.device)
  const u = one('SELECT * FROM users WHERE id=?', uid)
  if (route === 'POST /v1/account/verify-identity' || route === 'PUT /v1/account/password') {
    check(++attempts <= 20 && busy < 2, 429, 'LOGIN_LIMIT')
    const update = method === 'PUT'
    const password = update ? b.currentPassword : b.password
    check(
      b.mode === (update ? 'current_password' : 'password') &&
        typeof password === 'string' &&
        password.length <= 128
    )
    busy++
    try {
      check(await verify(u, password), 403, 'AUTH_INVALID_CREDENTIALS', '密码错误')
      check(session(access), 401, 'SESSION_REVOKED')
      if (!update) return { verified: true, verifiedAt: iso() }
      check(
        typeof b.newPassword === 'string' &&
          b.newPassword.length >= 16 &&
          b.newPassword.length <= 128,
        400,
        'INVALID_PASSWORD',
        '登录密码需 16 至 128 位'
      )
      const revokedOtherSessions = await changePassword(u, access, b.newPassword)
      check(revokedOtherSessions !== null, 409, 'SESSION_REVOKED')
      return { passwordUpdated: true, hasPassword: true, revokedOtherSessions }
    } finally {
      busy--
    }
  }
  if (route === 'POST /v1/auth/logout') {
    run('DELETE FROM sessions WHERE access=?', access)
    return { loggedOut: true }
  }
  if (route === 'GET /v1/account/titles/equipped')
    return { equippedTitle: null, equippedTitleId: null }
  if (route === 'GET /v1/billing/orders') return { orders: [] }
  if (route === 'GET /v1/account/me')
    return {
      user: user(u),
      activeDeviceCount: one('SELECT count(*) n FROM sessions WHERE uid=?', uid).n,
      subscription: {
        ...usage(u),
        status: 'active',
        planId: 'personal',
        maxDevices: 20,
        maxSingleFileSizeBytes: maxFile,
        monthlyDownloadQuotaBytes: 0,
        monthlyDownloadUsedBytes: 0,
        historyRetentionDays: 0,
        currentPeriodEnd: null,
        readonlyPeriodEnd: null,
        frozenPeriodEnd: null
      }
    }
  if (route === 'GET /v1/account/devices')
    return {
      devices: all('SELECT * FROM sessions WHERE uid=?', uid).map((row) => ({
        ...JSON.parse(row.device),
        lastIp: null,
        lastActiveAt: iso(row.expires - 3600000),
        isCurrentDevice: row.access === access
      }))
    }
  const deviceRoute = /^\/v1\/account\/devices\/([^/]+)(\/revoke)?$/.exec(path)
  if (
    deviceRoute &&
    ((method === 'DELETE' && !deviceRoute[2]) || (method === 'POST' && deviceRoute[2]))
  ) {
    const deviceId = decodeURIComponent(deviceRoute[1])
    run("DELETE FROM sessions WHERE uid=? AND json_extract(device,'$.deviceId')=?", uid, deviceId)
    return { revoked: true, revokedDeviceId: deviceId }
  }
  if (route === 'GET /v1/account/e2ee-key') return { envelope: JSON.parse(u.envelope) }
  if (route === 'PUT /v1/account/e2ee-key') return transaction(() => saveKey(u, b))
  if (route === 'GET /v1/sync/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Accel-Buffering': 'no'
    })
    res.write('event: sync-connected\ndata: ' + JSON.stringify({ headRevision: u.head }) + '\n\n')
    streams.set(res, s)
    res.on('close', () => streams.delete(res))
    return
  }
  check(path.startsWith('/v1/sync/'), 404, 'NOT_FOUND', '自建服务仅支持管理员创建的账号和密码登录')
  const link = (method, id) => {
    const key = token()
    tickets.set(key, { method, id, uid, access, until: Date.now() + 300000 })
    return origin.origin + '/blob/' + key
  }
  const before = u.head
  const result = transaction(() =>
    sync(method + ' ' + path.slice(9), u, b, url.searchParams, device, link)
  )
  if (u.head !== before) {
    for (const [out, sub] of streams)
      if (sub.uid === uid && session(sub.access)) {
        out.write(
          'event: sync-head\nid: ' +
            u.head +
            '\ndata: ' +
            JSON.stringify({ headRevision: u.head, sourceDeviceId: device.deviceId }) +
            '\n\n'
        )
      }
  }
  return result
}
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  try {
    const data = await handle(req, res)
    if (!res.headersSent) res.end(JSON.stringify({ data }))
  } catch (e) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.statusCode = e.status || (e instanceof SyntaxError || e instanceof TypeError ? 400 : 500)
    if (res.statusCode === 500) console.error('Request failed', e.name, e.code)
    res.end(
      JSON.stringify({
        error: e.status
          ? { code: e.code, message: e.message }
          : { code: 'REQUEST_FAILED', message: '请求失败' }
      })
    )
  }
})
server.maxConnections = 128
server.listen(port, '127.0.0.1')
