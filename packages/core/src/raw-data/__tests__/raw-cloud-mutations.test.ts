import { expect, it } from 'vitest'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as os from 'node:os'
import { NodeFileSystem } from '../../fs/node-file-system'
import { DerivedFreshnessService } from '../derived-freshness.service'
import { MemoryRawManager } from '../managers/memory.raw-manager'
import { GraphRawManager } from '../managers/graph.raw-manager'
import { domainMutationBus } from '../../events/domain-mutation-bus'
import type { IStoragePathService } from '../../vault/storage-path.types'

it('notifies after local memory and graph changes but not failed writes or remote replacements', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'raw-events-'))
  const paths = {
    getMemoryBaseDirectory: async () => path.join(root, 'Memory'),
    getGraphBaseDirectory: async () => path.join(root, 'Graph')
  } as IStoragePathService
  const fresh = new DerivedFreshnessService()
  const memory = new MemoryRawManager(paths, new NodeFileSystem(), fresh)
  const graph = new GraphRawManager(paths, new NodeFileSystem(), fresh)
  const events: string[] = []
  const off = domainMutationBus.subscribe((e) => events.push(e.domain))
  try {
    await expect(memory.writeRecord({})).rejects.toThrow()
    await memory.writeRecord({ id: 'm', content: 'lab', createdAt: Date.parse('2026-04-12') })
    await memory.tombstone('m', { shardMonth: '2026-04' })
    await memory.replaceShardContent('2026-04', '')
    const node = {
      id: 'n1',
      name: 'lab',
      shardMonth: '2026-04',
      createdAt: Date.parse('2026-04-12')
    }
    await graph.writeRecord(node, { collection: 'nodes' })
    await graph.writeRecords(
      [
        { ...node, id: 'n2' },
        { ...node, id: 'n3' }
      ],
      { collection: 'nodes' }
    )
    await graph.replaceShardContent('nodes', '2026-04', '')
    expect(events).toEqual(['memory', 'memory', 'graph', 'graph'])
  } finally {
    off()
    await fs.rm(root, { recursive: true, force: true })
  }
})
