import { describe, expect, it } from 'vitest'
import { S3AutoScheduler, type S3State } from '@baishou/shared'
import { applyS3TransferResult, mergeS3StateMonotonic } from '../mobile-s3-state.util'

const baseState = (extra: Partial<S3State> = {}): S3State =>
  ({
    scope: 'scope-1',
    aligned: true,
    preferences: {
      enabled: true,
      delaySeconds: 5,
      pollMinutes: 15,
      background: false,
      backgroundMinutes: 15
    },
    pending: false,
    phase: 'idle',
    ...extra
  }) as S3State

/**
 * 与 useMobileS3Auto 的 publish 同形：同一范围的时间只前进，
 * 调度器持有的必须是发布后的那一份状态。
 */
function createProviderHarness(initial: S3State) {
  let module = initial
  let scheduler: S3AutoScheduler | undefined
  const publish = (next: S3State): void => {
    module = mergeS3StateMonotonic(module, next)
    if (scheduler) scheduler.state = module
  }
  return {
    get state() {
      return module
    },
    publish,
    /** 以给定状态为起点重建调度器（真机上起点是持久化读回或合并后的模块状态）。 */
    rebuild: (from: S3State, run: () => Promise<{ outcome: 'ok' }>) => {
      scheduler?.dispose()
      scheduler = new S3AutoScheduler(from, publish, run)
      return scheduler
    }
  }
}

describe('最近成功传输只前进', () => {
  it('合并后接一轮无变化：传输时间保持为合并那一轮，不被无变化回退', () => {
    const merged = applyS3TransferResult(baseState(), {
      scope: 'scope-1',
      startedAt: 1_000,
      at: 2_000,
      uploaded: 0,
      downloaded: 0,
      merged: 1
    })
    expect(merged.lastTransfer).toMatchObject({ merged: 1, startedAt: 1_000, at: 2_000 })

    const noChange = applyS3TransferResult(merged, {
      scope: 'scope-1',
      startedAt: 3_000,
      at: 4_000,
      uploaded: 0,
      downloaded: 0,
      merged: 0
    })
    expect(noChange.lastTransfer?.at).toBe(2_000)
    expect(noChange.lastCheck).toBe(4_000)
  })

  it('更新的一次传输会覆盖旧记录，并保留起止时间', () => {
    const first = applyS3TransferResult(baseState(), {
      scope: 'scope-1',
      startedAt: 1_000,
      at: 2_000,
      uploaded: 1,
      downloaded: 0,
      merged: 0
    })
    const second = applyS3TransferResult(first, {
      scope: 'scope-1',
      startedAt: 5_000,
      at: 6_000,
      uploaded: 2,
      downloaded: 1,
      merged: 0
    })
    expect(second.lastTransfer).toMatchObject({ uploaded: 2, downloaded: 1, at: 6_000 })
    expect(second.lastTransfer?.startedAt).toBe(5_000)
  })

  it('晚到的旧结果不覆盖更新的传输记录', () => {
    const newer = applyS3TransferResult(baseState(), {
      scope: 'scope-1',
      startedAt: 5_000,
      at: 6_000,
      uploaded: 1,
      downloaded: 0,
      merged: 0
    })
    const late = applyS3TransferResult(newer, {
      scope: 'scope-1',
      startedAt: 1_000,
      at: 2_000,
      uploaded: 9,
      downloaded: 0,
      merged: 0
    })
    expect(late.lastTransfer?.at).toBe(6_000)
    expect(late.lastTransfer?.uploaded).toBe(1)
  })

  it('换了目标或工作区（scope 不同）不写进当前状态', () => {
    const state = baseState({ lastTransfer: { uploaded: 1, downloaded: 0, at: 2_000 } })
    const other = applyS3TransferResult(state, {
      scope: 'scope-2',
      startedAt: 5_000,
      at: 6_000,
      uploaded: 3,
      downloaded: 0,
      merged: 0
    })
    expect(other.lastTransfer?.at).toBe(2_000)
  })

  it('调度器重建读到旧持久化状态时不回退', () => {
    const current = baseState({
      lastCheck: 9_000,
      lastSuccess: 9_000,
      lastTransfer: { uploaded: 0, downloaded: 0, merged: 1, startedAt: 8_000, at: 9_000 }
    })
    const persisted = baseState({
      lastCheck: 4_000,
      lastSuccess: 4_000,
      lastTransfer: { uploaded: 1, downloaded: 0, at: 3_000 }
    })
    const merged = mergeS3StateMonotonic(current, persisted)
    expect(merged.lastTransfer?.at).toBe(9_000)
    expect(merged.lastCheck).toBe(9_000)
  })

  it('范围不同时直接采用新状态，不把旧范围的时间带过去', () => {
    const current = baseState({ lastCheck: 9_000 })
    const next = baseState({ scope: 'scope-2', lastCheck: 1_000 })
    expect(mergeS3StateMonotonic(current, next).lastCheck).toBe(1_000)
  })
})

describe('调度器重建后的无变化轮次不回退最近成功传输', () => {
  it('重建窗口内记下的真实下载，不会被随后的空检查拉回旧值', async () => {
    const persisted = baseState({
      lastCheck: 3_500,
      lastSuccess: 3_500,
      lastTransfer: { uploaded: 1, downloaded: 0, at: 3_000 }
    })
    const harness = createProviderHarness(persisted)
    // 重建窗口内聊天轮次真实下载了 1 项（此时模块里还没有调度器）
    harness.publish(
      applyS3TransferResult(harness.state, {
        scope: 'scope-1',
        startedAt: 8_000,
        at: 9_000,
        uploaded: 0,
        downloaded: 1,
        merged: 0
      })
    )
    // 新调度器以合并后的模块状态为起点
    const scheduler = harness.rebuild(harness.state, async () => ({ outcome: 'ok' as const }))
    await scheduler.flush()
    expect(harness.state.lastTransfer).toMatchObject({ downloaded: 1, at: 9_000 })
    expect(harness.state.lastCheck).toBeGreaterThanOrEqual(9_000)
    scheduler.dispose()
  })

  it('仍持有旧快照的发布不会把传输时间拉回旧值', () => {
    const harness = createProviderHarness(
      baseState({
        lastCheck: 9_000,
        lastSuccess: 9_000,
        lastTransfer: { uploaded: 0, downloaded: 1, startedAt: 8_000, at: 9_000 }
      })
    )
    // 调度器实例仍按重建前的快照发布：直接覆盖就会回退。
    harness.publish(
      baseState({
        lastCheck: 9_500,
        lastSuccess: 9_500,
        lastTransfer: { uploaded: 1, downloaded: 0, at: 3_000 }
      })
    )
    expect(harness.state.lastTransfer).toMatchObject({ downloaded: 1, at: 9_000 })
    expect(harness.state.lastCheck).toBe(9_500)
  })

  it('之后真实发生的传输照常刷新', () => {
    const harness = createProviderHarness(
      baseState({
        lastCheck: 9_000,
        lastSuccess: 9_000,
        lastTransfer: { uploaded: 0, downloaded: 1, startedAt: 8_000, at: 9_000 }
      })
    )
    harness.publish(
      applyS3TransferResult(harness.state, {
        scope: 'scope-1',
        startedAt: 12_000,
        at: 13_000,
        uploaded: 2,
        downloaded: 0,
        merged: 0
      })
    )
    expect(harness.state.lastTransfer).toMatchObject({ uploaded: 2, at: 13_000 })
  })
})
