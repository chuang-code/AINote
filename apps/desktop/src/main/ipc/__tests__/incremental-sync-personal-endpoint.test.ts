import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { S3SyncConfig } from '@baishou/shared'

const registeredHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => unknown>())
const realtimeStopMock = vi.hoisted(() => vi.fn())
const realtimeNotifyServerReachableMock = vi.hoisted(() => vi.fn())
const updateConfigMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
const createSyncServiceMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ updateConfig: updateConfigMock })
)
const getSessionStateMock = vi.hoisted(() => vi.fn())
const setApiBaseUrlMock = vi.hoisted(() => vi.fn((url: string) => url))
const isSyncReadyMock = vi.hoisted(() => vi.fn(() => true))
const isPersonalBuildMock = vi.hoisted(() => vi.fn(() => true))
const isPersonalEndpointBlockedMock = vi.hoisted(() => vi.fn(() => true))
const readPersistedSyncConfigFromDiskMock = vi.hoisted(() =>
  vi.fn(async (): Promise<Partial<S3SyncConfig> | null> => null)
)
const createIncrementalSyncClientMock = vi.hoisted(() =>
  vi.fn(() => ({
    setVaultPath: vi.fn(),
    getSyncHead: vi.fn(async () => ({ headRevision: 0 }))
  }))
)

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => unknown) => {
      registeredHandlers.set(channel, handler)
    }),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn()
  }
}))

vi.mock('../../services/baishou-cloud-realtime.service', () => ({
  baishouCloudRealtimeService: {
    stop: realtimeStopMock,
    notifyServerReachable: realtimeNotifyServerReachableMock
  }
}))

vi.mock('../../services/baishou-cloud-session.store', () => ({
  baishouCloudSessionStore: {
    getSessionState: getSessionStateMock,
    setApiBaseUrl: setApiBaseUrlMock,
    isSyncReady: isSyncReadyMock,
    createIncrementalSyncClient: createIncrementalSyncClientMock,
    isPersonalBuild: isPersonalBuildMock,
    isPersonalEndpointBlocked: isPersonalEndpointBlockedMock
  }
}))

vi.mock('../vault.ipc', () => ({
  pathService: {
    getRootDirectory: vi.fn().mockResolvedValue('/mock-vault-root')
  }
}))

vi.mock('../baishou-cloud.ipc', () => ({
  registerBaiShouCloudIPC: vi.fn()
}))

vi.mock('../incremental-sync-plan.ipc', () => ({
  afterIncrementalSync: vi.fn(),
  flushPendingAgentSessionsBeforeSync: vi.fn(),
  reconcileAgentAvatarsBeforeSync: vi.fn(),
  registerIncrementalSyncPlanIPC: vi.fn()
}))

vi.mock('../incremental-sync-service.factory', () => ({
  createSyncService: createSyncServiceMock,
  ensureSyncServicesInitialized: vi.fn(),
  readPersistedSyncConfigFromDisk: readPersistedSyncConfigFromDiskMock,
  getDefaultSyncConfig: vi.fn(
    (): S3SyncConfig => ({
      target: 's3',
      enabled: false,
      endpoint: '',
      region: 'auto',
      bucket: '',
      accessKey: '',
      secretKey: '',
      path: '/baishou-sync/'
    })
  ),
  getOrchestrator: vi.fn(),
  getSyncService: vi.fn(),
  peekSyncService: vi.fn(),
  resetSyncService: vi.fn()
}))

import { hydrateBaiShouCloudConfigState, registerIncrementalSyncIPC } from '../incremental-sync.ipc'

const UPSTREAM = 'https://sync.foxletters.com'
const SELF_HOSTED = 'https://self.example.org'

const diskConfig = {
  target: 'baishou-cloud',
  enabled: true,
  endpoint: '',
  region: '',
  bucket: '',
  accessKey: '',
  secretKey: '',
  path: '',
  cloudApiBaseUrl: UPSTREAM
} as unknown as S3SyncConfig

describe('personal build sync config never exposes or writes the upstream address', () => {
  beforeEach(() => {
    registeredHandlers.clear()
    vi.clearAllMocks()
    isPersonalBuildMock.mockReturnValue(true)
    isPersonalEndpointBlockedMock.mockReturnValue(true)
    readPersistedSyncConfigFromDiskMock.mockResolvedValue(null)
    getSessionStateMock.mockReturnValue({
      loggedIn: false,
      apiBaseUrl: UPSTREAM,
      apiBaseUrlExplicit: false
    })
    registerIncrementalSyncIPC()
  })

  it('hides the address and readiness before the user confirms one', () => {
    const hydrated = hydrateBaiShouCloudConfigState(diskConfig)

    expect(hydrated.cloudApiBaseUrl).toBe('')
    expect(hydrated.cloudReady).toBe(false)
  })

  it('exposes only the explicitly saved address once confirmed', () => {
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getSessionStateMock.mockReturnValue({
      loggedIn: true,
      apiBaseUrl: SELF_HOSTED,
      apiBaseUrlExplicit: true
    })

    const hydrated = hydrateBaiShouCloudConfigState(diskConfig)

    expect(hydrated.cloudApiBaseUrl).toBe(SELF_HOSTED)
    expect(hydrated.cloudReady).toBe(true)
  })

  it('keeps official build hydration untouched', () => {
    isPersonalBuildMock.mockReturnValue(false)
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getSessionStateMock.mockReturnValue({ loggedIn: false, apiBaseUrl: UPSTREAM })

    const hydrated = hydrateBaiShouCloudConfigState(diskConfig)

    expect(hydrated.cloudApiBaseUrl).toBe(UPSTREAM)
    expect(hydrated.cloudReady).toBe(true)
  })

  it('leaves self-hosted S3 and WebDAV configs untouched (personal)', () => {
    const s3Config = {
      target: 's3',
      enabled: true,
      endpoint: 'https://s3.example.com',
      region: 'auto',
      bucket: 'bucket',
      accessKey: 'ak',
      secretKey: 'sk',
      path: '/baishou-sync/'
    } as unknown as S3SyncConfig
    const webdavConfig = {
      target: 'webdav',
      enabled: true,
      webdavUrl: 'https://dav.example.com',
      accessKey: 'ak',
      secretKey: 'sk',
      path: '/baishou-sync/'
    } as unknown as S3SyncConfig

    expect(hydrateBaiShouCloudConfigState(s3Config)).toEqual(s3Config)
    expect(hydrateBaiShouCloudConfigState(webdavConfig)).toEqual(webdavConfig)
  })

  it('never writes a config address back into the session (personal)', async () => {
    const handler = registeredHandlers.get('incrementalSync:updateConfig')
    expect(handler).toBeTypeOf('function')

    await handler!({}, { target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    expect(setApiBaseUrlMock).not.toHaveBeenCalled()
    const merged = createSyncServiceMock.mock.calls[0][0] as S3SyncConfig
    expect(merged.cloudApiBaseUrl).toBe('')
  })

  it('keeps the confirmed session address when saving config (personal)', async () => {
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getSessionStateMock.mockReturnValue({
      loggedIn: true,
      apiBaseUrl: SELF_HOSTED,
      apiBaseUrlExplicit: true
    })
    const handler = registeredHandlers.get('incrementalSync:updateConfig')

    await handler!({}, { target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    expect(setApiBaseUrlMock).not.toHaveBeenCalled()
    const merged = createSyncServiceMock.mock.calls[0][0] as S3SyncConfig
    expect(merged.cloudApiBaseUrl).toBe(SELF_HOSTED)
  })

  it('keeps the address already saved on disk while the address is unconfirmed (personal)', async () => {
    readPersistedSyncConfigFromDiskMock.mockResolvedValue({
      target: 'baishou-cloud',
      cloudApiBaseUrl: SELF_HOSTED,
      cloudUserId: 'user-alpha-01'
    })
    const handler = registeredHandlers.get('incrementalSync:updateConfig')

    await handler!({}, { target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    expect(setApiBaseUrlMock).not.toHaveBeenCalled()
    const merged = createSyncServiceMock.mock.calls[0][0] as S3SyncConfig
    expect(merged.cloudApiBaseUrl).toBe(SELF_HOSTED)
    expect(merged.cloudUserId).toBe('user-alpha-01')
  })

  it('never keeps renderer supplied credentials or keys in the saved config (personal)', async () => {
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getSessionStateMock.mockReturnValue({
      loggedIn: true,
      apiBaseUrl: SELF_HOSTED,
      apiBaseUrlExplicit: true
    })
    const handler = registeredHandlers.get('incrementalSync:updateConfig')

    await handler!(
      {},
      {
        target: 'baishou-cloud',
        enabled: true,
        cloudApiBaseUrl: UPSTREAM,
        cloudAccessToken: 'renderer-token',
        cloudRefreshToken: 'renderer-refresh',
        cloudDekHex: 'b'.repeat(64),
        secretKey: 'c'.repeat(64)
      }
    )

    const merged = createSyncServiceMock.mock.calls[0][0] as S3SyncConfig
    expect(merged.cloudApiBaseUrl).toBe(SELF_HOSTED)
    expect(merged.cloudAccessToken).toBeUndefined()
    expect(merged.cloudRefreshToken).toBeUndefined()
    expect(merged.cloudDekHex).toBeUndefined()
    expect(merged.secretKey).toBe('')
  })

  it('shows the config saved on disk when the sync service refuses to initialize', async () => {
    readPersistedSyncConfigFromDiskMock.mockResolvedValue({
      target: 'baishou-cloud',
      enabled: true,
      bucket: 'kept-bucket',
      cloudApiBaseUrl: UPSTREAM
    })
    const handler = registeredHandlers.get('incrementalSync:getConfig')
    expect(handler).toBeTypeOf('function')

    const cfg = (await handler!({})) as S3SyncConfig

    expect(cfg.bucket).toBe('kept-bucket')
    expect(cfg.cloudApiBaseUrl).toBe('')
  })

  it('tests the connection against the session only (personal)', async () => {
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    const handler = registeredHandlers.get('incrementalSync:testConnection')

    await handler!(
      {},
      {
        target: 'baishou-cloud',
        cloudApiBaseUrl: UPSTREAM,
        cloudAccessToken: 'renderer-token',
        cloudDekHex: 'b'.repeat(64)
      }
    )

    expect(createIncrementalSyncClientMock).toHaveBeenCalledWith()
  })

  it('still writes the address into the session for official builds', async () => {
    isPersonalBuildMock.mockReturnValue(false)
    isPersonalEndpointBlockedMock.mockReturnValue(false)
    getSessionStateMock.mockReturnValue({ loggedIn: false, apiBaseUrl: UPSTREAM })
    const handler = registeredHandlers.get('incrementalSync:updateConfig')

    await handler!({}, { target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: SELF_HOSTED })

    expect(setApiBaseUrlMock).toHaveBeenCalledWith(SELF_HOSTED)
  })
})
