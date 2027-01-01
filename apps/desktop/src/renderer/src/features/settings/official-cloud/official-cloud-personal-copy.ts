import { IS_PERSONAL_BUILD } from '../../../lib/personal-build'

const PERSONAL_CLOUD_COPY_KEYS = new Set([
  'official_cloud.account_section_title',
  'official_cloud.loading_state',
  'official_cloud.mobile_login_card_title',
  'official_cloud.mobile_register_card_title',
  'official_cloud.toast_login_success'
])

/**
 * 自用版将面向用户的「官方云 / 会员」措辞替换为自建云与服务状态文案；
 * 官方版与未登记的键保持原样。
 */
export function resolveCloudCopyKey(key: string): string {
  return IS_PERSONAL_BUILD && PERSONAL_CLOUD_COPY_KEYS.has(key) ? `${key}_personal` : key
}

export function resolveCloudPageTitleKey(): string {
  return IS_PERSONAL_BUILD ? 'official_cloud.page_title_personal' : 'settings.official_cloud_sync'
}

export function resolveCloudNavLabel(): { key: string; fallback: string } {
  return IS_PERSONAL_BUILD
    ? { key: 'settings.official_cloud_sync_personal', fallback: '自建云同步' }
    : { key: 'settings.official_cloud_sync', fallback: '官方云同步' }
}
