import { afterEach, describe, expect, it, vi } from 'vitest'
import { join, resolve } from 'path'
import { mkdirSync } from 'fs'

const state = vi.hoisted(() => ({
  paths: {} as Record<string, string>,
  explicit: false,
  legacy: false
}))
vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    commandLine: { hasSwitch: () => state.explicit },
    getPath: (key: string) => state.paths[key] || 'AppData',
    setPath: (key: string, value: string) => {
      state.paths[key] = value
    },
    setName: vi.fn(),
    setAppUserModelId: vi.fn(),
    setAppLogsPath: vi.fn()
  }
}))
vi.mock('fs', () => ({
  existsSync: (p: string) => state.legacy && p.startsWith('D:'),
  mkdirSync: vi.fn(),
  realpathSync: (p: string) => resolve(p)
}))

describe('independent cleanup test identity', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
    vi.clearAllMocks()
    state.legacy = false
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
    expect(state.paths.userData).toBe(join('AppData', 'AINote-Cleanup-Test'))
    expect(mkdirSync).toHaveBeenCalledWith(state.paths.userData, { recursive: true })
    expect(state.paths.sessionData).toBe(state.paths.userData)
    expect(join(state.paths.userData, 'Vaults')).not.toContain('BaiShou_Root_Personal')
  })

  it.runIf(process.platform === 'win32')(
    'reopens existing 2.3.0 settings without recreating the old directory',
    async () => {
      vi.stubEnv('AINOTE_PERSONAL', '1')
      vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
      state.legacy = true
      await import('../app-identity')
      expect(state.paths.userData).toBe('D:\\AINote-Cloud-Test\\TestData\\OfficialCleanup\\Windows')
      expect(mkdirSync).not.toHaveBeenCalled()
    }
  )

  it('keeps the stable profile independent even when old test settings exist', async () => {
    vi.stubEnv('AINOTE_PERSONAL', '1')
    vi.stubEnv('AINOTE_STABLE', '1')
    state.legacy = true
    const identity = await import('../app-identity')
    expect(identity.desktopAppUserModelId()).toBe('com.ainote.stable')
    expect(identity.desktopWindowTitle()).toBe('AINote')
    expect(state.paths.userData).toBe(join('AppData', 'AINote-Stable'))
    expect(state.paths.sessionData).toBe(state.paths.userData)
  })

  it('respects an explicit user-data-dir', async () => {
    vi.stubEnv('AINOTE_PERSONAL', '1')
    vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
    vi.stubEnv('AINOTE_SANDBOX', '0')
    vi.stubEnv('AINOTE_CLOUD_LAB', '0')
    state.explicit = true
    await import('../app-identity')
    expect(mkdirSync).not.toHaveBeenCalled()
    expect(state.paths.userData).toBeUndefined()
  })
})
