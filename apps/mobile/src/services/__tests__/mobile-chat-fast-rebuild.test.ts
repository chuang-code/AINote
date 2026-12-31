import { beforeEach, describe, expect, it } from 'vitest'
import {
  CHAT_FAST_CHECK_MS,
  CHAT_FAST_DELAY_MS,
  MobileChatFastController,
  type ChatFastPrefs,
  type ChatFastRunResult
} from '../mobile-chat-fast'
import {
  captureMobileChatFastCarry,
  notifyMobileChatSessionSaved,
  publishMobileChatFocus,
  resetMobileChatFastRuntimeForTests,
  setMobileChatFastController
} from '../mobile-chat-fast-runtime'
import { setMobileChatFastDiagnosticSink } from '../mobile-chat-fast-diagnostics'

const SCOPE_A = 'scope-a'
const SCOPE_B = 'scope-b'
const SESSION_ID = 's1'

function createFakeTimers(start = 2_000_000) {
  let now = start
  let seq = 0
  const timeouts = new Map<number, { at: number; fn: () => void }>()
  const intervals = new Map<number, { at: number; every: number; fn: () => void }>()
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
      intervals.set(id, { at: now + every, every, fn })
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
          if (timer.at > target) continue
          if (!best || timer.at < best.at) {
            best = {
              at: timer.at,
              run: () => {
                timer.at += timer.every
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

/** 模拟真实接线：运行时 + 控制器 + provider 的 dispose/解绑/绑定顺序。 */
function createWiring(options?: {
  checkRemote?: () => Promise<{ changed: boolean }>
  results?: ChatFastRunResult[]
}) {
  const timers = createFakeTimers()
  const checks: number[] = []
  const runs: string[] = []
  const ordinaryEdits: number[] = []
  const results = [...(options?.results ?? [])]
  let changed = false
  let gate: Promise<ChatFastRunResult> | null = null
  let releaseGate: ((value: ChatFastRunResult) => void) | null = null
  let controller: MobileChatFastController | undefined

  const makeController = (): MobileChatFastController =>
    new MobileChatFastController({
      timers,
      prefs: () => prefs(),
      checkRemote:
        options?.checkRemote ??
        (async () => {
          checks.push(timers.now())
          return { changed }
        }),
      run: async ({ reason }) => {
        runs.push(reason)
        if (gate) {
          const pending = gate
          gate = null
          return pending
        }
        return results.shift() ?? { outcome: 'ok' }
      }
    })

  const bind = (scope: string, reason = 'mount'): MobileChatFastController => {
    controller = makeController()
    controller.setOnline(true)
    controller.setForeground(true)
    setMobileChatFastController(controller, () => ordinaryEdits.push(timers.now()), {
      scope,
      reason
    })
    return controller
  }

  const unbind = (reason = 'configuration'): void => {
    controller?.dispose()
    controller = undefined
    setMobileChatFastController(undefined, undefined, { reason })
  }

  /** provider 的 reset 顺序：抓未完成工作 → dispose → 解绑 → 绑定新控制器。 */
  const rebuild = (scope: string, reason = 'configuration'): MobileChatFastController => {
    const carry = captureMobileChatFastCarry()
    unbind(reason)
    controller = makeController()
    controller.setOnline(true)
    controller.setForeground(true)
    setMobileChatFastController(controller, () => ordinaryEdits.push(timers.now()), {
      scope,
      reason,
      carry
    })
    return controller
  }

  return {
    timers,
    checks,
    runs,
    ordinaryEdits,
    bind,
    unbind,
    rebuild,
    current: () => controller,
    setChanged: (value: boolean) => {
      changed = value
    },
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

beforeEach(() => {
  resetMobileChatFastRuntimeForTests()
  setMobileChatFastDiagnosticSink()
})

describe('第四组：焦点与控制器重建（模拟真实接线顺序）', () => {
  it('焦点早于控制器到达：绑定后立即开始轮询并轻查一次', async () => {
    const w = createWiring()
    publishMobileChatFocus(SESSION_ID)
    const controller = w.bind(SCOPE_A)
    expect(controller.isPolling()).toBe(true)
    await w.timers.advance(1)
    expect(w.checks).toHaveLength(1)
  })

  it('同会话控制器重建：焦点回放、继续轮询，不留重复定时器', async () => {
    const w = createWiring()
    const first = w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    expect(first.isPolling()).toBe(true)
    const before = w.checks.length

    const second = w.rebuild(SCOPE_A)
    expect(second.isPolling()).toBe(true)
    await w.timers.advance(1)
    expect(w.checks.length).toBe(before + 1)
    expect(w.timers.live().intervals).toBe(1)
    expect(w.runs).toHaveLength(0)
  })

  it('重复发布同一焦点不重复轻查（幂等）', async () => {
    const w = createWiring()
    w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    const before = w.checks.length
    publishMobileChatFocus(SESSION_ID)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    expect(w.checks).toHaveLength(before)
  })

  it('真正换目标：旧焦点不回放，新控制器不轮询', async () => {
    const w = createWiring()
    w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    const before = w.checks.length

    const next = w.rebuild(SCOPE_B)
    expect(next.isPolling()).toBe(false)
    await w.timers.advance(CHAT_FAST_CHECK_MS * 2)
    expect(w.checks).toHaveLength(before)
  })

  it('失焦后重建：不回放焦点', async () => {
    const w = createWiring()
    w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    publishMobileChatFocus(null)
    const next = w.rebuild(SCOPE_A)
    expect(next.isPolling()).toBe(false)
  })

  it('重建窗口内的保存不丢：绑定后回放并照常上传', async () => {
    const w = createWiring()
    w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    w.unbind()
    notifyMobileChatSessionSaved(SESSION_ID)
    const next = w.rebuild(SCOPE_A)
    expect(next.hasPendingUploads()).toBe(true)
    await w.timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(w.runs).toContain('chat-save')
  })

  it('重建保留等待中的保存与待补查，下一轮即使 304 也补拉', async () => {
    const w = createWiring({ results: [{ outcome: 'busy' }, { outcome: 'ok' }] })
    const first = w.bind(SCOPE_A)
    // 远端变化必须在获得焦点之前就位：获得焦点会立刻轻查一次。
    w.setChanged(true)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    expect(first.hasRemotePending()).toBe(true)

    const second = w.rebuild(SCOPE_A)
    expect(second.hasRemotePending()).toBe(true)
    w.setChanged(false)
    await w.timers.advance(CHAT_FAST_CHECK_MS + 1)
    expect(w.runs.filter((reason) => reason === 'chat-check')).toHaveLength(2)
    expect(second.hasRemotePending()).toBe(false)
  })

  it('换目标时不恢复上一目标的未完成工作', async () => {
    const w = createWiring({ results: [{ outcome: 'busy' }] })
    const first = w.bind(SCOPE_A)
    w.setChanged(true)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    expect(first.hasRemotePending()).toBe(true)

    const next = w.rebuild(SCOPE_B)
    expect(next.hasRemotePending()).toBe(false)
    expect(next.hasPendingUploads()).toBe(false)
  })

  it('回到前台立即轻查一次，不等下一个 3 秒节拍', async () => {
    const w = createWiring()
    const controller = w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    controller.setForeground(false)
    const before = w.checks.length
    await w.timers.advance(CHAT_FAST_CHECK_MS * 2)
    expect(w.checks).toHaveLength(before)
    controller.setForeground(true)
    await w.timers.advance(1)
    expect(w.checks).toHaveLength(before + 1)
  })
})

describe('第五组：待补查不得被旧操作清掉', () => {
  it('较早启动的普通轮次完成时不清掉之后才发现的待补查', async () => {
    const w = createWiring({ results: [{ outcome: 'ok' }] })
    const controller = w.bind(SCOPE_A)
    const ordinaryStartedAt = w.timers.now() - 1
    w.setChanged(true)
    w.holdNextRun()
    publishMobileChatFocus(SESSION_ID)
    await w.timers.advance(1)
    // 轻查已发现变化、这一轮还在执行：此时完成的普通轮次比检查更早启动，覆盖不到它。
    expect(controller.hasRemotePending()).toBe(true)
    controller.onFullSyncOk(ordinaryStartedAt)
    w.releaseRun({ outcome: 'busy' })
    await w.timers.advance(1)
    expect(controller.hasRemotePending()).toBe(true)

    w.setChanged(false)
    await w.timers.advance(CHAT_FAST_CHECK_MS + 1)
    expect(w.runs.filter((reason) => reason === 'chat-check')).toHaveLength(2)
  })

  it('运行期间新发现的远端变化不被这一轮的成功清掉', async () => {
    const w = createWiring({ results: [{ outcome: 'ok' }] })
    const controller = w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    w.holdNextRun()
    controller.markChatSave(SESSION_ID)
    await w.timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(w.runs).toHaveLength(1)

    // 这一轮进行中，轻查又发现远端有变化
    w.setChanged(true)
    await controller.checkNow()
    expect(controller.hasRemotePending()).toBe(true)

    w.releaseRun({ outcome: 'ok' })
    await w.timers.advance(1)
    expect(controller.hasRemotePending()).toBe(true)
  })

  it('上传失败后的退避有效：不会立刻重排一次 0ms 重试', async () => {
    const w = createWiring({ results: [{ outcome: 'network' }, { outcome: 'ok' }] })
    const controller = w.bind(SCOPE_A)
    publishMobileChatFocus(SESSION_ID)
    controller.markChatSave(SESSION_ID)
    await w.timers.advance(CHAT_FAST_DELAY_MS + 1)
    expect(w.runs.filter((reason) => reason === 'chat-save')).toHaveLength(1)
    await w.timers.advance(1)
    expect(w.runs.filter((reason) => reason === 'chat-save')).toHaveLength(1)
    await w.timers.advance(5000)
    expect(w.runs.filter((reason) => reason === 'chat-save')).toHaveLength(2)
  })
})
