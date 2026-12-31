import { describe, expect, it } from 'vitest'
import {
  assertConflictResolutionFresh,
  buildAutoS3RefreshOutcome,
  collectAutoS3WrittenPaths,
  shouldHoldSyncDecision
} from '../mobile-s3-sync.util'

describe('自动同步后的本机收尾', () => {
  it('只有合并、没有下载时也要刷新本机', () => {
    const { shouldRefresh, outcome } = buildAutoS3RefreshOutcome({
      uploaded: ['A/Journals/2026-12-25.md'],
      downloaded: [],
      merged: ['A/Sessions/s1.json']
    })
    expect(shouldRefresh).toBe(true)
    expect(outcome.mergedPaths).toEqual(['A/Sessions/s1.json'])
    // 传输计数仍按实际传输计，合并不算下载
    expect(outcome.downloaded).toBe(0)
    expect(outcome.uploaded).toBe(1)
  })

  it('既无下载也无合并时不刷新', () => {
    const { shouldRefresh } = buildAutoS3RefreshOutcome({
      uploaded: ['a.md'],
      downloaded: [],
      merged: []
    })
    expect(shouldRefresh).toBe(false)
  })

  it('下载与合并的同一路径只算一次', () => {
    expect(collectAutoS3WrittenPaths({ downloaded: ['a.md'], merged: ['a.md', 'b.md'] })).toEqual([
      'a.md',
      'b.md'
    ])
  })
})

describe('挂起冲突在手动同步里的保护', () => {
  it('挂起路径的非跳过决策一律转为跳过，其余对象照常', () => {
    const held = new Set(['A/Journals/2026-12-25.md'])
    expect(shouldHoldSyncDecision('A/Journals/2026-12-25.md', 'upload', held)).toBe(true)
    expect(shouldHoldSyncDecision('A/Journals/2026-12-25.md', 'conflict-resolved', held)).toBe(true)
    expect(shouldHoldSyncDecision('A/Journals/2026-12-25.md', 'skip', held)).toBe(false)
    expect(shouldHoldSyncDecision('A/Journals/2026-12-26.md', 'upload', held)).toBe(false)
  })
})

describe('裁决保存前的版本复核', () => {
  const current = { remoteTag: '"v2"', remoteHash: 'h2', localHash: 'l2' }

  it('版本都没变时放行', () => {
    expect(() =>
      assertConflictResolutionFresh(
        { remoteTag: '"v2"', remoteHash: 'h2', localHash: 'l2' },
        current
      )
    ).not.toThrow()
  })

  it('云端版本号或内容变了就拒绝', () => {
    expect(() => assertConflictResolutionFresh({ remoteTag: '"v1"' }, current)).toThrow(
      /云端版本已更新/
    )
    expect(() => assertConflictResolutionFresh({ remoteHash: 'h1' }, current)).toThrow(
      /云端版本已更新/
    )
  })

  it('本地文件被改过也拒绝', () => {
    expect(() => assertConflictResolutionFresh({ localHash: 'l1' }, current)).toThrow(
      /本地文件已变化/
    )
  })
})
