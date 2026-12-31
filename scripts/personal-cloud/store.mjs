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
export const token = () => randomBytes(32).toString('hex')
export const hash = (b) => createHash('sha256').update(b).digest('hex')
export const iso = (ms = Date.now()) => new Date(ms).toISOString()
const derive = (pwd, salt) =>
  promisify(scrypt)(pwd, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 })
export async function verify(u, password) {
  const key = await derive(password, u?.salt ?? token())
  return u && timingSafeEqual(key, u.pw)
}
export async function changePassword(u, access, password) {
  const salt = token()
  const pw = await derive(password, salt)
  return transaction(() => {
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
export async function account(action, email, password) {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 16 || password.length > 128)
    throw Error('需要邮箱和 16–128 位密码')
  const salt = token(),
    pw = await derive(password, salt)
  transaction(() => {
    if (action === 'create')
      run(
        'INSERT INTO users(id,email,salt,pw,created) VALUES(?,?,?,?,?)',
        token().slice(0, 32),
        email,
        salt,
        pw,
        iso()
      )
    else if (action === 'reset') {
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
