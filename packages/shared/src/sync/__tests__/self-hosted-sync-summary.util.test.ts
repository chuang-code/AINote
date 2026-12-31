import { describe, expect, it } from 'vitest'
import { formatSelfHostedSyncSummary } from '../self-hosted-sync-summary.util'

const t = (key: string, options?: Record<string, unknown>): string =>
  typeof options?.defaultValue === 'string' ? options.defaultValue : key

describe('自建 S3 同步完成说明', () => {
  it('有传输且仍有挂起时说明本机未被覆盖，并给出处理入口', () => {
    const content = formatSelfHostedSyncSummary({
      uploaded: 2,
      downloaded: 1,
      merged: 0,
      pendingCount: 1,
      t
    })
    expect(content.hasPending).toBe(true)
    expect(content.actionLabel).toBe('查看两版并处理')
    expect(content.message).toContain('其他内容已同步，1 篇日记仍待处理，本机内容未被覆盖。')
    expect(content.message).not.toContain('已按最新修改时间覆盖')
  })

  it('没有传输但仍有挂起时不谎称已完成', () => {
    const content = formatSelfHostedSyncSummary({
      uploaded: 0,
      downloaded: 0,
      merged: 0,
      pendingCount: 2,
      t
    })
    expect(content.hasPending).toBe(true)
    expect(content.message).toContain('本次没有传输，仍有 2 篇日记待处理。')
    expect(content.message).not.toContain('本地与云端数据已保持一致')
  })

  it('自动合并数量单独统计', () => {
    const content = formatSelfHostedSyncSummary({
      uploaded: 0,
      downloaded: 0,
      merged: 3,
      pendingCount: 0,
      t
    })
    expect(content.hasPending).toBe(false)
    expect(content.actionLabel).toBeUndefined()
    expect(content.message).toContain('自动合并 3')
  })

  it('没有挂起且没有传输时才是普通完成', () => {
    const content = formatSelfHostedSyncSummary({
      uploaded: 0,
      downloaded: 0,
      merged: 0,
      pendingCount: 0,
      t
    })
    expect(content.hasPending).toBe(false)
    expect(content.message).toContain('本次同步已完成，本地与云端数据已保持一致。')
  })
})
