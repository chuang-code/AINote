import {
  BaiShouCloudApiClient,
  createMasterKeyEnvelope,
  unlockEnvelopeWithMasterPassword
} from '../../packages/shared/src'
import { IncrementalBaiShouCloudClient } from '../../packages/core/src/sync/incremental-baishou-cloud.client'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const base = process.argv[2] === 'restore' ? 'http://127.0.0.1:3118' : 'http://127.0.0.1:3100'
const secret = (name: string) =>
  execFileSync(
    'wsl.exe',
    ['-d', 'Ubuntu-26.04', '--', 'bash', '-lc', 'cat ~/.local/share/ainote-cloud/lab-' + name],
    { encoding: 'utf8' }
  ).trim()
const dir = mkdtempSync(join(tmpdir(), 'cloudlab-'))
async function run() {
  const api = new BaiShouCloudApiClient({ apiBaseUrl: base, getAccessToken: () => access })
  let access = ''
  const masterPassword = secret('sync')
  const auth = await api.loginWithPassword('lab@example.com', secret('login'), {
    deviceId: 'lab-windows',
    deviceName: 'Windows Lab',
    platform: 'windows',
    appVersion: '2.2.0'
  })
  access = auth.accessToken
  const renewed = await api.refreshTokens(auth.refreshToken, 'lab-windows')
  access = renewed.accessToken
  assert.equal((await api.getAccountOverview()).user.id, auth.user.id)
  let { envelope } = await api.getKeyEnvelope()
  if (!envelope) {
    const { request } = await createMasterKeyEnvelope({ masterPassword })
    envelope = (await api.upsertKeyEnvelope(request)).envelope
    await assert.rejects(api.upsertKeyEnvelope(request))
  }
  const { dekHex } = await unlockEnvelopeWithMasterPassword(envelope, masterPassword)
  const client = new IncrementalBaiShouCloudClient(base, access, dekHex, undefined, undefined, {
    pageLimit: 2
  })
  const file = join(dir, 'payload')
  const files = (await client.listAllSyncFiles()).filter((f) => !f.isDeleted)
  const note = 'CloudLab/Journals/2026-12-30.md'
  const body = '---\ntitle: CloudLab\ndate: 2026-12-30\n---\n\nWindows-to-Android-3100\n'
  const mode = process.argv[2]
  if (mode === 'seed') {
    assert.equal(files.length, 0)
    const data = {
      id: 'vlt_lab_001',
      name: 'CloudLab',
      path: 'CloudLab',
      createdAt: new Date().toISOString(),
      lastAccessedAt: new Date().toISOString()
    }
    for (const [path, text] of [
      ['vault_registry.json', JSON.stringify([data])],
      ['CloudLab/.baishou/vault.json', JSON.stringify({ ...data, displayName: data.name })],
      [note, 'draft'],
      [note, body]
    ]) {
      writeFileSync(file, text)
      await client.uploadFile(file, path)
    }
    await assert.rejects(
      client.uploadFile(file, note, { expectedRevision: 1 }),
      /409|REVISION_CONFLICT|版本冲突/
    )
    await assert.rejects(client.deleteFile(note, 1), /409|REVISION_CONFLICT|版本冲突/)
    assert.equal((await client.listAllSyncFiles()).length, 3)
    const { versions } = await client.listFileVersions(note)
    assert.equal((await client.downloadFileVersion(versions[1].versionId)).toString(), 'draft')
    console.log('Seed, stale write rejection, history, paging passed')
  } else {
    console.log('Live files', files.length, 'head', (await client.getSyncHead()).headRevision)
    let found = false
    for (const f of files.filter((f) => f.filePath.endsWith('.md'))) {
      await client.downloadFile(f.filePath, file)
      const text = readFileSync(file, 'utf8')
      if (
        mode === 'push' &&
        f.filePath === note &&
        text.includes('Android-to-Windows-3100') &&
        !text.includes('WSL-SSE-OK')
      ) {
        writeFileSync(file, text.trimEnd() + '\nWSL-SSE-OK\n')
        await client.uploadFile(file, note, { expectedRevision: f.revision })
        console.log('Sent live update')
      }
      if (text.includes('Android-to-Windows-3100')) found = true
      console.log(
        'Lab note',
        f.filePath === note,
        'revision',
        f.revision,
        'Windows marker',
        text.includes('Windows-to-Android-3100'),
        'Android marker',
        found
      )
    }
    if (mode === 'verify' || mode === 'restore') assert(found)
  }
  await api.logout()
}
run().finally(() => rmSync(dir, { recursive: true, force: true }))
