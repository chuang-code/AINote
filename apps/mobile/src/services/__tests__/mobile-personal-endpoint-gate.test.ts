import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BaiShouCloudUserDto } from '@baishou/shared'

const memoryStorage = new Map<string, string>()

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => memoryStorage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      memoryStorage.set(key, value)
    }),
    removeItem: vi.fn(async (key: string) => {
      memoryStorage.delete(key)
    })
  }
}))

vi.mock('../../constants/personal-build-flag', () => ({ IS_PERSONAL_BUILD: true }))

import {
  MOBILE_CLOUD_SESSION_STORAGE_KEY,
  encodeMobileCloudSessionEnvelope
} from '../mobile-baishou-cloud-session.cipher'
import { mobileBaiShouCloudSessionStore } from '../mobile-baishou-cloud-session.store'

const USER: BaiShouCloudUserDto = {
  id: 'user-alpha-01',
  email: 'test@example.com',
  nickname: 'Alpha',
  avatarUrl: null,
  hasE2eeMasterKey: true
}

const ENDPOINT_REQUIRED_MESSAGE = '请先在高级连接设置中填写并保存自建服务器地址'

describe('mobile personal build explicit endpoint gate', () => {
  beforeEach(() => {
    memoryStorage.clear()
    mobileBaiShouCloudSessionStore.resetCacheForTesting()
  })

  it('starts unconfirmed on a fresh install and refuses to persist an auth session', async () => {
    const state = await mobileBaiShouCloudSessionStore.getSessionState()
    expect(state.apiBaseUrlExplicit).toBe(false)
    expect(await mobileBaiShouCloudSessionStore.isApiBaseUrlExplicit()).toBe(false)

    await expect(
      mobileBaiShouCloudSessionStore.saveAuthSession({
        accessToken: 'access-token',
        refreshToken: 'refresh-token',
        user: USER
      })
    ).rejects.toThrow('请先在高级连接设置中填写并保存自建服务器地址')
  })

  it('allows auth only after the user explicitly saves a self-hosted address', async () => {
    await mobileBaiShouCloudSessionStore.setApiBaseUrl('https://self.example.org', {
      forceSwitch: true
    })
    expect(await mobileBaiShouCloudSessionStore.isApiBaseUrlExplicit()).toBe(false)

    const state = await mobileBaiShouCloudSessionStore.setApiBaseUrl('https://self.example.org', {
      forceSwitch: true,
      explicit: true
    })
    expect(state.apiBaseUrlExplicit).toBe(true)

    const session = await mobileBaiShouCloudSessionStore.saveAuthSession({
      apiBaseUrl: 'https://self.example.org',
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      user: USER
    })
    expect(session.loggedIn).toBe(true)
    expect(session.apiBaseUrl).toBe('https://self.example.org')
  })

  it('keeps legacy sessions without the marker confirmed, including address and login state', async () => {
    const encoded = await encodeMobileCloudSessionEnvelope({
      apiBaseUrl: 'https://self.example.org',
      deviceId: 'mobile-android-legacy',
      user: USER,
      accessToken: 'legacy-access',
      refreshToken: 'legacy-refresh',
      accessTokenExpiresAt: null,
      dekHex: 'a'.repeat(64),
      dekHexByScope: {},
      keyEnvelopeByScope: {},
      ordersByUserId: {},
      userExplicitlyDisabledSyncByUserId: {},
      lastSyncedAtByUserId: {},
      lastSyncSummaryByUserId: {},
      subscriptionStatusByUserId: {},
      workspacesByUserId: {},
      rootOwnersByPath: {}
    })
    const disk = JSON.parse(encoded) as Record<string, unknown>
    delete disk.apiBaseUrlExplicit
    memoryStorage.set(MOBILE_CLOUD_SESSION_STORAGE_KEY, JSON.stringify(disk))
    mobileBaiShouCloudSessionStore.resetCacheForTesting()

    const state = await mobileBaiShouCloudSessionStore.getSessionState()
    expect(state.apiBaseUrlExplicit).toBe(true)
    expect(state.apiBaseUrl).toBe('https://self.example.org')
    expect(state.loggedIn).toBe(true)
    expect(await mobileBaiShouCloudSessionStore.isApiBaseUrlExplicit()).toBe(true)
    expect(mobileBaiShouCloudSessionStore.isPersonalEndpointBlocked()).toBe(false)
    expect(() => mobileBaiShouCloudSessionStore.createApiClient()).not.toThrow()
  })

  it('refuses client factories and token refresh before confirmation, without any request', async () => {
    const originalFetch = globalThis.fetch
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      await mobileBaiShouCloudSessionStore.getSessionState()

      expect(mobileBaiShouCloudSessionStore.isPersonalEndpointBlocked()).toBe(true)
      expect(() => mobileBaiShouCloudSessionStore.createApiClient()).toThrow(
        ENDPOINT_REQUIRED_MESSAGE
      )
      expect(() => mobileBaiShouCloudSessionStore.createDetachedLogoutClient()).toThrow(
        ENDPOINT_REQUIRED_MESSAGE
      )
      await expect(mobileBaiShouCloudSessionStore.ensureFreshAccessToken()).rejects.toThrow(
        ENDPOINT_REQUIRED_MESSAGE
      )
      await expect(mobileBaiShouCloudSessionStore.refreshAccessTokenViaServer()).rejects.toThrow(
        ENDPOINT_REQUIRED_MESSAGE
      )
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('allows requests again once the user explicitly saved a self-hosted address', async () => {
    await mobileBaiShouCloudSessionStore.setApiBaseUrl('https://self.example.org', {
      forceSwitch: true,
      explicit: true
    })

    expect(mobileBaiShouCloudSessionStore.isPersonalEndpointBlocked()).toBe(false)
    expect(() => mobileBaiShouCloudSessionStore.createApiClient()).not.toThrow()
  })

  it('blocks the incremental sync API before confirmation without any fetch', async () => {
    const { requestBaiShouSyncApi } =
      await import('../mobile-incremental-cloud-baishou-http.helper')
    const fetchWithAbort = vi.fn()

    await expect(
      requestBaiShouSyncApi({ config: {}, fetchWithAbort } as never, 'GET', '/v1/sync/head')
    ).rejects.toThrow(ENDPOINT_REQUIRED_MESSAGE)
    expect(fetchWithAbort).not.toHaveBeenCalled()
  })
})
