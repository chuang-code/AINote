import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { app } from 'electron'
import { APP_VERSION_NUMBER } from '../../app-version'
import {
  BaiShouCloudApiClient,
  BaiShouCloudApiError,
  buildBaiShouCloudDekScopeKey,
  isAccessTokenExpired,
  isAccessTokenExpiringSoon,
  normalizeBaiShouCloudApiBaseUrl,
  PERSONAL_CLOUD_ENDPOINT_REQUIRED_MESSAGE,
  resolveAccessTokenExpiresAtMs,
  resolvePersistedDekForUser,
  shouldRevokeBaiShouCloudAuth,
  type BaiShouCloudDeviceMetadata,
  type BaiShouCloudKeyEnvelopeDto,
  type BaiShouCloudOrderRecordDto,
  type BaiShouCloudSessionStateDto,
  type BaiShouCloudSubscriptionStatus,
  type BaiShouCloudUserDto
} from '@baishou/shared'
import { IncrementalBaiShouCloudClient } from './incremental-baishou-cloud.client'
import {
  applyDesktopWorkspaceBinding,
  broadcastDesktopCloudChannel,
  buildDesktopCloudApiClient,
  buildDesktopDetachedLogoutClient,
  buildDesktopIncrementalSyncClient,
  buildSavedDesktopAuthSessionData,
  createEmptySessionData,
  decodeSessionEnvelope,
  encodeSessionEnvelope,
  evaluateDesktopDekReconcile,
  requestDesktopTokenRefresh,
  resolveDesktopCloudApiUrl,
  resolveDesktopPlatform,
  resolveReusableDesktopAccessToken,
  syncActiveDekIntoScopeMap,
  type PersistedCloudSessionData,
  type PersistedCloudSessionEnvelope
} from './baishou-cloud-session.helper'

export type { PersistedCloudSessionData }

const SESSION_FILENAME = 'baishou-cloud-session.enc.json'
const MAX_STORED_ORDERS = 50

/** 自用版构建判定：仅读环境变量，避免会话存储额外依赖 electron app。 */
function isPersonalDesktopBuild(): boolean {
  return (
    process.env.AINOTE_PERSONAL === '1' &&
    process.env.AINOTE_CLOUD_LAB !== '1' &&
    process.env.AINOTE_SANDBOX !== '1'
  )
}

class BaiShouCloudSessionStore {
  private cache: PersistedCloudSessionData | null = null
  private customStoreFilePath: string | null = null
  private refreshInFlight: Promise<string | null> | null = null
  private readonly authClearedListeners = new Set<() => void>()

  onAuthCleared(listener: () => void): () => void {
    this.authClearedListeners.add(listener)
    return () => {
      this.authClearedListeners.delete(listener)
    }
  }

  private notifyAuthCleared(): void {
    for (const fn of this.authClearedListeners) {
      try {
        fn()
      } catch {
        // ignore listener failure
      }
    }
  }

  setCustomStoreFilePathForTesting(filePath: string | null): void {
    this.customStoreFilePath = filePath
    this.cache = null
    this.refreshInFlight = null
  }

  getStoreFilePath(): string {
    if (this.customStoreFilePath) return this.customStoreFilePath
    return path.join(app.getPath('userData'), SESSION_FILENAME)
  }

  getData(): PersistedCloudSessionData {
    if (this.cache) return this.cache
    const filePath = this.getStoreFilePath()
    if (!fs.existsSync(filePath)) {
      this.cache = createEmptySessionData()
      this.saveData(this.cache)
      return this.cache
    }
    try {
      const env = JSON.parse(fs.readFileSync(filePath, 'utf8')) as PersistedCloudSessionEnvelope
      const decoded = decodeSessionEnvelope(env)
      this.cache = decoded.data
      if (decoded.migrated) this.saveData(decoded.data)
    } catch {
      this.cache = createEmptySessionData()
    }
    return this.cache
  }

  private saveData(next: PersistedCloudSessionData): void {
    const synced = syncActiveDekIntoScopeMap(next)
    this.cache = synced
    const filePath = this.getStoreFilePath()
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(encodeSessionEnvelope(synced), null, 2), 'utf8')
  }

  getApiBaseUrl(): string {
    return this.getData().apiBaseUrl
  }

  setApiBaseUrl(apiBaseUrl: string, options?: { explicit?: boolean }): string {
    const normalized = resolveDesktopCloudApiUrl(apiBaseUrl)
    const cur = this.getData()
    const curExplicit = cur.apiBaseUrlExplicit !== false
    const nextExplicit = options?.explicit === true ? true : curExplicit
    if (cur.apiBaseUrl !== normalized) {
      this.saveData({
        ...cur,
        apiBaseUrl: normalized,
        apiBaseUrlExplicit: nextExplicit,
        user: null,
        accessToken: '',
        refreshToken: '',
        accessTokenExpiresAt: null,
        dekHex: ''
      })
      this.notifyAuthCleared()
      this.broadcastSessionUpdated()
    } else if (nextExplicit !== curExplicit) {
      this.saveData({ ...cur, apiBaseUrlExplicit: nextExplicit })
      this.broadcastSessionUpdated()
    }
    return normalized
  }

  isApiBaseUrlExplicit(): boolean {
    return this.getData().apiBaseUrlExplicit !== false
  }

  /** 自用版构建判定（仅读环境变量），供调用方决定是否禁止隐式回填默认上游地址。 */
  isPersonalBuild(): boolean {
    return isPersonalDesktopBuild()
  }

  /** 自用版且服务器地址未经用户显式保存：此时不得向默认上游发起任何请求。 */
  isPersonalEndpointBlocked(): boolean {
    return isPersonalDesktopBuild() && this.getData().apiBaseUrlExplicit === false
  }

  assertPersonalEndpointConfirmed(): void {
    if (this.isPersonalEndpointBlocked()) {
      throw new Error(PERSONAL_CLOUD_ENDPOINT_REQUIRED_MESSAGE)
    }
  }

  getClientVersion(): string {
    let appVersion = APP_VERSION_NUMBER
    try {
      appVersion = app.getVersion() || APP_VERSION_NUMBER
    } catch {
      // fallback in tests
    }
    return appVersion.slice(0, 32)
  }

  getDeviceMetadata(): BaiShouCloudDeviceMetadata {
    const cur = this.getData()
    const host = os.hostname()?.trim() || 'BaiShou Desktop'
    return {
      deviceId: cur.deviceId,
      deviceName: host.slice(0, 64),
      platform: resolveDesktopPlatform(),
      appVersion: this.getClientVersion()
    }
  }

  saveAuthSession(params: {
    apiBaseUrl?: string
    accessToken: string
    refreshToken: string
    expiresInSeconds?: number
    user: BaiShouCloudUserDto
  }): BaiShouCloudSessionStateDto {
    const accessTokenExpiresAt = resolveAccessTokenExpiresAtMs(
      params.accessToken,
      params.expiresInSeconds
    )
    this.saveData(
      buildSavedDesktopAuthSessionData(this.getData(), { ...params, accessTokenExpiresAt })
    )
    this.broadcastSessionUpdated()
    return this.getSessionState()
  }

  updateTokens(accessToken: string, refreshToken: string, expiresInSeconds?: number): void {
    const accessTokenExpiresAt = resolveAccessTokenExpiresAtMs(accessToken, expiresInSeconds)
    this.saveData({ ...this.getData(), accessToken, refreshToken, accessTokenExpiresAt })
  }

  updateUser(user: BaiShouCloudUserDto): void {
    this.saveData({ ...this.getData(), user })
    this.broadcastSessionUpdated()
  }

  setDekHex(dekHex: string): void {
    const cur = this.getData()
    const clean = dekHex.trim().toLowerCase()
    const scopeKey = buildBaiShouCloudDekScopeKey(cur.apiBaseUrl, cur.user?.id)
    const nextMap =
      scopeKey && /^[0-9a-f]{64}$/.test(clean)
        ? { ...cur.dekHexByScope, [scopeKey]: clean }
        : cur.dekHexByScope
    const nextUser = cur.user ? { ...cur.user, hasE2eeMasterKey: true } : null
    this.saveData({ ...cur, dekHex: clean, dekHexByScope: nextMap, user: nextUser })
    this.broadcastSessionUpdated()
  }

  clearCurrentScopeDek(): void {
    const cur = this.getData()
    const scopeKey = buildBaiShouCloudDekScopeKey(cur.apiBaseUrl, cur.user?.id)
    const nextMap = { ...cur.dekHexByScope }
    if (scopeKey) delete nextMap[scopeKey]
    this.saveData({ ...cur, dekHex: '', dekHexByScope: nextMap })
    this.broadcastSessionUpdated()
  }

  reconcileDekWithEnvelope(
    envelope: Pick<BaiShouCloudKeyEnvelopeDto, 'keyVerifyHash'> | null | undefined
  ): { dekHex: string; changed: boolean } {
    const cur = this.getData()
    const decision = evaluateDesktopDekReconcile(cur, envelope)
    if (decision.action === 'save-current') {
      this.saveData(cur)
      return { dekHex: decision.dekHex, changed: false }
    }
    if (decision.action === 'set') {
      this.setDekHex(decision.dekHex)
      return { dekHex: decision.dekHex, changed: true }
    }
    if (decision.action === 'clear') {
      this.clearCurrentScopeDek()
      return { dekHex: '', changed: true }
    }
    return { dekHex: decision.dekHex, changed: decision.changed }
  }

  getDekHex(): string {
    const cur = this.getData()
    if (cur.dekHex.length === 64) return cur.dekHex
    if (cur.accessToken && cur.user?.id) {
      const recovered = resolvePersistedDekForUser(cur.dekHexByScope, cur.apiBaseUrl, cur.user.id)
      if (recovered.length === 64) {
        this.setDekHex(recovered)
        return recovered
      }
    }
    return cur.dekHex
  }

  setCachedKeyEnvelope(envelope: BaiShouCloudKeyEnvelopeDto | null): void {
    const cur = this.getData()
    const scopeKey = buildBaiShouCloudDekScopeKey(cur.apiBaseUrl, cur.user?.id)
    if (!scopeKey) return
    const nextMap = { ...(cur.keyEnvelopeByScope ?? {}) }
    if (envelope) {
      if (JSON.stringify(nextMap[scopeKey]) === JSON.stringify(envelope)) return
      nextMap[scopeKey] = envelope
    } else {
      if (!(scopeKey in nextMap)) return
      delete nextMap[scopeKey]
    }
    this.saveData({ ...cur, keyEnvelopeByScope: nextMap })
  }

  getCachedKeyEnvelope(): BaiShouCloudKeyEnvelopeDto | null {
    const cur = this.getData()
    const scopeKey = buildBaiShouCloudDekScopeKey(cur.apiBaseUrl, cur.user?.id)
    if (!scopeKey) return null
    return cur.keyEnvelopeByScope?.[scopeKey] ?? null
  }

  clearAuth(options?: { keepDek?: boolean; purgeBoundDek?: boolean }): void {
    const syncedCur = syncActiveDekIntoScopeMap(this.getData())
    const nextMap = { ...syncedCur.dekHexByScope }
    if (options?.purgeBoundDek) {
      const scopeKey = buildBaiShouCloudDekScopeKey(syncedCur.apiBaseUrl, syncedCur.user?.id)
      if (scopeKey) delete nextMap[scopeKey]
    }
    this.saveData({
      ...syncedCur,
      user: null,
      accessToken: '',
      refreshToken: '',
      accessTokenExpiresAt: null,
      dekHex: options?.keepDek ? syncedCur.dekHex : '',
      dekHexByScope: nextMap
    })
    this.notifyAuthCleared()
    this.broadcastSessionUpdated()
  }

  getSubscriptionStatus(): BaiShouCloudSubscriptionStatus | null {
    const cur = this.getData()
    return cur.user?.id ? (cur.subscriptionStatusByUserId[cur.user.id] ?? null) : null
  }

  setSubscriptionStatus(status: BaiShouCloudSubscriptionStatus | null): void {
    const cur = this.getData()
    const uid = cur.user?.id
    if (!uid || (cur.subscriptionStatusByUserId[uid] ?? null) === status) return
    this.saveData({
      ...cur,
      subscriptionStatusByUserId: { ...cur.subscriptionStatusByUserId, [uid]: status }
    })
    this.broadcastSessionUpdated()
  }

  getUserExplicitlyDisabledSync(): boolean {
    const cur = this.getData()
    return cur.user?.id ? Boolean(cur.userExplicitlyDisabledSyncByUserId[cur.user.id]) : false
  }

  setUserExplicitlyDisabledSync(disabled: boolean): void {
    const cur = this.getData()
    const uid = cur.user?.id
    if (!uid) return
    this.saveData({
      ...cur,
      userExplicitlyDisabledSyncByUserId: {
        ...cur.userExplicitlyDisabledSyncByUserId,
        [uid]: disabled
      }
    })
    this.broadcastSessionUpdated()
  }

  getLastSyncedAt(): string | null {
    const cur = this.getData()
    return cur.user?.id ? (cur.lastSyncedAtByUserId[cur.user.id] ?? null) : null
  }

  setLastSyncedAt(iso: string): void {
    const cur = this.getData()
    const uid = cur.user?.id
    if (!uid) return
    this.saveData({
      ...cur,
      lastSyncedAtByUserId: { ...cur.lastSyncedAtByUserId, [uid]: iso }
    })
  }

  getSessionState(): BaiShouCloudSessionStateDto {
    const dekHex = this.getDekHex()
    const cur = this.getData()
    return {
      apiBaseUrl: cur.apiBaseUrl,
      apiBaseUrlExplicit: cur.apiBaseUrlExplicit !== false,
      loggedIn: Boolean(cur.accessToken && cur.user),
      unlocked: Boolean(cur.accessToken && dekHex.length === 64),
      deviceId: cur.deviceId,
      user: cur.user,
      subscriptionStatus: this.getSubscriptionStatus(),
      userExplicitlyDisabledSync: this.getUserExplicitlyDisabledSync(),
      lastSyncedAt: this.getLastSyncedAt()
    }
  }

  isSyncReady(expectedApiBaseUrl?: string | null): boolean {
    const dekHex = this.getDekHex()
    const cur = this.getData()
    if (!cur.accessToken || dekHex.length !== 64) return false
    if (expectedApiBaseUrl) {
      return normalizeBaiShouCloudApiBaseUrl(expectedApiBaseUrl) === cur.apiBaseUrl
    }
    return true
  }

  upsertOrderRecord(record: BaiShouCloudOrderRecordDto): void {
    const cur = this.getData()
    const uid = cur.user?.id || 'anonymous'
    const filtered = (cur.ordersByUserId[uid] ?? []).filter(
      (item) => item.outTradeNo !== record.outTradeNo
    )
    const nextList = [record, ...filtered].slice(0, MAX_STORED_ORDERS)
    this.saveData({ ...cur, ordersByUserId: { ...cur.ordersByUserId, [uid]: nextList } })
  }

  listOrderRecords(): BaiShouCloudOrderRecordDto[] {
    const cur = this.getData()
    return [...(cur.ordersByUserId[cur.user?.id || 'anonymous'] ?? [])]
  }

  recordWorkspaceBinding(rootPath: string, user: Pick<BaiShouCloudUserDto, 'id' | 'email'>): void {
    const next = applyDesktopWorkspaceBinding(this.getData(), rootPath, user)
    if (next) this.saveData(next)
  }

  broadcastSessionUpdated(): void {
    broadcastDesktopCloudChannel('baishouCloud:session-updated', this.getSessionState())
  }

  broadcastAuthRevoked(reason: { status?: number; code: string; message: string }): void {
    if (!shouldRevokeBaiShouCloudAuth(reason.status ?? 401, reason.code)) return
    const isDeviceRevoked = (reason.code || '').trim().toUpperCase() === 'DEVICE_REVOKED'
    this.clearAuth({ keepDek: false, purgeBoundDek: isDeviceRevoked })
    broadcastDesktopCloudChannel('baishouCloud:auth-revoked', {
      code: reason.code,
      message: reason.message
    })
  }

  async refreshAccessTokenViaServer(
    overrideBaseUrl?: string,
    failedAccessToken?: string,
    fetchImpl?: typeof fetch
  ): Promise<string | null> {
    this.assertPersonalEndpointConfirmed()
    const cur = this.getData()
    if (overrideBaseUrl && resolveDesktopCloudApiUrl(overrideBaseUrl) !== cur.apiBaseUrl)
      throw new Error('同步服务器已切换，请重新登录')
    const reusable = resolveReusableDesktopAccessToken(cur, failedAccessToken)
    if (reusable) return reusable
    if (!cur.refreshToken) return null
    if (!this.refreshInFlight) {
      this.refreshInFlight = (async () => {
        try {
          const latest = this.getData()
          if (latest.apiBaseUrl !== cur.apiBaseUrl) return null
          const latestReusable = resolveReusableDesktopAccessToken(latest, failedAccessToken)
          if (latestReusable) return latestReusable
          if (!latest.refreshToken) return null
          const targetUserId = latest.user?.id ?? null
          const refreshed = await requestDesktopTokenRefresh({
            apiBaseUrl: overrideBaseUrl || latest.apiBaseUrl,
            refreshToken: latest.refreshToken,
            deviceId: latest.deviceId,
            clientVersion: this.getClientVersion(),
            fetchImpl
          })
          const after = this.getData()
          if (
            !after.refreshToken ||
            after.refreshToken !== latest.refreshToken ||
            after.apiBaseUrl !== latest.apiBaseUrl ||
            (targetUserId && after.user?.id !== targetUserId)
          ) {
            return null
          }
          this.updateTokens(
            refreshed.accessToken,
            refreshed.refreshToken,
            refreshed.expiresInSeconds
          )
          return refreshed.accessToken
        } finally {
          this.refreshInFlight = null
        }
      })()
    }
    return this.refreshInFlight
  }

  async ensureFreshAccessToken(
    overrideBaseUrl?: string,
    fetchImpl?: typeof fetch
  ): Promise<string> {
    this.assertPersonalEndpointConfirmed()
    const cur = this.getData()
    if (overrideBaseUrl && resolveDesktopCloudApiUrl(overrideBaseUrl) !== cur.apiBaseUrl)
      throw new Error('同步服务器已切换，请重新登录')
    const currentToken = (cur.accessToken || '').trim()
    if (!currentToken && !cur.refreshToken) return ''
    if (currentToken && !isAccessTokenExpiringSoon(currentToken, cur.accessTokenExpiresAt)) {
      return currentToken
    }
    if (!cur.refreshToken) return currentToken
    try {
      const refreshed = await this.refreshAccessTokenViaServer(
        overrideBaseUrl,
        currentToken || undefined,
        fetchImpl
      )
      if (refreshed) return refreshed
      return !isAccessTokenExpired(currentToken, cur.accessTokenExpiresAt) ? currentToken : ''
    } catch (err) {
      if (
        err instanceof BaiShouCloudApiError &&
        shouldRevokeBaiShouCloudAuth(err.status, err.code)
      ) {
        this.broadcastAuthRevoked({ status: err.status, code: err.code, message: err.message })
        throw err
      }
      if (currentToken && !isAccessTokenExpired(currentToken, cur.accessTokenExpiresAt)) {
        return currentToken
      }
      throw err
    }
  }

  createDetachedLogoutClient(
    overrideBaseUrl?: string,
    options?: { fetchImpl?: typeof fetch; timeoutMs?: number }
  ): BaiShouCloudApiClient | null {
    this.assertPersonalEndpointConfirmed()
    const cur = this.getData()
    if (overrideBaseUrl && resolveDesktopCloudApiUrl(overrideBaseUrl) !== cur.apiBaseUrl)
      throw new Error('同步服务器已切换，请重新登录')
    return buildDesktopDetachedLogoutClient({
      apiBaseUrl: overrideBaseUrl || cur.apiBaseUrl,
      snapshotToken: cur.accessToken || '',
      clientVersion: this.getClientVersion(),
      fetchImpl: options?.fetchImpl,
      timeoutMs: options?.timeoutMs
    })
  }

  createApiClient(
    overrideBaseUrl?: string,
    options?: { fetchImpl?: typeof fetch }
  ): BaiShouCloudApiClient {
    this.assertPersonalEndpointConfirmed()
    return buildDesktopCloudApiClient({
      apiBaseUrl: overrideBaseUrl || this.getApiBaseUrl(),
      getBaseUrl: () => overrideBaseUrl || this.getApiBaseUrl(),
      clientVersion: this.getClientVersion(),
      getAccessToken: () => this.ensureFreshAccessToken(overrideBaseUrl, options?.fetchImpl),
      onTokenRefresh: (failedToken) =>
        this.refreshAccessTokenViaServer(overrideBaseUrl, failedToken, options?.fetchImpl),
      onAuthRevoked: (reason) => this.broadcastAuthRevoked(reason),
      fetchImpl: options?.fetchImpl
    })
  }

  createIncrementalSyncClient(
    overrideBaseUrl?: string,
    fallbackToken?: string,
    fallbackDek?: string
  ): IncrementalBaiShouCloudClient {
    this.assertPersonalEndpointConfirmed()
    const dekHex = this.getDekHex()
    const cur = this.getData()
    const baseUrl = resolveDesktopCloudApiUrl(overrideBaseUrl || cur.apiBaseUrl)
    if (baseUrl !== cur.apiBaseUrl && (cur.accessToken || dekHex))
      throw new Error('同步服务器已切换，请重新登录')
    return buildDesktopIncrementalSyncClient({
      baseUrl,
      initialToken: cur.accessToken || fallbackToken || '',
      dekHex: dekHex || fallbackDek || '',
      clientVersion: this.getClientVersion(),
      getAccessToken: async () => {
        const latest = this.getData()
        if (latest.user || latest.accessToken || latest.refreshToken) {
          return await this.ensureFreshAccessToken(baseUrl)
        }
        return fallbackToken || ''
      },
      onTokenRefresh: (failedToken) => this.refreshAccessTokenViaServer(baseUrl, failedToken),
      onAuthRevoked: (reason) => this.broadcastAuthRevoked(reason)
    })
  }
}

export const baishouCloudSessionStore = new BaiShouCloudSessionStore()
