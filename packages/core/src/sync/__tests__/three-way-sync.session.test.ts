import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeDesktopSessionJsonConflict } from '../three-way-sync.session'
import type { ICloudSyncClient } from '../../network/cloud-sync.interface'

describe('mergeDesktopSessionJsonConflict', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'baishou-session-merge-'))
  })

  afterEach(async () => {
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
  })

  it('并发发言时保留两端消息并回传合并结果', async () => {
    const relPath = 'Work/Sessions/s1.json'
    const fullPath = path.join(tmpDir, relPath)
    await fs.promises.mkdir(path.dirname(fullPath), { recursive: true })
    await fs.promises.writeFile(
      fullPath,
      JSON.stringify({
        id: 's1',
        updatedAt: 2000,
        messages: [{ id: 'm1', content: '电脑消息', orderIndex: 0, createdAt: 1000 }]
      }),
      'utf8'
    )

    const uploadFile = vi.fn(async () => undefined)
    const backupFile = vi.fn(async () => undefined)
    const cloudClient = {
      downloadFile: vi.fn(async (_rel: string, dest: string) => {
        await fs.promises.writeFile(
          dest,
          JSON.stringify({
            id: 's1',
            updatedAt: 1500,
            messages: [{ id: 'm2', content: '手机消息', orderIndex: 1, createdAt: 2000 }]
          }),
          'utf8'
        )
      })
    } as unknown as ICloudSyncClient

    const ok = await mergeDesktopSessionJsonConflict({
      relPath,
      remoteRevision: 7,
      resolveSyncFullPath: async () => fullPath,
      cloudClient,
      uploadFile,
      backupFile
    })

    expect(ok).toBe(true)
    const merged = JSON.parse(await fs.promises.readFile(fullPath, 'utf8')) as {
      messages: { id: string }[]
    }
    expect(merged.messages.map((m) => m.id).sort()).toEqual(['m1', 'm2'])
    expect(uploadFile).toHaveBeenCalledTimes(1)
    expect(backupFile).toHaveBeenCalled()
  })

  it('非会话文件直接返回 false', async () => {
    const ok = await mergeDesktopSessionJsonConflict({
      relPath: 'Work/Memory/2026-07.jsonl',
      resolveSyncFullPath: async () => path.join(tmpDir, 'x.jsonl'),
      cloudClient: {} as unknown as ICloudSyncClient,
      uploadFile: async () => undefined,
      backupFile: async () => undefined
    })
    expect(ok).toBe(false)
  })
})
