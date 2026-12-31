import { describe, expect, it, vi, afterEach } from 'vitest'
import type { IFileSystem } from '@baishou/core-mobile'
import {
  md5HexCrossPlatform as md5,
  runSelfHostedS3,
  type S3Workspace,
  type S3SyncConfig,
  type SyncManifest
} from '@baishou/shared'
import {
  adoptMobileS3UnknownIdentityPending,
  createMobileS3Baseline,
  readMobileS3PendingConflicts,
  saveMobileS3PendingConflicts
} from '../mobile-s3-local-store'
import { resolveMobileS3Conflict, type MobileS3ConflictDeps } from '../mobile-s3-conflicts'
import { reconcileMobileS3PendingConflicts } from '../mobile-s3-pending-reconcile'
import { memoryFs } from './memory-fs.helper'

const enc = new TextEncoder()
const dec = new TextDecoder()
const root = '/vault'
const identity = { target: 's3', scope: 'scope-1' }
const manifestKey = '.baishou/manifest.json'
const journalA = 'Demo/Journals/2026/12/2026-12-31.md'
const journalB = 'Demo/Journals/2026/12/2026-12-30.md'

const config: S3SyncConfig = {
  enabled: true,
  target: 's3',
  endpoint: 'http://localhost',
  bucket: 'test',
  path: 'trial',
  accessKey: 'sample',
  secretKey: 'sample',
  region: 'us-east-1'
} as S3SyncConfig

afterEach(() => {
  vi.unstubAllGlobals()
})

const tag = (value: string): string => `"${md5(value)}"`

function manifestOf(files: Map<string, string>): SyncManifest {
  return {
    version: 1,
    updatedAt: 1,
    deviceId: 'test',
    capabilities: ['global-settings'],
    files: Object.fromEntries(
      [...files].map(([key, value]) => [
        key,
        { size: enc.encode(value).length, hash: md5(value), lastModified: 1 }
      ])
    )
  } as unknown as SyncManifest
}

function createWorld(initial: Map<string, string>) {
  const bucket = new Map<string, string>([
    ...initial,
    [manifestKey, JSON.stringify(manifestOf(initial))]
  ])
  const writes: string[] = []

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, opts: RequestInit) => {
      const headers = new Headers(opts.headers)
      const path = decodeURIComponent(new URL(url).pathname).split('/trial/')[1]
      if (!path) {
        return new Response(
          '<ListBucketResult><IsTruncated>false</IsTruncated>' +
            Array.from(
              bucket,
              ([key, value]) =>
                `<Contents><Key>trial/${key}</Key><Size>${enc.encode(value).length}</Size></Contents>`
            ).join('') +
            '</ListBucketResult>',
          { status: 200 }
        )
      }
      const previous = bucket.get(path)
      if (headers.has('if-match') && (!previous || headers.get('if-match') !== tag(previous)))
        return new Response(null, { status: 412 })
      if (previous !== undefined && headers.get('if-none-match') === '*')
        return new Response(null, { status: 412 })
      if (previous && headers.get('if-none-match') === tag(previous))
        return new Response(null, { status: 304 })
      if (opts.method === 'PUT') {
        writes.push(path)
        bucket.set(path, dec.decode(opts.body as ArrayBuffer))
        return new Response()
      }
      if (previous === undefined) return new Response(null, { status: 404 })
      return new Response(previous, { headers: { etag: tag(previous) } })
    })
  )

  const deviceFiles = new Map<string, string>(initial)
  const storeFiles = new Map<string, string>()
  let ancestor = manifestOf(initial)

  // 冲突与核对流程用带根目录的完整路径：本机文件落到 deviceFiles（去掉根前缀），`.baishou/` 落到 storeFiles。
  const rootedFs = (): IFileSystem => {
    const base = memoryFs(new Map<string, string>())
    const storeOf = (p: string): boolean => p.startsWith(`${root}/.baishou/`)
    const norm = (p: string): string => (p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p)
    const mapOf = (p: string): Map<string, string> => (storeOf(p) ? storeFiles : deviceFiles)
    const enoent = (p: string) => Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
    return {
      ...base,
      exists: async (p: string) => mapOf(p).has(storeOf(p) ? p : norm(p)),
      readFile: async (p: string) => {
        const value = mapOf(p).get(storeOf(p) ? p : norm(p))
        if (value === undefined) throw enoent(p)
        return value
      },
      writeFile: async (p: string, data: string) => {
        mapOf(p).set(storeOf(p) ? p : norm(p), data)
      },
      unlink: async (p: string) => {
        mapOf(p).delete(storeOf(p) ? p : norm(p))
      },
      readdir: async (dir: string) => {
        const prefix = dir.endsWith('/') ? dir : `${dir}/`
        return [...mapOf(dir).keys()]
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(prefix.length))
      },
      rm: async (p: string) => {
        for (const key of [...mapOf(p).keys()]) {
          if (key === p || key.startsWith(`${p}/`)) mapOf(p).delete(key)
        }
      },
      rename: async (from: string, to: string) => {
        const source = mapOf(from)
        const fromKey = storeOf(from) ? from : norm(from)
        const toKey = storeOf(to) ? to : norm(to)
        const value = source.get(fromKey)
        if (value === undefined) throw enoent(from)
        // 与真机一致：目标已存在时不覆盖（Android 沙盒 Expo File.move）。
        if (mapOf(to).has(toKey)) {
          throw Object.assign(new Error(`FileAlreadyExistsException ${to}`), {
            code: 'E_FILE_EXISTS'
          })
        }
        mapOf(to).set(toKey, value)
        source.delete(fromKey)
      }
    } as unknown as IFileSystem
  }

  const work: S3Workspace = {
    config,
    current: async () => true,
    snapshot: async () => ({
      registeredVaults: ['Demo'],
      diskVaultNames: ['Demo'],
      activeVaultName: 'Demo',
      local: manifestOf(deviceFiles),
      ancestor
    }),
    read: async (key) => enc.encode(deviceFiles.get(key)),
    replace: async (key, bytes) => {
      deviceFiles.set(key, dec.decode(bytes))
    },
    checkpoint: async (manifest) => {
      ancestor = manifest
    },
    baseline: createMobileS3Baseline(memoryFs(storeFiles), root)
  }

  const conflictDeps = (): MobileS3ConflictDeps => ({
    fs: rootedFs(),
    root,
    target: identity.target,
    scope: identity.scope,
    resolveFullPath: async (rel) => `${root}/${rel}`,
    readLocalManifest: async () => ancestor,
    saveLocalManifest: async (manifest) => {
      ancestor = manifest
    },
    readAncestor: async () => ancestor,
    saveAncestor: async (manifest) => {
      ancestor = manifest
    },
    transport: {
      get: async (path) => {
        const value = bucket.get(path)
        if (value === undefined) throw new Error('远端对象缺失')
        return { tag: tag(value), bytes: enc.encode(value) }
      },
      put: async (path, bytes, expectedTag) => {
        const previous = bucket.get(path)
        if (expectedTag && previous !== undefined && tag(previous) !== expectedTag)
          throw new Error('对象已变化')
        bucket.set(path, dec.decode(bytes))
      },
      view: async () => {
        const raw = bucket.get(manifestKey)!
        return { manifest: JSON.parse(raw) as SyncManifest, tag: tag(raw) }
      },
      commit: async (manifest, expectedTag) => {
        const raw = bucket.get(manifestKey)!
        if (tag(raw) !== expectedTag) throw new Error('清单已变化')
        bucket.set(manifestKey, JSON.stringify(manifest))
      }
    }
  })

  const run = async (roundStartedAt = Date.now()) => {
    const held = await readMobileS3PendingConflicts(memoryFs(storeFiles), root, identity)
    const { report, uploaded, downloaded } = await runSelfHostedS3({
      ...work,
      heldConflicts: held.filter(
        (item) => item.category === undefined || item.category === 'conflict'
      )
    })
    await saveMobileS3PendingConflicts(memoryFs(storeFiles), root, {
      ...identity,
      incoming: report.pending ?? [],
      roundStartedAt
    })
    return { report, uploaded, downloaded }
  }

  return { bucket, writes, deviceFiles, storeFiles, run, conflictDeps, manifestOf }
}

describe('第二轮：自动轮次与旧冲突恢复', () => {
  it('无冲突日记保存后上传，远端对象与清单一致，下一轮无变化', async () => {
    const world = createWorld(new Map([['Demo/chat.json', '[]']]))
    world.deviceFiles.set(journalA, '日记正文')

    const first = await world.run()
    expect(first.report.outcome).toBe('ok')
    expect(world.bucket.get(journalA)).toBe('日记正文')
    const remoteManifest = JSON.parse(world.bucket.get(manifestKey)!) as SyncManifest
    expect(remoteManifest.files[journalA]?.hash).toBe(md5('日记正文'))
    expect(first.report.pending ?? []).toEqual([])

    world.writes.length = 0
    await world.run()
    expect(world.writes).toEqual([])
  })

  it('旧挂起项三种选择都能解除：处理后回读一致，再编辑自动上传，独立日记不被误拦', async () => {
    for (const choice of ['local', 'remote', 'merged'] as const) {
      const world = createWorld(new Map([[journalA, '共同原文']]))
      await world.run()
      // 两端各自改写同一篇日记
      world.deviceFiles.set(journalA, '手机改写')
      world.bucket.set(journalA, '电脑改写')
      const forked = await world.run()
      expect(forked.report.pending?.map((item) => item.path)).toContain(journalA)

      const content =
        choice === 'local' ? '手机改写' : choice === 'remote' ? '电脑改写' : '手机改写\n电脑改写'
      await resolveMobileS3Conflict(world.conflictDeps(), journalA, content)

      expect(
        await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
      ).toEqual([])
      expect(world.bucket.get(journalA)).toBe(content)
      expect(world.deviceFiles.get(journalA)).toBe(content)
      const manifest = JSON.parse(world.bucket.get(manifestKey)!) as SyncManifest
      expect(manifest.files[journalA]?.hash).toBe(md5(content))

      // 处理后再次编辑：正常自动上传，不再被挂起
      world.deviceFiles.set(journalA, `${content}\n追加一行`)
      world.writes.length = 0
      const next = await world.run()
      expect(next.report.pending ?? []).toEqual([])
      expect(world.bucket.get(journalA)).toBe(`${content}\n追加一行`)
      expect(world.writes).toContain(journalA)

      world.writes.length = 0
      await world.run()
      expect(world.writes).toEqual([])
    }
  })

  it('仍有挂起项时，独立日记照常上传', async () => {
    const world = createWorld(
      new Map([
        [journalA, '共同原文'],
        [journalB, '另一篇']
      ])
    )
    await world.run()
    world.deviceFiles.set(journalA, '手机改写')
    world.bucket.set(journalA, '电脑改写')
    await world.run()

    world.deviceFiles.set(journalB, '另一篇\n新增')
    world.writes.length = 0
    const report = await world.run()
    expect(world.bucket.get(journalB)).toBe('另一篇\n新增')
    expect(world.writes).toContain(journalB)
    expect(report.report.pending?.map((item) => item.path)).toContain(journalA)
    expect(world.deviceFiles.get(journalA)).toBe('手机改写')
  })
})

describe('第二轮：首包遗留挂起项的重新核对', () => {
  const seedLegacyPending = (world: ReturnType<typeof createWorld>, item: unknown): void => {
    world.storeFiles.set(
      `${root}/.baishou/sync-pending.json`,
      JSON.stringify({ target: 's3', pending: [item] })
    )
  }

  /** 首包遗留条目只有记录过当前这份内容、且云端清单指向同一份内容，才能证明属于当前目标。 */
  const versionRef = (text: string, side: 'local' | 'remote' = 'remote') => ({
    hash: md5(text),
    size: enc.encode(text).length,
    lastModified: 1,
    side,
    observedAt: 1
  })

  it('两端内容一致、版本稳定且归属可证明：修复基线并解除', async () => {
    const world = createWorld(new Map([[journalA, '同一份内容']]))
    await world.run()
    world.deviceFiles.set(journalA, '同一份内容')
    seedLegacyPending(world, {
      path: journalA,
      reason: '首包遗留',
      category: 'conflict',
      date: '2026-12-31',
      versions: [versionRef('同一份内容')]
    })

    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    expect(items[0]?.identityUnknown).toBe(true)

    const result = await reconcileMobileS3PendingConflicts(world.conflictDeps(), items)
    expect(result.cleared).toEqual([journalA])
    expect(result.kept).toEqual([])
    expect(await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)).toEqual(
      []
    )
  })

  it('归属无法证明（没有记录过当前内容）：保留条目，不凭路径与内容自动解除', async () => {
    const world = createWorld(new Map([[journalA, '同一份内容']]))
    await world.run()
    seedLegacyPending(world, { path: journalA, reason: '首包遗留', category: 'conflict' })

    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    const result = await reconcileMobileS3PendingConflicts(world.conflictDeps(), items)
    expect(result.cleared).toEqual([])
    expect(result.kept[0]?.reason).toContain('归属无法确认')
    expect(
      (await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)).length
    ).toBe(1)
    // 归属不明时不能直接裁决
    await expect(
      resolveMobileS3Conflict(world.conflictDeps(), journalA, '同一份内容')
    ).rejects.toThrow(/归属尚未确认/)

    // 用户明确关联后，同样的核对即可解除
    const adopted = await adoptMobileS3UnknownIdentityPending(
      memoryFs(world.storeFiles),
      root,
      identity
    )
    expect(adopted).toBe(1)
    const afterAdopt = await readMobileS3PendingConflicts(
      memoryFs(world.storeFiles),
      root,
      identity
    )
    expect(afterAdopt[0]?.identityUnknown).toBe(false)
    const cleared = await reconcileMobileS3PendingConflicts(world.conflictDeps(), afterAdopt)
    expect(cleared.cleared).toEqual([journalA])
  })

  it('已有后续编辑（两端内容不同）：保留两版，不误清', async () => {
    const world = createWorld(new Map([[journalA, '共同原文']]))
    await world.run()
    world.deviceFiles.set(journalA, '手机又改了一次')
    world.bucket.set(journalA, '电脑改写')
    seedLegacyPending(world, { path: journalA, reason: '首包遗留', category: 'conflict' })

    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    const result = await reconcileMobileS3PendingConflicts(world.conflictDeps(), items)
    expect(result.cleared).toEqual([])
    expect(result.kept[0]?.reason).toContain('两端内容不同')
    expect(world.deviceFiles.get(journalA)).toBe('手机又改了一次')
    expect(world.bucket.get(journalA)).toBe('电脑改写')
    expect(
      (await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)).map(
        (item) => item.path
      )
    ).toEqual([journalA])
  })

  it('已对齐的对象无需重新提交云端清单', async () => {
    const world = createWorld(new Map([[journalA, '同一份内容']]))
    await world.run()
    seedLegacyPending(world, {
      path: journalA,
      reason: '首包遗留',
      category: 'conflict',
      versions: [versionRef('同一份内容')]
    })
    const deps = world.conflictDeps()
    const commit = vi.spyOn(deps.transport, 'commit')
    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    expect((await reconcileMobileS3PendingConflicts(deps, items)).cleared).toEqual([journalA])
    expect(commit).not.toHaveBeenCalled()
  })

  it('清单对齐失败：不假成功，条目保留，可重试', async () => {
    const world = createWorld(new Map([[journalA, '同一份内容']]))
    await world.run()
    const stale = JSON.parse(world.bucket.get(manifestKey)!) as SyncManifest
    // 归属证明仍要匹配哈希，但清单中的大小需要纠正，必须经过 commit。
    stale.files[journalA].size += 1
    world.bucket.set(manifestKey, JSON.stringify(stale))
    seedLegacyPending(world, {
      path: journalA,
      reason: '首包遗留',
      category: 'conflict',
      versions: [versionRef('同一份内容')]
    })

    const deps = world.conflictDeps()
    deps.transport.commit = async () => {
      throw new Error('清单提交失败')
    }
    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    const failed = await reconcileMobileS3PendingConflicts(deps, items)
    expect(failed.cleared).toEqual([])
    expect(failed.kept[0]?.reason).toContain('清单对齐未完成')
    expect(
      (await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)).length
    ).toBe(1)

    const retried = await reconcileMobileS3PendingConflicts(world.conflictDeps(), items)
    expect(retried.cleared).toEqual([journalA])
  })

  it('核对期间云端又变化：保留并提示重新核对', async () => {
    const world = createWorld(new Map([[journalA, '同一份内容']]))
    await world.run()
    seedLegacyPending(world, { path: journalA, reason: '首包遗留', category: 'conflict' })

    const deps = world.conflictDeps()
    const originalGet = deps.transport.get.bind(deps.transport)
    let calls = 0
    deps.transport.get = async (path) => {
      calls += 1
      if (calls === 2) world.bucket.set(journalA, '云端又变了')
      return originalGet(path)
    }
    const items = await readMobileS3PendingConflicts(memoryFs(world.storeFiles), root, identity)
    const result = await reconcileMobileS3PendingConflicts(deps, items)
    expect(result.cleared).toEqual([])
    expect(result.kept[0]?.reason).toContain('云端版本仍在变化')
  })
})
