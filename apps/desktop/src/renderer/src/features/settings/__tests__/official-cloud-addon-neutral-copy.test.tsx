import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BAISHOU_CLOUD_FALLBACK_PLANS, type BaiShouCloudAccountOverviewDto } from '@baishou/shared'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (
        key: string,
        defaultValue?: string | Record<string, unknown>,
        opts?: Record<string, unknown>
      ) => {
        const base = typeof defaultValue === 'string' ? defaultValue : key
        const params =
          typeof defaultValue === 'object' && defaultValue !== null ? defaultValue : opts
        if (!params) return base
        return base.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? ''))
      }
    })
  }
})

vi.mock('@baishou/ui', () => ({
  HelpTooltip: ({
    content,
    tooltipClassName: _tooltipClassName,
    ...rest
  }: React.HTMLAttributes<HTMLSpanElement> & {
    content?: React.ReactNode
    tooltipClassName?: string
  }) => (
    <span data-testid="quota-help-tooltip" {...rest}>
      {content}
    </span>
  )
}))

import { OfficialCloudQuotaCard } from '../official-cloud/OfficialCloudQuotaCard'

const GB = 1024 * 1024 * 1024

function buildOverview(
  subOverrides: Partial<NonNullable<BaiShouCloudAccountOverviewDto['subscription']>>
): BaiShouCloudAccountOverviewDto {
  const sakuraPlan = BAISHOU_CLOUD_FALLBACK_PLANS.find((p) => p.planId === 'sakura_monthly')!
  return {
    user: {
      id: 'user-demo',
      email: 'user@example.com',
      nickname: 'Alice',
      avatarUrl: null,
      hasE2eeMasterKey: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    },
    activeDeviceCount: 1,
    subscription: {
      planId: sakuraPlan.planId,
      status: 'active',
      storageQuotaBytes: sakuraPlan.storageQuotaBytes,
      storageUsedBytes: 128 * 1024 * 1024,
      historyQuotaBytes: GB,
      historyUsedBytes: 16 * 1024 * 1024,
      historyRetentionDays: 30,
      monthlyDownloadQuotaBytes: sakuraPlan.monthlyDownloadQuotaBytes,
      monthlyDownloadUsedBytes: 512 * 1024 * 1024,
      maxDevices: sakuraPlan.maxDevices,
      maxSingleFileSizeBytes: 50 * 1024 * 1024,
      headRevision: 5,
      currentPeriodEnd: '2026-12-31T00:00:00.000Z',
      readonlyPeriodEnd: null,
      frozenPeriodEnd: null,
      ...subOverrides
    }
  }
}

const addonOverrides = {
  addonDownloadQuotaBytes: 10 * GB,
  addonDownloadUsedBytes: 2 * GB,
  addonDownloadRemainingBytes: 8 * GB,
  addonDownloadExpiresAt: '2026-12-31T00:00:00.000Z'
}

describe('desktop addon lifecycle copy without renewal guidance', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows the read-only capped addon deadline without renewal guidance', () => {
    const overview = buildOverview({
      ...addonOverrides,
      status: 'expired_readonly',
      readonlyPeriodEnd: '2026-12-20T00:00:00.000Z'
    })

    render(
      <OfficialCloudQuotaCard
        overview={overview}
        plans={BAISHOU_CLOUD_FALLBACK_PLANS}
        nowMs={Date.parse('2026-12-01T00:00:00.000Z')}
      />
    )

    const inlineNote = screen.getByTestId('quota-addon-readonly-capped-note').textContent ?? ''
    expect(inlineNote).toContain('当前可下载至')
    expect(inlineNote).not.toContain('续费')
    expect(inlineNote).not.toContain('会员')

    const tooltipText = screen.getByTestId('quota-help-tooltip').textContent ?? ''
    expect(tooltipText).toContain('独立流量加油包：已用 2 GB / 10 GB（剩余 8 GB')
    expect(tooltipText).not.toContain('续费')
    expect(tooltipText).not.toContain('会员')
  })

  it('points the paused addon at the service administrator instead of renewal', () => {
    const overview = buildOverview({
      ...addonOverrides,
      status: 'expired_frozen',
      readonlyPeriodEnd: '2026-12-20T00:00:00.000Z'
    })

    render(
      <OfficialCloudQuotaCard
        overview={overview}
        plans={BAISHOU_CLOUD_FALLBACK_PLANS}
        nowMs={Date.parse('2026-12-25T00:00:00.000Z')}
      />
    )

    const inlineNote = screen.getByTestId('quota-addon-frozen-paused-note').textContent ?? ''
    expect(inlineNote).toContain('暂停使用')
    expect(inlineNote).toContain('服务管理员')
    expect(inlineNote).not.toContain('续费')
    expect(inlineNote).not.toContain('会员')
  })
})
