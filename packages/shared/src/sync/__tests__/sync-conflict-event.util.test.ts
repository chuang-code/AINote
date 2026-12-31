import { describe, expect, it } from 'vitest'
import {
  buildSyncConflictEventId,
  findPendingConflictByPath,
  mergePendingConflictItems,
  normalizeSyncObjectPath
} from '../sync-conflict-event.util'
import type { S3PendingItem } from '../self-hosted-s3-scheduler'

const target = 's3'
const scope = 'Demo'

function item(overrides: Partial<S3PendingItem> = {}): S3PendingItem {
  return {
    path: 'Demo/Journals/2026/12/2026-12-24.md',
    reason: '两端都改了这一篇',
    category: 'conflict',
    local: { hash: 'l1', size: 10, lastModified: 1000 },
    remote: { hash: 'r1', size: 12, lastModified: 2000 },
    ...overrides
  }
}

describe('冲突事件去重与稳定标识', () => {
  it('同一路径的重复轮询只保留一条，不改首次发现时间，也不重复写同一快照', () => {
    const first = mergePendingConflictItems({
      previous: [],
      incoming: [item()],
      now: 1000,
      target,
      scope
    })
    expect(first.changed).toBe(true)
    expect(first.items).toHaveLength(1)

    const second = mergePendingConflictItems({
      previous: first.items,
      incoming: [item()],
      now: 2000,
      target,
      scope
    })
    expect(second.changed).toBe(false)
    expect(second.items).toHaveLength(1)
    expect(second.items[0]!.eventId).toBe(first.items[0]!.eventId)
    expect(second.items[0]!.firstDetectedAt).toBe(1000)
    expect(second.items[0]!.lastVersionChangeAt).toBe(1000)
    expect(second.items[0]!.versions).toHaveLength(2)
  })

  it('路径分隔符不同也视为同一对象', () => {
    const first = mergePendingConflictItems({
      previous: [],
      incoming: [item()],
      now: 1000,
      target,
      scope
    })
    const second = mergePendingConflictItems({
      previous: first.items,
      incoming: [item({ path: 'Demo\\Journals\\2026\\12\\2026-12-24.md' })],
      now: 1500,
      target,
      scope
    })
    expect(second.items).toHaveLength(1)
    expect(second.changed).toBe(false)
    expect(findPendingConflictByPath(second.items, './Demo/Journals/2026/12/2026-12-24.md')).toBeDefined()
  })

  it('任一侧版本更新只追加不同版本并更新最近变更，事件标识与首次发现不变', () => {
    const first = mergePendingConflictItems({
      previous: [],
      incoming: [item()],
      now: 1000,
      target,
      scope
    })
    const second = mergePendingConflictItems({
      previous: first.items,
      incoming: [item({ remote: { hash: 'r2', size: 14, lastModified: 3000 } })],
      now: 5000,
      target,
      scope
    })
    expect(second.changed).toBe(true)
    expect(second.items).toHaveLength(1)
    expect(second.items[0]!.eventId).toBe(first.items[0]!.eventId)
    expect(second.items[0]!.firstDetectedAt).toBe(1000)
    expect(second.items[0]!.lastVersionChangeAt).toBe(5000)
    expect(second.items[0]!.versions?.map((v) => v.hash)).toEqual(['l1', 'r1', 'r2'])
  })

  it('解决后同一路径再次冲突必须开新事件', () => {
    const baseId = buildSyncConflictEventId({
      target,
      scope,
      path: 'Demo/Journals/2026/12/2026-12-24.md'
    })
    const first = mergePendingConflictItems({
      previous: [],
      incoming: [item()],
      now: 1000,
      target,
      scope
    })
    expect(first.items[0]!.eventId).toBe(baseId)

    const again = mergePendingConflictItems({
      previous: [],
      incoming: [item()],
      now: 9000,
      target,
      scope,
      avoidEventIds: [baseId, `${baseId}#2`]
    })
    expect(again.items[0]!.eventId).toBe(`${baseId}#3`)
    expect(again.items[0]!.firstDetectedAt).toBe(9000)
  })

  it('普通空检查不能清掉未解决项，老记录缺首次时间时保持未知', () => {
    const legacy: S3PendingItem = { path: 'Demo/new.md', reason: '老记录' }
    const merged = mergePendingConflictItems({
      previous: [legacy],
      incoming: [],
      now: 3000,
      target,
      scope
    })
    expect(merged.items).toHaveLength(1)
    expect(merged.items[0]!.firstDetectedAt).toBeUndefined()
    expect(merged.changed).toBe(false)
  })

  it('事件标识包含存储目标、工作区与规范化路径', () => {
    expect(normalizeSyncObjectPath('.\\Demo//a.md')).toBe('Demo/a.md')
    expect(buildSyncConflictEventId({ target, scope, path: './Demo/a.md' })).toBe(
      's3|Demo|Demo/a.md'
    )
  })
})
