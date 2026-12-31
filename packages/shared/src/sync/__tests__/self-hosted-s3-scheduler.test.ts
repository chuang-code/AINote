import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  S3AutoScheduler,
  s3DeviceState,
  selfHostedScope,
  type S3Report
} from '../self-hosted-s3-scheduler'
import type { S3SyncConfig } from '../../types/version-control.types'

const config: S3SyncConfig = {
  enabled: true,
  target: 's3',
  endpoint: 'http://localhost',
  bucket: 'test',
  path: 'trial',
  accessKey: 'sample',
  secretKey: 'sample',
  region: 'us-east-1'
}

afterEach(() => {
  vi.useRealTimers()
})

describe('自动同步触发不可丢', () => {
  it('暂不可执行时的触发被记住，恢复可执行后自动补跑一次', async () => {
    vi.useFakeTimers()
    const scope = selfHostedScope(config, 'A')
    const run = vi.fn(async (): Promise<S3Report> => ({ outcome: 'ok' }))
    const s = new S3AutoScheduler(s3DeviceState(scope), vi.fn(), run)
    s.aligned()
    s.configure({ enabled: true })
    // 鉴权失败态下 allowed() 为假，这次触发不能丢
    s.state = { ...s.state, phase: 'auth' }
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(3000)
    expect(run).not.toHaveBeenCalled()
    // 恢复可执行（重新对齐）后必须补跑
    s.aligned()
    await vi.advanceTimersByTimeAsync(2000)
    expect(run).toHaveBeenCalledTimes(1)
    s.dispose()
  })

  it('网络退避期间记住触发，退避结束后补跑', async () => {
    vi.useFakeTimers()
    const scope = selfHostedScope(config, 'A')
    const run = vi
      .fn()
      .mockResolvedValueOnce({ outcome: 'network', detail: 'offline' })
      .mockResolvedValue({ outcome: 'ok' })
    const s = new S3AutoScheduler(s3DeviceState(scope), vi.fn(), run)
    s.aligned()
    s.configure({ enabled: true })
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(1)
    // 退避期间到达的触发必须被保留，并在退避结束后补跑
    s.trigger('edit')
    expect(run).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60000)
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2)
    s.dispose()
  })

  it('一轮以人工复核收尾时，待补跑的那一次不会被吞掉', async () => {
    vi.useFakeTimers()
    const scope = selfHostedScope(config, 'A')
    const run = vi
      .fn()
      .mockImplementationOnce(async () => {
        s.trigger('edit')
        return { outcome: 'review', detail: '需要人工确认' }
      })
      .mockResolvedValue({ outcome: 'ok' })
    const s = new S3AutoScheduler(s3DeviceState(scope), vi.fn(), run)
    s.aligned()
    s.configure({ enabled: true })
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(1000)
    expect(run).toHaveBeenCalledTimes(1)
    // 复核收尾后仍要补跑一次，本地保存才能真正上传
    await vi.advanceTimersByTimeAsync(6000)
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(2)
    s.dispose()
  })

  it('关闭同步后不再保留挂起的触发', async () => {
    vi.useFakeTimers()
    const scope = selfHostedScope(config, 'A')
    const run = vi.fn(async (): Promise<S3Report> => ({ outcome: 'ok' }))
    const s = new S3AutoScheduler(s3DeviceState(scope), vi.fn(), run)
    s.aligned()
    s.configure({ enabled: true })
    s.configure({ enabled: false })
    s.trigger('edit')
    await vi.advanceTimersByTimeAsync(3000)
    expect(run).not.toHaveBeenCalled()
    s.dispose()
  })
})
