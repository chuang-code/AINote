import { DatabaseSync } from 'node:sqlite'
import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { mkdirSync, readdirSync, unlinkSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
process.umask(0o077)
export const dir = resolve(process.env.AINOTE_DATA || homedir() + '/.local/share/ainote-cloud')
mkdirSync(dir, { recursive: true })
const db = new DatabaseSync(dir + '/cloud.sqlite')
db.exec(
  'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;'
)
db.exec(`
CREATE TABLE IF NOT EXISTS password_policy(
  id INTEGER PRIMARY KEY CHECK(id=1),
  min_length INTEGER NOT NULL CHECK(min_length BETWEEN 8 AND 128),
  letters INTEGER NOT NULL, digits INTEGER NOT NULL, symbols INTEGER NOT NULL
);
INSERT OR IGNORE INTO password_policy VALUES(1,12,0,0,0);
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,salt TEXT,pw BLOB,created TEXT,envelope TEXT,head INTEGER DEFAULT 0,keep INTEGER DEFAULT 10);
CREATE TABLE IF NOT EXISTS sessions(access TEXT PRIMARY KEY,refresh TEXT UNIQUE,uid TEXT REFERENCES users ON DELETE CASCADE,device TEXT,expires INTEGER,until INTEGER);
CREATE TABLE IF NOT EXISTS files(uid TEXT REFERENCES users ON DELETE CASCADE,path TEXT,rev INTEGER,changed INTEGER,current TEXT,meta TEXT,PRIMARY KEY(uid,path));
CREATE INDEX IF NOT EXISTS delta ON files(uid,changed);
CREATE TABLE IF NOT EXISTS versions(id TEXT PRIMARY KEY,uid TEXT REFERENCES users ON DELETE CASCADE,path TEXT,meta TEXT,bytes BLOB);
CREATE INDEX IF NOT EXISTS history ON versions(uid,path);
CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,uid TEXT REFERENCES users ON DELETE CASCADE,path TEXT,base INTEGER,meta TEXT,expires INTEGER,bytes BLOB);
`)
export const one = (q, ...a) => db.prepare(q).get(...a)
export const all = (q, ...a) => db.prepare(q).all(...a)
export const run = (q, ...a) => db.prepare(q).run(...a)
export function transaction(fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
export const defaultQuotaBytes = 10 * 1024 ** 3
// Only migrate once. An existing installation can nominate its owner before the first upgrade.
transaction(() => {
  if (!one("SELECT 1 FROM pragma_table_info('sessions') WHERE name='session_id'")) {
    run('ALTER TABLE sessions ADD COLUMN session_id TEXT')
    run('ALTER TABLE sessions ADD COLUMN logged_in INTEGER')
    run('ALTER TABLE sessions ADD COLUMN last_active INTEGER')
    // Old rows only establish the most recent token issue time, not the original login.
    run('UPDATE sessions SET session_id=lower(hex(randomblob(16))), last_active=expires-3600000')
    run('CREATE UNIQUE INDEX session_identity ON sessions(session_id)')
  }
  for (const column of ['storage_quota', 'history_quota']) {
    if (!one("SELECT 1 FROM pragma_table_info('users') WHERE name=?", column))
      run(
        `ALTER TABLE users ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${defaultQuotaBytes} CHECK(${column}>0)`
      )
  }
  if (!one("SELECT 1 FROM pragma_table_info('sessions') WHERE name='login_ip'"))
    run('ALTER TABLE sessions ADD COLUMN login_ip TEXT')
  if (!one("SELECT 1 FROM pragma_table_info('users') WHERE name='disabled'"))
    run('ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1))')
  if (one("SELECT 1 FROM pragma_table_info('users') WHERE name='is_admin'")) return
  run('ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0 CHECK(is_admin IN (0,1))')
  const first = one('SELECT id FROM users ORDER BY rowid LIMIT 1')
  if (!first) return
  const email = process.env.AINOTE_INITIAL_ADMIN?.trim().toLowerCase()
  const owner = email ? one('SELECT id FROM users WHERE email=?', email) : first
  if (!owner) throw Error('AINOTE_INITIAL_ADMIN does not match an existing account')
  run('UPDATE users SET is_admin=1 WHERE id=?', owner.id)
})
export const token = () => randomBytes(32).toString('hex')
export const hash = (b) => createHash('sha256').update(b).digest('hex')
export const iso = (ms = Date.now()) => new Date(ms).toISOString()
const derive = (pwd, salt) =>
  promisify(scrypt)(pwd, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 })
export async function verify(u, password) {
  const key = await derive(password, u?.salt ?? token())
  return u && timingSafeEqual(key, u.pw)
}
export function passwordPolicy() {
  const row = one('SELECT * FROM password_policy WHERE id=1')
  return {
    minLength: row.min_length,
    letters: !!row.letters,
    digits: !!row.digits,
    symbols: !!row.symbols
  }
}
export function validatePassword(password) {
  const policy = passwordPolicy()
  const fail = (message) => {
    throw Object.assign(new Error(message), { status: 400, code: 'INVALID_PASSWORD' })
  }
  if (
    typeof password !== 'string' ||
    password.length < policy.minLength ||
    password.length > 128 ||
    password.trim() !== password
  )
    fail(`密码需 ${policy.minLength}–128 位，首尾不能有空格。`)
  if (policy.letters && !/[a-z]/i.test(password)) fail('密码需包含英文字母。')
  if (policy.digits && !/[0-9]/.test(password)) fail('密码需包含数字。')
  if (policy.symbols && !/[\p{P}\p{S}]/u.test(password)) fail('密码需包含特殊字符。')
}
export async function changePassword(u, access, password) {
  validatePassword(password)
  const salt = token()
  const pw = await derive(password, salt)
  return transaction(() => {
    // The administrator may have changed the rules while scrypt was running.
    validatePassword(password)
    const updated = run(
      'UPDATE users SET salt=?,pw=? WHERE id=? AND salt=? AND EXISTS (SELECT 1 FROM sessions WHERE uid=? AND access=? AND expires>?)',
      salt,
      pw,
      u.id,
      u.salt,
      u.id,
      access,
      Date.now()
    )
    if (!updated.changes) return null
    return run('DELETE FROM sessions WHERE uid=? AND access<>?', u.id, access).changes
  })
}
export const needsSetup = () => !one('SELECT 1 FROM users LIMIT 1')
export const validEmail = (email) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
export async function account(
  action,
  email,
  password,
  {
    onCreated,
    beforeWrite,
    storageQuotaBytes = defaultQuotaBytes,
    historyQuotaBytes = defaultQuotaBytes
  } = {}
) {
  if (!validEmail(email)) throw Error('需要有效的邮箱地址')
  validatePassword(password)
  const salt = token(),
    pw = await derive(password, salt)
  return transaction(() => {
    beforeWrite?.()
    validatePassword(password)
    const first = needsSetup()
    if (action === 'setup' && !first) return null
    if (action === 'create' || action === 'setup') {
      const id = token().slice(0, 32)
      run(
        'INSERT INTO users(id,email,salt,pw,created,is_admin,storage_quota,history_quota) VALUES(?,?,?,?,?,?,?,?)',
        id,
        email,
        salt,
        pw,
        iso(),
        Number(first),
        storageQuotaBytes,
        historyQuotaBytes
      )
      return onCreated?.(one('SELECT * FROM users WHERE id=?', id))
    } else if (action === 'reset') {
      if (!run('UPDATE users SET salt=?,pw=? WHERE email=?', salt, pw, email).changes)
        throw Error('Unknown account')
      run('DELETE FROM sessions WHERE uid=(SELECT id FROM users WHERE email=?)', email)
    } else throw Error('Bad action')
  })
}
export function backup() {
  const folder = dir + '/backups'
  mkdirSync(folder, { recursive: true })
  const file = folder + '/' + iso().replaceAll(':', '-') + '.sqlite'
  run('VACUUM INTO ?', file + '.tmp')
  const copy = new DatabaseSync(file + '.tmp')
  try {
    copy.exec('DELETE FROM sessions;DELETE FROM pending;VACUUM')
    if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok')
      throw Error('Backup verification failed')
  } finally {
    copy.close()
  }
  renameSync(file + '.tmp', file)
  for (const old of readdirSync(folder)
    .filter((f) => /^\d{4}-.*\.sqlite$/.test(f))
    .sort()
    .slice(0, -7))
    unlinkSync(folder + '/' + old)
  console.log(file)
}
