import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs/promises'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import {
  isFilesystemRootPath,
  resolveLegacyMigrationTargetRoot,
  sanitizePersistedWorkspaceRoot
} from '@baishou/core/shared'
import {
  finishDesktopOnboarding,
  isDesktopLegacyMigrationPromptDismissed,
  isDesktopOnboardingCompleted,
  resolveDesktopStorageBootstrap,
  resolvePendingFlutterLegacyMigration,
  validateFlutterLegacyMigrationTarget,
  writeDesktopOnboardingDirectory
} from '../desktop-legacy-bootstrap.service'

const sandbox = vi.hoisted(() => ({ root: '' }))
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      return join(sandbox.root, name)
    })
  }
}))

vi.mock('@baishou/core-desktop', () => ({
  createNodeFileSystem: vi.fn(() => ({
    exists: vi.fn(async () => false),
    readFile: vi.fn(async () => ''),
    writeFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    readdir: vi.fn(async () => [])
  }))
}))

vi.mock('@baishou/database-desktop', () => ({
  connectionManager: { setDb: vi.fn() },
  installDatabaseSchema: vi.fn()
}))

vi.mock('../legacy-migration.service', () => ({
  LegacyMigrationService: vi.fn()
}))

vi.mock('../install-instance.service', () => ({
  getDesktopInstallInstanceId: vi.fn()
}))

vi.mock('../flutter-legacy-paths.service', () => ({
  resolveScoredLegacyRootCandidates: vi.fn(async () => []),
  buildLegacyRootCandidateInputs: vi.fn(async () => [])
}))

vi.mock('../../app-identity', () => ({
  AINOTE_PERSONAL: false,
  AINOTE_SANDBOX: false,
  isDesktopDevBuild: vi.fn(() => false),
  hasExplicitUserDataDirSwitch: vi.fn(() => false)
}))

vi.mock('../../db', () => ({
  getAppDb: vi.fn(),
  resetAppDb: vi.fn()
}))

describe('desktop legacy workspace helpers', () => {
  it('re-exports shared workspace root helpers', () => {
    expect(resolveLegacyMigrationTargetRoot('D:\\')).toBe('D:\\BaiShou_Root')
    expect(sanitizePersistedWorkspaceRoot('D:\\')).toBe('D:\\BaiShou_Root')
    expect(isFilesystemRootPath('D:')).toBe(true)
  })
})

describe('desktop onboarding completion', () => {
  let settingsPath = ''

  beforeEach(async () => {
    sandbox.root = await fs.mkdtemp(join(tmpdir(), 'baishou-onboarding-test-'))
    settingsPath = join(sandbox.root, 'baishou_settings.json')
  })

  afterEach(async () => {
    if (sandbox.root) await fs.rm(sandbox.root, { recursive: true, force: true })
  })

  it('backfills onboarding_completed for legacy install without in_progress', async () => {
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ custom_storage_root: 'C:\\BaiShou_Root' }),
      'utf-8'
    )

    const bootstrap = await resolveDesktopStorageBootstrap(settingsPath)
    expect(bootstrap.needsOnboarding).toBe(false)
    expect(await isDesktopOnboardingCompleted(settingsPath)).toBe(true)
  })

  it('keeps needsOnboarding true when user picked directory but did not finish', async () => {
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        custom_storage_root: 'C:\\BaiShou_Root',
        onboarding_in_progress: true
      }),
      'utf-8'
    )

    const bootstrap = await resolveDesktopStorageBootstrap(settingsPath)
    expect(bootstrap.needsOnboarding).toBe(true)
    expect(await isDesktopOnboardingCompleted(settingsPath)).toBe(false)
  })

  it('writeDesktopOnboardingDirectory marks in_progress until finish', async () => {
    await writeDesktopOnboardingDirectory(settingsPath, 'C:\\picked\\baishou-data')
    const mid = JSON.parse(await fs.readFile(settingsPath, 'utf-8'))
    expect(mid.onboarding_in_progress).toBe(true)
    expect(mid.onboarding_completed).toBeUndefined()

    await finishDesktopOnboarding(settingsPath)
    const done = JSON.parse(await fs.readFile(settingsPath, 'utf-8'))
    expect(done.onboarding_completed).toBe(true)
    expect(done.onboarding_in_progress).toBeUndefined()
    expect(await isDesktopLegacyMigrationPromptDismissed()).toBe(true)
  })

  it('always returns null for startup pendingFlutterLegacyMigration auto-prompt detection while preserving storageRoot resolution', async () => {
    expect(await isDesktopLegacyMigrationPromptDismissed()).toBe(false)
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ custom_storage_root: 'C:\\BaiShou_Root' }),
      'utf-8'
    )
    const bootstrap = await resolveDesktopStorageBootstrap(settingsPath)
    expect(bootstrap.storageRoot).toBe('C:\\BaiShou_Root')
    expect(bootstrap.pendingFlutterLegacyMigration).toBeNull()
    expect(await resolvePendingFlutterLegacyMigration(settingsPath)).toBeNull()

    await finishDesktopOnboarding(settingsPath)
    expect(await isDesktopLegacyMigrationPromptDismissed()).toBe(true)
    expect(await resolvePendingFlutterLegacyMigration(settingsPath)).toBeNull()

    const currentDir = dirname(fileURLToPath(import.meta.url))
    const rendererAppSrc = readFileSync(join(currentDir, '../../../renderer/src/App.tsx'), 'utf-8')
    expect(rendererAppSrc).not.toContain('DesktopLegacyMigrationPrompt')
  })

  it('sanitizes and validates migration target paths', () => {
    expect(validateFlutterLegacyMigrationTarget('D:\\')).toBe('D:\\BaiShou_Root')
    expect(validateFlutterLegacyMigrationTarget('C:\\BaiShou_Root')).toBe('C:\\BaiShou_Root')
    expect(() => validateFlutterLegacyMigrationTarget('')).toThrow(
      'Invalid migration target directory'
    )
  })

  it('starts stable onboarding once and keeps the chosen root across upgrades', async () => {
    vi.stubEnv('AINOTE_STABLE', '1')
    try {
      const testDir = join(sandbox.root, 'appData', 'AINote-Cleanup-Test')
      await fs.mkdir(testDir, { recursive: true })
      const testFile = join(testDir, 'baishou_settings.json')
      const fixture = JSON.stringify({
        onboarding_completed: true,
        custom_storage_root: testDir,
        sync: 'test'
      })
      await fs.writeFile(testFile, fixture)
      const oldDir = join(sandbox.root, 'appData', '@baishou', 'desktop')
      await fs.mkdir(oldDir, { recursive: true })
      await fs.writeFile(join(oldDir, 'baishou_settings.json'), fixture)
      expect(await resolveDesktopStorageBootstrap(settingsPath)).toMatchObject({
        needsOnboarding: true,
        storageRoot: join(sandbox.root, 'userData', 'Vaults')
      })
      const chosen = join(sandbox.root, 'stable-notes')
      await writeDesktopOnboardingDirectory(settingsPath, chosen)
      expect((await resolveDesktopStorageBootstrap(settingsPath)).needsOnboarding).toBe(true)
      await finishDesktopOnboarding(settingsPath)
      expect(await resolveDesktopStorageBootstrap(settingsPath)).toMatchObject({
        needsOnboarding: false,
        storageRoot: chosen
      })
      expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).not.toHaveProperty('sync')
      expect(await fs.readFile(testFile, 'utf8')).toBe(fixture)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('persists a user-selected directory outside the test profile and restores it on restart', async () => {
    vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
    vi.stubEnv('AINOTE_CLOUD_LAB', '0')
    try {
      const chosen = join(sandbox.root, 'chosen-notes')
      await writeDesktopOnboardingDirectory(settingsPath, chosen)
      await finishDesktopOnboarding(settingsPath)
      expect((await resolveDesktopStorageBootstrap(settingsPath)).storageRoot).toBe(chosen)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('rejects external roots in cloud lab onboarding and persisted settings', async () => {
    vi.stubEnv('AINOTE_CLOUD_LAB', '1')
    try {
      const outside = join(sandbox.root, 'other-profile', 'Vaults')
      await expect(writeDesktopOnboardingDirectory(settingsPath, outside)).rejects.toThrow(
        'CloudLab-Data'
      )
      await fs.writeFile(settingsPath, JSON.stringify({ custom_storage_root: outside }))
      await expect(resolveDesktopStorageBootstrap(settingsPath)).rejects.toThrow('CloudLab-Data')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('does not recover legacy appData storage root when explicit --user-data-dir is active', async () => {
    const legacyDir = join(sandbox.root, 'appData', '@baishou', 'desktop')
    await fs.mkdir(legacyDir, { recursive: true })
    await fs.writeFile(
      join(legacyDir, 'baishou_settings.json'),
      JSON.stringify({ custom_storage_root: 'D:\\RealHostVault' }),
      'utf-8'
    )
    const identityMod = await import('../../app-identity')
    vi.mocked(identityMod.hasExplicitUserDataDirSwitch).mockReturnValue(true)

    try {
      const bootstrap = await resolveDesktopStorageBootstrap(settingsPath)
      expect(bootstrap.needsOnboarding).toBe(true)
      expect(bootstrap.storageRoot).toBe(join(sandbox.root, 'userData', 'Vaults'))
    } finally {
      vi.mocked(identityMod.hasExplicitUserDataDirSwitch).mockReturnValue(false)
    }
  })
})
