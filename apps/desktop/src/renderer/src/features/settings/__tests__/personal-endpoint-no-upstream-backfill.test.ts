import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const settingsDir = join(here, '..')
const UPSTREAM = 'https://sync.foxletters.com'
const SELF_HOSTED = 'https://self.example.org'

async function loadWithPersonalFlag(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../lib/personal-build', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  return {
    format: await import('../official-cloud/official-cloud-format.util'),
    celebration: await import('../official-cloud/desktop-official-cloud-celebration.store')
  }
}

function installWindowApi(api: unknown): () => void {
  const target = globalThis as { window?: { api?: unknown } }
  if (target.window && typeof target.window === 'object') {
    const original = target.window.api
    target.window.api = api
    return () => {
      if (original === undefined) delete target.window?.api
      else if (target.window) target.window.api = original
    }
  }
  target.window = { api }
  return () => {
    delete target.window
  }
}

function buildAutoEnableApi(session: Record<string, unknown>) {
  const updateConfig = vi.fn().mockResolvedValue(undefined)
  const api = {
    baishouCloud: { getSessionState: vi.fn().mockResolvedValue(session) },
    incrementalSync: {
      getConfig: vi.fn().mockResolvedValue({ target: 's3', enabled: false }),
      updateConfig
    }
  }
  return { api, updateConfig }
}

const baseForm = {
  enabled: true,
  target: 's3' as const,
  endpoint: 'https://s3.example.com',
  region: 'auto',
  bucket: 'bucket',
  s3AccessKey: 'ak',
  s3SecretKey: 'sk',
  s3Path: '/baishou-sync/',
  webdavUrl: '',
  webdavUsername: '',
  webdavPassword: '',
  webdavPath: '/baishou-sync/',
  fileConcurrency: 5,
  chunkConcurrency: 5,
  maxDivergencePercent: 100,
  syncConfirmDelaySeconds: 3,
  cloudApiBaseUrl: ''
}

describe('personal build never backfills the upstream address', () => {
  afterEach(() => {
    vi.resetModules()
    vi.doUnmock('../../../lib/personal-build')
  })

  it('keeps empty endpoints empty in sync payloads (personal)', async () => {
    const { format } = await loadWithPersonalFlag(true)

    expect(format.buildSelfHostedSyncConfigPayload(baseForm).cloudApiBaseUrl).toBe('')
    expect(format.buildOfficialCloudSyncConfigPayload(null, true, '').cloudApiBaseUrl).toBe('')
    expect(
      format.buildOfficialCloudSyncConfigPayload({ cloudApiBaseUrl: '' }, true, '').cloudApiBaseUrl
    ).toBe('')
  })

  it('still normalizes an address the user typed (personal)', async () => {
    const { format } = await loadWithPersonalFlag(true)

    expect(
      format.buildSelfHostedSyncConfigPayload({ ...baseForm, cloudApiBaseUrl: `${SELF_HOSTED}/` })
        .cloudApiBaseUrl
    ).toBe(SELF_HOSTED)
    expect(
      format.buildOfficialCloudSyncConfigPayload(null, true, SELF_HOSTED).cloudApiBaseUrl
    ).toBe(SELF_HOSTED)
  })

  it('keeps the upstream fallback for official builds', async () => {
    const { format } = await loadWithPersonalFlag(false)

    expect(format.buildSelfHostedSyncConfigPayload(baseForm).cloudApiBaseUrl).toBe(UPSTREAM)
    expect(format.buildOfficialCloudSyncConfigPayload(null, true, '').cloudApiBaseUrl).toBe(
      UPSTREAM
    )
  })

  it('never auto-enables cloud sync before the user confirms an address (personal)', async () => {
    const { celebration } = await loadWithPersonalFlag(true)
    const { api, updateConfig } = buildAutoEnableApi({
      loggedIn: true,
      unlocked: true,
      apiBaseUrl: UPSTREAM,
      apiBaseUrlExplicit: false,
      subscriptionStatus: 'active',
      userExplicitlyDisabledSync: false
    })
    const restore = installWindowApi(api)
    try {
      await celebration.tryAutoEnableDesktopSyncAfterPaid(null, true)
      expect(updateConfig).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it('auto-enables with the explicitly saved address only (personal)', async () => {
    const { celebration } = await loadWithPersonalFlag(true)
    const { api, updateConfig } = buildAutoEnableApi({
      loggedIn: true,
      unlocked: true,
      apiBaseUrl: SELF_HOSTED,
      apiBaseUrlExplicit: true,
      subscriptionStatus: 'active',
      userExplicitlyDisabledSync: false
    })
    const restore = installWindowApi(api)
    try {
      await celebration.tryAutoEnableDesktopSyncAfterPaid(null, true)
      expect(updateConfig).toHaveBeenCalledTimes(1)
      const payload = updateConfig.mock.calls[0][0] as { cloudApiBaseUrl?: string }
      expect(payload.cloudApiBaseUrl).toBe(SELF_HOSTED)
      expect(JSON.stringify(payload)).not.toContain(UPSTREAM)
    } finally {
      restore()
    }
  })

  it('keeps the upstream fallback when auto-enabling in official builds', async () => {
    const { celebration } = await loadWithPersonalFlag(false)
    const { api, updateConfig } = buildAutoEnableApi({
      loggedIn: true,
      unlocked: true,
      apiBaseUrl: '',
      apiBaseUrlExplicit: false,
      subscriptionStatus: 'active',
      userExplicitlyDisabledSync: false
    })
    const restore = installWindowApi(api)
    try {
      await celebration.tryAutoEnableDesktopSyncAfterPaid(null, true)
      expect(updateConfig).toHaveBeenCalledTimes(1)
      const payload = updateConfig.mock.calls[0][0] as { cloudApiBaseUrl?: string }
      expect(payload.cloudApiBaseUrl).toBe(UPSTREAM)
    } finally {
      restore()
    }
  })

  it('hides the official-node quick fill but keeps the local dev shortcut', () => {
    const drawerSrc = readFileSync(
      join(settingsDir, 'official-cloud/OfficialCloudLoginDevEndpoint.tsx'),
      'utf8'
    )

    const gateIndex = drawerSrc.indexOf('IS_PERSONAL_BUILD ? null : (')
    const officialIndex = drawerSrc.indexOf('handleSaveEndpoint(DEFAULT_BAISHOU_CLOUD_API_URL)')
    const localDevIndex = drawerSrc.indexOf('handleSaveEndpoint(LOCAL_DEV_BAISHOU_CLOUD_API_URL)')
    expect(gateIndex).toBeGreaterThan(-1)
    expect(officialIndex).toBeGreaterThan(gateIndex)
    expect(localDevIndex).toBeGreaterThan(officialIndex)
    expect(drawerSrc).toContain(
      "placeholder={IS_PERSONAL_BUILD ? '' : DEFAULT_BAISHOU_CLOUD_API_URL}"
    )
  })

  it('leaves the sync form address empty until the user fills it (personal)', () => {
    const formSrc = readFileSync(join(settingsDir, 'components/sync/SyncConfigForm.tsx'), 'utf8')

    expect(formSrc).toContain(
      "cloudApiBaseUrl: IS_PERSONAL_BUILD ? '' : DEFAULT_BAISHOU_CLOUD_API_URL"
    )
    expect(formSrc).toContain(
      "cfg.cloudApiBaseUrl || (IS_PERSONAL_BUILD ? '' : DEFAULT_BAISHOU_CLOUD_API_URL)"
    )
  })

  it('gates the sync page auto-enable and deletion address on explicit confirmation', () => {
    const pageSrc = readFileSync(
      join(settingsDir, 'official-cloud/OfficialCloudSyncPage.tsx'),
      'utf8'
    )

    expect(pageSrc).toContain('!requiresExplicitCloudEndpoint(postSession)')
    expect(pageSrc).toContain('requiresExplicitCloudEndpoint(session ?? null)')
  })
})
