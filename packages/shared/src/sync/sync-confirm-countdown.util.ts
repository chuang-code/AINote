export const SYNC_CONFIRM_DELAY_MS = 3000

export const SYNC_CONFIRM_DELAY_SECONDS = Math.ceil(SYNC_CONFIRM_DELAY_MS / 1000)

/** 可选的「确认同步前等待」时长（秒）；0 表示不等待 */
export const SYNC_CONFIRM_DELAY_OPTIONS = [0, 1, 3, 5, 10] as const

export type SyncConfirmDelayOption = (typeof SYNC_CONFIRM_DELAY_OPTIONS)[number]

let runtimeSyncConfirmDelayMs = SYNC_CONFIRM_DELAY_MS

/**
 * 由端上读取同步配置后写入运行时倒计时时长。
 * 计划确认前的等待原本固定 3 秒，用户可改为 0（不等待）或其它时长。
 */
export function setSyncConfirmDelayMs(delayMs: number | null | undefined): void {
  if (delayMs == null || !Number.isFinite(delayMs) || delayMs < 0) {
    runtimeSyncConfirmDelayMs = SYNC_CONFIRM_DELAY_MS
    return
  }
  runtimeSyncConfirmDelayMs = Math.min(Math.round(delayMs), 60_000)
}

export function getSyncConfirmDelayMs(): number {
  return runtimeSyncConfirmDelayMs
}

/** 从同步配置读取确认等待时长（秒）；null/非法按默认 3 秒处理 */
export function resolveSyncConfirmDelayMsFromConfig(seconds: number | null | undefined): number {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return SYNC_CONFIRM_DELAY_MS
  return Math.min(Math.round(seconds * 1000), 60_000)
}

/** 把同步配置里的确认等待时长应用到当前进程运行时状态 */
export function applySyncConfirmDelayFromConfig(
  config:
    | {
        syncConfirmDelaySeconds?: number | null
      }
    | null
    | undefined
): void {
  setSyncConfirmDelayMs(resolveSyncConfirmDelayMsFromConfig(config?.syncConfirmDelaySeconds))
}

export class SyncConfirmNotReadyError extends Error {
  constructor(public readonly remainingMs: number) {
    super(`SyncConfirmNotReadyError: confirm available in ${remainingMs}ms`)
    this.name = 'SyncConfirmNotReadyError'
  }
}

export function computeSyncConfirmSecondsLeft(
  elapsedMs: number,
  delayMs: number = getSyncConfirmDelayMs()
): number {
  return Math.max(0, Math.ceil((delayMs - elapsedMs) / 1000))
}

export function computeSyncConfirmSecondsLeftUntil(
  eligibleAtMs: number,
  nowMs: number = Date.now()
): number {
  return Math.max(0, Math.ceil((eligibleAtMs - nowMs) / 1000))
}

export function isSyncConfirmEligible(eligibleAtMs: number, nowMs: number = Date.now()): boolean {
  return nowMs >= eligibleAtMs
}

export function isSyncConfirmReady(
  elapsedMs: number,
  delayMs: number = getSyncConfirmDelayMs()
): boolean {
  return elapsedMs >= delayMs
}

export function getSyncConfirmEligibleAt(
  startedAtMs: number,
  delayMs: number = getSyncConfirmDelayMs()
): number {
  return startedAtMs + delayMs
}

export function assertSyncConfirmReady(eligibleAtMs: number, nowMs: number = Date.now()): void {
  const remainingMs = eligibleAtMs - nowMs
  if (remainingMs > 0) {
    throw new SyncConfirmNotReadyError(remainingMs)
  }
}

export function resolvePlanConfirmEligibleAt(
  preview: { changeCount: number; deletePropagationBlocked: boolean },
  startedAtMs: number = Date.now(),
  delayMs: number = getSyncConfirmDelayMs()
): number {
  return preview.changeCount > 0 ? getSyncConfirmEligibleAt(startedAtMs, delayMs) : startedAtMs
}

export function canExecuteIncrementalSyncPlan(preview: {
  changeCount: number
  deletePropagationBlocked: boolean
}): boolean {
  return preview.changeCount > 0
}

/** 可执行同步时必须已过倒计时；eligibleAt 缺失时 fail closed */
export function assertSyncConfirmAllowed(options: {
  canExecuteSync: boolean
  eligibleAtMs: number | null
  nowMs?: number
}): void {
  if (!options.canExecuteSync) return
  if (options.eligibleAtMs == null) {
    throw new SyncConfirmNotReadyError(getSyncConfirmDelayMs())
  }
  assertSyncConfirmReady(options.eligibleAtMs, options.nowMs)
}
