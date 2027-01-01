import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@baishou/ui/native', () => ({
  launchAvatarImageLibraryAsync: vi.fn(),
  requestAvatarLibraryPermission: vi.fn()
}))

import {
  formatOfficialCloudBytes,
  formatOfficialCloudDeviceIp,
  resolvePlanActionKind
} from '../official-cloud-mobile.utils'
import { buildMobileAccountQuotaRows } from '../official-cloud-quota-help.util'
import { BAISHOU_CLOUD_FALLBACK_PLANS } from '@baishou/shared'

const here = dirname(fileURLToPath(import.meta.url))
const screenDir = join(here, '..')
const screensDir = join(screenDir, '..')
const providersDir = join(screensDir, '..', 'providers')
const servicesDir = join(screensDir, '..', 'services')

const readScreenFile = (name: string) => readFileSync(join(screenDir, name), 'utf8')
const mockT = ((_k: string, fallback?: string, opts?: Record<string, unknown>) => {
  if (!fallback) return _k
  if (!opts) return fallback
  return fallback.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(opts[k] ?? ''))
}) as unknown as Parameters<typeof formatOfficialCloudDeviceIp>[1]

describe('OfficialCloudSyncScreen Round 4 mobile overhaul (#1-#6, #8, #10, #11, #20-#26)', () => {
  it('#1 & #6 eliminates "锁死"/"先上锁" wording and removes all heavy bgSurfaceNormal inner blocks across OfficialCloudSyncScreen', () => {
    const files = readdirSync(screenDir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'))
    expect(files.length).toBeGreaterThan(8)
    for (const file of files) {
      const src = readScreenFile(file)
      expect(src, `${file} still contains 锁死`).not.toContain('锁死')
      expect(src, `${file} still contains 先上锁`).not.toContain('先上锁')
      expect(src, `${file} still uses heavy bgSurfaceNormal`).not.toContain('bgSurfaceNormal')
    }
  })

  it('#2, #3, #4, #25 AccountCard supports independent cloud avatar upload, hides deviceId/URL debug info, shows 2 clean quota bars, and provides subscribe jump', () => {
    const accountSrc = readScreenFile('OfficialCloudMobileAccountCard.tsx')
    expect(accountSrc).toContain('pickAndCompressOfficialCloudAvatarDataUrl')
    expect(accountSrc).toContain('updateProfile({ avatarUrl: picked.dataUrl })')
    expect(accountSrc).toContain('buildMobileAccountQuotaRows')
    expect(accountSrc).not.toContain('onJumpToPlans')
    expect(accountSrc).not.toContain('account_device_id')
    expect(accountSrc).not.toContain('本机标识')

    const quotaRows = buildMobileAccountQuotaRows({
      sub: {
        planId: 'sakura_monthly',
        status: 'active',
        storageQuotaBytes: 100,
        storageUsedBytes: 10,
        historyQuotaBytes: 200,
        historyUsedBytes: 20,
        historyRetentionDays: 30,
        monthlyDownloadQuotaBytes: 300,
        monthlyDownloadUsedBytes: 30,
        maxDevices: 3,
        maxSingleFileSizeBytes: 1024,
        headRevision: 1,
        currentPeriodEnd: null,
        readonlyPeriodEnd: null,
        frozenPeriodEnd: null
      },
      plans: BAISHOU_CLOUD_FALLBACK_PLANS,
      activeTier: 'sakura',
      t: mockT
    })
    expect(quotaRows.map((row) => row.id)).toEqual(['storage', 'download', 'history'])
    expect(quotaRows.map((row) => row.label)).toEqual([
      '云端加密存储空间',
      '当月下载流量',
      '历史版本空间'
    ])
    expect(quotaRows[2]).toMatchObject({ used: 20, max: 200 })

    const plansSrc = `${readScreenFile('OfficialCloudPlansScreen.tsx')}\n${readScreenFile('OfficialCloudMobilePlansCard.tsx')}`
    expect(plansSrc).not.toContain('plan_spec_history')
    expect(plansSrc).not.toContain('quota_history_independent_tag')
  })

  it('#8, #11, #20 LoginView and KeyModal offer endpoint settings, unify top card, clarify password nature, and expose Eye/EyeOff toggle', () => {
    const loginSrc = readScreenFile('OfficialCloudMobileLoginView.tsx')
    expect(loginSrc).toContain('<OfficialCloudMobileLoginDevEndpoint')
    expect(loginSrc).toContain('styles.loginCard')
    expect(loginSrc).toContain('<OfficialCloudMobileHeroSection colors={colors} />')
    expect(loginSrc).toContain('EyeOff')
    expect(loginSrc).toContain('secureTextEntry={!showPassword}')

    const keyModalSrc = `${readScreenFile('OfficialCloudMobileKeyModal.tsx')}\n${readScreenFile('OfficialCloudMobileKeyGuideBlocks.tsx')}`
    expect(keyModalSrc).toContain('这不是手机本地锁屏密码，也不是白守账号登录密码')
    expect(keyModalSrc).toContain('EyeOff')
    expect(keyModalSrc).toContain('secureTextEntry={!showMasterPwd}')
  })

  it('#21, #22, #23, #26 Plan action hierarchy, renewal celebration modal, friendly 127.0.0.1 device IP, crisp borders, and per-channel order caching', () => {
    expect(resolvePlanActionKind('breeze', 'breeze', true)).toBe('renew')
    expect(resolvePlanActionKind('amber', 'breeze', true)).toBe('upgrade')
    expect(resolvePlanActionKind('serene', 'amber', true)).toBe('upgrade')
    expect(resolvePlanActionKind('breeze', 'amber', true)).toBe('switch')
    expect(resolvePlanActionKind('breeze', null, false)).toBe('subscribe')

    expect(formatOfficialCloudDeviceIp('127.0.0.1', mockT)).toBe('本机联调环境 (127.0.0.1)')
    expect(formatOfficialCloudDeviceIp('::1', mockT)).toBe('本机联调环境 (127.0.0.1)')
    expect(formatOfficialCloudDeviceIp('203.0.113.9', mockT)).toBe('IP: 203.0.113.9')
    expect(formatOfficialCloudBytes(104_857_600)).toBe('100 MB')
    expect(formatOfficialCloudBytes(12.5 * 1024 * 1024)).toBe('12.5 MB')
    expect(formatOfficialCloudBytes(1073741824)).toBe('1 GB')
    expect(formatOfficialCloudBytes(1.25 * 1024 ** 3)).toBe('1.25 GB')

    const checkoutSrc = readScreenFile('OfficialCloudMobileCheckoutModal.tsx')
    expect(checkoutSrc).toContain('unifiedOrderRef')
    expect(checkoutSrc).toContain('channelPayUrls')
    expect(checkoutSrc).toContain('outTradeNo: baseSession.outTradeNo')

    const plansSrc = `${readScreenFile('OfficialCloudPlansScreen.tsx')}\n${readScreenFile('OfficialCloudMobilePlansCard.tsx')}`
    expect(plansSrc).toContain('<OfficialCloudMobileCelebrationModal')
    expect(plansSrc).toContain('当前使用中')
    expect(plansSrc).toContain('立即续费')

    const versionsSrc = `${readScreenFile('OfficialCloudVersionsScreen.tsx')}\n${readScreenFile('OfficialCloudVaultPickerModal.tsx')}`
    expect(versionsSrc).toContain('borderColor: selected ? colors.primary : colors.borderControl')
  })

  it('#24 implements automatic Official Cloud sync enablement and silent background auto-sync engine', () => {
    const mainSrc = readScreenFile('OfficialCloudSyncScreen.tsx')
    const storeSrc = readFileSync(
      join(servicesDir, 'mobile-baishou-cloud-session.store.ts'),
      'utf8'
    )
    const autoSyncSrc = readFileSync(join(providersDir, 'useOfficialCloudAutoSync.ts'), 'utf8')

    expect(mainSrc).toContain('hasUserExplicitlyDisabledSync()')
    expect(mainSrc).toContain('setUserExplicitlyDisabledSync(!checked)')
    expect(storeSrc).toContain('subscribeMobileCloudAutoSyncTrigger')
    expect(autoSyncSrc).toContain('subscribeDiaryListSavedPatch')
    expect(autoSyncSrc).toContain('AppState.addEventListener')
    expect(autoSyncSrc).toContain('isPlanSafeForSilentAutoSync')
    expect(autoSyncSrc).toContain('domainMutationBus')

    expect(mainSrc).not.toContain('<OfficialCloudMobileSupportCard')
    expect(mainSrc).not.toContain("router.push('/settings/official-cloud-plans')")

    const celebrateSrc = readScreenFile('OfficialCloudMobileCelebrationModal.tsx')
    expect(celebrateSrc).toContain('resolveMobileTierHeroDisplay')
    expect(celebrateSrc).toContain('expiryPill')
    expect(celebrateSrc).not.toContain('#f472b6')
  })
})
