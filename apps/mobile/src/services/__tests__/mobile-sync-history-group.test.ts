import { describe, expect, it } from 'vitest'
import type { MobileSyncHistoryRecord } from '../mobile-sync-history'
import { groupMobileSyncHistory } from '../mobile-sync-history-group'
import {
  collectHistorySessionIds,
  historyRecordHasDetails,
  historyResultText,
  historyTriggerLabel,
  isHistoryRecordStillPending,
  readableSyncObjectName
} from '../mobile-sync-history-view'

const t = (key: string, fallback: string, options?: Record<string, unknown>): string =>
  options
    ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(options[name] ?? ''))
    : fallback

const record = (extra: Partial<MobileSyncHistoryRecord>): MobileSyncHistoryRecord => ({
  id: extra.id ?? `r-${Math.random().toString(36).slice(2, 8)}`,
  kind: 'auto',
  trigger: 'poll',
  scope: 'scope-1',
  startedAt: 1_000,
  outcome: 'no-change',
  uploaded: 0,
  downloaded: 0,
  merged: 0,
  skipped: 0,
  pending: 0,
  failed: 0,
  ...extra
})

describe('历史分组边界', () => {
  it('相邻、同范围的无变化检查合并成一组，摘要可显示时间范围与次数', () => {
    const groups = groupMobileSyncHistory([
      record({ id: 'a', startedAt: 3_000 }),
      record({ id: 'b', startedAt: 2_000 }),
      record({ id: 'c', startedAt: 1_000 })
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('no-change')
    expect(groups[0]!.records.map((item) => item.id)).toEqual(['a', 'b', 'c'])
  })

  it('中间夹了有传输的一轮：前后无变化不能跨过去合并', () => {
    const groups = groupMobileSyncHistory([
      record({ id: 'a', startedAt: 4_000 }),
      record({ id: 'x', startedAt: 3_000, outcome: 'transferred', merged: 1 }),
      record({ id: 'b', startedAt: 2_000 })
    ])
    expect(groups.map((group) => group.records.map((item) => item.id))).toEqual([
      ['a'],
      ['x'],
      ['b']
    ])
  })

  it('启动异常（有说明或错误码）不进无变化组', () => {
    const groups = groupMobileSyncHistory([
      record({ id: 'a', startedAt: 3_000 }),
      record({ id: 'bad', startedAt: 2_000, trigger: 'startup', detail: '自动同步已暂停' }),
      record({ id: 'b', startedAt: 1_000 })
    ])
    expect(groups.map((group) => group.kind)).toEqual(['no-change', 'single', 'no-change'])
  })

  it('不同目标或工作区（scope 不同）不合并', () => {
    const groups = groupMobileSyncHistory([
      record({ id: 'a', scope: 'scope-1' }),
      record({ id: 'b', scope: 'scope-2' })
    ])
    expect(groups).toHaveLength(2)
  })

  it('老记录没有 scope：无法确认目标与工作区，不参与聚合', () => {
    const groups = groupMobileSyncHistory([
      record({ id: 'a', scope: undefined }),
      record({ id: 'b', scope: undefined })
    ])
    expect(groups.map((group) => group.kind)).toEqual(['single', 'single'])
  })

  it('连续相同挂起项按对象、原因与结果归组；对象不同就分组', () => {
    const pending = (id: string, path: string, at: number) =>
      record({
        id,
        startedAt: at,
        outcome: 'pending',
        pending: 1,
        pendingPaths: [path],
        detail: '两端改写了同一段内容'
      })
    const same = groupMobileSyncHistory([
      pending('a', 'Demo/Journals/2026/12/2026-12-31.md', 3_000),
      pending('b', 'Demo/Journals/2026/12/2026-12-31.md', 2_000)
    ])
    expect(same).toHaveLength(1)
    expect(same[0]!.kind).toBe('pending')

    const different = groupMobileSyncHistory([
      pending('a', 'Demo/Journals/2026/12/2026-12-31.md', 3_000),
      pending('b', 'Demo/Journals/2026/12/2026-12-30.md', 2_000)
    ])
    expect(different).toHaveLength(2)
  })

  it('组首插入新记录时组键不变：展开状态与阅读位置不被刷新打断', () => {
    const before = groupMobileSyncHistory([
      record({ id: 'b', startedAt: 2_000 }),
      record({ id: 'c', startedAt: 1_000 })
    ])
    const after = groupMobileSyncHistory([
      record({ id: 'a', startedAt: 3_000 }),
      record({ id: 'b', startedAt: 2_000 }),
      record({ id: 'c', startedAt: 1_000 })
    ])
    expect(after[0]!.key).toBe(before[0]!.key)
  })
})

describe('历史摘要与明细', () => {
  it('摘要只显示非零项，零项统计与路径不出现', () => {
    const text = historyResultText(
      record({ outcome: 'transferred', merged: 1, uploaded: 0, downloaded: 0 }),
      t
    )
    expect(text).toBe('合并 1 篇')
  })

  it('已处理的记录不再写成待处理', () => {
    const item = record({
      outcome: 'pending',
      pending: 1,
      pendingPaths: ['Demo/Journals/2026/12/2026-12-31.md']
    })
    expect(historyResultText(item, t, { stillPending: true })).toBe('待处理 1 项')
    expect(historyResultText(item, t, { stillPending: false })).toBe('已处理')
    expect(isHistoryRecordStillPending(item, new Set())).toBe(false)
    expect(
      isHistoryRecordStillPending(item, new Set(['Demo/Journals/2026/12/2026-12-31.md']))
    ).toBe(true)
  })

  it('触发原因一律中文，不露出英文 conflict', () => {
    expect(historyTriggerLabel(record({ trigger: 'conflict', kind: 'conflict' }), t)).toBe(
      '冲突处理'
    )
    expect(historyTriggerLabel(record({ trigger: 'edit' }), t)).toBe('文件保存后同步')
    expect(historyTriggerLabel(record({ trigger: 'unknown-trigger' }), t)).toBe('同步')
  })

  it('没有明细的行不放假箭头', () => {
    expect(historyRecordHasDetails(record({}))).toBe(false)
    expect(
      historyRecordHasDetails(record({ outcome: 'transferred', merged: 1, mergedPaths: ['a.md'] }))
    ).toBe(true)
  })

  it('对象名优先显示日记日期与伙伴会话，技术路径留给次级', () => {
    expect(readableSyncObjectName('Demo/Journals/2026/12/2026-12-31.md')).toBe('2026-12-31 日记')
    expect(readableSyncObjectName('Demo/Memory/2026-12.jsonl')).toBe('记忆 2026-12')
  })

  it('伙伴会话优先显示会话名，解析不出名字时退回友好文案而不是技术 ID', () => {
    expect(readableSyncObjectName('Demo/Sessions/abc123.json', '周末计划')).toBe(
      '伙伴会话 周末计划'
    )
    expect(readableSyncObjectName('Demo/Sessions/abc123.json')).toBe('伙伴会话（未命名）')
    expect(readableSyncObjectName('Demo/Sessions/abc123.part-2.json', '  ')).toBe(
      '伙伴会话（未命名）'
    )
  })

  it('历史明细里的会话 ID 去重后交给界面解析会话名', () => {
    expect(
      collectHistorySessionIds([
        record({
          outcome: 'transferred',
          uploadedPaths: ['Demo/Sessions/abc123.json', 'Demo/Sessions/abc123.part-1.json'],
          downloadedPaths: ['Demo/Sessions/def456.json', 'Demo/Journals/2026/12/2026-12-31.md']
        })
      ])
    ).toEqual(['abc123', 'def456'])
  })
})
