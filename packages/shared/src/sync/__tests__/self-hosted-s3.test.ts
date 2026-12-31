import { describe, it, expect, vi, afterEach } from 'vitest'
import { S3AutoScheduler, s3DeviceState, selfHostedScope } from '../self-hosted-s3-scheduler'
import { md5HexCrossPlatform as md5 } from '../../utils/md5-pure.util'
import { runSelfHostedS3, type S3Workspace } from '../self-hosted-s3-run'
import type { SyncManifest, S3SyncConfig } from '../../types/version-control.types'
const config: S3SyncConfig = {
  enabled: true,
  target: 's3',
  endpoint: 'http://localhost',
  bucket: 'test',
  path: 'trial',
  accessKey: 'sample',
  secretKey: 'sample',
  region: 'us-east-1'
}
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
describe('自建 S3 设备调度', () => {
  it('仅手动对齐后按设备和工作区启用，连续事件去抖，运行中只补一轮', async () => {
    vi.useFakeTimers()
    const scope = selfHostedScope(config, 'A')
    const run = vi.fn(async () => ({ outcome: 'ok' as const }))
    const s = new S3AutoScheduler(s3DeviceState(scope), vi.fn(), run)
    s.configure({ enabled: true, delaySeconds: 30 })
    expect(s.state.preferences.enabled).toBe(false)
    s.aligned()
    s.configure({ enabled: true })
    for (const key of ['bucket', 'path', 'endpoint'] as const)
      expect(
        s3DeviceState(selfHostedScope({ ...config, [key]: 'other' }, 'A'), s.state).preferences
          .enabled
      ).toBe(false)
    expect(s3DeviceState(selfHostedScope(config, 'B'), s.state).aligned).toBe(false)
    expect(selfHostedScope({ ...config, target: 'webdav' }, 'A')).toBe('')
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(29000)
    s.trigger('edit')
    s.trigger('foreground')
    await vi.advanceTimersByTimeAsync(29999)
    expect(run).not.toHaveBeenCalled()
    run.mockImplementationOnce(async () => {
      s.trigger('edit')
      s.trigger('poll')
      return { outcome: 'ok' }
    })
    await vi.advanceTimersByTimeAsync(30002)
    expect(run).toHaveBeenCalledTimes(2)
    s.dispose()
  })
  it('离线待办可恢复，有限重试，失败不更新成功时间', async () => {
    vi.useFakeTimers()
    const run = vi.fn(async () => ({ outcome: 'network' as const }))
    const s = new S3AutoScheduler(s3DeviceState('A'), vi.fn(), run)
    s.aligned()
    const at = s.state.lastSuccess
    s.configure({ enabled: true, delaySeconds: 30 })
    s.setOnline(false)
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(60000)
    expect(run).not.toHaveBeenCalled()
    s.setOnline(true)
    await vi.advanceTimersByTimeAsync(900000)
    // 重试用尽后仍按轮询节奏继续尝试，网络恢复时可自动续传
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(s.state).toMatchObject({ phase: 'failed', lastSuccess: at, pending: true })
    s.dispose()
  })
})

const enc = new TextEncoder()
const dec = new TextDecoder()
const chat = 'Demo/chat.json',
  session = 'Demo/Sessions/s1.json',
  diary = 'Demo/new.md',
  journal = 'Demo/Journals/2026/12/2026-12-24.md',
  key = '.baishou/manifest.json'
function sample(files: Map<string, string>): SyncManifest {
  return {
    version: 1,
    updatedAt: 1,
    deviceId: 'test',
    capabilities: ['global-settings'],
    files: Object.fromEntries(
      [...files].map(([k, v]) => [k, { size: enc.encode(v).length, hash: md5(v), lastModified: 1 }])
    )
  }
}
function fixture() {
  const data = new Map([[chat, '[]']])
  const initial = sample(data)
  const bucket = new Map([...data, [key, JSON.stringify(initial)] as [string, string]])
  const hooks = { status: 200, ignore: false, beforePut: () => {}, lists: 0 }
  const writes: string[] = []
  const tag = (v: string) => '"' + md5(v) + '"'
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, opts: RequestInit) => {
      const h = new Headers(opts.headers)
      const path = decodeURIComponent(new URL(url).pathname).split('/trial/')[1]
      if (!path) {
        hooks.lists++
        return new Response(
          '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            Array.from(
              bucket,
              ([k, v]) =>
                '<Contents><Key>trial/' +
                k +
                '</Key><Size>' +
                enc.encode(v).length +
                '</Size></Contents>'
            ).join('') +
            '</ListBucketResult>',
          { status: hooks.status }
        )
      }
      if (opts.method === 'PUT' && path === chat) hooks.beforePut()
      const previous = bucket.get(path)
      if (!hooks.ignore) {
        if (h.has('if-match') && (!previous || h.get('if-match') !== tag(previous)))
          return new Response(null, { status: 412 })
        if (previous !== undefined && h.get('if-none-match') === '*')
          return new Response(null, { status: 412 })
        if (previous && h.get('if-none-match') === tag(previous))
          return new Response(null, { status: 304 })
      }
      if (opts.method === 'PUT') {
        writes.push(path)
        bucket.set(path, dec.decode(opts.body as ArrayBuffer))
        return new Response()
      }
      if (previous === undefined) return new Response(null, { status: 404 })
      return new Response(previous, { headers: { etag: tag(previous) } })
    })
  )
  function device() {
    const files = new Map(data)
    const baselines = new Map<string, { hash: string; text: string }[]>()
    let ancestor = initial
    const work: S3Workspace = {
      config,
      current: async () => true,
      snapshot: async () => ({
        registeredVaults: ['Demo'],
        diskVaultNames: ['Demo'],
        activeVaultName: 'Demo',
        local: sample(files),
        ancestor
      }),
      read: async (p) => {
        if (!files.has(p)) throw new Error('ENOENT')
        return enc.encode(files.get(p))
      },
      replace: async (p, b, expected) => {
        expect(files.has(p) ? md5(files.get(p)!) : undefined).toBe(expected)
        files.set(p, dec.decode(b))
      },
      checkpoint: async (m, baseline) => {
        ancestor = baseline ?? m
      },
      baseline: {
        read: async (p) => {
          const latest = baselines.get(p)?.[0]
          return latest ? enc.encode(latest.text) : undefined
        },
        readAll: async (p) => baselines.get(p) ?? [],
        save: async (p, bytes) => {
          const text = dec.decode(bytes)
          const hash = md5(text)
          const list = baselines.get(p) ?? []
          baselines.set(
            p,
            [{ hash, text }, ...list.filter((item) => item.hash !== hash)].slice(0, 5)
          )
        }
      }
    }
    const runReport = async () => (await runSelfHostedS3(work)).report
    return { files, baselines, work, run: async () => (await runReport()).outcome, runReport }
  }
  return { a: device(), b: device(), bucket, writes, hooks }
}
describe('双客户端模拟 S3，复用真实签名、清单、三方比较与条件传输', () => {
  it('pure journal additions transfer in both directions without bypassing the configured cap', async () => {
    const { a, b } = fixture()
    for (let i = 1; i <= 14; i++)
      a.files.set(journal.replace('24.md', String(i).padStart(2, '0') + '.md'), 'day ' + i)
    a.work.config = { ...config, maxDivergencePercent: 5 }
    expect((await a.runReport()).pending?.filter((p) => p.category === 'divergence')).toHaveLength(
      14
    )
    a.work.config = config
    expect((await a.runReport()).uploaded).toBe(14)
    expect((await b.runReport()).downloaded).toBe(14)
    expect(b.files).toEqual(a.files)
    expect((await b.runReport()).uploaded).toBe(0)
  })

  it('retains the remote-only tail until the next 50-item batch', async () => {
    const { a, b } = fixture()
    for (let i = 0; i < 64; i++) {
      const day = new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10)
      a.files.set(
        'Demo/Journals/' + day.slice(0, 7).replace('-', '/') + '/' + day + '.md',
        'note ' + i
      )
    }
    expect((await a.runReport()).uploaded).toBe(50)
    expect((await a.runReport()).uploaded).toBe(14)
    expect((await b.runReport()).downloaded).toBe(50)
    expect((await b.runReport()).downloaded).toBe(14)
    expect(b.files).toEqual(a.files)
  })

  it('does not relax divergence protection for a mixed edit and new journals', async () => {
    const { a } = fixture()
    a.files.set(chat, '[3]')
    for (let i = 10; i <= 21; i++) a.files.set(journal.replace('24.md', i + '.md'), 'text')
    const result = await a.runReport()
    expect(result.uploaded).toBe(0)
    expect(result.pending?.some((item) => item.category === 'divergence')).toBe(true)
  })

  it('日记和同一段聊天双向接续，空轮次不回传', async () => {
    const { a, b, writes } = fixture()
    a.files.set(diary, '模拟日记')
    a.files.set(chat, '[1]')
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(diary)).toBe('模拟日记')
    expect(b.files.get(chat)).toBe('[1]')
    b.files.set(chat, '[1,2]')
    expect(await b.run()).toBe('ok')
    expect(await a.run()).toBe('ok')
    expect(a.files.get(chat)).toBe('[1,2]')
    writes.length = 0
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(writes).toEqual([])
  })
  it('各设备本机的 vault_registry.json 与派生图谱不参与同步，不会互相覆盖或挂起', async () => {
    const { a, b, bucket, writes } = fixture()
    const registry = 'vault_registry.json'
    const graph = 'Demo/Graph/nodes/shards.manifest.json'
    a.files.set(registry, '[{"id":"v1","path":"/device-a/Demo"}]')
    b.files.set(registry, '[{"id":"v1","path":"/device-b/Demo"}]')
    a.files.set(graph, '{"updatedAt":1}')
    b.files.set(graph, '{"updatedAt":2}')
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    // 注册表与图谱留在各自本机，远端不落地这两项
    expect(bucket.get(registry)).toBeUndefined()
    expect(bucket.get(graph)).toBeUndefined()
    expect(a.files.get(registry)).toContain('/device-a/Demo')
    expect(b.files.get(registry)).toContain('/device-b/Demo')
    // 也不会被挂成待处理冲突
    const report = await a.runReport()
    expect(report.pending?.map((item) => item.path) ?? []).not.toContain(registry)
    expect(report.pending?.map((item) => item.path) ?? []).not.toContain(graph)
    // 其它对象照常同步
    a.files.set(diary, '模拟日记')
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(diary)).toBe('模拟日记')
    expect(writes).not.toContain(registry)
    expect(writes).not.toContain(graph)
  })
  it('同一条记录分叉时保留两端，其余对象照常同步', async () => {
    const { a, b, bucket } = fixture()
    a.files.set(chat, '[1]')
    b.files.set(chat, '[2]')
    expect(await a.run()).toBe('ok')
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending?.map((item) => item.path)).toContain(chat)
    expect(bucket.get(chat)).toBe('[1]')
    expect(b.files.get(chat)).toBe('[2]')
  })
  it('会话两端各自追加消息时自动合并，双方内容一致且不再挂起', async () => {
    const { a, b } = fixture()
    const base = {
      id: 's1',
      updatedAt: 1000,
      messages: [{ id: 'm0', orderIndex: 0, createdAt: 1000 }]
    }
    a.files.set(
      session,
      JSON.stringify({
        ...base,
        messages: [...base.messages, { id: 'm1', orderIndex: 1, createdAt: 2000 }]
      })
    )
    b.files.set(
      session,
      JSON.stringify({
        ...base,
        messages: [...base.messages, { id: 'm2', orderIndex: 1, createdAt: 2000 }]
      })
    )
    expect(await a.run()).toBe('ok')
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending ?? []).toEqual([])
    expect(report.merged).toBe(1)
    const ids = (raw: string | undefined): string[] =>
      JSON.parse(raw ?? '{}')
        .messages.map((m: { id: string }) => m.id)
        .sort()
    expect(ids(b.files.get(session))).toEqual(['m0', 'm1', 'm2'])
    // 对端再跑一轮不会重新判定成分叉，两端内容完全一致
    expect(await a.run()).toBe('ok')
    expect(ids(a.files.get(session))).toEqual(['m0', 'm1', 'm2'])
  })
  it('同一天日记两端各自追加内容时自动合并，双方内容一致', async () => {
    const { a, b } = fixture()
    const base = '第一段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(journal)).toBe(base)
    // 两端各自追加不同段落
    a.files.set(journal, `${base}\n\n本地新增`)
    b.files.set(journal, `${base}\n\n远端新增`)
    expect(await a.run()).toBe('ok')
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending ?? []).toEqual([])
    expect(report.merged).toBe(1)
    const merged = b.files.get(journal) ?? ''
    expect(merged).toContain('本地新增')
    expect(merged).toContain('远端新增')
    // A 端再跑一轮拿到同样的合并结果
    expect(await a.run()).toBe('ok')
    expect(a.files.get(journal)).toBe(merged)
  })
  it('远端对象已更新但清单未提交时，另一端仍能取回内容并收敛', async () => {
    const { a, b, bucket } = fixture()
    const base = '第一段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(journal)).toBe(base)
    // A 端追加内容并上传，远端对象已经是新内容
    const updated = `${base}\n\nA 端新增`
    a.files.set(journal, updated)
    expect(await a.run()).toBe('ok')
    expect(bucket.get(journal)).toBe(updated)
    // 模拟「对象已写入、清单提交失败」：远端清单里的条目仍是旧值
    const remoteManifest = JSON.parse(bucket.get(key) ?? '{}') as {
      files: Record<string, { hash: string; size: number; lastModified: number }>
    }
    const entry = remoteManifest.files[journal]!
    remoteManifest.files[journal] = {
      ...entry,
      hash: md5(base),
      size: enc.encode(base).length
    }
    bucket.set(key, JSON.stringify(remoteManifest))
    // B 端必须按远端实际内容重新判定方向，把新内容取回来，而不是各持一份
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending ?? []).toEqual([])
    expect(b.files.get(journal)).toBe(updated)
    expect(await a.run()).toBe('ok')
    expect(a.files.get(journal)).toBe(updated)
  })
  it('共同祖先被冲掉后仍按两端共同持有的内容合并，不重复同一段', async () => {
    const { a, b } = fixture()
    const base = '第一段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    // 两端都改过同一篇日记：各自追加的内容不同，但共同段落相同
    a.files.set(journal, `${base}\n\n共同段\n\nA 端新增`)
    b.files.set(journal, `${base}\n\n共同段\n\nB 端新增`)
    expect(await a.run()).toBe('ok')
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending ?? []).toEqual([])
    const merged = b.files.get(journal) ?? ''
    expect(merged).toContain('共同段')
    expect(merged).toContain('A 端新增')
    expect(merged).toContain('B 端新增')
    // 共同段落只出现一次
    expect(merged.split('共同段').length - 1).toBe(1)
  })
  it('同一段被两端改写时挂起人工处理，两端各自保留本端内容', async () => {
    const { a, b, bucket } = fixture()
    const base = '第一段\n\n第二段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(journal)).toBe(base)
    // 两端改写同一段：先同步的一端上传，另一端应识别为同段冲突
    a.files.set(journal, '第一段\n\nA 端改写')
    expect(await a.run()).toBe('ok')
    expect(bucket.get(journal)).toBe('第一段\n\nA 端改写')
    b.files.set(journal, '第一段\n\nB 端改写')
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending?.map((item) => item.path)).toContain(journal)
    expect(report.pending?.find((item) => item.path === journal)?.category).toBe('conflict')
    // 冲突时不得覆盖远端，也不得丢掉本端内容
    expect(bucket.get(journal)).toBe('第一段\n\nA 端改写')
    expect(b.files.get(journal)).toBe('第一段\n\nB 端改写')
  })
  it('冲突未裁决时下一轮也不会用本端内容覆盖远端', async () => {
    const { a, b, bucket } = fixture()
    const base = '第一段\n\n第二段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    a.files.set(journal, '第一段\n\nA 端改写')
    expect(await a.run()).toBe('ok')
    b.files.set(journal, '第一段\n\nB 端改写')
    expect(await b.run()).toBe('ok')
    // B 端继续同步：冲突仍在，远端保持 A 端版本
    const report = await b.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending?.map((item) => item.path)).toContain(journal)
    expect(bucket.get(journal)).toBe('第一段\n\nA 端改写')
    expect(b.files.get(journal)).toBe('第一段\n\nB 端改写')
  })
  it('预览后新增变更不会进入已批准的操作集', async () => {
    const { a, writes } = fixture()
    const snapshot = a.work.snapshot
    a.files.set(chat, '[1]')
    a.work.snapshot = async () => {
      const s = await snapshot()
      a.files.set(diary, 'changed')
      return s
    }
    const report = await a.runReport()
    expect(report.outcome).toBe('review')
    // 必须说清是哪一部分变了，否则日志里只剩一句笼统的「状态有变化」，下次无从判定。
    expect(report.detail).toContain('规划期间状态发生变化')
    expect(report.detail).toContain('本地或远端对象')
    // 保护条件不能靠重试绕过：本轮不写任何远端对象。
    expect(report.retryable).toBeUndefined()
    expect(writes).toEqual([])
  })
  it('校验后对端抢写不会被覆盖，转为挂起冲突', async () => {
    const { a, hooks, bucket } = fixture()
    a.files.set(chat, '[1]')
    hooks.beforePut = () => bucket.set(chat, '[2]')
    const report = await a.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending?.map((item) => item.path)).toContain(chat)
    expect(bucket.get(chat)).toBe('[2]')
    expect(a.files.get(chat)).toBe('[1]')
  })
  it('远端对象已更新但清单未提交时自愈，不再卡在人工复核', async () => {
    const { a, bucket } = fixture()
    a.files.set(chat, '[1]')
    expect(await a.run()).toBe('ok')
    // 对端写入对象但没来得及提交清单（对象与清单不一致），本地随后拿到同样内容
    bucket.set(chat, '[2]')
    a.files.set(chat, '[2]')
    const report = await a.runReport()
    expect(report.outcome).toBe('ok')
    // 清单被修正为远端实际内容，不再每轮都以「远端文件在规划后变化」卡住
    expect(JSON.parse(bucket.get(key)!).files[chat].hash).toBe(md5('[2]'))
    expect(bucket.get(chat)).toBe('[2]')
  })
  it('远端对象与清单不一致且两端都改过时保留两版', async () => {
    const { a, bucket } = fixture()
    a.files.set(chat, '[1]')
    expect(await a.run()).toBe('ok')
    bucket.set(chat, '[2]')
    a.files.set(chat, '[3]')
    const report = await a.runReport()
    expect(report.outcome).toBe('ok')
    expect(report.pending?.map((item) => item.path)).toContain(chat)
    expect(bucket.get(chat)).toBe('[2]')
    expect(a.files.get(chat)).toBe('[3]')
  })
  it('不支持条件写入的存储端不覆盖用户对象', async () => {
    const { a, hooks, bucket } = fixture()
    hooks.ignore = true
    a.files.set(chat, '[1]')
    expect(await a.run()).toBe('review')
    expect(bucket.get(chat)).toBe('[]')
  })
  it('空桶、鉴权失败、列举失败、删除和工作区切换均不写入', async () => {
    const { a, bucket, hooks, writes } = fixture()
    hooks.status = 403
    expect(await a.run()).toBe('auth')
    hooks.status = 500
    expect(await a.run()).toBe('network')
    hooks.status = 200
    a.files.delete(chat)
    expect(await a.run()).toBe('review')
    a.files.set(chat, '[]')
    bucket.clear()
    expect(await a.run()).toBe('review')
    a.work.current = async () => false
    expect(await a.run()).toBe('review')
    expect(writes).toEqual([])
  })
  it('未解决冲突期间只暂停该对象：不上传不覆盖，其余日记与聊天照常同步', async () => {
    const { a, b, bucket, writes } = fixture()
    const base = '第一段\n\n第二段'
    a.files.set(journal, base)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    a.files.set(journal, '第一段\n\nA 端改写')
    expect(await a.run()).toBe('ok')
    b.files.set(journal, '第一段\n\nB 端改写')

    const first = await b.runReport()
    expect(first.pending?.map((item) => item.path)).toContain(journal)
    const held = (first.pending ?? []).filter((item) => item.path === journal)
    expect(held).toHaveLength(1)

    // 冲突未裁决期间 A 又更新了这一篇，并新增了另一篇普通日记
    a.files.set(journal, '第一段\n\nA 第三版')
    a.files.set(diary, '另一篇普通日记')
    expect(await a.run()).toBe('ok')
    writes.length = 0

    b.work.heldConflicts = held
    const second = await b.runReport()
    expect(second.outcome).toBe('ok')
    // 冲突对象：既不上传未裁决稿，也不被云端覆盖，仍在待处理里
    expect(b.files.get(journal)).toBe('第一段\n\nB 端改写')
    expect(bucket.get(journal)).toBe('第一段\n\nA 第三版')
    expect(writes).not.toContain(journal)
    expect(second.pending?.map((item) => item.path)).toContain(journal)
    // 其他日记照常同步
    expect(b.files.get(diary)).toBe('另一篇普通日记')
  })

  it('两端在同一会话里各自追加消息时判为分叉，不静默覆盖远端与本地', async () => {
    const { a, b, bucket } = fixture()
    const aVersion = JSON.stringify({ messages: [{ id: 'm1' }, { id: 'a1' }] })
    const bVersion = JSON.stringify({ messages: [{ id: 'm1' }, { id: 'b1' }] })
    a.files.set(chat, aVersion)
    expect(await a.run()).toBe('ok')
    expect(await b.run()).toBe('ok')
    expect(b.files.get(chat)).toBe(aVersion)
    // B 在自己的分支上追加了另一条消息：不应覆盖远端里 A 的版本
    b.files.set(chat, bVersion)
    const bReport = await b.runReport()
    expect(bReport.outcome).toBe('ok')
    expect(bReport.pending?.map((item) => item.path)).toContain(chat)
    expect(bReport.pending?.find((item) => item.path === chat)?.category).toBe('conflict')
    expect(bucket.get(chat)).toBe(aVersion)
    expect(b.files.get(chat)).toBe(bVersion)
    // A 端收到远端的分叉版本时同样不覆盖本地
    bucket.set(chat, bVersion)
    bucket.set(key, JSON.stringify(sample(new Map([[chat, bVersion]]))))
    const aReport = await a.runReport()
    expect(aReport.outcome).toBe('ok')
    expect(aReport.pending?.map((item) => item.path)).toContain(chat)
    expect(a.files.get(chat)).toBe(aVersion)
  })
})
