import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { S3SyncConfig } from '@baishou/shared'

const memoryStorage = new Map<string, string>()

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))

// 这两个模块会间接加载 react-native-reanimated，在 node 测试环境下无法解析
vi.mock('../mobile-incremental-sync-after.util', () => ({
  runMobileIncrementalAfterSync: vi.fn()
}))

vi.mock('../../cache/mobile-cache-coordinator', () => ({
  emitSyncMutation: vi.fn()
}))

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

const UPSTREAM = 'https://sync.foxletters.com'
const SELF_HOSTED = 'https://self.example.org'
const LEGACY_ADDRESS = 'https://legacy.example.net'
const SESSION_DEK = 'a'.repeat(64)
const LEGACY_DEK = 'b'.repeat(64)
const ROOT = '/root'

async function loadModules(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../constants/personal-build-flag', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  const storeModule = await import('../mobile-baishou-cloud-session.store')
  const stateHelper = await import('../mobile-incremental-cloud-baishou-state.helper')
  const httpHelper = await import('../mobile-incremental-cloud-baishou-http.helper')
  const serviceModule = await import('../mobile-incremental-sync.service')
  const shared = await import('@baishou/shared')
  return {
    store: storeModule.mobileBaiShouCloudSessionStore,
    stateHelper,
    httpHelper,
    MobileIncrementalSyncService: serviceModule.MobileIncrementalSyncService,
    configPath: shared.getRootIncrementalSyncConfigPath(ROOT)
  }
}

type SessionStore = {
  setApiBaseUrl: (
    url: string,
    options?: { forceSwitch?: boolean; explicit?: boolean }
  ) => Promise<unknown>
  saveAuthSession: (params: {
    apiBaseUrl?: string
    accessToken: string
    refreshToken: string
    user: {
      id: string
      email: string
      nickname: string
      avatarUrl: null
      hasE2eeMasterKey: boolean
    }
  }) => Promise<unknown>
  setDekHex: (dekHex: string) => Promise<void>
}

async function signIn(
  store: SessionStore,
  params: { url: string; userId: string; dek?: string }
): Promise<void> {
  await store.setApiBaseUrl(params.url, { forceSwitch: true, explicit: true })
  await store.saveAuthSession({
    apiBaseUrl: params.url,
    accessToken: 'session-token',
    refreshToken: '',
    user: {
      id: params.userId,
      email: 'self@example.org',
      nickname: 'Self',
      avatarUrl: null,
      hasE2eeMasterKey: true
    }
  })
  if (params.dek) await store.setDekHex(params.dek)
}

function createHost(config: Partial<S3SyncConfig>) {
  const urls: string[] = []
  const host = {
    config: { target: 'baishou-cloud', ...config } as S3SyncConfig,
    fetchWithAbort: vi.fn(async (url: string) => {
      urls.push(url)
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ data: { headRevision: 0 } })
      } as unknown as Response
    })
  }
  return { host, urls }
}

function createService(
  MobileIncrementalSyncService: new (...args: never[]) => {
    getConfig: () => Promise<S3SyncConfig>
    saveConfig: (config: Record<string, unknown>) => Promise<void>
  },
  files: Map<string, string>
) {
  const fileSystem = {
    exists: async (p: string) => files.has(p),
    readFile: async (p: string) => files.get(p) ?? '',
    writeFile: async (p: string, content: string) => {
      files.set(p, content)
    },
    unlink: async (p: string) => {
      files.delete(p)
    }
  }
  const pathService = {
    getRootDirectory: async () => ROOT,
    getActiveVaultPath: async () => `${ROOT}/vault`
  }
  return new MobileIncrementalSyncService(
    {} as never,
    {} as never,
    pathService as never,
    fileSystem as never
  )
}

describe('mobile personal build scope isolation', () => {
  beforeEach(() => {
    memoryStorage.clear()
  })

  it('resolves the key from the session only (personal)', async () => {
    const { store, stateHelper } = await loadModules(true)
    await signIn(store as unknown as SessionStore, {
      url: SELF_HOSTED,
      userId: 'self-user',
      dek: SESSION_DEK
    })
    const config = {
      target: 'baishou-cloud',
      cloudDekHex: LEGACY_DEK,
      secretKey: LEGACY_DEK
    } as unknown as S3SyncConfig

    expect(stateHelper.tryResolveBaiShouCloudMobileDekHex(config)).toBe(SESSION_DEK)
  })

  it('refuses a legacy config key when the session has none (personal)', async () => {
    const { store, stateHelper } = await loadModules(true)
    await signIn(store as unknown as SessionStore, { url: SELF_HOSTED, userId: 'self-user' })
    const config = {
      target: 'baishou-cloud',
      cloudDekHex: LEGACY_DEK,
      secretKey: LEGACY_DEK
    } as unknown as S3SyncConfig

    expect(stateHelper.tryResolveBaiShouCloudMobileDekHex(config)).toBeNull()
  })

  it('keeps official key resolution unchanged', async () => {
    const { stateHelper } = await loadModules(false)
    const config = {
      target: 'baishou-cloud',
      cloudDekHex: LEGACY_DEK
    } as unknown as S3SyncConfig

    expect(stateHelper.tryResolveBaiShouCloudMobileDekHex(config)).toBe(LEGACY_DEK)
  })

  it('requests the session address and ignores the address left in the config (personal)', async () => {
    const { store, httpHelper } = await loadModules(true)
    await signIn(store as unknown as SessionStore, {
      url: SELF_HOSTED,
      userId: 'self-user',
      dek: SESSION_DEK
    })
    const { host, urls } = createHost({
      cloudApiBaseUrl: UPSTREAM,
      endpoint: 'https://s3.example.com'
    })

    await httpHelper.requestBaiShouSyncApi(host, 'GET', '/v1/sync/head')

    expect(urls).toEqual([`${SELF_HOSTED}/v1/sync/head`])
  })

  it('refuses to mix a legacy account binding with the session account (personal)', async () => {
    const { store, httpHelper } = await loadModules(true)
    await signIn(store as unknown as SessionStore, {
      url: SELF_HOSTED,
      userId: 'self-user',
      dek: SESSION_DEK
    })
    const { host, urls } = createHost({
      cloudApiBaseUrl: UPSTREAM,
      cloudUserId: 'legacy-upstream-user'
    })

    await expect(httpHelper.requestBaiShouSyncApi(host, 'GET', '/v1/sync/head')).rejects.toThrow(
      '同步配置绑定了其他账号'
    )
    expect(urls).toHaveLength(0)
  })

  it('refuses before any request while the address is unconfirmed (personal)', async () => {
    const { httpHelper } = await loadModules(true)
    const { host, urls } = createHost({ cloudApiBaseUrl: UPSTREAM })

    await expect(httpHelper.requestBaiShouSyncApi(host, 'GET', '/v1/sync/head')).rejects.toThrow(
      '请先在高级连接设置中填写并保存自建服务器地址'
    )
    expect(urls).toHaveLength(0)
  })

  it('keeps official request address resolution unchanged', async () => {
    const { httpHelper } = await loadModules(false)
    const { host, urls } = createHost({ cloudApiBaseUrl: UPSTREAM })

    await httpHelper.requestBaiShouSyncApi(host, 'GET', '/v1/sync/head')

    expect(urls).toEqual([`${UPSTREAM}/v1/sync/head`])
  })

  it('leaves self-hosted S3 and WebDAV configs untouched (personal)', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    await signIn(store as unknown as SessionStore, {
      url: SELF_HOSTED,
      userId: 'self-user',
      dek: SESSION_DEK
    })
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({
          target: 's3',
          enabled: true,
          endpoint: 'https://s3.example.com',
          bucket: 'bucket',
          s3AccessKey: 'ak',
          s3SecretKey: 'sk',
          s3Path: '/baishou-sync/'
        })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)

    const cfg = await service.getConfig()

    expect(cfg.target).toBe('s3')
    expect(cfg.endpoint).toBe('https://s3.example.com')
    expect(cfg.cloudApiBaseUrl).toBeUndefined()
    expect(cfg.cloudAccessToken).toBeUndefined()
    expect(cfg.cloudDekHex).toBeUndefined()
    expect(cfg.cloudReady).toBeUndefined()
  })

  it('keeps the address and account already saved on disk when saving (personal)', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    await signIn(store as unknown as SessionStore, {
      url: SELF_HOSTED,
      userId: 'self-user',
      dek: SESSION_DEK
    })
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({
          target: 'baishou-cloud',
          enabled: true,
          cloudApiBaseUrl: LEGACY_ADDRESS,
          cloudUserId: 'legacy-upstream-user'
        })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)

    await service.saveConfig({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    const written = JSON.parse(files.get(configPath)!) as Partial<S3SyncConfig>
    expect(written.cloudApiBaseUrl).toBe(LEGACY_ADDRESS)
    expect(written.cloudUserId).toBe('legacy-upstream-user')
    const state = await store.getSessionState()
    expect(state.apiBaseUrl).toBe(SELF_HOSTED)
  })
})
