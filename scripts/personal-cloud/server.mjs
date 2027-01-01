import { writeFileSync, unlinkSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { isIP } from 'node:net'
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
  dir,
  defaultQuotaBytes,
  needsSetup,
  validEmail,
  passwordPolicy,
  validatePassword,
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
const primaryOrigin = new URL(process.env.PUBLIC_URL || 'http://127.0.0.1:' + port)
if (primaryOrigin.protocol !== 'https:' && primaryOrigin.origin !== 'http://127.0.0.1:' + port)
  throw Error('HTTPS required')
function privateIPv4(ip) {
  return isIP(ip) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)
}
const lanIP = process.env.AINOTE_LAN_IP
const forwarded = process.env.AINOTE_LAN_FORWARD === '1'
if (lanIP && (!privateIPv4(lanIP) || primaryOrigin.protocol !== 'http:'))
  throw Error('LAN mode requires a private IPv4 address and a local HTTP backend')
const lanOrigin = lanIP ? new URL('http://' + lanIP + ':' + port) : null
const codeFile = process.env.AINOTE_SETUP_FILE || dir + '/setup-code'
const setupCode =
  (lanOrigin || primaryOrigin.protocol === 'https:') && needsSetup() ? token().slice(0, 24) : null
if (setupCode) writeFileSync(codeFile, setupCode + '\n', { mode: 0o600 })
const tickets = new Map(),
  streams = new Map(),
  transfers = new Map()
function disconnectUser(uid, sessionId) {
  const matches = (entry) => entry.uid === uid && (!sessionId || entry.session_id === sessionId)
  for (const [key, t] of tickets) if (matches(t)) tickets.delete(key)
  for (const [out, s] of streams) if (matches(s)) out.end()
  for (const [out, t] of transfers) if (matches(t)) out.destroy()
}
function revokeDevice(row) {
  if (!row) return
  run('DELETE FROM sessions WHERE session_id=?', row.session_id)
  disconnectUser(row.uid, row.session_id)
}
function loginIp(req) {
  const peer = req.socket.remoteAddress
  if (
    primaryOrigin.protocol === 'https:' &&
    peer === '127.0.0.1' &&
    process.env.AINOTE_TRUST_PROXY === '1'
  ) {
    const forwarded = req.headers['x-forwarded-for']?.split(',').at(-1).trim()
    if (forwarded && isIP(forwarded)) return forwarded
  }
  return peer || null
}
function listDevices(access, ownerId) {
  const now = Date.now()
  const connected = new Set()
  for (const [out, s] of streams)
    if (!out.writableEnded && !out.destroyed && s.expires > now) connected.add(s.session_id)
  for (const [out, t] of transfers) if (!out.destroyed) connected.add(t.session_id)
  const rows = all(
    `SELECT s.uid,s.session_id,s.device,s.logged_in,s.login_ip,s.last_active,s.expires,u.email,s.access=? AS current_device
    FROM sessions s JOIN users u ON u.id=s.uid
    WHERE u.disabled=0 AND s.until>? AND (? IS NULL OR s.uid=?)
    ORDER BY s.last_active DESC,s.session_id`,
    access,
    now,
    ownerId,
    ownerId
  )
  return {
    ...(ownerId === null ? { accounts: all('SELECT id,email FROM users ORDER BY email') } : {}),
    devices: rows.map((row) => ({
      ...JSON.parse(row.device),
      sessionId: row.session_id,
      email: row.email,
      loginAt: row.logged_in === null ? null : iso(row.logged_in),
      lastActiveAt: iso(row.last_active),
      accountId: row.uid,
      lastIp: row.login_ip,
      loginIp: row.login_ip,
      online:
        row.expires > now && (connected.has(row.session_id) || row.last_active >= now - 120000),
      isCurrentDevice: !!row.current_device
    }))
  }
}
function recordActivity(access) {
  const now = Date.now()
  run('UPDATE sessions SET last_active=? WHERE access=? AND last_active<?', now, access, now - 1000)
}
const session = (access) =>
  one(
    'SELECT s.* FROM sessions s JOIN users u ON u.id=s.uid WHERE access=? AND expires>? AND u.disabled=0',
    access,
    Date.now()
  )
async function serverOverview(access) {
  let disk = null
  try {
    const { blocks, bsize, bfree, bavail } = await statfs(dir)
    disk = {
      totalBytes: blocks * bsize,
      usedBytes: (blocks - bfree) * bsize,
      availableBytes: bavail * bsize,
      reservedBytes: (bfree - bavail) * bsize
    }
  } catch (error) {
    console.warn('Disk statistics unavailable', error.code)
  }
  check(session(access), 401, 'SESSION_REVOKED')
  const totals = one(
    `SELECT
    (SELECT count(*) FROM users) AS accountCount,
    (SELECT count(*) FROM users WHERE disabled=1) AS disabledCount,
    (SELECT coalesce(sum(json_extract(meta,'$.sizeBytes')),0) FROM files WHERE current IS NOT NULL) AS storageUsedBytes,
    (SELECT coalesce(sum(length(bytes)),0) FROM versions) AS totalUsedBytes,
    count(DISTINCT json_extract(device,'$.deviceId')) AS deviceCount,
    count(*) AS sessionCount
    FROM sessions JOIN users ON users.id=sessions.uid WHERE disabled=0 AND until>?`,
    Date.now()
  )
  return { disk, ...totals, historyUsedBytes: totals.totalUsedBytes - totals.storageUsedBytes }
}
function user(u) {
  return {
    id: u.id,
    email: u.email,
    isAdmin: u.is_admin === 1,
    nickname: u.email.split('@')[0],
    avatarUrl: null,
    hasPassword: true,
    hasE2eeMasterKey: !!u.envelope,
    createdAt: u.created,
    deletionRequestedAt: null,
    deletionScheduledAt: null
  }
}
function accountEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
  check(email.length <= 254 && validEmail(email), 400, 'INVALID_EMAIL', '请输入有效的邮箱地址。')
  return email
}
function accountQuotas(body, fallback) {
  const { storageQuotaBytes = fallback, historyQuotaBytes = fallback } = body
  check(
    [storageQuotaBytes, historyQuotaBytes].every((n) => Number.isSafeInteger(n) && n > 0),
    400,
    'INVALID_QUOTA',
    '文件和历史版本配额必须大于零，且不能超过安全整数范围。'
  )
  return { storageQuotaBytes, historyQuotaBytes }
}
// A browser session requires both a same-origin header and an HttpOnly cookie.
// Neither browser storage nor a cookie sent to another localhost port is sufficient alone.
const cookieName = 'ainote_web_' + port
function setWebCookie(res, value, maxAge) {
  const flags = ['Path=/v1/', 'HttpOnly', 'SameSite=Strict']
  if (primaryOrigin.protocol === 'https:') flags.push('Secure')
  if (maxAge !== undefined) flags.push('Max-Age=' + maxAge)
  res.setHeader('Set-Cookie', [cookieName + '=' + value, ...flags].join('; '))
}
function webAccess(req) {
  const key = req.headers['x-ainote-web']
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) return null
  const value = req.headers.cookie
    ?.split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith(cookieName + '='))
    ?.slice(cookieName.length + 1)
  const [tag, secret] = (value || '').split('.')
  if (tag !== hash(key) || !/^[a-f0-9]{64}$/.test(secret || '')) return null
  return hash(key + secret)
}
function issue(uid, device, ip, previous, web) {
  const now = Date.now()
  const accessToken = token(),
    refreshToken = token()
  const webKey = web ? token() : null
  const lifetime = web ? (web.remember ? 30 * 86400 : 12 * 3600) : 3600
  run(
    'INSERT INTO sessions(access,refresh,uid,device,expires,until,session_id,logged_in,last_active,login_ip) VALUES(?,?,?,?,?,?,?,?,?,?)',
    hash(web ? webKey + accessToken : accessToken),
    hash(refreshToken),
    uid,
    JSON.stringify(device),
    now + lifetime * 1000,
    now + (web ? lifetime * 1000 : 90 * 86400000),
    previous?.session_id ?? token().slice(0, 32),
    previous ? previous.logged_in : now,
    now,
    previous ? previous.login_ip : ip
  )
  if (web) {
    setWebCookie(web.res, hash(webKey) + '.' + accessToken, web.remember ? lifetime : undefined)
    return { webKey, expiresInSeconds: lifetime }
  }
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
  busy = 0
setInterval(() => {
  attempts = 0
}, 60000).unref()
async function handle(req, res) {
  // WSL NAT forwards only the configured Windows LAN address to loopback.
  // Direct Linux listeners also verify both the local interface and the peer.
  const directLan = lanOrigin && req.socket.localAddress === lanIP
  const viaLan = directLan || (forwarded && req.headers.host === lanOrigin?.host)
  const origin = viaLan ? lanOrigin : primaryOrigin
  check(origin && (!directLan || privateIPv4(req.socket.remoteAddress)), 403, 'LOCAL_ONLY')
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
    check(transfers.size < 4, 429, 'BUSY')
    recordActivity(t.access)
    transfers.set(res, t)
    try {
      if (method === 'PUT') {
        const row = one('SELECT meta FROM pending WHERE uid=? AND id=?', t.uid, t.id)
        check(row, 404, 'UPLOAD_SESSION_NOT_FOUND')
        const meta = JSON.parse(row.meta),
          bytes = await read(req, meta.sizeBytes)
        check(session(t.access), 403, 'TICKET_EXPIRED')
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
      transfers.delete(res)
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
  if (route === 'GET /v1/auth/setup') {
    const required = needsSetup()
    return {
      required,
      codeRequired: required && !!setupCode,
      ...(required ? { passwordPolicy: passwordPolicy() } : {})
    }
  }
  let web
  if (req.headers['x-ainote-web'] === 'login') {
    check(
      req.headers.origin === origin.origin &&
        typeof b.remember === 'boolean' &&
        (route === 'POST /v1/auth/setup' || route === 'POST /v1/auth/login-password'),
      403,
      'INVALID_ORIGIN'
    )
    web = { res, remember: b.remember }
  }
  if (route === 'POST /v1/auth/setup') {
    const ensureOpen = (ok) => check(ok, 409, 'SETUP_COMPLETE', '账号已创建，请直接登录。')
    ensureOpen(needsSetup())
    check(
      req.headers.origin === origin.origin &&
        req.headers['content-type']?.split(';')[0].trim() === 'application/json',
      403,
      'INVALID_ORIGIN'
    )
    check(++attempts <= 20 && busy < 2, 429, 'LOGIN_LIMIT', '请求过于频繁，请稍后重试。')
    check(
      (!lanOrigin && origin.protocol !== 'https:') || (setupCode && b.code === setupCode),
      403,
      'INVALID_SETUP_CODE',
      '初始化码无效，请查看服务器上的最新初始化码。'
    )
    const email = accountEmail(b.email)
    check(typeof b.deviceId === 'string' && b.deviceId.length > 0 && b.deviceId.length <= 128)
    busy++
    try {
      const result = await account('setup', email, b.password, {
        onCreated: (u) => ({
          ...issue(
            u.id,
            {
              deviceId: b.deviceId,
              deviceName: 'Web 管理控制台',
              platform: 'web',
              system: typeof b.system === 'string' ? b.system.slice(0, 64) : undefined,
              appVersion: '1.0'
            },
            loginIp(req),
            undefined,
            web
          ),
          user: user(u)
        })
      })
      ensureOpen(result)
      if (setupCode) {
        try {
          unlinkSync(codeFile)
        } catch {
          console.warn('Could not remove expired setup code')
        }
      }
      return result
    } finally {
      busy--
    }
  }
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
      const current = one('SELECT salt,disabled FROM users WHERE id=?', u.id)
      check(!current?.disabled, 403, 'ACCOUNT_DISABLED', '账号已禁用，请联系管理员。')
      check(current?.salt === u.salt, 401, 'AUTH_UNAUTHORIZED')
      const { deviceId, deviceName, platform, appVersion } = b.device
      const system =
        platform === 'web' && typeof b.device.system === 'string'
          ? b.device.system.slice(0, 64)
          : undefined
      run(
        "DELETE FROM sessions WHERE uid=? AND json_extract(device,'$.deviceId')=?",
        u.id,
        deviceId
      )
      check(one('SELECT count(*) n FROM sessions WHERE uid=?', u.id).n < 20, 403, 'DEVICE_LIMIT')
      return {
        ...issue(
          u.id,
          { deviceId, deviceName, platform, appVersion, system },
          loginIp(req),
          undefined,
          web
        ),
        user: user(u)
      }
    })
  }
  if (route === 'POST /v1/auth/refresh')
    return transaction(() => {
      const s = one(
        'SELECT s.* FROM sessions s JOIN users u ON u.id=s.uid WHERE refresh=? AND until>? AND u.disabled=0',
        hash(b.refreshToken),
        Date.now()
      )
      check(
        s && (!b.deviceId || b.deviceId === JSON.parse(s.device).deviceId),
        401,
        'AUTH_REFRESH_TOKEN_INVALID'
      )
      run('DELETE FROM sessions WHERE access=?', s.access)
      return issue(s.uid, JSON.parse(s.device), null, s)
    })
  const browserAccess = webAccess(req)
  const access = browserAccess ?? hash(/^Bearer (.+)$/i.exec(req.headers.authorization)?.[1] || '')
  const forgetBrowser = () => {
    if (browserAccess) setWebCookie(res, '', 0)
  }
  const s = session(access)
  if (!s) forgetBrowser()
  check(s, 401, 'AUTH_TOKEN_EXPIRED')
  recordActivity(access)
  const uid = s.uid,
    device = JSON.parse(s.device)
  const u = one('SELECT * FROM users WHERE id=?', uid)
  const revoke = /^POST \/v1\/(admin|account)\/sessions\/([a-f0-9]{32})\/revoke$/.exec(route)
  if (revoke) {
    const global = revoke[1] === 'admin'
    check(!global || u.is_admin === 1, 403, 'ADMIN_REQUIRED', '仅管理员可以管理其他账号的设备。')
    const row = one('SELECT uid,session_id FROM sessions WHERE session_id=?', revoke[2])
    check(
      row && (global || row.uid === uid),
      404,
      'SESSION_NOT_FOUND',
      '该会话已结束，请刷新列表。'
    )
    revokeDevice(row)
    if (row.session_id === s.session_id) forgetBrowser()
    return { revoked: true }
  }
  if (path.startsWith('/v1/admin/')) {
    const requireAdmin = (actor) =>
      check(actor?.is_admin === 1, 403, 'ADMIN_REQUIRED', '仅管理员可以管理账号。')
    requireAdmin(u)
    if (route === 'PUT /v1/admin/password-policy') {
      const { minLength, letters, digits, symbols } = b
      check(
        Number.isInteger(minLength) &&
          minLength >= 8 &&
          minLength <= 128 &&
          [letters, digits, symbols].every((value) => typeof value === 'boolean'),
        400,
        'INVALID_POLICY',
        '最短长度应为 8–128 之间的整数，请检查策略设置。'
      )
      run(
        'UPDATE password_policy SET min_length=?,letters=?,digits=?,symbols=? WHERE id=1',
        minLength,
        Number(letters),
        Number(digits),
        Number(symbols)
      )
      return passwordPolicy()
    }
    const revokeAll = /^POST \/v1\/admin\/users\/([a-f0-9]{32})\/revoke-sessions$/.exec(route)
    if (revokeAll) {
      const id = revokeAll[1]
      const revoked = transaction(() => {
        check(one('SELECT 1 FROM users WHERE id=?', id), 404, 'ACCOUNT_NOT_FOUND', '账号不存在。')
        const active = all(
          'SELECT session_id FROM sessions WHERE uid=? AND until>?',
          id,
          Date.now()
        )
        const expected = new Set(Array.isArray(b.sessionIds) ? b.sessionIds : [])
        check(
          active.length &&
            active.length === expected.size &&
            active.every((s) => expected.has(s.session_id)),
          409,
          'SESSIONS_CHANGED',
          '登录设备已变化，请刷新列表后重新确认。'
        )
        run('DELETE FROM sessions WHERE uid=?', id)
        return active.length
      })
      disconnectUser(id)
      if (id === uid) forgetBrowser()
      return { revoked }
    }
    if (route === 'GET /v1/admin/devices') return listDevices(access, null)
    if (route === 'GET /v1/admin/overview') return serverOverview(access)
    if (route === 'GET /v1/admin/users') {
      return {
        passwordPolicy: passwordPolicy(),
        users: all(
          'SELECT id,email,created,is_admin,disabled,storage_quota,history_quota FROM users ORDER BY is_admin DESC, created DESC'
        ).map((row) => {
          const { storageUsedBytes, storageQuotaBytes, historyUsedBytes, historyQuotaBytes } =
            usage(row)
          return {
            id: row.id,
            email: row.email,
            createdAt: row.created,
            isAdmin: row.is_admin === 1,
            disabled: !!row.disabled,
            storageUsedBytes,
            storageQuotaBytes,
            historyUsedBytes,
            historyQuotaBytes
          }
        })
      }
    }
    const create = route === 'POST /v1/admin/users'
    const match =
      method === 'POST' &&
      /^\/v1\/admin\/users\/([a-f0-9]{32})\/(reset-password|disable|enable|delete|quotas)$/.exec(
        path
      )
    check(create || match, 404, 'NOT_FOUND')
    if (match && match[2] === 'quotas') {
      const quotas = accountQuotas(b)
      const updated = run(
        'UPDATE users SET storage_quota=?,history_quota=? WHERE id=?',
        quotas.storageQuotaBytes,
        quotas.historyQuotaBytes,
        match[1]
      )
      check(updated.changes, 404, 'ACCOUNT_NOT_FOUND', '账号不存在。')
      return quotas
    }
    const target = () => {
      const row = one('SELECT email,is_admin FROM users WHERE id=?', match[1])
      check(row, 404, 'ACCOUNT_NOT_FOUND', '账号不存在。')
      check(!row.is_admin, 403, 'ADMIN_PROTECTED', '不能对管理员账号执行此操作。')
      return row.email
    }
    if (match && match[2] !== 'reset-password') {
      const [, id, action] = match
      transaction(() => {
        const email = target()
        if (action === 'delete') {
          check(b.confirmEmail === email, 400, 'CONFIRM_EMAIL', '请输入完整的账号邮箱以确认删除。')
          // Foreign keys cascade to all sessions, files, versions and pending uploads.
          run('DELETE FROM users WHERE id=?', id)
        } else {
          run('UPDATE users SET disabled=? WHERE id=?', Number(action === 'disable'), id)
          if (action === 'disable') {
            run('DELETE FROM sessions WHERE uid=?', id)
            run('DELETE FROM pending WHERE uid=?', id)
          }
        }
      })
      if (action !== 'enable') disconnectUser(id)
      return { id, action }
    }
    validatePassword(b.password)
    const quotas = create ? accountQuotas(b, defaultQuotaBytes) : {}
    const email = create ? accountEmail(b.email) : target()
    check(++attempts <= 20 && busy < 2, 429, 'LOGIN_LIMIT')
    busy++
    try {
      await account(create ? 'create' : 'reset', email, b.password, {
        ...quotas,
        // Password hashing yields to other requests. Recheck authorization inside the write transaction.
        beforeWrite() {
          check(session(access), 401, 'SESSION_REVOKED')
          requireAdmin(one('SELECT is_admin FROM users WHERE id=?', uid))
          if (create) {
            check(
              !one('SELECT 1 FROM users WHERE email=?', email),
              409,
              'EMAIL_EXISTS',
              '该邮箱已注册。'
            )
          } else {
            check(target() === email, 409, 'ACCOUNT_CHANGED', '账号已变更，请刷新列表。')
          }
        }
      })
      if (!create) disconnectUser(match[1])
      return { email, created: create, passwordReset: !create }
    } finally {
      busy--
    }
  }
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
      const revokedOtherSessions = await changePassword(u, access, b.newPassword)
      check(revokedOtherSessions !== null, 409, 'SESSION_REVOKED')
      return { passwordUpdated: true, hasPassword: true, revokedOtherSessions }
    } finally {
      busy--
    }
  }
  if (route === 'POST /v1/auth/logout') {
    revokeDevice(s)
    forgetBrowser()
    return { loggedOut: true }
  }
  if (route === 'GET /v1/account/titles/equipped')
    return { equippedTitle: null, equippedTitleId: null }
  if (route === 'GET /v1/billing/orders') return { orders: [] }
  if (route === 'GET /v1/account/me')
    return {
      user: user(u),
      passwordPolicy: passwordPolicy(),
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
  if (route === 'GET /v1/account/devices') return listDevices(access, uid)
  const deviceRoute = /^\/v1\/account\/devices\/([^/]+)(\/revoke)?$/.exec(path)
  if (
    deviceRoute &&
    ((method === 'DELETE' && !deviceRoute[2]) || (method === 'POST' && deviceRoute[2]))
  ) {
    const deviceId = decodeURIComponent(deviceRoute[1])
    const row = one(
      "SELECT uid,session_id FROM sessions WHERE uid=? AND json_extract(device,'$.deviceId')=?",
      uid,
      deviceId
    )
    revokeDevice(row)
    if (row?.session_id === s.session_id) forgetBrowser()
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
    tickets.set(key, {
      method,
      id,
      uid,
      access,
      session_id: s.session_id,
      until: Date.now() + 300000
    })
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
async function respond(req, res) {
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
}
function listen(ip) {
  const server = http.createServer(respond)
  server.maxConnections = 128
  server.listen(port, ip)
}
listen('127.0.0.1')
if (lanOrigin && !forwarded) listen(lanIP)
