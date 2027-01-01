import { describe, expect, it } from 'vitest'
import {
  BAISHOU_CLOUD_FALLBACK_PLANS,
  resolveBaiShouCloudDownloadQuotaState,
  shouldShowBaiShouCloudDownloadQuota,
  type BaiShouCloudSubscriptionDto
} from '../../index'

const GB = 1024 * 1024 * 1024
const SAKURA_PLAN = BAISHOU_CLOUD_FALLBACK_PLANS.find((p) => p.planId === 'sakura_monthly')!

function makeSub(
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

describe('self-hosted subscription download quota resolution', () => {
  it('never infers official plan quotas when the plan catalog is empty', () => {
    const sub = makeSub({
      planId: SAKURA_PLAN.planId,
      monthlyDownloadQuotaBytes: SAKURA_PLAN.monthlyDownloadQuotaBytes + 10 * GB,
      monthlyDownloadUsedBytes: 512 * 1024 * 1024
    })

    expect(resolveBaiShouCloudDownloadQuotaState(sub, [])).toEqual({
      hasIndependentAddon: false,
      addonQuotaBytes: 0,
      addonUsedBytes: 0,
      addonRemainingBytes: 0,
      addonExpiresAt: null,
      legacyExtraAddonBytes: 0
    })

    // 显式传入官方目录时仍可做旧版叠加推导（兼容逻辑保留）
    expect(
      resolveBaiShouCloudDownloadQuotaState(sub, BAISHOU_CLOUD_FALLBACK_PLANS).legacyExtraAddonBytes
    ).toBe(10 * GB)
  })

  it('keeps independent addon accounting from actual subscription fields without a catalog', () => {
    const sub = makeSub({
      addonDownloadQuotaBytes: 10 * GB,
      addonDownloadUsedBytes: 2 * GB,
      addonDownloadRemainingBytes: 8 * GB,
      addonDownloadExpiresAt: '2026-12-20T00:00:00.000Z'
    })

    expect(resolveBaiShouCloudDownloadQuotaState(sub, [])).toEqual({
      hasIndependentAddon: true,
      addonQuotaBytes: 10 * GB,
      addonUsedBytes: 2 * GB,
      addonRemainingBytes: 8 * GB,
      addonExpiresAt: '2026-12-20T00:00:00.000Z',
      legacyExtraAddonBytes: 0
    })
  })

  it('hides download quota for self-hosted services that report zero monthly download quota', () => {
    const selfHosted = makeSub()
    expect(shouldShowBaiShouCloudDownloadQuota(selfHosted, [])).toBe(false)
    expect(shouldShowBaiShouCloudDownloadQuota(selfHosted, BAISHOU_CLOUD_FALLBACK_PLANS)).toBe(
      false
    )
    expect(shouldShowBaiShouCloudDownloadQuota(null, [])).toBe(false)

    const withQuota = makeSub({
      planId: SAKURA_PLAN.planId,
      monthlyDownloadQuotaBytes: SAKURA_PLAN.monthlyDownloadQuotaBytes
    })
    expect(shouldShowBaiShouCloudDownloadQuota(withQuota, [])).toBe(true)
    expect(shouldShowBaiShouCloudDownloadQuota(withQuota, BAISHOU_CLOUD_FALLBACK_PLANS)).toBe(true)

    const addonOnly = makeSub({ addonDownloadQuotaBytes: 10 * GB })
    expect(shouldShowBaiShouCloudDownloadQuota(addonOnly, [])).toBe(true)
  })
})
