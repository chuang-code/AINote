import { beforeEach, describe, expect, it, vi } from 'vitest'

async function loadResolver(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../constants/personal-build-flag', () => ({
    IS_PERSONAL_BUILD: personalBuild
  }))
  return import('../official-cloud-mobile-personal-copy')
}

describe('mobile personal cloud copy keys', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('keeps the official keys for non-personal builds', async () => {
    const mod = await loadResolver(false)

    expect(mod.resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_title')).toBe(
      'official_cloud.member_plaque_syncing_title'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.sync_console_title')).toBe(
      'official_cloud.sync_console_title'
    )
    expect(mod.resolveMobileCloudPageTitleKey()).toBe('settings.official_cloud_sync')
    expect(mod.resolveMobileCloudNavLabelKey()).toBe('settings.official_cloud_sync')
  })

  it('switches registered keys to personal overrides and leaves other keys alone', async () => {
    const mod = await loadResolver(true)

    expect(mod.resolveMobileCloudCopyKey('official_cloud.loading_state')).toBe(
      'official_cloud.loading_state_personal'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_title')).toBe(
      'official_cloud.member_plaque_syncing_title_personal'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_desc')).toBe(
      'official_cloud.member_plaque_syncing_desc_personal'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.sync_console_title')).toBe(
      'official_cloud.sync_console_title_personal'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.toast_login_success')).toBe(
      'official_cloud.toast_login_success_personal'
    )
    expect(mod.resolveMobileCloudCopyKey('official_cloud.account_section_title')).toBe(
      'official_cloud.account_section_title'
    )
    expect(mod.resolveMobileCloudPageTitleKey()).toBe('official_cloud.page_title_personal')
    expect(mod.resolveMobileCloudNavLabelKey()).toBe('settings.official_cloud_sync_personal')
  })
})
