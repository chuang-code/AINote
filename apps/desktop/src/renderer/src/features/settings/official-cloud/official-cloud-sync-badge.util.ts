import type { BaiShouCloudSubscriptionStatus } from '@baishou/shared'

export type DesktopAutoSyncBadgeTone = 'success' | 'warn' | 'neutral'

export interface DesktopAutoSyncBadge {
  tone: DesktopAutoSyncBadgeTone
  text: string
}

/**
 * 自动同步状态胶囊：
 * - active 保持既有「守护中 / 已暂停」文案；
 * - 状态未知时区分「加载中」「刷新失败」「已加载但服务端未返回状态」，不再一律显示异常；
 * - 已知非 active 状态只给出中性的管理员提示，不出现付费引导文案。
 */
export function resolveDesktopAutoSyncBadge(params: {
  subStatus: BaiShouCloudSubscriptionStatus | null
  isCloudSwitchOn: boolean
  hasRefreshFailure?: boolean
  isLoadingStatus?: boolean
  t: (key: string, defaultValue: string) => string
}): DesktopAutoSyncBadge {
  const {
    subStatus,
    isCloudSwitchOn,
    hasRefreshFailure = false,
    isLoadingStatus = false,
    t
  } = params

  if (subStatus === 'active') {
    return isCloudSwitchOn
      ? { tone: 'success', text: t('official_cloud.auto_sync_badge_on', '后台无感守护中') }
      : { tone: 'neutral', text: t('official_cloud.auto_sync_badge_off', '已暂停自动同步') }
  }

  if (subStatus === null) {
    if (hasRefreshFailure) {
      return {
        tone: 'warn',
        text: t('official_cloud.overview_refresh_failed_title', '刷新账户状态失败')
      }
    }
    if (isLoadingStatus) {
      return {
        tone: 'neutral',
        text: t('official_cloud.account_status_loading_title', '正在读取云端账户与服务状态…')
      }
    }
    return {
      tone: 'neutral',
      text: t('official_cloud.account_sync_status_unknown', '账户状态未知 · 请刷新状态')
    }
  }

  return {
    tone: 'warn',
    text: t('official_cloud.account_sync_status_abnormal', '订阅状态异常 · 请联系管理员')
  }
}
