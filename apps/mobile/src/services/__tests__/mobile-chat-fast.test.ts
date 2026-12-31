import { describe, expect, it, vi } from 'vitest'
import type { S3State } from '@baishou/shared'
import {
  CHAT_FAST_CHECK_MS,
  CHAT_FAST_DELAY_MS,
  MobileChatFastController,
  sessionIdFromSyncPath,
  type ChatFastPrefs,
  type ChatFastRunReason,
  type ChatFastRunResult
} from '../mobile-chat-fast'
import { applyS3TransferResult } from '../mobile-s3-state.util'
import {
  notifyMobileSessionImported,
  subscribeMobileSessionChanged
} from '../mobile-session-events'

const SESSION_PATH = 'Demo/Sessions/s1.json'
const OTHER_SESSION_PATH = 'Demo/Sessions/s2.json'
const DIARY_PATH = 'Demo/Journals/2026/12/2026-12-31.md'
const PROBE_PATHS = [SESSION_PATH, OTHER_SESSION_PATH, DIARY_PATH]

function createFakeTimers(start = 1_000_000) {
  let now = start
  let seq = 0
  const timeouts = new Map<number, { at: number; fn: () => void }>()
  const intervals = new Map<number, { every: number; next: number; fn: () => void }>()
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++seq
      timeouts.set(id, { at: now + ms, fn })
      return id
    },
    clearTimeout: (handle: unknown) => {
      timeouts.delete(handle as number)
    },
    setInterval: (fn: () => void, ms: number) => {
      const id = ++seq
      const every = Math.max(1, ms)
      intervals.set(id, { every, next: now + every, fn })
      return id
    },
    clearInterval: (handle: unknown) => {
      intervals.delete(handle as number)
    },
    live: () => ({ timeouts: timeouts.size, intervals: intervals.size }),
    async advance(ms: number): Promise<void> {
      const target = now + ms
      for (let guard = 0; guard < 1000; guard += 1) {
        let best: { at: number; run: () => void } | null = null
        for (const [id, timer] of [...timeouts.entries()]) {
          if (timer.at > target) continue
          if (!best || timer.at < best.at) {
            best = {
              at: timer.at,
              run: () => {
                timeouts.delete(id)
                timer.fn()
              }
            }
          }
        }
        for (const timer of [...intervals.values()]) {
          if (timer.next > target) continue
          if (!best || timer.next < best.at) {
            best = {
              at: timer.next,
              run: () => {
                timer.next += timer.every
                timer.fn()
              }
            }
          }
        }
        if (!best) break
        now = Math.max(now, best.at)
        best.run()
        await flush()
      }
      now = target
      await flush()
    }
  }
}

const prefs = (patch: Partial<ChatFastPrefs> = {}): ChatFastPrefs => ({
  enabled: true,
  edit: true,
  chatFast: true,
  delaySeconds: 30,
  ...patch
})

function createHarness(options?: {
  prefs?: () => ChatFastPrefs
  checkRemote?: () => Promise<{ changed: boolean }>
  results?: ChatFastRunResult[]
}) {
  const timers = createFakeTimers()
  const runs: Array<{ reason: ChatFastRunReason; deferredPaths: string[] }> = []
  const checks: number[] = []
  const results = [...(options?.results ?? [])]
  let gate: Promise<ChatFastRunResult> | null = null
  let releaseGate: ((value: ChatFastRunResult) => void) | null = null
  const controller = new MobileChatFastController({
    timers,
    prefs: options?.prefs ?? (() => prefs()),
    checkRemote:
      options?.checkRemote ??
      (async () => {
        checks.push(timers.now())
        return { changed: false }
      }),
    run: async ({ reason, shouldDeferPath }) => {
      runs.push({
        reason,
        deferredPaths: PROBE_PATHS.filter((path) => shouldDeferPath(path))
      })
      if (gate) {
        const pending = gate
        gate = null
        return pending
      }
      return results.shift() ?? { outcome: 'ok' }
    }
  })
  return {
    timers,
    controller,
    runs,
    checks,
    holdNextRun: () => {
      gate = new Promise<ChatFastRunResult>((resolve) => {
        releaseGate = resolve
      })
    },
    releaseRun: (value: ChatFastRunResult) => {
      releaseGate?.(value)
      releaseGate = null
    }
  }
}

describe('第一组：聊天消息上传时机', () => {
  it('发言落盘后约 700ms 发起，回复尚未结束也先发', async () => {
    const { controller, timers, runs } = createHarness()
    controller.markChatSave('s1')
    expect(runs).toHaveLength(0)
    await timers.advance(CHAT_FAST_DELAY_MS - 1)
    expect(runs).toHaveLength(0)
    await timers.advance(2)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.reason).toBe('chat-save')
    // 已到期的会话本轮不再被推迟
    expect(runs[0]!.deferredPaths).not.toContain(SESSION_PATH)
  })

  it('持续写入不会把这一轮无限往后推', async () => {
    const { controller, timers, runs } = createHarness()
    controller.markChatSave('s1')
    for (let i = 0; i < 5; i += 1) {
      await timers.advance(100)
      controller.markChatSave('s1')
    }
    expect(runs).toHaveLength(0)
    // 第一次保存后 700ms 必须已经发起，而不是被后续写入一路顺延
    await timers.advance(CHAT_FAST_DELAY_MS - 500 + 1)
    expect(runs).toHaveLength(1)
  })

  it('运行中再保存：这一轮结束后合并补跑一次，不漏发', async () => {
    const { controller, timers, runs, holdNextRun, releaseRun } = createHarness()
    holdNextRun()
    controller.markChatSave('s1')
    await timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(runs).toHaveLength(1)
    // 运行期间助手最终回复落盘
    controller.markChatSave('s1')
    releaseRun({ outcome: 'ok' })
    await timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(runs).toHaveLength(2)
    // 第二次保存没有被第一次成功冲掉
    expect(controller.hasPendingUploads()).toBe(false)
  })

  it('成功一轮之后不会自己再发起上传', async () => {
    const { controller, timers, runs } = createHarness()
    controller.markChatSave('s1')
    await timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(runs).toHaveLength(1)
    await timers.advance(30_000)
    expect(runs).toHaveLength(1)
  })

  it('同步导入的会话只通知界面刷新，不产生新的上传任务', () => {
    const seen: Array<{ sessionId: string; imported?: boolean }> = []
    const off = subscribeMobileSessionChanged((payload) => seen.push(payload))
    notifyMobileSessionImported('s1')
    off()
    expect(seen).toEqual([{ sessionId: 's1', imported: true }])
  })

  it('会话路径判定：主文件与冷分片算会话，普通对象不算', () => {
    expect(sessionIdFromSyncPath(SESSION_PATH)).toBe('s1')
    expect(sessionIdFromSyncPath('Demo/Sessions/s1.part-0002.json')).toBe('s1')
    expect(sessionIdFromSyncPath(DIARY_PATH)).toBeNull()
    expect(sessionIdFromSyncPath('Demo/Sessions/.hidden.json')).toBeNull()
  })
})

describe('第二组：定时器与轻查', () => {
  it('打开会话立即轻查一次，之后约每 3 秒一次；离开聊天页停止轮询', async () => {
    const { controller, timers, checks } = createHarness()
    controller.setChatFocus('s1')
    await timers.advance(1)
    expect(checks).toHaveLength(1)
    await timers.advance(CHAT_FAST_CHECK_MS * 2)
    expect(checks).toHaveLength(3)
    controller.setChatFocus(null)
    const before = checks.length
    await timers.advance(CHAT_FAST_CHECK_MS * 3)
    expect(checks).toHaveLength(before)
  })

  it('前后台与进出聊天页反复切换不会留下重复定时器', async () => {
    const { controller, timers } = createHarness()
    controller.setChatFocus('s1')
    await timers.advance(10)
    for (let i = 0; i < 5; i += 1) {
      controller.setForeground(false)
      controller.setChatFocus(null)
      await timers.advance(10)
      controller.setForeground(true)
      controller.setChatFocus('s1')
      await timers.advance(10)
    }
    expect(timers.live().intervals).toBe(1)
    expect(controller.isPolling()).toBe(true)
  })

  it('304 不扫描工作区：不发起同步', async () => {
    const { controller, timers, runs } = createHarness()
    controller.setChatFocus('s1')
    await timers.advance(CHAT_FAST_CHECK_MS * 3)
    expect(runs).toHaveLength(0)
  })

  it('远端有变化但同步忙：保留待补查标记，下一轮即使 304 也会补拉', async () => {
    let changed = true
    const { controller, timers, runs } = createHarness({
      checkRemote: async () => ({ changed }),
      results: [{ outcome: 'busy' }, { outcome: 'ok' }]
    })
    controller.setChatFocus('s1')
    await timers.advance(1)
    expect(runs).toHaveLength(1)
    expect(controller.hasRemotePending()).toBe(true)
    changed = false
    await timers.advance(CHAT_FAST_CHECK_MS + 1)
    expect(runs).toHaveLength(2)
    expect(controller.hasRemotePending()).toBe(false)
  })

  it('鉴权失败后暂停轻查，不再每 3 秒重复报错', async () => {
    let calls = 0
    const { controller, timers } = createHarness({
      checkRemote: async () => {
        calls += 1
        throw new Error('远端版本检查失败：HTTP 403')
      }
    })
    controller.setChatFocus('s1')
    await timers.advance(1)
    expect(calls).toBe(1)
    await timers.advance(CHAT_FAST_CHECK_MS * 5)
    expect(calls).toBe(1)
    expect(controller.isPolling()).toBe(false)
  })

  it('网络失败按退避重试，不会每 3 秒都发请求', async () => {
    let calls = 0
    const { controller, timers } = createHarness({
      checkRemote: async () => {
        calls += 1
        throw new Error('network down')
      }
    })
    controller.setChatFocus('s1')
    await timers.advance(1)
    expect(calls).toBe(1)
    // 退避窗口内的这轮轮询被跳过
    await timers.advance(CHAT_FAST_CHECK_MS)
    expect(calls).toBe(1)
    await timers.advance(CHAT_FAST_CHECK_MS)
    expect(calls).toBe(2)
    // 第二次失败后退避更长，不会立刻再试
    await timers.advance(CHAT_FAST_CHECK_MS * 4)
    expect(calls).toBe(2)
  })

  it('关闭快同步：停止轮询并把等待中的会话交回普通调度', async () => {
    const onFallback = vi.fn()
    const timers = createFakeTimers()
    let chatFast = true
    const controller = new MobileChatFastController({
      timers,
      prefs: () => prefs({ chatFast }),
      checkRemote: async () => ({ changed: false }),
      run: async () => ({ outcome: 'ok' }),
      onFallbackToOrdinary: onFallback
    })
    controller.setChatFocus('s1')
    controller.markChatSave('s1')
    await timers.advance(10)
    expect(controller.isPolling()).toBe(true)
    chatFast = false
    controller.refresh()
    expect(controller.isPolling()).toBe(false)
    expect(controller.hasPendingUploads()).toBe(false)
    expect(onFallback).toHaveBeenCalledTimes(1)
  })

  it('销毁后不再留下定时器', async () => {
    const { controller, timers } = createHarness()
    controller.setChatFocus('s1')
    controller.markChatSave('s1')
    await timers.advance(10)
    controller.dispose()
    expect(timers.live().intervals).toBe(0)
    expect(timers.live().timeouts).toBe(0)
  })
})

describe('第三组：与普通日记同步的隔离', () => {
  it('日记等待 30 秒期间发生聊天：聊天先走，日记被推迟且计时不丢', async () => {
    const { controller, timers, runs } = createHarness()
    controller.markOrdinarySave()
    await timers.advance(1000)
    controller.markChatSave('s1')
    await timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(runs).toHaveLength(1)
    expect(runs[0]!.deferredPaths).toContain(DIARY_PATH)
    expect(runs[0]!.deferredPaths).not.toContain(SESSION_PATH)
    // 聊天成功不影响普通编辑的等待截止时间
    expect(controller.shouldDeferPath(DIARY_PATH)).toBe(true)
    await timers.advance(20_000)
    expect(controller.shouldDeferPath(DIARY_PATH)).toBe(true)
    await timers.advance(10_000)
    expect(controller.shouldDeferPath(DIARY_PATH)).toBe(false)
  })

  it('等待中的聊天会话不会被同一次聊天轮次提前上传', async () => {
    const { controller, timers, runs } = createHarness()
    controller.markChatSave('s1')
    await timers.advance(100)
    controller.markChatSave('s2')
    await timers.advance(CHAT_FAST_DELAY_MS - 100)
    expect(runs).toHaveLength(1)
    // s2 还没到 700ms，本轮必须被推迟
    expect(runs[0]!.deferredPaths).toContain(OTHER_SESSION_PATH)
  })

  it('普通或手动整轮成功后清掉等待项，聊天队列不残留', async () => {
    const { controller, timers } = createHarness()
    controller.markOrdinarySave()
    controller.markChatSave('s1')
    await timers.advance(10)
    controller.onFullSyncOk(timers.now())
    expect(controller.hasPendingUploads()).toBe(false)
    expect(controller.shouldDeferPath(DIARY_PATH)).toBe(false)
  })

  it('整轮运行期间新产生的保存仍然保留', async () => {
    const { controller, timers } = createHarness()
    const startedAt = timers.now()
    // 整轮开始之后才落盘的会话与普通编辑不能被这一轮成功清掉
    await timers.advance(10)
    controller.markChatSave('s1')
    controller.markOrdinarySave()
    controller.onFullSyncOk(startedAt)
    expect(controller.hasPendingUploads()).toBe(true)
    expect(controller.shouldDeferPath(DIARY_PATH)).toBe(true)
  })

  it('无变化的检查不会回退最近成功传输时间', () => {
    const state = {
      scope: 'scope-1',
      aligned: true,
      preferences: {},
      pending: false,
      phase: 'idle',
      lastTransfer: { uploaded: 2, downloaded: 0, merged: 0, startedAt: 1_000, at: 2_000 }
    } as unknown as S3State
    const afterNoChange = applyS3TransferResult(state, {
      scope: 'scope-1',
      startedAt: 3_000,
      at: 4_000,
      uploaded: 0,
      downloaded: 0,
      merged: 0
    })
    expect(afterNoChange.lastTransfer?.at).toBe(2_000)
    expect(afterNoChange.lastCheck).toBe(4_000)
  })
})
