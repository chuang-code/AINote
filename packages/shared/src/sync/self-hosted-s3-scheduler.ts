import type { S3SyncConfig } from '../types/version-control.types'
import {
  isIncrementalSyncReady,
  normalizeIncrementalSyncPathPrefix
} from '../utils/incremental-sync-config.util'
import { md5HexCrossPlatform } from '../utils/md5-pure.util'
import i18n from '../i18n/i18n'

/** 单机偏好。仅放在应用私有目录，绝不写入同步配置或工作区。 */
export const s3Defaults = {
  enabled: false,
  edit: true,
  startup: true,
  foreground: true,
  online: true,
  poll: true,
  exit: true,
  background: false,
  delaySeconds: 1,
  pollMinutes: 5,
  backgroundMinutes: 30,
  /** 伙伴聊天快速同步：聊天消息与回复优先同步，不受普通文件的等待时间影响。 */
  chatFast: true
}
export type S3Preferences = typeof s3Defaults
export type S3Trigger = Exclude<
  keyof S3Preferences,
  'enabled' | 'delaySeconds' | 'pollMinutes' | 'backgroundMinutes' | 'chatFast'
>
export type S3Outcome = 'ok' | 'busy' | 'network' | 'auth' | 'review'
/** 待处理对象的冲突类别，用于在界面上分类展示 */
export type S3PendingCategory =
  | 'conflict'
  | 'delete'
  | 'scope'
  | 'size'
  | 'divergence'
  | 'integrity'
  | 'batch'
/** 冲突涉及的单个版本信息 */
export interface S3PendingVersion {
  hash: string
  size: number
  /** 该版本最后修改时间（毫秒） */
  lastModified: number
}
/** 冲突事件里关联过的一个版本（按内容去重） */
export interface S3PendingVersionRef extends S3PendingVersion {
  /** 哪一侧的版本 */
  side: 'local' | 'remote'
  /** 观测到该版本的时间（毫秒） */
  observedAt: number
}
/** 需要人工处理的对象（其余对象照常同步，不整批阻断） */
export interface S3PendingItem {
  path: string
  reason: string
  /** 冲突类别 */
  category?: S3PendingCategory
  /** 冲突涉及的日期（ISO 日期或来源条目的修改日期） */
  date?: string
  /** 本地保留的版本 */
  local?: S3PendingVersion
  /** 远端保留的版本 */
  remote?: S3PendingVersion
  /**
   * 稳定事件标识：存储目标 + 工作区 + 规范化对象路径。
   * 同一个冲突从首次发现到解决始终是同一个事件，解决后再次冲突才开新事件。
   */
  eventId?: string
  /** 首次发现时间（毫秒）。老记录无法确定时保持为空，界面显示「未知」。 */
  firstDetectedAt?: number
  /** 最近一次版本发生变化的时间（毫秒） */
  lastVersionChangeAt?: number
  /** 关联过的版本（按内容去重，不重复记录同一快照） */
  versions?: S3PendingVersionRef[]
  /** 条目所属的「目标 + 桶/前缀 + 工作区」标识；老记录没有该字段即归属不明。 */
  scope?: string
  /** 老版本写入、无法确认归属的条目：只能保护与重新核对，不能直接解除。 */
  identityUnknown?: boolean
  /** 重新核对后仍不能安全解除，需要用户人工处理。 */
  needsReview?: boolean
  /** 需要人工处理的原因（脱敏，不含正文与密钥） */
  reviewReason?: string
}
export type S3Report = {
  outcome: S3Outcome
  detail?: string
  /**
   * 保护条件分两类：可重试的并发变化（重读远端与本地后重跑即可收敛），
   * 与必须人工处理的保护（范围变了、存储端不支持条件写、清单异常等）。
   * 只有前者会在同一轮内有限重试，后者一律停下等人工处理。
   */
  retryable?: boolean
  pending?: S3PendingItem[]
  uploaded?: number
  downloaded?: number
  /** 本轮自动合并的会话数量（两端各自追加消息后合并成功） */
  merged?: number
}
export type S3State = {
  scope: string
  aligned: boolean
  preferences: S3Preferences
  pending: boolean
  lastSuccess?: number
  /** 最近一次检查（无论是否有变化） */
  lastCheck?: number
  /** 最近一次成功传输的统计；startedAt 为本轮开始时间，at 为完成时间 */
  lastTransfer?: {
    uploaded: number
    downloaded: number
    merged?: number
    startedAt?: number
    at: number
  }
  /** 需要人工处理的对象 */
  pendingItems?: S3PendingItem[]
  phase: 'off' | 'idle' | 'pending' | 'running' | 'offline' | 'retry' | 'review' | 'auth' | 'failed'
  detail?: string
}

const s3TriggerLabelKeys: Record<S3Trigger, string> = {
  edit: 'data_sync.s3_trigger_edit',
  startup: 'data_sync.s3_trigger_startup',
  foreground: 'data_sync.s3_trigger_foreground',
  online: 'data_sync.s3_trigger_online',
  poll: 'data_sync.s3_trigger_poll',
  exit: 'data_sync.s3_trigger_exit',
  background: 'data_sync.s3_trigger_background'
}
const s3PhaseLabelKeys: Record<S3State['phase'], string> = {
  off: 'data_sync.s3_phase_off',
  idle: 'data_sync.s3_phase_idle',
  pending: 'data_sync.s3_phase_pending',
  running: 'data_sync.s3_phase_running',
  offline: 'data_sync.s3_phase_offline',
  retry: 'data_sync.s3_phase_retry',
  review: 'data_sync.s3_phase_review',
  auth: 'data_sync.s3_phase_auth',
  failed: 'data_sync.s3_phase_failed'
}
function t(key: string, options?: Record<string, unknown>): string {
  return String(i18n.t(key, options as never))
}
export function s3Label(trigger: S3Trigger): string {
  return t(s3TriggerLabelKeys[trigger])
}
export function describeS3State(s: S3State): string {
  const pendingCount = s.pendingItems?.length ?? 0
  return [
    !s.aligned ? t('data_sync.s3_status_need_manual_align') : t(s3PhaseLabelKeys[s.phase]),
    pendingCount ? t('data_sync.s3_status_pending_items', { count: pendingCount }) : '',
    s.detail,
    s.lastSuccess
      ? t('data_sync.s3_status_last_success', { time: new Date(s.lastSuccess).toLocaleString() })
      : ''
  ]
    .filter(Boolean)
    .join(' · ')
}

export function selfHostedScope(c: S3SyncConfig, workspace: string): string {
  if (!workspace || c.target !== 's3' || !isIncrementalSyncReady(c)) return ''
  return md5HexCrossPlatform(
    JSON.stringify([
      workspace,
      c.endpoint,
      c.bucket,
      c.region,
      normalizeIncrementalSyncPathPrefix(c.path, '')
    ])
  )
}

export function s3DeviceState(scope: string, saved?: S3State): S3State {
  if (!scope || saved?.scope !== scope)
    return { scope, aligned: false, preferences: { ...s3Defaults }, pending: false, phase: 'off' }
  const preferences = normalizePreferences(saved.preferences)
  const phase = !preferences.enabled ? 'off' : saved.phase === 'running' ? 'pending' : saved.phase
  return { ...saved, preferences, phase, pending: saved.pending || saved.phase === 'running' }
}

function normalizePreferences(p: Partial<S3Preferences>): S3Preferences {
  const next = { ...s3Defaults }
  for (const key of Object.keys(next) as (keyof S3Preferences)[]) {
    const v = p[key]
    if (key === 'delaySeconds' || key === 'pollMinutes' || key === 'backgroundMinutes') {
      if (typeof v === 'number' && Number.isFinite(v))
        next[key] = Math.max(key === 'backgroundMinutes' ? 15 : 1, Math.min(1440, Math.round(v)))
    } else if (typeof v === 'boolean') next[key] = v
  }
  return next
}

/** 每个活动目标仅持有一个实例。计时器、退避及运行中的追加检查均受实例生命周期约束。 */
export class S3AutoScheduler {
  private timer?: ReturnType<typeof setTimeout>
  private poll?: ReturnType<typeof setInterval>
  private active?: Promise<void>
  private follow = false
  private disposed = false
  private online = true
  private foreground = true
  private retries = 0
  private due = 0
  private lastTrigger: S3Trigger = 'startup'
  /** 暂不可执行时挂起的触发，恢复可执行后补跑，避免「保存 → 上传」被吞掉。 */
  private pendingReason?: S3Trigger
  /** 当前运行批次的起始时间，用于识别卡死不再回程的调用。 */
  private activeSince = 0

  constructor(
    public state: S3State,
    private save: (state: S3State) => void,
    private run: () => Promise<S3Report>,
    private trace?: (message: string, meta?: Record<string, unknown>) => void,
    /** managePoll=false 时由外部（主进程）统一计时，调度器不再自建分钟级定时器。 */
    private options?: { managePoll?: boolean }
  ) {}

  private note(message: string, meta?: Record<string, unknown>): void {
    try {
      this.trace?.(message, meta)
    } catch {
      // 埋点失败不得影响同步
    }
  }

  private update(patch: Partial<S3State>): void {
    if (this.disposed) return
    this.state = { ...this.state, ...patch }
    this.save(this.state)
  }
  private allowed(): boolean {
    return (
      !this.disposed &&
      !!this.state.scope &&
      this.state.aligned &&
      this.state.preferences.enabled &&
      this.state.phase !== 'auth'
    )
  }
  /** 最近一次触发原因，供同步历史记录使用 */
  get triggerReason(): S3Trigger {
    return this.lastTrigger
  }

  start(online = true, foreground = true): void {
    this.online = online
    this.lastTrigger = 'startup'
    this.setForeground(foreground, false)
    if (this.state.pending && this.allowed()) this.schedule(500)
    else this.trigger('startup')
  }
  /**
   * 重新挂载调度器，但不触发「启动即同步」。
   *
   * 设置变更、页面切换、工作区重算都会重建调度器；这些场景不能当成应用启动，
   * 否则用户设置的等待时间会被一次立即同步绕过。
   */
  resume(online = true, foreground = true): void {
    this.online = online
    this.setForeground(foreground, false)
    if (this.state.pending && this.allowed()) this.schedule(500)
    else this.drainPending()
  }
  configure(patch: Partial<S3Preferences>): void {
    const preferences = normalizePreferences({ ...this.state.preferences, ...patch })
    preferences.enabled = preferences.enabled && !!this.state.scope && this.state.aligned
    this.cancel()
    this.update({
      preferences,
      ...(!preferences.enabled
        ? { phase: 'off' as const, pending: false, detail: undefined }
        : this.state.phase === 'off'
          ? { phase: 'idle' as const }
          : {})
    })
    if (!preferences.enabled) this.pendingReason = undefined
    this.setForeground(this.foreground, false)
    if (this.allowed() && this.state.pending) this.schedule(500)
    else if (preferences.enabled) this.drainPending()
  }
  aligned(): void {
    if (!this.state.scope) return
    this.cancel()
    this.retries = 0
    this.update({
      aligned: true,
      pending: false,
      phase: this.state.preferences.enabled ? 'idle' : 'off',
      lastSuccess: Date.now(),
      detail: undefined
    })
    this.drainPending()
  }
  setForeground(value: boolean, notify = true): void {
    this.foreground = value
    if (value && notify) this.lastTrigger = 'foreground'
    clearInterval(this.poll)
    if (
      value &&
      this.options?.managePoll !== false &&
      this.state.preferences.enabled &&
      this.state.preferences.poll
    ) {
      this.poll = setInterval(
        () => this.trigger('poll'),
        this.state.preferences.pollMinutes * 60000
      )
    }
    if (value && notify) this.trigger('foreground')
  }
  setOnline(value: boolean): void {
    this.online = value
    if (value) this.lastTrigger = 'online'
    if (value) {
      this.retries = 0
      this.trigger('online')
    } else if (this.allowed()) {
      clearTimeout(this.timer)
      this.update({ phase: 'offline', pending: true })
    }
  }
  trigger(reason: S3Trigger): void {
    this.lastTrigger = reason
    const wanted = !!this.state.scope && this.state.aligned && this.state.preferences.enabled
    if (!this.allowed()) {
      // 同步本身是开着的，只是此刻跑不了：记住这次触发，等可执行时补跑。
      if (wanted) {
        this.pendingReason = reason
        this.note('trigger-held', {
          reason,
          phase: this.state.phase,
          aligned: this.state.aligned,
          enabled: this.state.preferences.enabled,
          scope: !!this.state.scope
        })
      } else {
        this.note('trigger-ignored', { reason, phase: this.state.phase })
      }
      return
    }
    if (!this.state.preferences[reason]) {
      this.note('trigger-disabled', { reason })
      return
    }
    if (this.state.phase === 'retry' && reason !== 'online') {
      // 网络退避期间不立即重跑，但这次触发不能丢。
      this.pendingReason = reason
      this.note('trigger-held', { reason, phase: 'retry' })
      return
    }
    if (this.active) {
      // 一轮同步迟迟不回程时，不能让后续触发全部堵死：超时后另起一轮。
      if (Date.now() - this.activeSince > 60000) {
        this.note('active-abandoned', { ageMs: Date.now() - this.activeSince })
        this.active = undefined
      } else {
        this.follow = true
        this.update({ pending: true })
        return
      }
    }
    // 人工复核状态下仍允许本地保存触发（延迟更长），否则一次瞬时复核会让本地上传停摆到下一次轮询。
    const delay =
      reason === 'edit'
        ? this.state.phase === 'review'
          ? 5000
          : this.state.preferences.delaySeconds * 1000
        : 500
    this.schedule(reason === 'edit' ? delay : Math.max(delay, this.due - Date.now()))
  }
  /** 补跑挂起的触发。挂起的触发只来自真实触发，不会自激成死循环。 */
  private drainPending(): void {
    if (!this.pendingReason || !this.allowed()) return
    const reason = this.pendingReason
    this.pendingReason = undefined
    this.note('trigger-replay', { reason })
    this.trigger(reason)
  }
  private schedule(delay: number, detail?: string): void {
    clearTimeout(this.timer)
    this.due = Date.now() + delay
    this.update({
      phase: this.online ? (this.retries ? 'retry' : 'pending') : 'offline',
      pending: true,
      ...(detail ? { detail } : {})
    })
    if (this.online) this.timer = setTimeout(() => void this.flush(), delay)
  }
  async flush(): Promise<void> {
    if (this.active) {
      if (Date.now() - this.activeSince > 60000) {
        this.note('active-abandoned', { ageMs: Date.now() - this.activeSince })
        this.active = undefined
      } else {
        return this.active
      }
    }
    if (!this.allowed() || !this.online) {
      // 此刻跑不了，但这次触发不能丢：挂起，等恢复可执行后补跑。
      if (this.state.preferences.enabled && this.state.aligned) {
        this.pendingReason = this.pendingReason ?? this.lastTrigger
        this.note('flush-skipped', {
          allowed: this.allowed(),
          online: this.online,
          phase: this.state.phase,
          reason: this.pendingReason
        })
      }
      return
    }
    clearTimeout(this.timer)
    this.due = 0
    this.update({ phase: 'running', pending: true })
    this.activeSince = Date.now()
    this.active = Promise.resolve()
      .then(this.run)
      .catch((): S3Report => ({ outcome: 'review' }))
      .then((report) => {
        const startedAt = this.activeSince
        this.active = undefined
        this.activeSince = 0
        if (!this.allowed()) {
          if (this.state.preferences.enabled && this.state.aligned) {
            this.pendingReason = this.pendingReason ?? this.lastTrigger
          }
          return
        }
        const follow = this.follow
        this.follow = false
        if (report.outcome === 'ok') {
          this.retries = 0
          const pendingItems = report.pending ?? []
          const at = Date.now()
          const uploaded = report.uploaded ?? 0
          const downloaded = report.downloaded ?? 0
          const merged = report.merged ?? 0
          // 零变化的轮次不刷新「最近成功传输」：没有传输就不该显示一次传输记录。
          const transferred = uploaded + downloaded + merged
          this.update({
            phase: 'idle',
            pending: follow,
            lastSuccess: at,
            lastCheck: at,
            detail:
              pendingItems.length > 0
                ? t('data_sync.s3_status_pending_items', { count: pendingItems.length })
                : undefined,
            ...(transferred > 0
              ? {
                  lastTransfer: {
                    uploaded,
                    downloaded,
                    merged,
                    startedAt: startedAt > 0 ? startedAt : at,
                    at
                  }
                }
              : {}),
            pendingItems
          })
          if (follow) this.schedule(500)
        } else if (report.outcome === 'busy') this.schedule(2000)
        else if (report.outcome === 'network') {
          if (!this.online) this.update({ phase: 'offline', pending: true, lastCheck: Date.now() })
          else if (this.retries < 3)
            this.schedule([5000, 15000, 60000][this.retries++]!, report.detail)
          else
            this.update({
              phase: 'failed',
              pending: true,
              detail: report.detail,
              lastCheck: Date.now()
            })
        } else {
          this.update({
            phase: report.outcome,
            pending: true,
            detail: report.detail,
            lastCheck: Date.now(),
            pendingItems: report.pending ?? this.state.pendingItems
          })
          // 复核 / 鉴权失败时同样要保留待补跑的那一次，否则本地上传会停摆到下一次轮询。
          if (follow) this.schedule(5000)
        }
        this.drainPending()
      })
    return this.active
  }
  private cancel(): void {
    clearTimeout(this.timer)
    this.due = 0
    this.follow = false
  }
  dispose(): void {
    this.disposed = true
    this.cancel()
    clearInterval(this.poll)
  }
}
