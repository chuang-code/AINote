import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { SimulatedSyncDevice } from './helpers/simulated-sync-device'
import { SharedCloudStore } from './helpers/shared-cloud-store'
import { replaceAutoDownload } from '../self-hosted-s3-file'

it('两个独立磁盘工作区先手动对齐，再通过本机 HTTP 对象存储双向接续', async () => {
  const store = new SharedCloudStore()
  let puts = 0
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1')
    if (!req.headers.authorization) {
      res.writeHead(403).end()
      return
    }
    if (url.searchParams.has('list-type')) {
      res.end(
        '<ListBucketResult><IsTruncated>false</IsTruncated>' +
          store
            .list()
            .map(
              (f) =>
                '<Contents><Key>trial/' +
                f.filename +
                '</Key><Size>' +
                f.content.length +
                '</Size></Contents>'
            )
            .join('') +
          '</ListBucketResult>'
      )
      return
    }
    const name = decodeURIComponent(url.pathname).split('/trial/')[1]!
    const old = store.get(name)
    const tag = old ? '"' + createHash('md5').update(old.content).digest('hex') + '"' : ''
    if (req.method === 'PUT') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      if (
        (req.headers['if-match'] && req.headers['if-match'] !== tag) ||
        (req.headers['if-none-match'] === '*' && old)
      ) {
        res.writeHead(412).end()
        return
      }
      puts++
      store.put(name, Buffer.concat(chunks), new Date())
      res.end()
    } else if (!old) res.writeHead(404).end()
    else if (req.headers['if-none-match'] === tag) res.writeHead(304).end()
    else res.writeHead(200, { ETag: tag }).end(old.content)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('listen')
  const config = { endpoint: 'http://127.0.0.1:' + address.port, path: 'trial' }
  const device = (deviceId: string) =>
    new SimulatedSyncDevice({ deviceId, config, cloudStore: store })
  const a = device('A'),
    b = device('B')
  const sync = async (d: SimulatedSyncDevice) =>
    (
      await d.service.autoSyncS3(
        async () => true,
        async () => ({
          registeredVaults: ['Personal'],
          diskVaultNames: ['Personal'],
          activeVaultName: 'Personal'
        })
      )
    ).report
  const chat = 'Personal/Chat/demo.json',
    diary = 'Personal/Journals/demo.md'
  try {
    await a.writeFile(chat, '[]')
    expect((await sync(a)).outcome).toBe('review')
    await a.sync()
    await b.sync()
    await a.writeFile(diary, '模拟日记')
    await a.writeFile(chat, '[1]')
    expect((await sync(a)).outcome).toBe('ok')
    expect((await sync(b)).outcome).toBe('ok')
    expect(await b.readFile(diary)).toBe('模拟日记')
    expect(await b.readFile(chat)).toBe('[1]')
    await b.writeFile(chat, '[1,2]')
    await sync(b)
    await sync(a)
    expect(await a.readFile(chat)).toBe('[1,2]')
    const imports = Array.from(
      { length: 14 },
      (_, i) => 'Personal/Journals/2026/12/2026-12-' + String(i + 1).padStart(2, '0') + '.md'
    )
    for (const file of imports) await a.writeFile(file, 'import ' + file)
    await a.service.savePendingSyncConflicts(
      imports.map((path) => ({ path, category: 'divergence', reason: 'batch review' }))
    )
    expect((await sync(a)).uploaded).toBe(14)
    expect(await a.service.getPendingSyncConflicts()).toEqual([])
    expect((await sync(b)).downloaded).toBe(14)
    for (const file of imports) expect(await b.readFile(file)).toBe('import ' + file)
    const manual = 'Personal/Journals/2026/12/2026-12-28.md'
    await a.writeFile(manual, 'manual')
    await a.service.savePendingSyncConflicts([
      {
        path: manual,
        category: 'divergence',
        reason: 'batch review',
        local: { hash: a.md5Of(manual), size: 6, lastModified: 1 }
      }
    ])
    expect((await a.sync()).uploaded).toContain(manual)
    expect(await a.service.getPendingSyncConflicts()).toEqual([])
    await sync(b)
    const before = puts
    await sync(a)
    await sync(b)
    expect(puts).toBe(before)
    await a.writeFile(chat, '[1,2,3]')
    await expect(
      replaceAutoDownload(join(a.rootDir, chat), Buffer.from('[4]'), b.md5Of(chat))
    ).rejects.toThrow()
    expect(await a.readFile(chat)).toBe('[1,2,3]')
    await b.deleteFile(diary)
    // 删除传播需要人工确认：不静默删除远端，改为待处理条目
    const deletion = await sync(b)
    expect(deletion.outcome).toBe('ok')
    expect(deletion.pending?.map((item) => item.path)).toContain(diary)
    expect(store.has(diary)).toBe(true)
  } finally {
    server.close()
    a.destroy()
    b.destroy()
  }
})
