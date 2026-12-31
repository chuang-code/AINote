import { describe, expect, it } from 'vitest'
import { detectSyncContentFork } from '../sync-fork-detect.util'

const enc = new TextEncoder()
const bytes = (value: unknown): Uint8Array => enc.encode(JSON.stringify(value))

describe('会话分叉检测', () => {
  it('两端各自存在对方没有的消息时判为分叉', () => {
    const local = bytes({ messages: [{ id: 'm1' }, { id: 'a1' }] })
    const remote = bytes({ messages: [{ id: 'm1' }, { id: 'b1' }] })
    const fork = detectSyncContentFork(local, remote)
    expect(fork?.localOnly).toEqual(['a1'])
    expect(fork?.remoteOnly).toEqual(['b1'])
  })
  it('一方是另一方的超集时不算分叉', () => {
    const local = bytes({ messages: [{ id: 'm1' }, { id: 'a1' }, { id: 'a2' }] })
    const remote = bytes({ messages: [{ id: 'm1' }] })
    expect(detectSyncContentFork(local, remote)).toBeNull()
    expect(detectSyncContentFork(remote, local)).toBeNull()
  })
  it('非会话 JSON 或解析失败时不判定', () => {
    expect(detectSyncContentFork(bytes({ a: 1 }), bytes({ b: 2 }))).toBeNull()
    expect(detectSyncContentFork(enc.encode('not json'), bytes({ messages: [] }))).toBeNull()
  })
  it('各端独立生成的摘要消息不参与判定', () => {
    const local = bytes({ messages: [{ id: 'm1' }, { id: 's1', isSummary: true }] })
    const remote = bytes({ messages: [{ id: 'm1' }, { id: 's2', isSummary: true }] })
    expect(detectSyncContentFork(local, remote)).toBeNull()
  })
})
