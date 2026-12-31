/**
 * 伙伴聊天快速同步的调度内核（纯逻辑，不依赖 React Native）。
 *
 * 只做两件事：
 * 1. 会话落盘后约 700ms 合并发起一次上传，运行中再有的保存结束后补跑一次；
 * 2. 前台且聊天页真正获得焦点时，约每 3 秒做一次条件 GET 轻查。
 *
 * 与普通日记同步的隔离靠「等待中的对象本轮不执行」实现：
 * 聊天对象按会话记截止时间，普通编辑按整体窗口记截止时间，
 * 截止时间没到的对象既不上传也不下载，基线保持不变。
 */

export const CHAT_FAST_DELAY_MS = 700
export const CHAT_FAST_CHECK_MS = 3000
/** 轻查或上传连续失败后的退避，避免离线、鉴权失败时每 3 秒重复报错。 */
export const CHAT_FAST_BACKOFF_MS = [5000, 15000, 60000] as const
const BUSY_RETRY_MS = 1000

export interface ChatFastTimers {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  setInterval(fn: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

export interface ChatFastPrefs {
  /** 自动同步总开关 */
  enabled: boolean
  /** 保存触发开关 */
  edit: boolean
  /** 伙伴聊天快速同步 */
  chatFast: boolean
  /** 普通编辑的保存后等待秒数 */
  delaySeconds: number
}

export type ChatFastRunReason = 'chat-save' | 'chat-check'
export type ChatFastOutcome = 'ok' | 'busy' | 'network' | 'auth' | 'review'

export interface ChatFastRunResult {
  outcome: ChatFastOutcome
  /** 本轮是否有对象因仍在等待而被推迟；推迟时远端变化尚未落地 */
  deferred?: boolean
}

export interface ChatFastDeps {
  timers?: Partial<ChatFastTimers>
  prefs: () => ChatFastPrefs
  /** 条件 GET 轻查：changed=false 表示 304，不扫描工作区 */
  checkRemote: () => Promise<{ changed: boolean }>
  /** 复用现有串行同步入口执行一轮 */
  run: (input: {
    reason: ChatFastRunReason
    shouldDeferPath: (path: string) => boolean
  }) => Promise<ChatFastRunResult>
  /** 关闭快同步时把等待中的会话交回普通调度 */
  onFallbackToOrdinary?: () => void
  /** 短期本机诊断：只记变化、失败与等待原因，不记正文与空查 */
  onDiagnostic?: (event: string, detail?: Record<string, unknown>) => void
}

/** 重建控制器时需要带到新实例的未完成工作；只在同一目标与工作区内复用。 */
export interface ChatFastCarryState {
  chatSaves: Array<{ sessionId: string; savedAt: number; dueAt: number }>
  ordinarySavedAt: number
  ordinaryDueAt: number
  remotePending: boolean
  remotePendingAt: number
}

/** 同步对象路径 → 会话 ID（含冷分片），非会话对象返回 null。 */
export function sessionIdFromSyncPath(path: string): string | null {
  const normalized = path.replace(/\\/g, '/')
  const match = /(?:^|\/)Sessions\/([^/]+)\.json$/i.exec(normalized)
  if (!match) return null
  const base = match[1]!
  if (base.startsWith('.')) return null
  const shard = /^(.*)\.part-\d+$/i.exec(base)
  const id = (shard ? shard[1]! : base).trim()
  return id && !id.startsWith('.') ? id : null
}

const defaultTimers: ChatFastTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>)
}

interface PendingChatSave {
  savedAt: number
  dueAt: number
}

export class MobileChatFastController {
  private readonly timers: ChatFastTimers
  private readonly chatSaves = new Map<string, PendingChatSave>()
  private ordinarySavedAt = 0
  private ordinaryDueAt = 0
  private dueTimer: unknown
  private pollTimer: unknown
  private running = false
  private checkInFlight = false
  /** 轻查已发现远端有变化但尚未落地：忙、失败或被推迟时必须保留 */
  private remotePending = false
  /** 最近一次发现远端变化的时刻：早于它的整轮成功才算覆盖了这次待补查 */
  private remotePendingAt = 0
  /** 每次发现远端变化 +1：运行期间新发现的变化不得被这一轮的成功清掉 */
  private remotePendingSeq = 0
  private foreground = true
  private online = true
  private focusedSessionId: string | null = null
  private paused: 'auth' | null = null
  private nextCheckAt = 0
  private backoffIndex = 0
  private disposed = false
  /** 每次重建或销毁递增：过期结果不得写回新目标 */
  private generation = 0

  constructor(private readonly deps: ChatFastDeps) {
    this.timers = { ...defaultTimers, ...deps.timers }
  }

  private now(): number {
    return this.timers.now()
  }

  isChatFastEnabled(): boolean {
    const prefs = this.deps.prefs()
    return prefs.enabled && prefs.edit && prefs.chatFast
  }

  /** 会话 JSON 已落盘（含用户发言与最终回复）。 */
  markChatSave(sessionId: string): void {
    if (this.disposed || !sessionId) return
    if (!this.isChatFastEnabled()) return
    const now = this.now()
    const existing = this.chatSaves.get(sessionId)
    // 已有等待项时只保留更早的截止时间：持续写入不能把这一轮无限往后推。
    const dueAt = existing
      ? Math.min(existing.dueAt, now + CHAT_FAST_DELAY_MS)
      : now + CHAT_FAST_DELAY_MS
    this.chatSaves.set(sessionId, { savedAt: now, dueAt })
    this.scheduleDue()
  }

  /** 普通编辑（日记等）保存：整体窗口按保存后等待秒数重算。 */
  markOrdinarySave(): void {
    if (this.disposed) return
    const prefs = this.deps.prefs()
    if (!prefs.enabled || !prefs.edit) return
    const now = this.now()
    this.ordinarySavedAt = now
    this.ordinaryDueAt = now + Math.max(0, Math.round(prefs.delaySeconds)) * 1000
  }

  /** 仍在等待、因此本轮不得执行的对象判定。 */
  readonly shouldDeferPath = (path: string): boolean => {
    const now = this.now()
    const sessionId = sessionIdFromSyncPath(path)
    if (sessionId) {
      const entry = this.chatSaves.get(sessionId)
      return !!entry && entry.dueAt > now
    }
    return this.ordinaryDueAt > now
  }

  /** 仍在等待上传的会话（供测试与诊断）。 */
  waitingSessionIds(): string[] {
    const now = this.now()
    return [...this.chatSaves.entries()].filter(([, entry]) => entry.dueAt > now).map(([id]) => id)
  }

  hasPendingUploads(): boolean {
    return this.chatSaves.size > 0
  }

  hasRemotePending(): boolean {
    return this.remotePending
  }

  /** 重建后带回来的待补查：下一次轻查即使 304 也会补拉。 */
  markRemotePending(at?: number): void {
    if (this.disposed) return
    this.remotePending = true
    this.remotePendingSeq += 1
    this.remotePendingAt = Math.min(at ?? this.now(), this.now())
  }

  /** 重建前抓取未完成工作：等待中的会话、普通编辑窗口与待补查标记。 */
  captureCarry(): ChatFastCarryState {
    return {
      chatSaves: [...this.chatSaves.entries()].map(([sessionId, entry]) => ({
        sessionId,
        savedAt: entry.savedAt,
        dueAt: entry.dueAt
      })),
      ordinarySavedAt: this.ordinarySavedAt,
      ordinaryDueAt: this.ordinaryDueAt,
      remotePending: this.remotePending,
      remotePendingAt: this.remotePendingAt
    }
  }

  /** 重建后恢复未完成工作：截止时间不提前，快同步已关闭时交回普通调度。 */
  applyCarry(carry: ChatFastCarryState): void {
    if (this.disposed) return
    if (!this.isChatFastEnabled()) {
      if (carry.chatSaves.length > 0) this.deps.onFallbackToOrdinary?.()
      return
    }
    const now = this.now()
    for (const entry of carry.chatSaves) {
      if (!entry.sessionId) continue
      const dueAt = Math.max(entry.dueAt, now)
      const existing = this.chatSaves.get(entry.sessionId)
      if (!existing || existing.dueAt > dueAt) {
        this.chatSaves.set(entry.sessionId, { savedAt: entry.savedAt, dueAt })
      }
    }
    if (carry.ordinaryDueAt > now) {
      this.ordinarySavedAt = carry.ordinarySavedAt
      this.ordinaryDueAt = carry.ordinaryDueAt
    }
    if (carry.remotePending) this.markRemotePending(carry.remotePendingAt || now)
    this.noteDiagnostic('carry-applied', {
      pendingSaves: this.chatSaves.size,
      remotePending: this.remotePending
    })
    this.ensurePollTimer()
    this.scheduleDue()
  }

  private noteDiagnostic(event: string, detail?: Record<string, unknown>): void {
    try {
      this.deps.onDiagnostic?.(event, detail)
    } catch {
      // 诊断失败不影响同步本身。
    }
  }

  isPolling(): boolean {
    return this.pollTimer !== undefined
  }

  setForeground(value: boolean): void {
    if (this.disposed) return
    const wasActive = this.foreground
    this.foreground = value
    this.ensurePollTimer()
    // 回到前台且聊天页焦点仍有效：立即轻查一次，不等下一个 3 秒节拍。
    if (value && !wasActive && this.canPoll()) void this.check(true)
  }

  setOnline(value: boolean): void {
    if (this.disposed) return
    this.online = value
    if (value) {
      this.paused = null
      this.backoffIndex = 0
      this.nextCheckAt = 0
    }
    this.ensurePollTimer()
    this.scheduleDue()
  }

  /** 聊天页真正获得焦点时传入当前会话；离开聊天页传 null。 */
  setChatFocus(sessionId: string | null): void {
    if (this.disposed) return
    const changed = this.focusedSessionId !== sessionId
    this.focusedSessionId = sessionId
    this.ensurePollTimer()
    // 打开或切换会话时立即轻查一次；鉴权暂停期间不重试，避免重复报错。
    if (sessionId && changed && this.canPoll()) void this.check(true)
  }

  /** 偏好变更后重新评估定时器；关闭快同步时把等待中的会话交回普通调度。 */
  refresh(): void {
    if (this.disposed) return
    if (!this.isChatFastEnabled() && this.chatSaves.size > 0) {
      this.chatSaves.clear()
      this.deps.onFallbackToOrdinary?.()
    }
    this.ensurePollTimer()
    this.scheduleDue()
  }

  /** 配置或工作区变化：清掉鉴权暂停与退避，让下一轮重新尝试。 */
  notifyConfigChanged(): void {
    if (this.disposed) return
    this.paused = null
    this.backoffIndex = 0
    this.nextCheckAt = 0
    this.ensurePollTimer()
    this.scheduleDue()
  }

  /** 非聊天通道（普通调度、手动同步）成功跑完一轮：等待项已被覆盖。 */
  onFullSyncOk(startedAt: number): void {
    if (this.disposed) return
    for (const [id, entry] of [...this.chatSaves.entries()]) {
      if (entry.savedAt <= startedAt) this.chatSaves.delete(id)
    }
    if (this.ordinarySavedAt <= startedAt) this.ordinaryDueAt = 0
    // 早于这一轮开始的普通轮次看不到之后才发现的远端变化，绝不能清掉更新的待补查。
    if (this.remotePending && this.remotePendingAt <= startedAt) {
      this.remotePending = false
      this.remotePendingAt = 0
    }
    this.paused = null
    this.backoffIndex = 0
    this.nextCheckAt = 0
    this.scheduleDue()
  }

  /** 立即轻查一次（打开会话、回到前台等场景由 setChatFocus 触发）。 */
  async checkNow(): Promise<void> {
    await this.check(true)
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.clearDueTimer()
    this.clearPollTimer()
    this.chatSaves.clear()
    this.ordinaryDueAt = 0
  }

  private canPoll(): boolean {
    return (
      !this.disposed &&
      this.isChatFastEnabled() &&
      this.foreground &&
      this.online &&
      this.paused === null &&
      this.focusedSessionId !== null
    )
  }

  private ensurePollTimer(): void {
    if (this.canPoll()) {
      if (this.pollTimer === undefined)
        this.pollTimer = this.timers.setInterval(() => void this.check(false), CHAT_FAST_CHECK_MS)
      return
    }
    this.clearPollTimer()
  }

  private clearPollTimer(): void {
    if (this.pollTimer === undefined) return
    this.timers.clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }

  private clearDueTimer(): void {
    if (this.dueTimer === undefined) return
    this.timers.clearTimeout(this.dueTimer)
    this.dueTimer = undefined
  }

  private scheduleDue(): void {
    this.clearDueTimer()
    if (this.disposed || this.paused === 'auth') return
    const now = this.now()
    let earliest = Number.POSITIVE_INFINITY
    for (const entry of this.chatSaves.values()) earliest = Math.min(earliest, entry.dueAt)
    if (!Number.isFinite(earliest)) return
    this.dueTimer = this.timers.setTimeout(
      () => {
        this.dueTimer = undefined
        void this.flushDue()
      },
      Math.max(0, earliest - now)
    )
  }

  private async flushDue(): Promise<void> {
    if (this.disposed) return
    if (!this.isChatFastEnabled()) {
      if (this.chatSaves.size > 0) {
        this.chatSaves.clear()
        this.deps.onFallbackToOrdinary?.()
      }
      return
    }
    if (this.running) return
    const startedAt = this.now()
    const due = [...this.chatSaves.entries()]
      .filter(([, entry]) => entry.dueAt <= startedAt)
      .map(([id]) => id)
    if (due.length === 0) {
      this.scheduleDue()
      return
    }
    const result = await this.runOnce('chat-save')
    if (!result || this.disposed) return
    if (result.outcome === 'ok') {
      for (const id of due) {
        const entry = this.chatSaves.get(id)
        // 运行期间再次保存的会话必须留到下一轮，不能因为这一轮成功就丢掉。
        if (entry && entry.savedAt <= startedAt) this.chatSaves.delete(id)
      }
      this.scheduleDue()
      return
    }
    const delay = this.retryDelay(result.outcome)
    if (delay === null) return
    const retryAt = this.now() + delay
    for (const id of due) {
      const entry = this.chatSaves.get(id)
      if (entry) entry.dueAt = retryAt
    }
    // runOnce 的 finally 已按旧截止时间排过 0ms 回调：改完截止时间必须重排，退避才有效。
    this.scheduleDue()
    this.noteDiagnostic('upload-retry', { outcome: result.outcome, delayMs: delay })
  }

  private async check(explicit: boolean): Promise<void> {
    if (!this.canPoll() || this.checkInFlight) return
    if (!explicit && this.now() < this.nextCheckAt) return
    const generation = this.generation
    this.checkInFlight = true
    try {
      const remote = await this.deps.checkRemote()
      if (this.disposed || generation !== this.generation) return
      this.backoffIndex = 0
      this.nextCheckAt = 0
      if (remote.changed) {
        this.remotePending = true
        this.remotePendingSeq += 1
        this.remotePendingAt = this.now()
        this.noteDiagnostic('check-changed', { explicit })
      }
      // 304 且没有待补查：不扫描工作区、不记历史、不刷新最近成功传输。
      if (!this.remotePending) return
      if (this.running) {
        this.noteDiagnostic('check-deferred', { reason: 'running' })
        return
      }
      const result = await this.runOnce('chat-check')
      if (!result || this.disposed || generation !== this.generation) return
      if (result.outcome !== 'ok') {
        const delay = this.retryDelay(result.outcome)
        if (delay !== null) {
          this.nextCheckAt = this.now() + delay
          this.noteDiagnostic('check-retry', { outcome: result.outcome, delayMs: delay })
        }
      }
    } catch (error) {
      if (this.disposed || generation !== this.generation) return
      this.noteCheckFailure(error)
    } finally {
      this.checkInFlight = false
    }
  }

  private async runOnce(reason: ChatFastRunReason): Promise<ChatFastRunResult | null> {
    if (this.running) return null
    const generation = this.generation
    const seqAtStart = this.remotePendingSeq
    this.running = true
    try {
      const result = await this.deps.run({ reason, shouldDeferPath: this.shouldDeferPath })
      if (this.disposed || generation !== this.generation) return null
      if (result.outcome === 'ok') {
        this.backoffIndex = 0
        this.nextCheckAt = 0
        // 只有「本轮开始后没有新发现」且没有对象被推迟时，才算把待补查落地。
        if (!result.deferred && this.remotePendingSeq === seqAtStart) {
          this.remotePending = false
          this.remotePendingAt = 0
        }
      } else if (result.outcome === 'auth') {
        this.paused = 'auth'
        this.clearPollTimer()
        this.noteDiagnostic('paused-auth', { reason })
      }
      this.noteDiagnostic('run-result', {
        reason,
        outcome: result.outcome,
        deferred: Boolean(result.deferred),
        remotePendingKept: this.remotePending
      })
      return result
    } catch {
      return { outcome: 'network' }
    } finally {
      this.running = false
      this.scheduleDue()
    }
  }

  private retryDelay(outcome: ChatFastOutcome): number | null {
    if (outcome === 'auth') return null
    if (outcome === 'busy') return BUSY_RETRY_MS
    const delay =
      CHAT_FAST_BACKOFF_MS[Math.min(this.backoffIndex, CHAT_FAST_BACKOFF_MS.length - 1)]!
    this.backoffIndex = Math.min(this.backoffIndex + 1, CHAT_FAST_BACKOFF_MS.length - 1)
    return delay
  }

  private noteCheckFailure(error: unknown): void {
    const text = `${(error as Error)?.message ?? ''} ${String(error)}`
    if (/\b(401|403)\b/.test(text)) {
      // 鉴权失败：暂停轻查，直到配置变更或网络恢复，不能每 3 秒重复报错。
      this.paused = 'auth'
      this.clearPollTimer()
      this.noteDiagnostic('paused-auth', { reason: 'check' })
      return
    }
    if (!this.online) return
    const delay =
      CHAT_FAST_BACKOFF_MS[Math.min(this.backoffIndex, CHAT_FAST_BACKOFF_MS.length - 1)]!
    this.nextCheckAt = this.now() + delay
    this.backoffIndex = Math.min(this.backoffIndex + 1, CHAT_FAST_BACKOFF_MS.length - 1)
    this.noteDiagnostic('check-failed', { delayMs: delay })
  }
}
