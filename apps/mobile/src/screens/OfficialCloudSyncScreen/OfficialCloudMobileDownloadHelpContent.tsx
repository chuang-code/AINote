import React from 'react'
import { Text, View } from 'react-native'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type {
  BaiShouCloudAccountOverviewDto,
  BaiShouCloudSessionStateDto,
  BaiShouCloudSubscriptionStatus,
  BaiShouCloudUpdateProfileResultDto,
  BaiShouCloudUserTitleDto
} from '@baishou/shared'
import { Button, type useNativeTheme } from '@baishou/ui/native'
import { officialCloudAccountCardStyles as styles } from './official-cloud-account-card.styles'
import type { DownloadQuotaHelpBreakdown } from './official-cloud-quota-help.util'
import { resolveMobileCloudCopyKey } from './official-cloud-mobile-personal-copy'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

export function buildMobileProfileCachePatch(
  updated: BaiShouCloudUpdateProfileResultDto,
  field: 'avatarUrl' | 'nickname'
): Partial<NonNullable<BaiShouCloudSessionStateDto['user']>> {
  const nextEquipped = updated.user?.equippedTitle ?? updated.equippedTitle
  const value = updated.user?.[field] !== undefined ? updated.user[field] : updated[field]
  return {
    [field]: value,
    ...(nextEquipped !== undefined ? { equippedTitle: nextEquipped } : {})
  }
}

export function resolveMobileEffectiveEquippedTitle(params: {
  optimisticTitle: {
    baseOverviewUser: unknown
    userId: string | null
    title: BaiShouCloudUserTitleDto | null
  } | null
  cloudUserId: string | null
  overviewUser: BaiShouCloudAccountOverviewDto['user'] | undefined
  sessionEquippedTitle: BaiShouCloudUserTitleDto | null | undefined
}): BaiShouCloudUserTitleDto | null {
  const { optimisticTitle, cloudUserId, overviewUser, sessionEquippedTitle } = params
  if (
    optimisticTitle !== null &&
    optimisticTitle.userId === cloudUserId &&
    optimisticTitle.baseOverviewUser === overviewUser
  ) {
    return optimisticTitle.title
  }
  return overviewUser?.equippedTitle !== undefined
    ? overviewUser.equippedTitle
    : (sessionEquippedTitle ?? null)
}

export function resolveMobileAccountSyncStatusText(params: {
  subStatus: BaiShouCloudSubscriptionStatus | null
  hasRefreshFailure: boolean
  isAutoSyncing: boolean
  isCloudSwitchOn: boolean
  t: TFunction
}): string {
  const { subStatus, hasRefreshFailure, isAutoSyncing, isCloudSwitchOn, t } = params
  if (subStatus === null) {
    return hasRefreshFailure
      ? t('official_cloud.overview_refresh_failed_title', '刷新账户状态失败')
      : t(
          resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_title'),
          '正在同步云端账户与会员状态…'
        )
  }
  if (subStatus !== 'active') {
    return t('official_cloud.account_sync_status_abnormal', '订阅状态异常 · 请联系管理员')
  }
  if (isAutoSyncing) return t('official_cloud.auto_sync_running', '官方自动同步中…')
  return isCloudSwitchOn
    ? t('official_cloud.auto_sync_standby', '自动同步已开启')
    : t('official_cloud.auto_sync_paused', '自动云同步未开启')
}

export interface OfficialCloudMobileDownloadHelpContentProps {
  help: DownloadQuotaHelpBreakdown
  addonColor: string
  colors: ThemeColors
}

export const OfficialCloudMobileDownloadHelpContent: React.FC<
  OfficialCloudMobileDownloadHelpContentProps
> = ({ help, addonColor, colors }) => (
  <View style={styles.downloadHelpWrap}>
    <Text style={[styles.downloadHelpTitle, { color: colors.textPrimary }]}>{help.title}</Text>
    <View style={styles.downloadHelpList}>
      <Text style={[styles.downloadHelpItem, { color: colors.textPrimary }]}>{help.baseLine}</Text>
      {help.resetLine ? (
        <Text style={[styles.downloadHelpItem, { color: colors.textSecondary }]}>
          {help.resetLine}
        </Text>
      ) : null}
      <Text style={[styles.downloadHelpItem, { color: addonColor }]}>{help.addonLine}</Text>
    </View>
    <View style={[styles.downloadHelpDivider, { backgroundColor: colors.borderSubtle }]} />
    <Text style={[styles.caption, { color: colors.textSecondary }]}>{help.ruleHint}</Text>
  </View>
)

export interface OfficialCloudMobileUnsubscribedBannerProps {
  hasRefreshFailure: boolean
  hasCachedOverview: boolean
  isSyncingInitialSub: boolean
  overviewError: string | null
  refreshing: boolean
  colors: ThemeColors
  onRefresh: () => void
}

export const OfficialCloudMobileUnsubscribedBanner: React.FC<
  OfficialCloudMobileUnsubscribedBannerProps
> = ({
  hasRefreshFailure,
  hasCachedOverview,
  isSyncingInitialSub,
  overviewError,
  refreshing,
  colors,
  onRefresh
}) => {
  const { t } = useTranslation()

  if (hasRefreshFailure) {
    return (
      <View
        style={[
          styles.unsubscribedCard,
          { backgroundColor: colors.bgSurface, borderColor: colors.warning }
        ]}
      >
        <View style={styles.flex1}>
          <Text style={[styles.unsubTitle, { color: colors.textPrimary }]}>
            {hasCachedOverview
              ? t('official_cloud.overview_refresh_failed_title', '刷新账户状态失败')
              : t('official_cloud.member_plaque_offline_title', '暂无法连接白守云服务')}
          </Text>
          {hasCachedOverview ? (
            <Text style={[styles.caption, { color: colors.textSecondary }]} numberOfLines={3}>
              {t(
                'official_cloud.overview_refresh_failed_cached_desc',
                '当前显示的是上次成功获取的账户信息，最新状态刷新失败，请稍后重试。'
              )}
            </Text>
          ) : null}
          <Text style={[styles.caption, { color: colors.textSecondary }]} numberOfLines={3}>
            {overviewError}
          </Text>
        </View>
        <Button
          variant="outline"
          size="sm"
          onPress={onRefresh}
          isLoading={refreshing}
          isDisabled={refreshing}
        >
          {t('official_cloud.btn_refresh_overview', '刷新状态')}
        </Button>
      </View>
    )
  }

  if (!isSyncingInitialSub) return null

  return (
    <View
      style={[
        styles.unsubscribedCard,
        { backgroundColor: colors.bgSurface, borderColor: colors.borderSubtle }
      ]}
    >
      <View style={styles.flex1}>
        <Text style={[styles.unsubTitle, { color: colors.textPrimary }]}>
          {t(
            resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_title'),
            '正在同步云端账户与会员状态…'
          )}
        </Text>
        <Text style={[styles.caption, { color: colors.textSecondary }]}>
          {t(
            resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_desc'),
            '正在从云端同步最新会员期限与配额明细…'
          )}
        </Text>
      </View>
    </View>
  )
}
