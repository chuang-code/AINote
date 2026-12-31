import { describe, expect, it } from 'vitest'
import type { S3Report } from '@baishou/shared'
import {
  appendMobileSyncHistory,
  buildMobileSyncHistoryRecord,
  extractSyncErrorCode,
  readMobileSyncHistory,
  resolveAutoSyncHistoryOutcome,
  sanitizeSyncHistoryDetail
} from '../mobile-sync-history'
import { memoryFs } from './memory-fs.helper'

const root = '/vault'

const report = (overrides: Partial<S3Report>): S3Report =>
  ({ outcome: 'ok', ...overrides }) as S3Report

describe('同步历史：能区分每一轮到底发生了什么', () => {
  it('自动一轮按失败、待处理、传输、无变化归类', () => {
    expect(resolveAutoSyncHistoryOutcome(report({ outcome: 'network' }), 3)).toBe('failed')
    expect(
      resolveAutoSyncHistoryOutcome(
        report({ pending: [{ path: 'Personal/Journals/2026-12-31.md', reason: '冲突' }] }),
        0
      )
    ).toBe('pending')
    expect(
      resolveAutoSyncHistoryOutcome(
        report({ pending: [{ path: 'Personal/Journals/2026-12-31.md', reason: '冲突' }] }),
        2
      )
    ).toBe('partial')
    expect(resolveAutoSyncHistoryOutcome(report({}), 2)).toBe('transferred')
    expect(resolveAutoSyncHistoryOutcome(report({}), 0)).toBe('no-change')
  })

  it('等待、跳过、失败、传输、已处理各记一条，重启后仍能读回且顺序不变', async () => {
    const files = new Map<string, string>()
    const fs = memoryFs(files)
    const base = { startedAt: 1_700_000_000_000 }

    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        ...base,
        kind: 'auto',
        trigger: 'edit',
        outcome: 'waiting',
        detail: '后台任务尚未启动，稍后上传'
      })
    )
    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        ...base,
        startedAt: base.startedAt + 1_000,
        kind: 'manual',
        trigger: 'manual',
        outcome: 'skipped-conflict',
        pending: 1,
        pendingPaths: ['Personal/Journals/2026/12/2026-12-31.md']
      })
    )
    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        ...base,
        startedAt: base.startedAt + 2_000,
        kind: 'auto',
        trigger: 'poll',
        outcome: 'failed',
        failed: 1,
        detail: 'S3 403 Forbidden'
      })
    )
    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        ...base,
        startedAt: base.startedAt + 3_000,
        kind: 'auto',
        trigger: 'startup',
        outcome: 'transferred',
        uploaded: 1,
        uploadedPaths: ['Personal/Journals/2026/12/2026-12-30.md']
      })
    )
    await appendMobileSyncHistory(
      fs,
      root,
      buildMobileSyncHistoryRecord({
        ...base,
        startedAt: base.startedAt + 4_000,
        kind: 'conflict',
        trigger: 'conflict',
        outcome: 'handled',
        pendingPaths: ['Personal/Journals/2026/12/2026-12-31.md'],
        detail: '冲突已裁决并解除'
      })
    )

    // 重启：换一个新的文件系统视图读同一份落盘内容
    const afterRestart = await readMobileSyncHistory(memoryFs(files), root)
    expect(afterRestart.map((item) => item.outcome)).toEqual([
      'handled',
      'transferred',
      'failed',
      'skipped-conflict',
      'waiting'
    ])
    const failed = afterRestart.find((item) => item.outcome === 'failed')
    expect(failed?.errorCode).toBe('S3 403')
    expect(afterRestart.find((item) => item.outcome === 'handled')?.kind).toBe('conflict')
    expect(afterRestart.find((item) => item.outcome === 'transferred')?.uploadedPaths).toEqual([
      'Personal/Journals/2026/12/2026-12-30.md'
    ])
  })

  it('说明与失败原因脱敏：不留绝对路径、哈希、密钥与正文', () => {
    expect(
      sanitizeSyncHistoryDetail(
        '上传失败 C:\\Users\\me\\vault\\Personal\\Journals\\2026-12-31.md hash=0123456789abcdef0123456789abcdef AKIAIOSFODNN7EXAMPLE'
      )
    ).toBe('上传失败 <path> hash=<hash> <redacted>')
    expect(extractSyncErrorCode('请求被拒绝：S3 返回 403 Forbidden')).toBe('S3 403')
    expect(extractSyncErrorCode('网络不可用')).toBeUndefined()
  })

  it('记录条数有上限，旧的被淘汰', async () => {
    const files = new Map<string, string>()
    const fs = memoryFs(files)
    for (let index = 0; index < 130; index += 1) {
      await appendMobileSyncHistory(
        fs,
        root,
        buildMobileSyncHistoryRecord({
          kind: 'auto',
          trigger: 'poll',
          startedAt: 1_700_000_000_000 + index,
          outcome: 'no-change'
        })
      )
    }
    const records = await readMobileSyncHistory(fs, root)
    expect(records).toHaveLength(120)
    expect(records[0]?.startedAt).toBe(1_700_000_000_000 + 129)
  })
})
