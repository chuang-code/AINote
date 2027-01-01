import { beforeEach, describe, expect, it, vi } from 'vitest'

async function loadResolver(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../lib/personal-build', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  return import('../official-cloud/official-cloud-personal-copy')
}

describe('desktop personal cloud copy keys', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('keeps the official keys for non-personal builds', async () => {
    const mod = await loadResolver(false)

    expect(mod.resolveCloudCopyKey('official_cloud.account_section_title')).toBe(
      'official_cloud.account_section_title'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.loading_state')).toBe(
      'official_cloud.loading_state'
    )
    expect(mod.resolveCloudPageTitleKey()).toBe('settings.official_cloud_sync')
    expect(mod.resolveCloudNavLabel()).toEqual({
      key: 'settings.official_cloud_sync',
      fallback: '官方云同步'
    })
  })

  it('switches registered keys to personal overrides and leaves other keys alone', async () => {
    const mod = await loadResolver(true)

    expect(mod.resolveCloudCopyKey('official_cloud.account_section_title')).toBe(
      'official_cloud.account_section_title_personal'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.loading_state')).toBe(
      'official_cloud.loading_state_personal'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.toast_login_success')).toBe(
      'official_cloud.toast_login_success_personal'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.mobile_login_card_title')).toBe(
      'official_cloud.mobile_login_card_title_personal'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.mobile_register_card_title')).toBe(
      'official_cloud.mobile_register_card_title_personal'
    )
    expect(mod.resolveCloudCopyKey('official_cloud.sync_console_title')).toBe(
      'official_cloud.sync_console_title'
    )
    expect(mod.resolveCloudPageTitleKey()).toBe('official_cloud.page_title_personal')
    expect(mod.resolveCloudNavLabel()).toEqual({
      key: 'settings.official_cloud_sync_personal',
      fallback: '自建云同步'
    })
  })
})
