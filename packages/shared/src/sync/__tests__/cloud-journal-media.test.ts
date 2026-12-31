import { expect, it, vi } from 'vitest'
import { journalMediaNames, restoreMissingJournalMedia } from '../cloud-journal-media'
import { threeWayMerge } from '../three-way-merge'
import { createEmptySyncManifest } from '../sync-manifest-removed.util'
import { projectSyncManifestToBaiShouCloudKeyedHashes } from '../baishou-cloud-e2ee'

it.each(['Vault/Journals/2026/12/attachment/p.png', 'Vault/Journals/2026/12/2026-12-27.md'])(
  'only revives %s after a locally acknowledged deletion',
  (file) => {
    const local = createEmptySyncManifest('dev')
    const deleted = createEmptySyncManifest('dev')
    const hash = 'a'.repeat(32)
    local.files[file] = { hash, size: 8, lastModified: 101 }
    deleted.updatedAt = 100
    deleted.removed = { [file]: { hash, size: 8, removedAt: 95, deviceId: 'dev' } }
    const cloud = projectSyncManifestToBaiShouCloudKeyedHashes(deleted, 'a'.repeat(64))
    expect(threeWayMerge(local, cloud, cloud)[0]?.type).toBe('upload')
    // Use separate manifest objects, as the cloud projection binds its source in a WeakMap.
    expect(threeWayMerge({ ...local }, { ...deleted }, { ...deleted })[0]?.type).toBe('delete-local')
    expect(threeWayMerge(local, cloud, createEmptySyncManifest())[0]?.type).toBe('delete-local')
    const newer = { ...cloud, removed: { [file]: { ...cloud.removed![file]!, removedAt: 102 } } }
    expect(threeWayMerge(local, newer, cloud)[0]?.type).toBe('delete-local')
    local.files[file]!.lastModified = 90
    expect(threeWayMerge(local, cloud, cloud)[0]?.type).toBe('delete-local')
  }
)

const path = 'CloudLab/Journals/2026/12/2026-12-27.md'
const markdown = '![图](attachment/p.png) [录音](./attachment/s.wav)'
const snapshots = [1, 3, 2].map((n) => ({ createdAt: '2026-12-0' + n, versionId: String(n) }))

it('decodes local media once and excludes traversal, external URLs and non-journals', () => {
  const links =
    markdown +
    ' [x](attachment/%70.png) [x](attachment/%2e%2e%2fa.jpg) [x](https://example.com/attachment/x.jpg) [x](attachment/%ZZ.png) [x](attachment/t.exe)'
  expect(journalMediaNames(path, links)).toEqual(['p.png', 's.wav'])
  expect(journalMediaNames('x.md', markdown)).toEqual([])
})

it('keeps existing media and uses the snapshot at the selected diary revision', async () => {
  const save = vi.fn()
  const missing = await restoreMissingJournalMedia({
    path,
    markdown,
    versionId: '2',
    exists: async (name) => name === 's.wav',
    versions: async () => snapshots,
    save
  })
  expect(missing).toEqual([])
  expect(save).toHaveBeenCalledExactlyOnceWith(
    'p.png',
    'CloudLab/Journals/2026/12/attachment/p.png',
    '2'
  )
})

it('reports unavailable media and continues after a failed download', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
  const missing = await restoreMissingJournalMedia({
    path,
    markdown: markdown + ' [x](attachment/expired.jpg)',
    exists: async () => false,
    versions: async (rel) => (rel.endsWith('expired.jpg') ? [] : snapshots),
    save
  })
  expect(missing).toEqual(['p.png', 'expired.jpg'])
  expect(save).toHaveBeenLastCalledWith('s.wav', expect.any(String), '3')
})
