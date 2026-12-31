import { describe, expect, it, beforeEach } from 'vitest'
import type { IFileSystem } from '@baishou/core-mobile'
import {
  appendMobileS3ResolvedConflictEvent,
  quarantineMobileS3LocalStore,
  readJsonState,
  readMobileS3PendingConflicts,
  readMobileS3ResolvedConflictEvents,
  removeMobileS3PendingConflict,
  saveMobileS3PendingConflicts,
  writeJsonAtomic,
  writeMobileS3PendingConflicts
} from '../mobile-s3-local-store'
import {
  appendMobileSyncHistory,
  buildMobileSyncHistoryRecord,
  readMobileSyncHistory
} from '../mobile-sync-history'
import {
  getMobileS3WriteFailures,
  resetMobileS3WriteFailures
} from '../mobile-s3-store-diagnostics'
import { memoryFs } from './memory-fs.helper'

const root = '/vault'
const identity = { target: 's3', scope: 'scope-1' }
const pendingFile = `${root}/.baishou/sync-pending.json`
const historyFile = `${root}/.baishou/sync-history.json`

beforeEach(() => {
  resetMobileS3WriteFailures()
})

describe('元数据替换：不依赖 rename 覆盖已有目标', () => {
  it('同一文件连续更新多次都成功，回读始终是最新值', async () => {
    const files = new Map<string, string>()
    const fs = memoryFs(files)

    await writeJsonAtomic(fs, pendingFile, { v: 1 })
    await writeJsonAtomic(fs, pendingFile, { v: 2 })
    await writeJsonAtomic(fs, pendingFile, { v: 3 })

    const state = await readJsonState<{ v: number }>(fs, pendingFile)
    expect(state.state).toBe('ok')
    expect(state.value?.v).toBe(3)
    // 不留临时文件与备份
    expect([...files.keys()].filter((key) => key.includes('.tmp'))).toEqual([])
    expect(getMobileS3WriteFailures()).toEqual([])
  })

  it('待处理清单第二次写入、解除与历史追加在不可覆盖的 rename 下都能落盘', async () => {
    const files = new Map<string, string>()
    const fs = memoryFs(files)
    const item = {
      path: 'Demo/Journals/2026-12-31.md',
      reason: '冲突',
      category: 'conflict' as const
    }

    await saveMobileS3PendingConflicts(fs, root, { ...identity, incoming: [item] })
    // 第二轮再写一次（首包真机上就是这一步失败）
    await writeMobileS3PendingConflicts(fs, root, identity, [item])
    expect(
      (await readMobileS3PendingConflicts(fs, root, identity)).map((entry) => entry.path)
    ).toEqual([item.path])

    // 解除条目：又是一次「目标已存在」的写入
    const removed = await removeMobileS3PendingConflict(fs, root, identity, item.path)
    expect(removed.removed.map((entry) => entry.path)).toEqual([item.path])
    expect(await readMobileS3PendingConflicts(fs, root, identity)).toEqual([])

    await appendMobileS3ResolvedConflictEvent(fs, root, {
      eventId: 'e1',
      path: 'Demo/Journals/2026-12-31.md',
      resolvedAt: 1
    })
    await appendMobileS3ResolvedConflictEvent(fs, root, {
      eventId: 'e2',
      path: 'Demo/Journals/2026-12-30.md',
      resolvedAt: 2
    })
    expect(
      (await readMobileS3ResolvedConflictEvents(fs, root)).map((event) => event.eventId)
    ).toEqual(['e2', 'e1'])

    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        kind: 'auto',
        trigger: 'poll',
        startedAt: 1,
        outcome: 'transferred',
        uploaded: 1
      })
    )
    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        kind: 'auto',
        trigger: 'poll',
        startedAt: 2,
        outcome: 'no-change'
      })
    )

    const records = await readMobileSyncHistory(fs, root)
    expect(records.map((entry) => entry.startedAt)).toEqual([2, 1])
  })

  it('替换失败时回滚旧副本，绝不把正式文件留成缺失或半成品', async () => {
    const files = new Map<string, string>([[pendingFile, JSON.stringify({ v: 1 })]])
    const base = memoryFs(files)
    let failNext = true
    const fs = {
      ...base,
      rename: async (from: string, to: string) => {
        // 第二次 rename（把新文件移到位）失败：模拟写入中途出错
        if (failNext && from.endsWith('.tmp')) {
          failNext = false
          throw Object.assign(new Error('boom'), { code: 'EIO' })
        }
        return base.rename(from, to)
      }
    } as unknown as IFileSystem

    await expect(writeJsonAtomic(fs, pendingFile, { v: 2 })).rejects.toThrow()
    const state = await readJsonState<{ v: number }>(base, pendingFile)
    expect(state.state).toBe('ok')
    expect(state.value?.v).toBe(1)
    expect([...files.keys()].filter((key) => key.includes('.tmp'))).toEqual([])
    expect(getMobileS3WriteFailures()[0]).toMatchObject({ store: 'pending', code: 'EIO' })
  })

  it('替换中途进程被杀（只剩备份）：读取时恢复旧副本，不当成空清单', async () => {
    const files = new Map<string, string>([
      [`${pendingFile}.1700000000000-abc.tmp.previous`, JSON.stringify({ v: 1 })]
    ])
    const fs = memoryFs(files)

    const state = await readJsonState<{ v: number }>(fs, pendingFile)
    expect(state.state).toBe('ok')
    expect(state.value?.v).toBe(1)
    expect(files.has(pendingFile)).toBe(true)
    expect([...files.keys()].filter((key) => key.endsWith('.previous'))).toEqual([])
  })

  it('只隔离点名的那一份：历史损坏不影响仍有效的待处理保护', async () => {
    const files = new Map<string, string>()
    const fs = memoryFs(files)
    await saveMobileS3PendingConflicts(fs, root, {
      ...identity,
      incoming: [{ path: 'Demo/Journals/2026-12-31.md', reason: '冲突', category: 'conflict' }]
    })
    files.set(historyFile, '{ 不是合法 JSON')

    await expect(readMobileSyncHistory(fs, root)).rejects.toThrow(/同步历史已损坏/)

    const moved = await quarantineMobileS3LocalStore(fs, root, ['history'])
    expect(moved).toHaveLength(1)
    expect(files.has(historyFile)).toBe(false)
    expect(
      (await readMobileS3PendingConflicts(fs, root, identity)).map((item) => item.path)
    ).toEqual(['Demo/Journals/2026-12-31.md'])
    expect(await readMobileSyncHistory(fs, root)).toEqual([])
  })
})
