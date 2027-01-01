import { beforeEach, describe, expect, it, vi } from 'vitest'

const memoryStorage = new Map<string, string>()

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))

// 这两个模块会间接加载 react-native-reanimated，在 node 测试环境下无法解析；
// 本用例只验证同步配置读写，不需要它们的真实实现。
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
const ROOT = '/root'

async function loadModules(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../constants/personal-build-flag', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  const storeModule = await import('../mobile-baishou-cloud-session.store')
  const serviceModule = await import('../mobile-incremental-sync.service')
  const shared = await import('@baishou/shared')
  return {
    store: storeModule.mobileBaiShouCloudSessionStore,
    MobileIncrementalSyncService: serviceModule.MobileIncrementalSyncService,
    configPath: shared.getRootIncrementalSyncConfigPath(ROOT)
  }
}

function createService(
  MobileIncrementalSyncService: new (...args: never[]) => {
    getConfig: () => Promise<{ cloudApiBaseUrl?: string; cloudReady?: boolean }>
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

describe('mobile personal build sync config never exposes or writes the upstream address', () => {
  beforeEach(() => {
    memoryStorage.clear()
  })

  it('reports the personal build and hides the address before confirmation', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)

    expect(store.isPersonalBuild()).toBe(true)
    const cfg = await service.getConfig()

    expect(cfg.cloudApiBaseUrl).toBe('')
    expect(cfg.cloudReady).toBe(false)
  })

  it('exposes only the explicitly saved address once confirmed', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)
    await store.setApiBaseUrl(SELF_HOSTED, { forceSwitch: true, explicit: true })

    const cfg = await service.getConfig()

    expect(cfg.cloudApiBaseUrl).toBe(SELF_HOSTED)
  })

  it('never writes a config address back into an unconfirmed session', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)
    const setApiBaseUrlSpy = vi.spyOn(store, 'setApiBaseUrl')

    await service.saveConfig({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    expect(setApiBaseUrlSpy).not.toHaveBeenCalled()
    expect(await store.isApiBaseUrlExplicit()).toBe(false)
    expect(store.isPersonalEndpointBlocked()).toBe(true)
  })

  it('keeps the confirmed address and login state when saving config', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(true)
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)
    await store.setApiBaseUrl(SELF_HOSTED, { forceSwitch: true, explicit: true })
    await store.saveAuthSession({
      apiBaseUrl: SELF_HOSTED,
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      user: {
        id: 'user-alpha-01',
        email: 'test@example.com',
        nickname: 'Alpha',
        avatarUrl: null,
        hasE2eeMasterKey: true
      }
    })
    const setApiBaseUrlSpy = vi.spyOn(store, 'setApiBaseUrl')

    await service.saveConfig({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })

    expect(setApiBaseUrlSpy).not.toHaveBeenCalled()
    const state = await store.getSessionState()
    expect(state.apiBaseUrl).toBe(SELF_HOSTED)
    expect(state.loggedIn).toBe(true)
  })

  it('keeps official build behavior unchanged', async () => {
    const { store, MobileIncrementalSyncService, configPath } = await loadModules(false)
    const files = new Map<string, string>([
      [
        configPath,
        JSON.stringify({ target: 'baishou-cloud', enabled: true, cloudApiBaseUrl: UPSTREAM })
      ]
    ])
    const service = createService(MobileIncrementalSyncService, files)
    const setApiBaseUrlSpy = vi.spyOn(store, 'setApiBaseUrl')

    expect(store.isPersonalBuild()).toBe(false)
    const cfg = await service.getConfig()
    expect(cfg.cloudApiBaseUrl).toBe(UPSTREAM)

    await service.saveConfig({
      target: 'baishou-cloud',
      enabled: true,
      cloudApiBaseUrl: SELF_HOSTED
    })
    expect(setApiBaseUrlSpy).toHaveBeenCalledWith(SELF_HOSTED)
  })
})
