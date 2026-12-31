import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { expect, it } from 'vitest'
import type { IStoragePathService } from '../../vault/storage-path.types'
import { IncrementalBaiShouCloudClient } from '../incremental-baishou-cloud.client'
import { ThreeWaySyncService } from '../three-way-sync.service'
import { createInMemoryBaiShouCloudHarness } from './helpers/in-memory-baishou-cloud.harness'

it('official cloud includes registered vault data and skips device-only files on repeated sync', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-scope-'))
  try {
    const vault = { id: 'vlt_scope', name: 'Lab', path: 'Lab' }
    const included: Record<string, string> = {
      'vault_registry.json': JSON.stringify([vault]),
      'Lab/.baishou/vault.json': JSON.stringify(vault),
      '.baishou/settings/user_profile.json': '{}',
      '.agents/skills/lab/references/test.txt': 'content',
      'Lab/Journals/2026/04/2026-04-01.md': 'diary',
      'Lab/Journals/2026/04/attachment/photo.png': 'png',
      'Lab/Archives/Weekly/2026/2026-04-06.md': 'week',
      'Lab/Sessions/session.json': '{"messages":[]}',
      'Lab/Assistants/demo.json': '{"id":"demo"}',
      'Lab/Attachments/emojis/demo.png': 'emoji',
      'Lab/Attachments/demo/含 空格.wav': 'audio',
      'Lab/Memory/2026-04.jsonl': '{"id":"memory"}\n',
      'Lab/Graph/nodes/2026-04.jsonl': '{"id":"node"}\n',
      'Lab/Graph/edges/2026-04.jsonl': '{"id":"edge"}\n',
      'Lab/Notebooks/notebooks.jsonl': '{"id":"book"}\n',
      'Lab/Notebooks/book/sources.jsonl': '{"id":"source"}\n',
      'Lab/Notebooks/book/extracted/source.md': 'text'
    }
    const excluded = [
      'Unregistered/Journals/note.md',
      'Lab/Attachments/backgrounds/local.png',
      'Lab/.versions/old.md',
      'baishou_agent.db',
      '.baishou/sync-device-id.txt'
    ]
    for (const rel of [...Object.keys(included), ...excluded]) {
      const file = path.join(root, rel)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, included[rel] ?? 'local-only')
    }
    const cloud = createInMemoryBaiShouCloudHarness()
    const url = 'https://cloud.baishou.test'
    const dek = 'ab'.repeat(32)
    const client = new IncrementalBaiShouCloudClient(url, 'test-token', dek, '', cloud.fetchImpl)
    client.setVaultPath(root)
    const service = new ThreeWaySyncService(
      {
        getRootDirectory: async () => root,
        getActiveVaultPath: async () => path.join(root, 'Lab')
      } as IStoragePathService,
      client,
      'scope-test'
    )
    await service.updateConfig({
      enabled: true,
      target: 'baishou-cloud',
      cloudApiBaseUrl: url,
      cloudUserId: 'scope',
      cloudAccessToken: 'test-token',
      cloudDekHex: dek
    })
    const result = await service.sync()
    expect(result.uploaded.sort()).toEqual(Object.keys(included).sort())
    expect([...cloud.objects.keys()].sort()).toEqual(Object.keys(included).sort())
    expect((await service.sync()).uploaded).toEqual([])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
