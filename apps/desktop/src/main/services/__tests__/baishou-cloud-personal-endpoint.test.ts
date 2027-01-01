import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockElectronApp = vi.hoisted(() => ({
  isPackaged: false,
  getPath: () => '',
  getVersion: () => '2.0.0'
}))

vi.mock('electron', () => ({
  app: mockElectronApp,
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false }
}))

import { baishouCloudSessionStore } from '../baishou-cloud-session.store'
import {
  createEmptySessionData,
  encodeSessionEnvelope,
  type PersistedCloudSessionData
} from '../baishou-cloud-session.helper'

const USER = {
  id: 'user-1',
  email: 'demo@example.com',
  nickname: 'DemoUser',
  avatarUrl: null,
  hasE2eeMasterKey: true,
  createdAt: '2026-01-01T00:00:00.000Z'
}

function writeLegacySessionFile(filePath: string, data: PersistedCloudSessionData): void {
  const envelope = encodeSessionEnvelope(data)
  const raw = JSON.parse(JSON.stringify(envelope)) as {
    payloadBase64: string
    scheme: string
    version: number
  }
  const payload = JSON.parse(Buffer.from(raw.payloadBase64, 'base64').toString('utf8')) as Record<
    string,
    unknown
  >
  delete payload.apiBaseUrlExplicit
  raw.payloadBase64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(raw, null, 2), 'utf8')
}

describe('desktop session store explicit endpoint marker', () => {
  let tmpDir = ''
  let filePath = ''

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baishou-personal-endpoint-'))
    filePath = path.join(tmpDir, 'session.enc.json')
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(filePath)
  })

  afterEach(() => {
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(null)
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('marks a brand new session as unconfirmed without changing the default address', () => {
    const state = baishouCloudSessionStore.getSessionState()

    expect(state.apiBaseUrlExplicit).toBe(false)
    expect(state.apiBaseUrl).toBe('https://sync.foxletters.com')
    expect(baishouCloudSessionStore.isApiBaseUrlExplicit()).toBe(false)
  })

  it('only an explicit save confirms the endpoint', () => {
    baishouCloudSessionStore.setApiBaseUrl('https://self.example.org')
    expect(baishouCloudSessionStore.isApiBaseUrlExplicit()).toBe(false)

    baishouCloudSessionStore.setApiBaseUrl('https://self.example.org', { explicit: true })
    expect(baishouCloudSessionStore.isApiBaseUrlExplicit()).toBe(true)
    expect(baishouCloudSessionStore.getSessionState().apiBaseUrlExplicit).toBe(true)
  })

  it('never downgrades a confirmed endpoint through implicit auth-flow updates', () => {
    baishouCloudSessionStore.setApiBaseUrl('https://self.example.org', { explicit: true })
    baishouCloudSessionStore.setApiBaseUrl('https://self.example.org')

    expect(baishouCloudSessionStore.isApiBaseUrlExplicit()).toBe(true)
    expect(baishouCloudSessionStore.getApiBaseUrl()).toBe('https://self.example.org')
  })

  it('keeps legacy sessions without the marker confirmed, including saved address and login state', () => {
    const legacy: PersistedCloudSessionData = {
      ...createEmptySessionData(),
      apiBaseUrl: 'https://self.example.org',
      user: USER,
      accessToken: 'legacy-access-token',
      refreshToken: 'legacy-refresh-token',
      dekHex: 'a'.repeat(64)
    }
    delete legacy.apiBaseUrlExplicit
    writeLegacySessionFile(filePath, legacy)
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(filePath)

    const state = baishouCloudSessionStore.getSessionState()
    expect(state.apiBaseUrlExplicit).toBe(true)
    expect(state.apiBaseUrl).toBe('https://self.example.org')
    expect(state.loggedIn).toBe(true)
    expect(state.unlocked).toBe(true)
    expect(baishouCloudSessionStore.isApiBaseUrlExplicit()).toBe(true)
  })
})

describe('desktop personal endpoint network guard', () => {
  let tmpDir = ''
  let filePath = ''
  const originalPersonal = process.env.AINOTE_PERSONAL

  beforeEach(() => {
    process.env.AINOTE_PERSONAL = '1'
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baishou-personal-network-'))
    filePath = path.join(tmpDir, 'session.enc.json')
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(filePath)
  })

  afterEach(() => {
    if (originalPersonal === undefined) delete process.env.AINOTE_PERSONAL
    else process.env.AINOTE_PERSONAL = originalPersonal
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(null)
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('refuses every client factory and token refresh before confirmation, without any request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    baishouCloudSessionStore.saveAuthSession({
      apiBaseUrl: 'https://self.example.org',
      accessToken: 'unconfirmed-access',
      refreshToken: 'unconfirmed-refresh',
      user: USER
    })
    baishouCloudSessionStore.setDekHex('c'.repeat(64))

    expect(baishouCloudSessionStore.isPersonalEndpointBlocked()).toBe(true)
    expect(() => baishouCloudSessionStore.createApiClient()).toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    expect(() => baishouCloudSessionStore.createIncrementalSyncClient()).toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    expect(() => baishouCloudSessionStore.createDetachedLogoutClient()).toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    await expect(baishouCloudSessionStore.ensureFreshAccessToken()).rejects.toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    await expect(baishouCloudSessionStore.refreshAccessTokenViaServer()).rejects.toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('allows requests again once the user explicitly saved the address', () => {
    baishouCloudSessionStore.setApiBaseUrl('https://self.example.org', { explicit: true })

    expect(baishouCloudSessionStore.isPersonalEndpointBlocked()).toBe(false)
    expect(() => baishouCloudSessionStore.createApiClient()).not.toThrow()
    expect(() => baishouCloudSessionStore.createIncrementalSyncClient()).not.toThrow()
  })

  it('keeps legacy sessions usable so saved addresses and encrypted scope stay intact', () => {
    const legacy: PersistedCloudSessionData = {
      ...createEmptySessionData(),
      apiBaseUrl: 'https://self.example.org',
      user: USER,
      accessToken: 'legacy-access-token',
      refreshToken: 'legacy-refresh-token',
      dekHex: 'a'.repeat(64)
    }
    delete legacy.apiBaseUrlExplicit
    writeLegacySessionFile(filePath, legacy)
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(filePath)

    expect(baishouCloudSessionStore.isPersonalEndpointBlocked()).toBe(false)
    expect(() => baishouCloudSessionStore.createApiClient()).not.toThrow()
    expect(baishouCloudSessionStore.getApiBaseUrl()).toBe('https://self.example.org')
    expect(baishouCloudSessionStore.getDekHex()).toBe('a'.repeat(64))
  })

  it('never blocks official builds', () => {
    delete process.env.AINOTE_PERSONAL

    expect(baishouCloudSessionStore.isPersonalEndpointBlocked()).toBe(false)
    expect(() => baishouCloudSessionStore.createApiClient()).not.toThrow()
  })
})
