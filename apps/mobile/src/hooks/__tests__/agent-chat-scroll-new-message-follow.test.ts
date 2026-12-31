import { describe, expect, it } from 'vitest'
import { resolveNewMessageFollowAction } from '../agent-chat-scroll.decisions'

const base = {
  isNewMessageAdded: true,
  followMode: 'following' as const,
  userLockedAway: false,
  isUserDragging: false
}

describe('新消息抵达时的跟随决策', () => {
  it('没有新消息：什么都不做', () => {
    expect(resolveNewMessageFollowAction({ ...base, isNewMessageAdded: false })).toBe('none')
  })

  it('用户停在最新消息处：必须跟到新消息，不能只更新数据', () => {
    expect(resolveNewMessageFollowAction(base)).toBe('follow')
  })

  it('用户上翻历史或已暂停跟随：保持位置，只给提示', () => {
    expect(resolveNewMessageFollowAction({ ...base, userLockedAway: true })).toBe('hint')
    expect(resolveNewMessageFollowAction({ ...base, followMode: 'idle' })).toBe('hint')
  })

  it('用户正在拖动：不抢位置', () => {
    expect(resolveNewMessageFollowAction({ ...base, isUserDragging: true })).toBe('none')
    expect(
      resolveNewMessageFollowAction({ ...base, isUserDragging: true, userLockedAway: true })
    ).toBe('none')
  })
})
