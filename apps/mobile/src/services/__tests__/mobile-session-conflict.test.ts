import { describe, expect, it, vi } from 'vitest'
import { applyJsonlConflictResolved } from '@baishou/core-mobile'

describe('mobile session conflict (shared applyJsonlConflictResolved)', () => {
  it('会话文件优先走行级/消息合并，不做整文件覆盖', async () => {
    const lineMerge = vi.fn(async () => false)
    const sessionMerge = vi.fn(async () => true)
    const overwriteUpload = vi.fn(async () => undefined)
    const overwriteDownload = vi.fn(async () => undefined)

    await expect(
      applyJsonlConflictResolved({
        filePath: 'Personal/Sessions/s1.json',
        direction: 'upload',
        lineMerge,
        sessionMerge,
        overwriteUpload,
        overwriteDownload
      })
    ).resolves.toBe('merged')
    expect(lineMerge).not.toHaveBeenCalled()
    expect(sessionMerge).toHaveBeenCalledOnce()
    expect(overwriteUpload).not.toHaveBeenCalled()
    expect(overwriteDownload).not.toHaveBeenCalled()
  })

  it('合并失败时回退到覆盖策略', async () => {
    const sessionMerge = vi.fn(async () => false)
    const overwriteDownload = vi.fn(async () => undefined)

    await expect(
      applyJsonlConflictResolved({
        filePath: 'Personal/Sessions/s1.json',
        direction: 'download',
        lineMerge: async () => false,
        sessionMerge,
        overwriteUpload: async () => undefined,
        overwriteDownload
      })
    ).resolves.toBe('downloaded')
    expect(overwriteDownload).toHaveBeenCalledOnce()
  })
})
