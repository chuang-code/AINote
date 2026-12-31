import { describe, expect, it } from 'vitest'
import {
  isSessionJsonSyncPath,
  mergeSessionJsonPayloads,
  mergeSessionMessages
} from '../session-json-merge.util'

describe('isSessionJsonSyncPath', () => {
  it('识别热主文件', () => {
    expect(isSessionJsonSyncPath('Personal/Sessions/abc.json')).toBe(true)
    expect(isSessionJsonSyncPath('默认小窝\\Sessions\\abc.json')).toBe(true)
  })

  it('排除冷分片与其他文件', () => {
    expect(isSessionJsonSyncPath('Personal/Sessions/abc.part-0001.json')).toBe(false)
    expect(isSessionJsonSyncPath('Personal/Sessions/abc.json.tmp')).toBe(false)
    expect(isSessionJsonSyncPath('Personal/Notebooks/n.json')).toBe(false)
  })
})

describe('mergeSessionMessages', () => {
  it('按 id 求并集，双方消息都保留', () => {
    const local = [{ id: 'm1', role: 'user', content: 'A', orderIndex: 0, createdAt: 1000 }]
    const remote = [{ id: 'm2', role: 'user', content: 'B', orderIndex: 1, createdAt: 2000 }]
    const { messages, keptLocalOnly, addedRemoteOnly } = mergeSessionMessages(local, remote)
    expect(messages).toHaveLength(2)
    expect(keptLocalOnly).toBe(1)
    expect(addedRemoteOnly).toBe(1)
  })

  it('同一 id 取时间较新的一条', () => {
    const local = [{ id: 'm1', content: '旧', orderIndex: 0, createdAt: 1000 }]
    const remote = [{ id: 'm1', content: '新', orderIndex: 0, createdAt: 2000 }]
    const { messages } = mergeSessionMessages(local, remote)
    expect(messages).toHaveLength(1)
    expect((messages[0] as { content: string }).content).toBe('新')
  })

  it('同 id 时间相同时按内容定序，不再偏向本地', () => {
    const local = [{ id: 'm1', content: '本地', orderIndex: 0, createdAt: 1000 }]
    const remote = [{ id: 'm1', content: '远端', orderIndex: 0, createdAt: 1000 }]
    const { messages } = mergeSessionMessages(local, remote)
    const forward = JSON.stringify(messages)
    const backward = JSON.stringify(mergeSessionMessages(remote, local).messages)
    expect(forward).toBe(backward)
  })

  it('无 id 消息按内容去重', () => {
    const local = [{ role: 'assistant', content: '相同', orderIndex: 0 }]
    const remote = [{ role: 'assistant', content: '相同', orderIndex: 0 }]
    const { messages } = mergeSessionMessages(local, remote)
    expect(messages).toHaveLength(1)
  })

  it('结果按 orderIndex 排序', () => {
    const local = [{ id: 'a', orderIndex: 5 }]
    const remote = [{ id: 'b', orderIndex: 1 }]
    const { messages } = mergeSessionMessages(local, remote)
    expect((messages[0] as { id: string }).id).toBe('b')
    expect((messages[1] as { id: string }).id).toBe('a')
  })
})

describe('mergeSessionJsonPayloads', () => {
  it('结构非法时返回 null', () => {
    expect(mergeSessionJsonPayloads(null, { messages: [] })).toBeNull()
    expect(mergeSessionJsonPayloads({ messages: [] }, { messages: 'x' })).toBeNull()
  })

  it('合并两端消息并保留两侧独有顶层字段', () => {
    const local = {
      id: 's1',
      updatedAt: 2000,
      messages: [{ id: 'm1', content: 'A', orderIndex: 0, createdAt: 1000 }],
      localOnly: true
    }
    const remote = {
      id: 's1',
      updatedAt: 1500,
      messages: [{ id: 'm2', content: 'B', orderIndex: 1, createdAt: 2000 }],
      remoteOnly: true
    }
    const result = mergeSessionJsonPayloads(local, remote)
    expect(result).not.toBeNull()
    const merged = result!.merged
    expect(Array.isArray(merged.messages)).toBe(true)
    expect((merged.messages as unknown[]).length).toBe(2)
    expect(merged.localOnly).toBe(true)
    expect(merged.remoteOnly).toBe(true)
  })

  it('顶层同名字段冲突时取 updatedAt 更新的一侧', () => {
    const local = { id: 's1', updatedAt: 2000, title: '本地', messages: [] }
    const remote = { id: 's1', updatedAt: 1000, title: '远端', messages: [] }
    const merged = mergeSessionJsonPayloads(local, remote)!.merged
    expect(merged.title).toBe('本地')
  })

  it('冷分片按 part 求并集', () => {
    const local = {
      id: 's1',
      messages: [],
      coldShards: [{ part: 1, minOrderIndex: 0, maxOrderIndex: 9 }]
    }
    const remote = {
      id: 's1',
      messages: [],
      coldShards: [{ part: 2, minOrderIndex: 10, maxOrderIndex: 19 }]
    }
    const merged = mergeSessionJsonPayloads(local, remote)!.merged
    expect((merged.coldShards as { part: number }[]).map((s) => s.part)).toEqual([1, 2])
  })

  it('合并结果与「谁是本地」无关，两端得到完全相同的内容', () => {
    const local = {
      id: 's1',
      updatedAt: 2000,
      title: '本地标题',
      messages: [
        { id: 'm1', role: 'user', content: 'A', orderIndex: 0, createdAt: 1000 },
        { id: 'm3', role: 'user', content: 'C', orderIndex: 2, createdAt: 3000 }
      ],
      snapshots: [{ id: 's1', createdAt: 100, messageCount: 1 }]
    }
    const remote = {
      id: 's1',
      updatedAt: 2000,
      title: '远端标题',
      messages: [{ id: 'm2', role: 'user', content: 'B', orderIndex: 1, createdAt: 2000 }],
      snapshots: [{ id: 's1', createdAt: 100, messageCount: 2 }]
    }
    const forward = mergeSessionJsonPayloads(local, remote)!
    const backward = mergeSessionJsonPayloads(remote, local)!
    expect(JSON.stringify(forward.merged)).toBe(JSON.stringify(backward.merged))
    expect((forward.merged.messages as { id: string }[]).map((m) => m.id)).toEqual([
      'm1',
      'm2',
      'm3'
    ])
  })
})
describe('official cloud session turns', () => {
  const msg = (id: string, role: string, orderIndex: number, createdAt: number) => ({
    id,
    role,
    orderIndex,
    createdAt
  })
  const cloud = (a: unknown[], b: unknown[]) =>
    mergeSessionJsonPayloads({ messages: a }, { messages: b }, { groupChatTurns: true })!.merged
      .messages as ReturnType<typeof msg>[]
  it.each([0, 1, 1200000])(
    'keeps concurrent replies with their own question, delta %i',
    (delta) => {
      const prefix = [msg('q0', 'user', 10, 1), msg('a0', 'assistant', 11, 2)]
      const a = [...prefix, msg('q1', 'user', 12, 10), msg('a1', 'assistant', 13, 100)]
      const b = [
        ...prefix,
        msg('q2', 'user', 12, 10 + delta),
        msg('a2', 'assistant', 13, 20 + delta)
      ]
      const merged = cloud(a, b)
      expect(merged.map((m) => m.id)).toEqual(['q0', 'a0', 'q1', 'a1', 'q2', 'a2'])
      expect(merged.map((m) => m.orderIndex)).toEqual([10, 11, 12, 13, 14, 15])
      expect(cloud(b, a)).toEqual(merged)
      expect(cloud(merged, b)).toEqual(merged)
      expect(cloud(merged, a)).toEqual(merged)
      expect(mergeSessionJsonPayloads({ messages: a }, { messages: b })!.merged.messages).toEqual(
        mergeSessionMessages(a, b).messages
      )
    }
  )
  it('retains tools and a later reply after a question-only upload', () => {
    const a = [msg('q1', 'user', 1, 1)]
    const b = [msg('q2', 'user', 1, 2), msg('a2', 'assistant', 2, 3)]
    const result = cloud(cloud(a, b), [
      ...a,
      msg('tool', 'tool', 2, 4),
      msg('a1', 'assistant', 3, 5)
    ])
    expect(result.map((m) => m.id)).toEqual(['q1', 'tool', 'a1', 'q2', 'a2'])
  })
})
