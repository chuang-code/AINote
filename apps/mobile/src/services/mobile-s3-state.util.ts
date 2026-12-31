import type { S3State } from '@baishou/shared'

/**
 * 「最近成功传输」必须以最近一次真实传输为准（含合并），并且只能前进。
 *
 * 真机上出现「历史里有传输、概况里最近成功传输还是旧时间」的原因是：
 * 保存后触发的那一轮完成时，调度器实例可能已被重建（disposed），
 * 调度器自身的状态更新被丢弃，而界面读的是模块状态。
 * 这里把传输结果与重建时的状态合并都做成单调的：同目标同工作区只前进，不回退。
 */
export interface S3TransferResult {
  scope: string
  startedAt: number
  at: number
  uploaded: number
  downloaded: number
  merged: number
}

const pickNewer = <T extends { at: number }>(a: T | undefined, b: T | undefined): T | undefined => {
  if (!a) return b
  if (!b) return a
  return b.at >= a.at ? b : a
}

const pickLater = (a: number | undefined, b: number | undefined): number | undefined => {
  if (a === undefined) return b
  if (b === undefined) return a
  return Math.max(a, b)
}

/** 记录一次真实成功的传输：只在同一范围（目标 + 工作区）内生效，且不覆盖更新的记录。 */
export function applyS3TransferResult(state: S3State, result: S3TransferResult): S3State {
  if (!result.scope || result.scope !== state.scope) return state
  const transferred = result.uploaded + result.downloaded + result.merged
  const next: S3State = {
    ...state,
    lastCheck: pickLater(state.lastCheck, result.at),
    lastSuccess: pickLater(state.lastSuccess, result.at)
  }
  if (transferred <= 0) return next
  const current = state.lastTransfer
  if (current && current.at > result.at) return next
  return {
    ...next,
    lastTransfer: {
      uploaded: result.uploaded,
      downloaded: result.downloaded,
      merged: result.merged,
      startedAt: result.startedAt,
      at: result.at
    }
  }
}

/** 重建调度器时合并持久化状态：同一范围内，检查时间、成功时间与传输时间都不回退。 */
export function mergeS3StateMonotonic(current: S3State | undefined, next: S3State): S3State {
  if (!current || !next.scope || current.scope !== next.scope) return next
  return {
    ...next,
    lastCheck: pickLater(current.lastCheck, next.lastCheck),
    lastSuccess: pickLater(current.lastSuccess, next.lastSuccess),
    lastTransfer: pickNewer(current.lastTransfer, next.lastTransfer),
    pendingItems: next.pendingItems ?? current.pendingItems
  }
}
