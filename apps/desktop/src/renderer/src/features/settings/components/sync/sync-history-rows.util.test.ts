import { describe, expect, it } from 'vitest'
import type { SyncSessionLog } from '@baishou/shared'
import { buildHistoryRows, describeLog, redactLogText } from './sync-history-rows.util'

const PENDING_PATH = 'Journals/2026/12/2026-12-25.md'

function makeLog(overrides: Partial<SyncSessionLog> & { sessionId: string }): SyncSessionLog {
  return {
    deviceId: 'device-test',
    direction: 'auto-sync',
    startedAt: overrides.completedAt ?? '2026-12-25T01:00:00.000Z',
    completedAt: '2026-12-25T01:00:00.000Z',
    success: true,
    operations: [],
    summary: {
      uploaded: 0,
      downloaded: 0,
      deletedRemote: 0,
      deletedLocal: 0,
      conflicts: 0,
      skipped: 0
    },
    ...overrides
  }
}

function pendingLog(sessionId: string, completedAt: string, reason = '两端都改过'): SyncSessionLog {
  return makeLog({
    sessionId,
    completedAt,
    pending: 1,
    pendingItems: [{ path: PENDING_PATH, reason, category: 'journal', date: '2026-12-25' }]
  })
}

describe('buildHistoryRows', () => {
  it('连续相同的待处理检查聚合成一行，且仍可展开', () => {
    const logs: SyncSessionLog[] = [
      pendingLog('p2-new', '2026-12-25T01:51:37.000Z'),
      pendingLog('p2-old', '2026-12-25T01:51:28.000Z'),
      makeLog({
        sessionId: 'transfer',
        completedAt: '2026-12-25T01:51:26.000Z',
        pending: 1,
        pendingItems: [{ path: PENDING_PATH, reason: '两端都改过' }],
        operations: [
          {
            id: 'op-1',
            type: 'download',
            filePath: 'Journals/2026/12/2026-12-24.md',
            hashBefore: null,
            hashAfter: 'hash',
            size: 12,
            timestamp: '2026-12-25T01:51:26.000Z'
          }
        ],
        summary: {
          uploaded: 0,
          downloaded: 1,
          deletedRemote: 0,
          deletedLocal: 0,
          conflicts: 0,
          skipped: 0
        }
      }),
      ...Array.from({ length: 9 }, (_, index) =>
        pendingLog(`p9-${index}`, `2026-12-25T01:5${index}:0${index}.000Z`)
      ),
      makeLog({
        sessionId: 'failed',
        completedAt: '2026-12-25T01:40:00.000Z',
        success: false,
        outcome: 'network',
        error: 'connect ETIMEDOUT'
      })
    ]

    const rows = buildHistoryRows(logs)
    expect(rows.map((row) => row.logs.length)).toEqual([2, 1, 9, 1])
    // 组的键取最早一条，组继续增长时展开项不会跳到别组。
    expect(rows[0]!.key).toBe('p2-old')
    expect(rows[2]!.key).toBe('p9-8')
    // 最新一条排在最前，组内最新时间不会被折叠成最早时间。
    expect(rows[2]!.logs[0]!.sessionId).toBe('p9-0')
    // 有传输的记录单独成行，不与相邻待处理记录合并。
    expect(rows[1]!.foldable).toBe(false)
    // 待处理组与失败记录都必须可展开，不能显示成不可展开的「无变化」摘要。
    expect(describeLog(rows[0]!.logs[0]!).plain).toBe(false)
    expect(describeLog(rows[2]!.logs[0]!).plain).toBe(false)
    expect(describeLog(rows[3]!.logs[0]!).plain).toBe(false)
    expect(describeLog(rows[3]!.logs[0]!).foldable).toBe(true)
  })

  it('原因变化时另起一组', () => {
    const rows = buildHistoryRows([
      pendingLog('new', '2026-12-25T02:00:00.000Z', '云端又更新'),
      pendingLog('old', '2026-12-25T01:59:00.000Z', '两端都改过')
    ])
    expect(rows).toHaveLength(2)
  })

  it('只有成功且真正无变化的记录可以显示不可展开摘要', () => {
    const plain = makeLog({ sessionId: 'plain', completedAt: '2026-12-25T03:00:00.000Z' })
    expect(describeLog(plain).plain).toBe(true)
    const withSkip = makeLog({
      sessionId: 'skip',
      completedAt: '2026-12-25T03:01:00.000Z',
      skippedPaths: ['Journals/2026/12/2026-12-24.md']
    })
    expect(describeLog(withSkip).plain).toBe(false)
  })
})

describe('redactLogText', () => {
  it('去掉签名链接查询串与凭据', () => {
    const redacted = redactLogText(
      '上传失败 https://s3.example.com/obj?X-Amz-Signature=abcdef accessKey=AKIAEXAMPLETOKEN'
    )
    expect(redacted).not.toContain('X-Amz-Signature')
    expect(redacted).not.toContain('AKIAEXAMPLETOKEN')
    expect(redacted).toContain('https://s3.example.com/obj')
  })
})
