import { one, all, run, token, iso } from './store.mjs'
export const maxFile = 100 * 1024 ** 2
export function check(ok, status = 400, code = 'INVALID_REQUEST', message = code) {
  if (!ok) throw Object.assign(new Error(message), { status, code })
}
function safe(p) {
  check(
    typeof p === 'string' &&
      p.length <= 1024 &&
      !/[\\:\x00-\x1f\x7f]/.test(p) &&
      p.split('/').every((x) => x && x.trim() === x && x !== '.' && x !== '..')
  )
  return p
}
function activeBytes(u) {
  return one(
    "SELECT coalesce(sum(json_extract(meta,'$.sizeBytes')),0) n FROM files WHERE uid=? AND current IS NOT NULL",
    u.id
  ).n
}
export function usage(u) {
  const active = activeBytes(u)
  const total = one('SELECT coalesce(sum(length(bytes)),0) n FROM versions WHERE uid=?', u.id).n
  return {
    storageUsedBytes: active,
    historyUsedBytes: total - active,
    storageQuotaBytes: u.storage_quota,
    historyQuotaBytes: u.history_quota,
    historyMaxVersions: u.keep,
    headRevision: u.head,
    subscriptionStatus: 'active'
  }
}
// A reduced limit must not prevent cleanup or affect the other storage pool.
function checkStorage(u, before, after) {
  check(
    after <= Math.max(before, u.storage_quota),
    413,
    'STORAGE_QUOTA_EXCEEDED',
    '文件空间不足，请释放空间或联系管理员调整配额。'
  )
}
function checkGrowth(u, before) {
  const after = usage(u)
  checkStorage(u, before.storageUsedBytes, after.storageUsedBytes)
  check(
    after.historyUsedBytes <= Math.max(before.historyUsedBytes, u.history_quota),
    413,
    'STORAGE_QUOTA_EXCEEDED',
    '历史版本空间不足，请清理历史版本或联系管理员调整配额。'
  )
  return after
}
export function saveKey(u, b) {
  const prev = JSON.parse(u.envelope)
  check(
    (b.expectedKeyVersion ?? 0) === (prev?.keyVersion ?? 0) &&
      (!prev || prev.keyVerifyHash === b.keyVerifyHash),
    409,
    'E2EE_KEY_VERSION_CONFLICT'
  )
  const { kdfAlgorithm, kdfSaltHex, encryptedMasterKeyBase64, masterKeyNonceHex, keyVerifyHash } = b
  const iterations = b.kdfParams?.iterations
  check(
    kdfAlgorithm === 'pbkdf2-sha256' &&
      Number.isInteger(iterations) &&
      iterations >= 100000 &&
      iterations <= 2000000 &&
      /^[a-f0-9]{64}$/.test(kdfSaltHex) &&
      /^[a-f0-9]{64}$/.test(keyVerifyHash) &&
      /^[a-f0-9]{24}$/.test(masterKeyNonceHex) &&
      /^[A-Za-z0-9+/]{64}$/.test(encryptedMasterKeyBase64)
  )
  const envelope = {
    kdfAlgorithm,
    kdfSaltHex,
    kdfParams: { iterations },
    encryptedMasterKeyBase64,
    masterKeyNonceHex,
    keyVerifyHash,
    keyVersion: (prev?.keyVersion ?? 0) + 1,
    updatedAt: iso()
  }
  run('UPDATE users SET envelope=? WHERE id=?', JSON.stringify(envelope), u.id)
  return { envelope }
}
const current = (id, p) => one('SELECT * FROM files WHERE uid=? AND path=?', id, p)
function expectRev(f, expected) {
  const actual = f?.current ? f.rev : 0
  check(
    expected === actual,
    409,
    'SYNC_REVISION_CONFLICT',
    '文件版本冲突：客户端期望版本 ' + expected + '，云端当前版本 ' + actual
  )
}
function trim(uid, path, keep) {
  return run(
    'DELETE FROM versions WHERE uid=? AND path=? AND id IN (SELECT id FROM versions WHERE uid=? AND path=? ORDER BY rowid DESC LIMIT -1 OFFSET ?) AND NOT EXISTS (SELECT 1 FROM files WHERE files.uid=versions.uid AND files.path=versions.path AND files.current=versions.id)',
    uid,
    path,
    uid,
    path,
    keep
  ).changes
}
function prune(u, b, settings) {
  const before = usage(u).historyUsedBytes
  let prunedCount = 0
  if (!settings && b.versionId) {
    const v = one('SELECT path FROM versions WHERE uid=? AND id=?', u.id, b.versionId)
    check(v && (!b.filePath || b.filePath === v.path), 404, 'VERSION_NOT_FOUND')
    check(current(u.id, v.path)?.current !== b.versionId, 409, 'CLOUD_HEAD_VERSION_PROTECTED')
    prunedCount = run('DELETE FROM versions WHERE uid=? AND id=?', u.id, b.versionId).changes
  } else {
    const n = settings ? b.maxVersions : (b.keepCount ?? (b.keepLatestOne === true ? 1 : undefined))
    check(Number.isInteger(n) && n >= (settings ? 1 : 0) && n <= 100)
    if (settings) {
      u.keep = n
      run('UPDATE users SET keep=? WHERE id=?', n, u.id)
    }
    const paths =
      !settings && b.filePath
        ? [{ path: safe(b.filePath) }]
        : all('SELECT path FROM files WHERE uid=?', u.id)
    for (const { path } of paths) prunedCount += trim(u.id, path, n)
  }
  const historyUsedBytes = usage(u).historyUsedBytes
  return {
    maxVersions: u.keep,
    prunedCount,
    freedBytes: before - historyUsedBytes,
    historyUsedBytes
  }
}
export function sync(route, u, b, q, device, link) {
  const uid = u.id
  const advance = () => {
    u.head++
    run('UPDATE users SET head=? WHERE id=?', u.head, uid)
  }
  const tombstone = (p) =>
    run('UPDATE files SET current=NULL,changed=? WHERE uid=? AND path=?', u.head, uid, p)
  function publish(p, bytes, meta) {
    const rev = (current(uid, p)?.rev ?? 0) + 1
    const id = token(),
      json = JSON.stringify({
        ...meta,
        revision: rev,
        createdAt: iso(),
        modifiedByDevice: device.deviceId
      })
    run('INSERT INTO versions VALUES(?,?,?,?,?)', id, uid, p, json, bytes)
    run('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)', uid, p, rev, u.head, id, json)
    trim(uid, p, u.keep)
    return rev
  }
  if (route === 'GET head') return usage(u)
  if (route === 'GET files') {
    const since = Number(q.get('sinceRevision') || 0),
      prefix = q.get('prefix') || ''
    const limit = Math.min(Number(q.get('limit') || 500), 1000)
    const [head, offset] = q.has('cursor') ? q.get('cursor').split('-').map(Number) : [u.head, 0]
    check(head === u.head, 409, 'SYNC_CURSOR_STALE')
    check(
      [since, offset, limit].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        limit > 0 &&
        since <= head
    )
    const rows = all(
      'SELECT *, (SELECT count(*) FROM versions v WHERE v.uid=f.uid AND v.path=f.path) n FROM files f WHERE uid=? AND changed>? AND instr(path,?)=1 ORDER BY changed,path LIMIT ? OFFSET ?',
      uid,
      since,
      prefix,
      limit + 1,
      offset
    )
    const files = rows.slice(0, limit).map((f) => {
      const m = JSON.parse(f.meta)
      return {
        ...m,
        filename: f.path,
        filePath: f.path,
        size: m.sizeBytes,
        changedAtHeadRevision: f.changed,
        isDeleted: !f.current,
        hasArchivedVersions: f.n > (f.current ? 1 : 0),
        lastModified: m.createdAt
      }
    })
    const hasMore = rows.length > limit
    return {
      files,
      headRevision: head,
      hasMore,
      nextCursor: hasMore ? head + '-' + (offset + limit) : null
    }
  }
  if (route === 'GET versions') {
    const filePath = safe(q.get('filePath')),
      f = current(uid, filePath)
    const versions = all(
      'SELECT id,meta FROM versions WHERE uid=? AND path=? ORDER BY rowid DESC',
      uid,
      filePath
    ).map((v) => ({
      ...JSON.parse(v.meta),
      versionId: v.id,
      isLatestGuaranteed: v.id === f?.current,
      expiresAt: null
    }))
    return { filePath, versions }
  }
  if (route === 'POST versions/download-url' || route === 'POST download-url') {
    const id = route === 'POST download-url' ? current(uid, safe(b.filePath))?.current : b.versionId
    const v = id && one('SELECT path,meta FROM versions WHERE uid=? AND id=?', uid, id)
    check(v, 404, route === 'POST download-url' ? 'SYNC_FILE_NOT_FOUND' : 'VERSION_NOT_FOUND')
    return {
      ...JSON.parse(v.meta),
      filePath: v.path,
      downloadUrl: link('GET', id),
      expiresAt: iso(Date.now() + 300000)
    }
  }
  if (route === 'POST versions/prune' || route === 'PUT versions/settings')
    return prune(u, b, route.startsWith('PUT'))
  check(u.envelope, 409, 'E2EE_KEY_REQUIRED')
  if (route === 'POST upload-prepare') {
    const p = safe(b.filePath),
      f = current(uid, p)
    expectRev(f, b.expectedRevision)
    const { sizeBytes, contentSha256, encryptionIvHex, clientContentHash, clientMtimeMs } = b
    check(
      Number.isSafeInteger(sizeBytes) && sizeBytes >= 16 && sizeBytes <= maxFile,
      413,
      'FILE_TOO_LARGE_FOR_PLAN'
    )
    check(
      /^[a-f0-9]{64}$/.test(contentSha256) &&
        /^[a-f0-9]{24}$/.test(encryptionIvHex) &&
        (!clientContentHash || /^[a-f0-9]{64}$/.test(clientContentHash)) &&
        (!clientMtimeMs || Number.isFinite(clientMtimeMs))
    )
    const active = activeBytes(u)
    const previous = f?.current ? JSON.parse(f.meta).sizeBytes : 0
    checkStorage(u, active, active - previous + sizeBytes)
    const id = token(),
      expires = Date.now() + 300000
    check(one('SELECT count(*) n FROM pending WHERE uid=?', uid).n < 100, 429, 'UPLOAD_LIMIT')
    run(
      'INSERT INTO pending VALUES(?,?,?,?,?,?,NULL)',
      id,
      uid,
      p,
      f?.changed ?? 0,
      JSON.stringify({
        sizeBytes,
        contentSha256,
        encryptionIvHex,
        clientContentHash,
        clientMtimeMs
      }),
      expires
    )
    return {
      uploadSessionId: id,
      uploadUrl: link('PUT', id),
      requiredHeaders: { 'Content-Type': 'application/octet-stream' },
      expiresAt: iso(expires),
      currentRevision: b.expectedRevision
    }
  }
  if (route === 'POST upload-complete') {
    const pending = one(
      'SELECT * FROM pending WHERE uid=? AND id=? AND expires>?',
      uid,
      b.uploadSessionId,
      Date.now()
    )
    check(pending?.bytes, 404, 'UPLOAD_SESSION_NOT_FOUND')
    const p = pending.path
    check((current(uid, p)?.changed ?? 0) === pending.base, 409, 'SYNC_REVISION_CONFLICT')
    const before = usage(u)
    advance()
    const revision = publish(p, pending.bytes, JSON.parse(pending.meta))
    run('DELETE FROM pending WHERE id=?', pending.id)
    const stats = checkGrowth(u, before)
    return { ...stats, filePath: p, revision }
  }
  if (route === 'POST delete') {
    const p = safe(b.filePath),
      f = current(uid, p)
    check(f?.current, 404, 'SYNC_FILE_NOT_FOUND')
    if (b.expectedRevision !== undefined) expectRev(f, b.expectedRevision)
    const before = usage(u)
    advance()
    tombstone(p)
    checkGrowth(u, before)
    return { deleted: true, filePath: p, headRevision: u.head }
  }
  if (route === 'POST rename' || route === 'POST rename-prefix') {
    const single = route === 'POST rename'
    const old = single ? safe(b.oldFilePath) : safe(b.oldPrefix.replace(/\/$/, '')) + '/'
    const dest = single ? safe(b.newFilePath) : safe(b.newPrefix.replace(/\/$/, '')) + '/'
    check(old !== dest && (single || (!dest.startsWith(old) && !old.startsWith(dest))))
    const paths = single
      ? [{ path: old }]
      : all(
          'SELECT path FROM files WHERE uid=? AND current IS NOT NULL AND instr(path,?)=1',
          uid,
          old
        )
    const before = usage(u)
    if (paths.length) advance()
    const files = paths.map(({ path }) => {
      const f = current(uid, path),
        next = safe(dest + path.slice(old.length))
      check(f?.current, 404, 'SYNC_FILE_NOT_FOUND')
      if (single && b.expectedRevision !== undefined) expectRev(f, b.expectedRevision)
      check(!current(uid, next)?.current, 409, 'SYNC_REVISION_CONFLICT')
      const bytes = one('SELECT bytes FROM versions WHERE uid=? AND id=?', uid, f.current).bytes
      tombstone(path)
      return {
        oldFilePath: path,
        newFilePath: next,
        revision: publish(next, bytes, JSON.parse(f.meta))
      }
    })
    checkGrowth(u, before)
    return {
      headRevision: u.head,
      ...(single
        ? files[0]
        : { oldPrefix: old, newPrefix: dest, files, renamedCount: files.length })
    }
  }
  check(false, 404, 'NOT_FOUND')
}
