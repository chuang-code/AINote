import { describe, expect, it } from 'vitest'
import type { S3PendingItem, SyncManifest } from '@baishou/shared'
import {
  getMobileS3ConflictContents,
  resolveMobileS3Conflict,
  type MobileS3ConflictDeps
} from '../mobile-s3-conflicts'
import {
  readMobileS3PendingConflicts,
  readMobileS3ResolvedConflictEvents,
  saveMobileS3PendingConflicts
} from '../mobile-s3-local-store'
import { memoryFs } from './memory-fs.helper'

const root = '/vault'
const path = 'Demo/Journals/2026-12-25.md'
const identity = { target: 's3', scope: 'scope-1' }

function emptyManifest(): SyncManifest {
  return { version: 1, deviceId: 'mobile', updatedAt: 0, files: {} } as unknown as SyncManifest
}

function createDeps(files: Map<string, string>) {
  const remote = new Map<string, { bytes: Uint8Array; tag: string }>()
  const state = {
    manifest: emptyManifest(),
    ancestor: emptyManifest(),
    localManifest: emptyManifest(),
    puts: 0,
    commits: 0,
    failCommit: false,
    failAncestor: false
  }
  const deps: MobileS3ConflictDeps = {
    fs: memoryFs(files),
    root,
    target: 's3',
    scope: 'scope-1',
    resolveFullPath: async (rel: string) => `${root}/${rel}`,
    readLocalManifest: async () => state.localManifest,
    saveLocalManifest: async (manifest) => {
      state.localManifest = manifest
    },
    readAncestor: async () => state.ancestor,
    saveAncestor: async (manifest) => {
      if (state.failAncestor) throw new Error('祖先写入失败')
      state.ancestor = manifest
    },
    transport: {
      get: async (p: string) => {
        const object = remote.get(p)
        if (!object) throw new Error('远端对象缺失')
        return { tag: object.tag, bytes: object.bytes }
      },
      put: async (p: string, bytes: Uint8Array, tag?: string) => {
        const current = remote.get(p)
        if (tag && current && current.tag !== tag) throw new Error('对象已变化')
        state.puts += 1
        remote.set(p, { bytes, tag: `"v${state.puts}"` })
      },
      view: async () => ({ manifest: state.manifest, tag: '"manifest-1"' }),
      commit: async (manifest: SyncManifest) => {
        if (state.failCommit) throw new Error('清单提交失败')
        state.commits += 1
        state.manifest = manifest
      }
    }
  }
  return { deps, remote, state }
}

const pendingItem = (extra?: Partial<S3PendingItem>): S3PendingItem => ({
  path,
  reason: '两端改写了同一段内容，需人工裁决保留哪一版',
  category: 'conflict',
  date: '2026-12-25',
  ...extra
})

describe('日记冲突处理', () => {
  it('only retires batch holds with successful transfers, never unresolved conflicts', async () => {
    const { deps } = createDeps(new Map())
    const incoming = [
      pendingItem(),
      pendingItem({ path: 'a', category: 'divergence' }),
      pendingItem({ path: 'b', category: 'batch' })
    ]
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming })
    await saveMobileS3PendingConflicts(deps.fs, root, {
      ...identity,
      incoming: [],
      completedPaths: [path, 'a']
    })
    const pending = await readMobileS3PendingConflicts(deps.fs, root, identity)
    expect(pending.map((item) => item.path).sort()).toEqual([path, 'b'].sort())
  })
  it('处理时云端已变化：拒绝写入，本地原文与待处理条目都保留', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote, state } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端旧版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    const viewed = await getMobileS3ConflictContents(deps, path)
    remote.set(path, { bytes: new TextEncoder().encode('云端新版本'), tag: '"v2"' })

    await expect(
      resolveMobileS3Conflict(deps, path, '裁决内容', {
        remoteTag: viewed.remoteTag,
        remoteHash: viewed.remoteHash,
        localHash: viewed.localHash
      })
    ).rejects.toThrow(/云端版本已更新/)

    expect(files.get(`${root}/${path}`)).toBe('手机版本')
    expect(state.puts).toBe(0)
    const pending = await readMobileS3PendingConflicts(deps.fs, root, identity)
    expect(pending.map((item) => item.path)).toEqual([path])
  })

  it('正常处理后：本地与云端都换成裁决内容，两端清单与祖先一致，条目清除并留痕', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote, state } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    const viewed = await getMobileS3ConflictContents(deps, path)
    await resolveMobileS3Conflict(deps, path, '保留两版的内容', {
      remoteTag: viewed.remoteTag,
      remoteHash: viewed.remoteHash,
      localHash: viewed.localHash
    })

    expect(files.get(`${root}/${path}`)).toBe('保留两版的内容')
    expect(new TextDecoder().decode(remote.get(path)!.bytes)).toBe('保留两版的内容')
    expect(state.commits).toBe(1)
    expect(state.manifest.files[path]?.hash).toBe(state.localManifest.files[path]?.hash)
    expect(state.ancestor.files[path]?.hash).toBe(state.localManifest.files[path]?.hash)
    expect(await readMobileS3PendingConflicts(deps.fs, root, identity)).toEqual([])
    const resolved = await readMobileS3ResolvedConflictEvents(deps.fs, root)
    expect(resolved.map((event) => event.path)).toEqual([path])
  })

  it('未处理的条目不会被空检查清掉，别的桶或工作区不串用', async () => {
    const files = new Map<string, string>()
    const { deps } = createDeps(files)
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [] })
    expect(
      (await readMobileS3PendingConflicts(deps.fs, root, identity)).map((item) => item.path)
    ).toEqual([path])
    expect(
      await readMobileS3PendingConflicts(deps.fs, root, { target: 's3', scope: 'scope-2' })
    ).toEqual([])
    expect(
      await readMobileS3PendingConflicts(deps.fs, root, { target: 'webdav', scope: '' })
    ).toEqual([])
  })

  it('裁决期间本机又被编辑：保留新编辑，不覆盖，条目仍在', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    const originalPut = deps.transport.put.bind(deps.transport)
    deps.transport.put = async (p: string, bytes: Uint8Array, tag?: string) => {
      // 上传过程中本机又被用户编辑了一次
      files.set(`${root}/${path}`, '手机版本\n新增一行')
      return originalPut(p, bytes, tag)
    }

    await expect(resolveMobileS3Conflict(deps, path, '裁决内容')).rejects.toThrow(
      /本机文件在裁决期间被编辑/
    )

    expect(files.get(`${root}/${path}`)).toBe('手机版本\n新增一行')
    expect(
      (await readMobileS3PendingConflicts(deps.fs, root, identity)).map((item) => item.path)
    ).toEqual([path])
  })

  it('弹窗打开后本机又被编辑、且选择云端版：拒绝覆盖，保留新编辑与待处理条目', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote, state } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    const viewed = await getMobileS3ConflictContents(deps, path)
    // 用户在弹窗还开着的时候又改了本机文件
    files.set(`${root}/${path}`, '手机版本\n弹窗期间新增一行')

    await expect(
      resolveMobileS3Conflict(deps, path, '云端版本', {
        remoteTag: viewed.remoteTag,
        remoteHash: viewed.remoteHash,
        localHash: viewed.localHash
      })
    ).rejects.toThrow(/本地文件已变化/)

    expect(files.get(`${root}/${path}`)).toBe('手机版本\n弹窗期间新增一行')
    expect(state.puts).toBe(0)
    expect(
      (await readMobileS3PendingConflicts(deps.fs, root, identity)).map((item) => item.path)
    ).toEqual([path])
  })

  it('云端清单提交失败：明确指出哪一步未完成，条目保留，可原样重试成功', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote, state } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    state.failCommit = true
    await expect(resolveMobileS3Conflict(deps, path, '裁决内容')).rejects.toThrow(
      /提交云端清单未完成/
    )
    expect(
      (await readMobileS3PendingConflicts(deps.fs, root, identity)).map((item) => item.path)
    ).toEqual([path])

    // 重试：云端已是裁决内容，不再重复上传，仍能完成清单与清除
    state.failCommit = false
    const putsBefore = state.puts
    await resolveMobileS3Conflict(deps, path, '裁决内容')
    expect(state.puts).toBe(putsBefore)
    expect(await readMobileS3PendingConflicts(deps.fs, root, identity)).toEqual([])
    expect(new TextDecoder().decode(remote.get(path)!.bytes)).toBe('裁决内容')
  })

  it('旧检查晚返回不会让已解除的条目复活；真实新分叉仍能识别', async () => {
    const files = new Map<string, string>([[`${root}/${path}`, '手机版本']])
    const { deps, remote } = createDeps(files)
    remote.set(path, { bytes: new TextEncoder().encode('云端版本'), tag: '"v1"' })
    await saveMobileS3PendingConflicts(deps.fs, root, { ...identity, incoming: [pendingItem()] })

    const staleRoundStartedAt = Date.now()
    await resolveMobileS3Conflict(deps, path, '裁决内容')

    // 裁决之前就开始的旧检查，晚一步把同一路径写回
    await saveMobileS3PendingConflicts(deps.fs, root, {
      ...identity,
      incoming: [pendingItem()],
      roundStartedAt: staleRoundStartedAt
    })
    expect(await readMobileS3PendingConflicts(deps.fs, root, identity)).toEqual([])

    // 裁决之后才开始的新一轮发现真实新分叉：必须重新挂起，并开新事件
    const after = await saveMobileS3PendingConflicts(deps.fs, root, {
      ...identity,
      incoming: [pendingItem({ reason: '再次分叉' })],
      roundStartedAt: Date.now() + 1000
    })
    expect(after.map((item) => item.path)).toEqual([path])
    expect(after[0]?.eventId).toContain('#2')
  })
})
