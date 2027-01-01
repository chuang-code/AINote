import { describe, expect, it, vi } from 'vitest'
import type { TFunction } from 'i18next'
import React from 'react'
import { BAISHOU_CLOUD_FALLBACK_PLANS, type BaiShouCloudSubscriptionDto } from '@baishou/shared'
;(globalThis as Record<string, unknown>).React = React

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key })
}))

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
    hairlineWidth: 1
  }
}))

vi.mock('lucide-react-native', () => ({
  ChevronRight: 'MockIconChevronRight',
  Clock: 'MockIconClock',
  Smartphone: 'MockIconSmartphone'
}))

vi.mock('@baishou/ui/native', () => ({
  Button: 'MockButton',
  SettingsHelpIconButton: 'MockSettingsHelpIconButton',
  Switch: 'MockSwitch'
}))

vi.mock('../../../components/MobileSyncErrorBanner', () => ({
  MobileSyncErrorBanner: 'MockSyncErrorBanner'
}))

vi.mock('../OfficialCloudMobileHelpModals', () => ({
  OfficialCloudMobileCapabilitiesHelpModal: 'MockCapabilitiesHelpModal'
}))

import { resolveMobileAccountSyncStatusText } from '../OfficialCloudMobileDownloadHelpContent'
import { resolveMobileSyncStatusPillLabel } from '../OfficialCloudMobileSyncControlCard'
import { buildDownloadQuotaHelpBreakdown } from '../official-cloud-quota-help.util'

const mockT = ((
  key: string,
  defaultValue?: string | Record<string, unknown>,
  opts?: Record<string, unknown>
) => {
  const base = typeof defaultValue === 'string' ? defaultValue : key
  const params = typeof defaultValue === 'object' && defaultValue !== null ? defaultValue : opts
  if (!params) return base
  return base.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? ''))
}) as unknown as TFunction

const GB = 1024 * 1024 * 1024
const MB = 1024 * 1024

const baseSub: BaiShouCloudSubscriptionDto = {
  planId: 'sakura_monthly',
  status: 'active',
  storageQuotaBytes: 5 * GB,
  storageUsedBytes: 1 * GB,
  historyQuotaBytes: 5 * GB,
  historyUsedBytes: 128 * MB,
  historyRetentionDays: 30,
  monthlyDownloadQuotaBytes: 1 * GB,
  monthlyDownloadUsedBytes: 512 * MB,
  maxDevices: 20,
  maxSingleFileSizeBytes: 50 * MB,
  headRevision: 7,
  currentPeriodEnd: '2026-12-31T00:00:00.000Z',
  readonlyPeriodEnd: null,
  frozenPeriodEnd: null,
  addonDownloadQuotaBytes: 10 * GB,
  addonDownloadUsedBytes: 2 * GB,
  addonDownloadRemainingBytes: 8 * GB,
  addonDownloadExpiresAt: '2026-12-31T00:00:00.000Z'
}

describe('mobile account subtitle and status pill', () => {
  it('stops claiming an in-flight sync when the first overview refresh failed', () => {
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: null,
        hasRefreshFailure: true,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('刷新账户状态失败')

    expect(
      resolveMobileSyncStatusPillLabel({
        subscriptionStatus: null,
        hasRefreshFailure: true,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('刷新账户状态失败')
  })

  it('keeps the syncing placeholder only while there is no failure', () => {
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: null,
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('正在同步云端账户与会员状态…')

    expect(
      resolveMobileSyncStatusPillLabel({
        subscriptionStatus: null,
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('正在同步云端账户与会员状态…')
  })

  it('uses the neutral administrator hint for every non-active status in both surfaces', () => {
    for (const status of ['expired_readonly', 'expired_frozen', 'expired_purged'] as const) {
      const subtitle = resolveMobileAccountSyncStatusText({
        subStatus: status,
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: true,
        t: mockT
      })
      const pill = resolveMobileSyncStatusPillLabel({
        subscriptionStatus: status,
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: true,
        t: mockT
      })

      for (const text of [subtitle, pill]) {
        expect(text).toBe('订阅状态异常 · 请联系管理员')
        expect(text).not.toContain('续费')
        expect(text).not.toContain('开通')
      }
    }
  })

  it('keeps the active sync states unchanged', () => {
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: 'active',
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: true,
        t: mockT
      })
    ).toBe('自动同步已开启')

    expect(
      resolveMobileSyncStatusPillLabel({
        subscriptionStatus: 'active',
        hasRefreshFailure: false,
        isAutoSyncing: true,
        isCloudSwitchOn: true,
        t: mockT
      })
    ).toBe('官方自动同步中…')

    expect(
      resolveMobileSyncStatusPillLabel({
        subscriptionStatus: 'active',
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('未启用')
  })
})

describe('mobile download quota addon copy', () => {
  it('describes the read-only capped addon without renewal guidance', () => {
    const help = buildDownloadQuotaHelpBreakdown({
      sub: {
        ...baseSub,
        status: 'expired_readonly',
        readonlyPeriodEnd: '2026-12-20T00:00:00.000Z'
      },
      plans: BAISHOU_CLOUD_FALLBACK_PLANS,
      activeTier: 'sakura',
      t: mockT,
      nowMs: Date.parse('2026-12-01T00:00:00.000Z')
    })

    expect(help.addonTone).toBe('warning')
    expect(help.addonLine).toContain('当前可下载至')
    expect(help.inlineAddonRiskNote).toContain('当前可下载至')
    for (const text of [help.addonLine, help.inlineAddonRiskNote ?? '']) {
      expect(text).not.toContain('续费')
      expect(text).not.toContain('会员')
    }
  })

  it('points the paused addon at the service administrator', () => {
    const help = buildDownloadQuotaHelpBreakdown({
      sub: {
        ...baseSub,
        status: 'expired_frozen',
        readonlyPeriodEnd: '2026-12-20T00:00:00.000Z'
      },
      plans: BAISHOU_CLOUD_FALLBACK_PLANS,
      activeTier: 'sakura',
      t: mockT,
      nowMs: Date.parse('2026-12-25T00:00:00.000Z')
    })

    expect(help.addonTone).toBe('paused')
    expect(help.addonLine).toContain('暂停使用')
    expect(help.addonLine).toContain('服务管理员')
    expect(help.addonLine).not.toContain('续费')
    expect(help.addonLine).not.toContain('会员')
  })
})
