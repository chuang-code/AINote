import { afterEach, describe, expect, it, vi } from 'vitest'
import { join } from 'path'

const state = vi.hoisted(() => ({ paths: {} as Record<string, string>, explicit: false }))
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    commandLine: { hasSwitch: () => state.explicit },
    getPath: (key: string) => state.paths[key] || 'D:\\AINote-Cloud-Test',
    setPath: (key: string, value: string) => {
      state.paths[key] = value
    },
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    setAppLogsPath: vi.fn()
  }
}))
vi.mock('fs', () => ({
  existsSync: () => true,
  mkdirSync: vi.fn(),
  realpathSync: (p: string) => p
}))

describe('independent cleanup test identity', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
    state.explicit = false
    state.paths = {}
  })

  it('uses a distinct app id and test-only data directory', async () => {
    vi.stubEnv('AINOTE_PERSONAL', '1')
    vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
    vi.stubEnv('AINOTE_SANDBOX', '0')
    vi.stubEnv('AINOTE_CLOUD_LAB', '0')
    const identity = await import('../app-identity')
    expect(identity.desktopAppUserModelId()).toBe('com.ainote.cleanup.test')
    expect(identity.desktopWindowTitle()).toContain('测试版')
    expect(state.paths.userData).toBe('D:\\AINote-Cloud-Test\\TestData\\OfficialCleanup\\Windows')
    expect(state.paths.sessionData).toBe(state.paths.userData)
    expect(join(state.paths.userData, 'Vaults')).not.toContain('BaiShou_Root_Personal')
  })

  it('rejects a custom user-data-dir before accessing another profile', async () => {
    vi.stubEnv('AINOTE_PERSONAL', '1')
    vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
    vi.stubEnv('AINOTE_SANDBOX', '0')
    vi.stubEnv('AINOTE_CLOUD_LAB', '0')
    state.explicit = true
    await expect(import('../app-identity')).rejects.toThrow('不接受自定义')
    expect(state.paths.userData).toBeUndefined()
  })
})
