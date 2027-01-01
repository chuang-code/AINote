import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  BaiShouCloudAccountOverviewDto,
  BaiShouCloudSessionStateDto,
  BaiShouCloudSubscriptionDto
} from '@baishou/shared'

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
  ),
  Button: ({
    children,
    isLoading: _isLoading,
    variant: _variant,
    size: _size,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    isLoading?: boolean
    variant?: string
    size?: string
  }) => <button {...rest}>{children}</button>,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn(), showInfo: vi.fn() })
}))

vi.mock('@baishou/ui/desktop/CloudUserTitleBadge', () => ({
  CloudUserTitleBadge: () => <span data-testid="cloud-user-title-badge" />
}))

vi.mock('../official-cloud/OfficialCloudAccountPasswordModal', () => ({
  OfficialCloudAccountPasswordModal: () => null
}))

vi.mock('../official-cloud/OfficialCloudKeepsakeModal', () => ({
  OfficialCloudKeepsakeModal: () => null
}))

import { OfficialCloudAccountHeader } from '../official-cloud/OfficialCloudAccountHeader'
import { OfficialCloudQuotaCard } from '../official-cloud/OfficialCloudQuotaCard'

const GB = 1024 * 1024 * 1024

function buildSelfHostedSubscription(
  overrides: Partial<BaiShouCloudSubscriptionDto> = {}
): BaiShouCloudSubscriptionDto {
  return {
    planId: 'personal',
    status: 'active',
    storageQuotaBytes: 5 * GB,
    storageUsedBytes: 1 * GB,
    historyQuotaBytes: 5 * GB,
    historyUsedBytes: 128 * 1024 * 1024,
    historyRetentionDays: 0,
    monthlyDownloadQuotaBytes: 0,
    monthlyDownloadUsedBytes: 0,
    maxDevices: 20,
    maxSingleFileSizeBytes: 50 * 1024 * 1024,
    headRevision: 7,
    currentPeriodEnd: null,
    readonlyPeriodEnd: null,
    frozenPeriodEnd: null,
    ...overrides
  }
}

function buildOverview(
  subOverrides: Partial<BaiShouCloudSubscriptionDto> = {}
): BaiShouCloudAccountOverviewDto {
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
    subscription: buildSelfHostedSubscription(subOverrides)
  }
}

function buildSession(
  overrides: Partial<BaiShouCloudSessionStateDto> = {}
): BaiShouCloudSessionStateDto {
  return {
    apiBaseUrl: 'http://127.0.0.1:3100',
    loggedIn: true,
    unlocked: true,
    deviceId: 'device-1',
    user: {
      id: 'user-demo',
      email: 'user@example.com',
      nickname: 'Alice',
      avatarUrl: null,
      hasE2eeMasterKey: true
    },
    subscriptionStatus: 'active',
    ...overrides
  }
}

describe('self-hosted official cloud quota card', () => {
  afterEach(() => {
    cleanup()
  })

  it('hides download quota and addon entries when the server reports zero monthly download quota', () => {
    const { container } = render(<OfficialCloudQuotaCard overview={buildOverview()} plans={[]} />)

    expect(screen.getByText('云端加密存储空间')).toBeTruthy()
    expect(screen.getByText('历史版本空间')).toBeTruthy()
    expect(screen.queryByText('当月下载流量')).toBeNull()
    expect(screen.queryByTestId('quota-help-tooltip')).toBeNull()
    expect(container.textContent).not.toContain('0 B / 0 B')
    expect(container.textContent).not.toContain('加油包')
    expect(container.textContent).toContain('1 GB / 5 GB')
    expect(container.textContent).toContain('128 MB / 5 GB')
  })

  it('still renders download quota from actual fields when the server reports a real quota', () => {
    const overview = buildOverview({
      planId: 'sakura_monthly',
      monthlyDownloadQuotaBytes: 1 * GB,
      monthlyDownloadUsedBytes: 512 * 1024 * 1024
    })
    const { container } = render(<OfficialCloudQuotaCard overview={overview} plans={[]} />)

    expect(screen.getByText('当月下载流量')).toBeTruthy()
    expect(container.textContent).toContain('512 MB / 1 GB')
    const tooltip = screen.getByTestId('quota-help-tooltip')
    expect(tooltip.textContent).toContain('当月套餐流量：已用 512 MB / 1 GB')
    expect(tooltip.textContent).toContain('流量加油包：当前未叠加加油包')
    expect(tooltip.textContent).not.toContain('加购')
  })
})

describe('self-hosted official cloud account header', () => {
  afterEach(() => {
    cleanup()
  })

  it('shows refresh failure with retry even when a cached overview exists', () => {
    const onManualRefresh = vi.fn()
    render(
      <OfficialCloudAccountHeader
        session={buildSession()}
        overview={buildOverview()}
        overviewError="网络请求失败"
        keyStatus={null}
        refreshing={false}
        onRefreshAll={vi.fn()}
        onManualRefresh={onManualRefresh}
        onLoggedOut={vi.fn()}
        embedded
      />
    )

    expect(screen.getByText('刷新账户状态失败')).toBeTruthy()
    expect(screen.getByText(/当前显示的是上次成功获取的账户信息/)).toBeTruthy()
    expect(screen.getByText('网络请求失败')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '刷新状态' }))
    expect(onManualRefresh).toHaveBeenCalledTimes(1)
  })

  it('falls back to the offline title when no cached overview exists', () => {
    render(
      <OfficialCloudAccountHeader
        session={buildSession()}
        overview={null}
        overviewError="服务不可用"
        keyStatus={null}
        refreshing={false}
        onRefreshAll={vi.fn()}
        onLoggedOut={vi.fn()}
        embedded
      />
    )

    expect(screen.getByText('暂无法连接白守云服务')).toBeTruthy()
    expect(screen.queryByText(/当前显示的是上次成功获取的账户信息/)).toBeNull()
    expect(screen.getByRole('button', { name: '刷新状态' })).toBeTruthy()
  })

  it('shows a neutral administrator hint for abnormal subscription status without renew prompts', () => {
    const { container } = render(
      <OfficialCloudAccountHeader
        session={buildSession({ subscriptionStatus: 'expired_frozen' })}
        overview={buildOverview({ status: 'expired_frozen' })}
        overviewError={null}
        keyStatus={null}
        refreshing={false}
        onRefreshAll={vi.fn()}
        onLoggedOut={vi.fn()}
        embedded
      />
    )

    expect(screen.getByText('当前账户订阅状态异常，请联系服务管理员处理。')).toBeTruthy()
    expect(container.textContent).not.toContain('续费')
    expect(container.textContent).not.toContain('开通')
    expect(container.textContent).not.toContain('会员')
  })

  it('renders no error or abnormal hints for a healthy active subscription', () => {
    render(
      <OfficialCloudAccountHeader
        session={buildSession()}
        overview={buildOverview()}
        overviewError={null}
        keyStatus={null}
        refreshing={false}
        onRefreshAll={vi.fn()}
        onLoggedOut={vi.fn()}
        embedded
      />
    )

    expect(screen.queryByText('刷新账户状态失败')).toBeNull()
    expect(screen.queryByText('暂无法连接白守云服务')).toBeNull()
    expect(screen.queryByText('当前账户订阅状态异常，请联系服务管理员处理。')).toBeNull()
  })
})
