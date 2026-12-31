import { describe, expect, it, vi } from 'vitest'
import type { IFileSystem } from '@baishou/core-mobile'
import { runMobileS3StorageSelfCheck } from '../mobile-s3-selfcheck'
import { memoryFs } from './memory-fs.helper'

vi.mock('../mobile-sandbox-fs', () => ({ cacheDirectory: 'file:///cache' }))
vi.mock('../android-external-fs', () => ({ isExternalStoragePath: () => false }))

const root = '/vault'

describe('真实文件系统自检的判定逻辑', () => {
  it('rename 不允许覆盖时：如实记录，但两次更新都能成功并回读新值，探针目录清理干净', async () => {
    const files = new Map<string, string>()
    const result = await runMobileS3StorageSelfCheck(memoryFs(files), root)

    expect(result.passed).toBe(true)
    expect(result.probes.map((probe) => probe.label)).toEqual(['app-cache', 'sync-meta'])
    for (const probe of result.probes) {
      expect(probe.renameImpl).toBe('expo-move')
      expect(probe.renameOverwrites).toBe(false)
      expect(probe.renameErrorCode).toBe('E_FILE_EXISTS')
      expect(probe.firstWrite).toBe('ok')
      expect(probe.secondWrite).toBe('ok')
      expect(probe.readBack).toBe('v2')
    }
    expect([...files.keys()]).toEqual([])
  })

  it('替换真的失败时必须报失败，不能因为首次写入成功就算通过', async () => {
    const files = new Map<string, string>()
    const base = memoryFs(files)
    const backedUp = new Set<string>()
    const fs = {
      ...base,
      rename: async (from: string, to: string) => {
        // 同一份文件第二次被挪走时拒绝：首次写入必须成功，才能证明自检看的是第二次。
        if (to.endsWith('.previous')) {
          if (backedUp.has(from)) throw Object.assign(new Error('denied'), { code: 'EACCES' })
          backedUp.add(from)
        }
        return base.rename(from, to)
      }
    } as unknown as IFileSystem

    const result = await runMobileS3StorageSelfCheck(fs, root)
    expect(result.passed).toBe(false)
    for (const probe of result.probes) {
      expect(probe.firstWrite).toBe('ok')
      expect(probe.secondWrite).toBe('failed')
      expect(probe.errorCode).toBe('EACCES')
      expect(probe.readBack).toBe('v1')
    }
  })

  it('位置只保留末两级目录名，不泄露完整路径', async () => {
    const result = await runMobileS3StorageSelfCheck(memoryFs(new Map()), root)
    for (const probe of result.probes) {
      expect(probe.location.split('/').length).toBeLessThanOrEqual(2)
      expect(probe.location).not.toContain('vault')
    }
  })
})
