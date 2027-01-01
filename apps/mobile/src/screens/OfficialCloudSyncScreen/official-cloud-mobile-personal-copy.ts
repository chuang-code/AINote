import { IS_PERSONAL_BUILD } from '../../constants/personal-build-flag'

const PERSONAL_CLOUD_COPY_KEYS = new Set([
  'official_cloud.loading_state',
  'official_cloud.member_plaque_syncing_desc',
  'official_cloud.member_plaque_syncing_title',
  'official_cloud.mobile_login_card_title',
  'official_cloud.mobile_register_card_title',
  'official_cloud.sync_console_title',
  'official_cloud.toast_login_success'
])

/**
 * 自用版将面向用户的「官方云 / 会员」措辞替换为自建云与服务状态文案；
 * 官方版与未登记的键保持原样。
 */
export function resolveMobileCloudCopyKey(key: string): string {
  return IS_PERSONAL_BUILD && PERSONAL_CLOUD_COPY_KEYS.has(key) ? `${key}_personal` : key
}

export function resolveMobileCloudPageTitleKey(): string {
  return IS_PERSONAL_BUILD ? 'official_cloud.page_title_personal' : 'settings.official_cloud_sync'
}

export function resolveMobileCloudNavLabelKey(): string {
  return IS_PERSONAL_BUILD
    ? 'settings.official_cloud_sync_personal'
    : 'settings.official_cloud_sync'
}
