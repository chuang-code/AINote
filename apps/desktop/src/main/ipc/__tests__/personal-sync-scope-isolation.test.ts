import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { S3SyncConfig } from '@baishou/shared'

const clientCalls = vi.hoisted(() => [] as Array<{ baseUrl: string; token: string; dek: string }>)
const getDataMock = vi.hoisted(() => vi.fn())
const getDekHexMock = vi.hoisted(() => vi.fn(() => ''))
const isPersonalBuildMock = vi.hoisted(() => vi.fn(() => true))
const isPersonalEndpointBlockedMock = vi.hoisted(() => vi.fn(() => false))

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => tmpdir()), getVersion: vi.fn(() => '0.0.0'), isPackaged: false },
  ipcMain: { handle: vi.fn(), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() },
  shell: { openExternal: vi.fn() }
}))

vi.mock('@baishou/core-desktop', () => ({
  ThreeWaySyncService: class {
    async getConfig(): Promise<S3SyncConfig> {
      return {} as S3SyncConfig
    }
    async updateConfig(): Promise<void> {}
  },
  SyncOrchestrator: class {},
  OperationLogService: class {
    async writeLog(): Promise<void> {}
  },
  sanitizeVaultDirectoryName: (name: string) => name
}))

vi.mock('../../services/incremental-s3.client', () => ({ IncrementalS3Client: class {} }))
vi.mock('../../services/incremental-webdav.client', () => ({ IncrementalWebDavClient: class {} }))

vi.mock('../../services/incremental-baishou-cloud.client', () => ({
  IncrementalBaiShouCloudClient: class {
    constructor(baseUrl: string, token: string, dek: string) {
      clientCalls.push({ baseUrl, token, dek })
    }
    setVaultPath(): void {}
  }
}))

vi.mock('../../services/baishou-cloud-session.store', () => ({
  baishouCloudSessionStore: {
    getData: getDataMock,
    getDekHex: getDekHexMock,
    getApiBaseUrl: vi.fn(() => ''),
    getDeviceMetadata: vi.fn(() => ({ platform: 'win32', appVersion: '0.0.0' })),
    onAuthCleared: vi.fn(),
    ensureFreshAccessToken: vi.fn(async () => ''),
    refreshAccessTokenViaServer: vi.fn(async () => null),
    broadcastAuthRevoked: vi.fn(),
    isPersonalBuild: isPersonalBuildMock,
    isPersonalEndpointBlocked: isPersonalEndpointBlockedMock
  }
}))

vi.mock('../../services/raw-data-source.runtime', () => ({
  getVersionManager: vi.fn(() => ({})),
  getRawDataSourceManager: vi.fn(() => ({}))
}))

vi.mock('../vault.ipc', () => ({
  pathService: {
    getRootDirectory: vi.fn(async () => mkdtempSync(join(tmpdir(), 'personal-scope-'))),
    getActiveVaultPath: vi.fn(async () => null)
  }
}))

vi.mock('../git-sync.ipc', () => ({ getGitService: vi.fn(() => ({})) }))
vi.mock('../sync-history-notify', () => ({ notifySyncHistoryUpdated: vi.fn() }))

import {
  createSyncService,
  peekVolatileCloudCredentialsForTesting,
  resetSyncService
} from '../incremental-sync-service.factory'

const UPSTREAM = 'https://sync.foxletters.com'
const SELF_HOSTED = 'https://self.example.org'
const SESSION_DEK = 'a'.repeat(64)
const LEGACY_DEK = 'b'.repeat(64)

function baseConfig(overrides: Partial<S3SyncConfig> = {}): S3SyncConfig {
  return {
    target: 'baishou-cloud',
    enabled: true,
    endpoint: '',
    region: 'auto',
    bucket: 'bucket',
    accessKey: '',
    secretKey: '',
    path: '',
    cloudApiBaseUrl: SELF_HOSTED,
    ...overrides
  } as unknown as S3SyncConfig
}

function sessionData(overrides: Record<string, unknown> = {}) {
  return {
    apiBaseUrl: SELF_HOSTED,
    apiBaseUrlExplicit: true,
    accessToken: 'session-token',
    refreshToken: 'session-refresh',
    user: { id: 'self-user', email: 'self@example.org' },
    ...overrides
  }
}

describe('personal build sync client scope isolation', () => {
  beforeEach(() => {
    clientCalls.length = 0
    resetSyncService()
    vi.clearAllMocks()
    isPersonalBuildMock.mockReturnValue(true)
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getDekHexMock.mockReturnValue(SESSION_DEK)
    getDataMock.mockReturnValue(sessionData())
  })

  it('uses the session address and session key, never the key left in the config', async () => {
    await createSyncService(
      baseConfig({ cloudDekHex: LEGACY_DEK, cloudUserId: 'self-user' } as Partial<S3SyncConfig>)
    )

    expect(clientCalls).toHaveLength(1)
    expect(clientCalls[0]!.baseUrl).toBe(SELF_HOSTED)
    expect(clientCalls[0]!.dek).toBe(SESSION_DEK)
    expect(clientCalls[0]!.token).toBe('session-token')
    expect(peekVolatileCloudCredentialsForTesting()).toEqual({})
  })

  it('refuses when the config still carries another server address', async () => {
    await expect(
      createSyncService(
        baseConfig({ cloudApiBaseUrl: UPSTREAM, cloudUserId: 'self-user' } as Partial<S3SyncConfig>)
      )
    ).rejects.toThrow('同步配置中保存的服务器地址与当前自建服务器地址不一致')
    expect(clientCalls).toHaveLength(0)
  })

  it('refuses a legacy config key when the session has no key of its own', async () => {
    getDekHexMock.mockReturnValue('')

    await expect(
      createSyncService(baseConfig({ cloudDekHex: LEGACY_DEK } as Partial<S3SyncConfig>))
    ).rejects.toThrow('已拒绝使用同步配置中的旧密钥')
    expect(clientCalls).toHaveLength(0)
  })

  it('refuses to mix a legacy account binding with the current session account', async () => {
    await expect(
      createSyncService(
        baseConfig({ cloudUserId: 'legacy-upstream-user' } as Partial<S3SyncConfig>)
      )
    ).rejects.toThrow('同步配置绑定了其他账号')
    expect(clientCalls).toHaveLength(0)
  })

  it('refuses before any client exists while the address is unconfirmed', async () => {
    isPersonalEndpointBlockedMock.mockReturnValue(true)

    await expect(createSyncService(baseConfig())).rejects.toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    expect(clientCalls).toHaveLength(0)
  })

  it('keeps official build resolution unchanged', async () => {
    isPersonalBuildMock.mockReturnValue(false)
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getDekHexMock.mockReturnValue('')

    await createSyncService(
      baseConfig({ cloudApiBaseUrl: UPSTREAM, cloudDekHex: LEGACY_DEK } as Partial<S3SyncConfig>)
    )

    expect(clientCalls).toHaveLength(1)
    expect(clientCalls[0]!.baseUrl).toBe(UPSTREAM)
    expect(clientCalls[0]!.dek).toBe(LEGACY_DEK)
  })
})
