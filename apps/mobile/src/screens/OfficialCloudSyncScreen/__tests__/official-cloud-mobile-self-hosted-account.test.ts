import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TFunction } from 'i18next'
import React from 'react'
import { BAISHOU_CLOUD_FALLBACK_PLANS, type BaiShouCloudSubscriptionDto } from '@baishou/shared'

// app/ 下的路由文件使用经典 JSX 运行时（无 React 导入），测试内补齐全局 React 引用
;(globalThis as Record<string, unknown>).React = React

const hookSlots: unknown[] = []
let slotCursor = 0

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useRef: (initial: unknown) => {
      const idx = slotCursor++
      if (!(idx in hookSlots)) hookSlots[idx] = { current: initial }
      return hookSlots[idx]
    },
    useState: (initial: unknown) => {
      const idx = slotCursor++
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial
      }
      const setState = (next: unknown) => {
        hookSlots[idx] =
          typeof next === 'function' ? (next as (prev: unknown) => unknown)(hookSlots[idx]) : next
      }
      return [hookSlots[idx], setState]
    },
    useMemo: <T>(factory: () => T) => factory()
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (
      key: string,
      defaultValue?: string | Record<string, unknown>,
      opts?: Record<string, unknown>
    ) => {
      const base = typeof defaultValue === 'string' ? defaultValue : key
      const params = typeof defaultValue === 'object' && defaultValue !== null ? defaultValue : opts
      if (!params) return base
      return base.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(params[k] ?? ''))
    }
  })
}))

vi.mock('lucide-react-native', () => ({
  BookMarked: 'MockIconBookMarked',
  Camera: 'MockIconCamera',
  Pencil: 'MockIconPencil'
}))

vi.mock('@baishou/ui/native', () => ({
  Button: 'MockButton',
  CloudUserTitleBadge: 'MockCloudUserTitleBadge',
  HelpTooltip: 'MockHelpTooltip',
  resolveKeepsakeLeatherTheme: () => ({ accentColor: '#000000' }),
  useNativeTheme: () => ({ isDark: false, colors: {} }),
  useNativeToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() })
}))

vi.mock('../../../services/mobile-baishou-cloud-session.store', () => ({
  mobileBaiShouCloudSessionStore: {
    createApiClient: vi.fn(),
    updateCachedUser: vi.fn(),
    getSessionState: vi.fn()
  }
}))

vi.mock('../OfficialCloudMobileDeletionSection', () => ({
  OfficialCloudMobileDeletionSection: 'MockDeletionSection'
}))
vi.mock('../OfficialCloudMobileAccountPasswordModal', () => ({
  OfficialCloudMobileAccountPasswordModal: 'MockAccountPasswordModal'
}))
vi.mock('../OfficialCloudMobileKeepsakeModal', () => ({
  OfficialCloudMobileKeepsakeModal: 'MockKeepsakeModal'
}))
vi.mock('../OfficialCloudMobileNicknameModal', () => ({
  OfficialCloudMobileNicknameModal: 'MockNicknameModal'
}))

vi.mock('expo-router', () => ({ Redirect: 'Redirect' }))

import { OfficialCloudMobileAccountCard } from '../OfficialCloudMobileAccountCard'
import {
  OfficialCloudMobileUnsubscribedBanner,
  resolveMobileAccountSyncStatusText
} from '../OfficialCloudMobileDownloadHelpContent'
import { buildMobileAccountQuotaRows } from '../official-cloud-quota-help.util'
import OfficialCloudPlansRoute from '../../../../app/settings/official-cloud-plans'

interface ReactEl {
  type: unknown
  props: Record<string, unknown>
}

function isReactEl(node: unknown): node is ReactEl {
  return typeof node === 'object' && node !== null && 'type' in node && 'props' in node
}

function findElements(root: unknown, predicate: (el: ReactEl) => boolean): ReactEl[] {
  const out: ReactEl[] = []
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (!isReactEl(node)) return
    if (predicate(node)) out.push(node)
    walk(node.props.children)
  }
  walk(root)
  return out
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (isReactEl(node)) return collectText(node.props.children)
  return ''
}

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

const selfHostedSub: BaiShouCloudSubscriptionDto = {
  planId: 'personal',
  status: 'active',
  storageQuotaBytes: 5 * GB,
  storageUsedBytes: 1 * GB,
  historyQuotaBytes: 5 * GB,
  historyUsedBytes: 128 * MB,
  historyRetentionDays: 0,
  monthlyDownloadQuotaBytes: 0,
  monthlyDownloadUsedBytes: 0,
  maxDevices: 20,
  maxSingleFileSizeBytes: 50 * MB,
  headRevision: 7,
  currentPeriodEnd: null,
  readonlyPeriodEnd: null,
  frozenPeriodEnd: null
}

const mockColors = {
  bgSurface: '#FFFFFF',
  borderSubtle: '#F1F5F9',
  warning: '#F59E0B',
  textPrimary: '#0F172A',
  textSecondary: '#475569',
  textTertiary: '#94A3B8',
  primary: '#5BA8F5',
  primaryLight: '#E0F2FE',
  error: '#EF4444',
  textOnPrimary: '#FFFFFF'
} as unknown as Parameters<typeof OfficialCloudMobileAccountCard>[0]['colors']

function buildSession(subscriptionStatus: string | null = 'active') {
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
    subscriptionStatus
  } as unknown as Parameters<typeof OfficialCloudMobileAccountCard>[0]['session']
}

function buildOverview(sub: BaiShouCloudSubscriptionDto | null) {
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
    subscription: sub
  } as unknown as Parameters<typeof OfficialCloudMobileAccountCard>[0]['overview']
}

describe('mobile self-hosted account quota rows', () => {
  it('omits the download row when the server reports zero monthly download quota', () => {
    const rows = buildMobileAccountQuotaRows({
      sub: selfHostedSub,
      plans: [],
      activeTier: null,
      t: mockT
    })

    expect(rows.map((row) => row.id)).toEqual(['storage', 'history'])
    expect(rows[0]).toMatchObject({ used: 1 * GB, max: 5 * GB })
    expect(rows[1]).toMatchObject({ used: 128 * MB, max: 5 * GB })
  })

  it('never infers a download row from the official catalog when the catalog is empty', () => {
    const rows = buildMobileAccountQuotaRows({
      sub: { ...selfHostedSub, planId: 'sakura_monthly' },
      plans: [],
      activeTier: 'sakura',
      t: mockT
    })

    expect(rows.map((row) => row.id)).toEqual(['storage', 'history'])
  })

  it('renders the download row from actual fields when a real quota is reported', () => {
    const rows = buildMobileAccountQuotaRows({
      sub: {
        ...selfHostedSub,
        planId: 'sakura_monthly',
        monthlyDownloadQuotaBytes: 1 * GB,
        monthlyDownloadUsedBytes: 512 * MB
      },
      plans: BAISHOU_CLOUD_FALLBACK_PLANS,
      activeTier: 'sakura',
      t: mockT
    })

    expect(rows.map((row) => row.id)).toEqual(['storage', 'download', 'history'])
    expect(rows[1]).toMatchObject({ used: 512 * MB, max: 1 * GB })
  })
})

describe('mobile account sync status text', () => {
  it('shows a neutral administrator hint for abnormal subscription status', () => {
    const text = resolveMobileAccountSyncStatusText({
      subStatus: 'expired_frozen',
      hasRefreshFailure: false,
      isAutoSyncing: false,
      isCloudSwitchOn: true,
      t: mockT
    })

    expect(text).toBe('订阅状态异常 · 请联系管理员')
    expect(text).not.toContain('会员')
    expect(text).not.toContain('续费')
    expect(text).not.toContain('开通')
  })

  it('keeps active sync status texts and syncing placeholder for unknown status', () => {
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
      resolveMobileAccountSyncStatusText({
        subStatus: 'active',
        hasRefreshFailure: false,
        isAutoSyncing: true,
        isCloudSwitchOn: true,
        t: mockT
      })
    ).toBe('官方自动同步中…')
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: 'active',
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('自动云同步未开启')
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: null,
        hasRefreshFailure: false,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('正在同步云端账户与会员状态…')
  })

  it('shows the refresh failure instead of the syncing placeholder when the first overview load failed', () => {
    expect(
      resolveMobileAccountSyncStatusText({
        subStatus: null,
        hasRefreshFailure: true,
        isAutoSyncing: false,
        isCloudSwitchOn: false,
        t: mockT
      })
    ).toBe('刷新账户状态失败')
  })
})

describe('mobile account refresh-failure banner', () => {
  beforeEach(() => {
    hookSlots.length = 0
    slotCursor = 0
  })

  it('shows refresh failure with retry when a cached overview exists', () => {
    const onRefresh = vi.fn()
    const tree = OfficialCloudMobileUnsubscribedBanner({
      hasRefreshFailure: true,
      hasCachedOverview: true,
      isSyncingInitialSub: false,
      overviewError: '网络请求失败',
      refreshing: false,
      colors: mockColors,
      onRefresh
    })

    const text = collectText(tree)
    expect(text).toContain('刷新账户状态失败')
    expect(text).toContain('当前显示的是上次成功获取的账户信息')
    expect(text).toContain('网络请求失败')

    const buttons = findElements(tree, (el) => el.type === 'MockButton')
    expect(buttons).toHaveLength(1)
    expect(collectText(buttons[0])).toContain('刷新状态')
    ;(buttons[0]!.props.onPress as () => void)()
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('uses the offline title when no cached overview exists', () => {
    const tree = OfficialCloudMobileUnsubscribedBanner({
      hasRefreshFailure: true,
      hasCachedOverview: false,
      isSyncingInitialSub: false,
      overviewError: '服务不可用',
      refreshing: false,
      colors: mockColors,
      onRefresh: vi.fn()
    })

    const text = collectText(tree)
    expect(text).toContain('暂无法连接白守云服务')
    expect(text).not.toContain('当前显示的是上次成功获取的账户信息')
    expect(findElements(tree, (el) => el.type === 'MockButton')).toHaveLength(1)
  })

  it('renders nothing when there is no failure and no initial sync in flight', () => {
    const tree = OfficialCloudMobileUnsubscribedBanner({
      hasRefreshFailure: false,
      hasCachedOverview: true,
      isSyncingInitialSub: false,
      overviewError: null,
      refreshing: false,
      colors: mockColors,
      onRefresh: vi.fn()
    })

    expect(tree).toBeNull()
  })
})

describe('mobile account card self-hosted behavior', () => {
  beforeEach(() => {
    hookSlots.length = 0
    slotCursor = 0
  })

  function renderCard(props: Partial<Parameters<typeof OfficialCloudMobileAccountCard>[0]> = {}) {
    slotCursor = 0
    return OfficialCloudMobileAccountCard({
      session: buildSession(),
      overview: buildOverview(selfHostedSub),
      overviewError: null,
      plans: [],
      colors: mockColors,
      isAutoSyncing: false,
      isCloudSwitchOn: true,
      refreshing: false,
      loggingOut: false,
      onRefresh: vi.fn(),
      onLogout: vi.fn(),
      onProfileUpdated: vi.fn(),
      ...props
    })
  }

  it('hides download quota and addon entries for self-hosted subscriptions', () => {
    const text = collectText(renderCard())

    expect(text).toContain('云端加密存储空间')
    expect(text).toContain('历史版本空间')
    expect(text).not.toContain('当月下载流量')
    expect(text).not.toContain('0 B / 0 B')
    expect(text).not.toContain('加油包')
  })

  it('shows refresh failure and retry when a cached overview exists', () => {
    const onRefresh = vi.fn()
    const tree = renderCard({ overviewError: '网络请求失败', onRefresh })

    const bannerEls = findElements(tree, (el) => el.type === OfficialCloudMobileUnsubscribedBanner)
    expect(bannerEls).toHaveLength(1)

    const bannerProps = bannerEls[0]!.props as unknown as Parameters<
      typeof OfficialCloudMobileUnsubscribedBanner
    >[0]
    expect(bannerProps.hasRefreshFailure).toBe(true)
    expect(bannerProps.hasCachedOverview).toBe(true)
    expect(bannerProps.overviewError).toBe('网络请求失败')

    const bannerTree = OfficialCloudMobileUnsubscribedBanner(bannerProps)
    const bannerText = collectText(bannerTree)
    expect(bannerText).toContain('刷新账户状态失败')
    expect(bannerText).toContain('当前显示的是上次成功获取的账户信息')
    expect(bannerText).toContain('网络请求失败')

    const retryButtons = findElements(
      bannerTree,
      (el) => el.type === 'MockButton' && collectText(el).includes('刷新状态')
    )
    expect(retryButtons).toHaveLength(1)
    ;(retryButtons[0]!.props.onPress as () => void)()
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('shows the refresh failure instead of a stuck syncing state on the first overview load', () => {
    const tree = renderCard({
      session: buildSession(null),
      overview: buildOverview(null),
      overviewError: '服务不可用'
    })
    const text = collectText(tree)

    expect(text).toContain('刷新账户状态失败')
    expect(text).not.toContain('正在同步云端账户与会员状态…')

    const bannerEls = findElements(tree, (el) => el.type === OfficialCloudMobileUnsubscribedBanner)
    expect(bannerEls).toHaveLength(1)
    const bannerProps = bannerEls[0]!.props as unknown as Parameters<
      typeof OfficialCloudMobileUnsubscribedBanner
    >[0]
    expect(bannerProps.hasRefreshFailure).toBe(true)
    expect(bannerProps.hasCachedOverview).toBe(false)
    expect(collectText(OfficialCloudMobileUnsubscribedBanner(bannerProps))).toContain(
      '暂无法连接白守云服务'
    )
  })

  it('shows a neutral administrator hint for abnormal subscription status', () => {
    const tree = renderCard({
      session: buildSession('expired_frozen'),
      overview: buildOverview({ ...selfHostedSub, status: 'expired_frozen' })
    })
    const text = collectText(tree)

    expect(text).toContain('订阅状态异常 · 请联系管理员')
    expect(text).toContain('当前账户订阅状态异常，请联系服务管理员处理。')
    expect(text).not.toContain('续费')
    expect(text).not.toContain('开通')
  })
})

describe('mobile official cloud plans route', () => {
  it('redirects the legacy plans route back to the official cloud screen', () => {
    const tree = OfficialCloudPlansRoute()

    expect(isReactEl(tree)).toBe(true)
    expect((tree as ReactEl).type).toBe('Redirect')
    expect((tree as ReactEl).props.href).toBe('/settings/official-cloud')
  })
})
