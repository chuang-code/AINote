import React, { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { ChevronRight, Clock, Smartphone } from 'lucide-react-native'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import type { BaiShouCloudSubscriptionStatus } from '@baishou/shared'
import { Button, SettingsHelpIconButton, Switch, type useNativeTheme } from '@baishou/ui/native'
import { mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import type { MobileCloudSyncSummary } from '../../services/mobile-baishou-cloud-session.cipher'
import { MobileSyncErrorBanner } from '../../components/MobileSyncErrorBanner'
import type { MobileSyncErrorInfo } from '../../providers/sync-error-state.types'
import { OfficialCloudMobileCapabilitiesHelpModal } from './OfficialCloudMobileHelpModals'
import { formatOfficialCloudLocalDateTime } from './official-cloud-mobile.utils'
import { resolveMobileCloudCopyKey } from './official-cloud-mobile-personal-copy'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

export function resolveMobileSyncStatusPillLabel(params: {
  subscriptionStatus: BaiShouCloudSubscriptionStatus | null
  hasRefreshFailure: boolean
  isAutoSyncing: boolean
  isCloudSwitchOn: boolean
  t: TFunction
}): string {
  const { subscriptionStatus, hasRefreshFailure, isAutoSyncing, isCloudSwitchOn, t } = params
  if (subscriptionStatus === null) {
    return hasRefreshFailure
      ? t('official_cloud.overview_refresh_failed_title', '刷新账户状态失败')
      : t(
          resolveMobileCloudCopyKey('official_cloud.member_plaque_syncing_title'),
          '正在同步云端账户与会员状态…'
        )
  }
  if (subscriptionStatus !== 'active') {
    return t('official_cloud.account_sync_status_abnormal', '订阅状态异常 · 请联系管理员')
  }
  if (isAutoSyncing) return t('official_cloud.auto_sync_running_short', '官方自动同步中…')
  return isCloudSwitchOn
    ? t('official_cloud.auto_sync_active_short', '后台无感守护中')
    : t('official_cloud.sync_status_paused', '未启用')
}

export interface OfficialCloudMobileSyncControlCardProps {
  colors: ThemeColors
  subscriptionStatus?: BaiShouCloudSubscriptionStatus | null
  hasRefreshFailure?: boolean
  isCloudSwitchOn: boolean
  unlocked: boolean
  isSyncBusy: boolean
  isAutoSyncing: boolean
  lastAutoSyncAt: string | null
  lastSyncSummary?: MobileCloudSyncSummary | null
  lastSyncError?: MobileSyncErrorInfo | null
  testingConn: boolean
  onToggleCloudSync: (val: boolean) => void
  onSyncNow: () => void
  onTestConn: () => void
  onOpenVersions: () => void
  onOpenDevices: () => void
}

export const OfficialCloudMobileSyncControlCard: React.FC<
  OfficialCloudMobileSyncControlCardProps
> = ({
  colors,
  subscriptionStatus = null,
  hasRefreshFailure = false,
  isCloudSwitchOn,
  unlocked,
  isSyncBusy,
  isAutoSyncing,
  lastAutoSyncAt,
  lastSyncSummary = null,
  lastSyncError = null,
  testingConn,
  onToggleCloudSync,
  onSyncNow,
  onTestConn,
  onOpenVersions,
  onOpenDevices
}) => {
  const { t } = useTranslation()
  const [capabilitiesHelpVisible, setCapabilitiesHelpVisible] = useState(false)

  const isSubActive = subscriptionStatus === 'active'
  const isSubExpired =
    subscriptionStatus === 'expired_readonly' ||
    subscriptionStatus === 'expired_frozen' ||
    subscriptionStatus === 'expired_purged'
  const isGuardActive = isCloudSwitchOn && isSubActive

  const statusPillLabel = resolveMobileSyncStatusPillLabel({
    subscriptionStatus,
    hasRefreshFailure,
    isAutoSyncing,
    isCloudSwitchOn,
    t
  })

  const switchSubtext =
    isSubActive && lastAutoSyncAt && isCloudSwitchOn
      ? t('official_cloud.sync_last_synced_meta', '最近同步：{{time}}', {
          time: formatOfficialCloudLocalDateTime(lastAutoSyncAt, true)
        })
      : null

  return (
    <View
      style={[styles.card, { backgroundColor: colors.bgSurface, borderColor: colors.borderSubtle }]}
    >
      <View style={styles.rowBetween}>
        <View style={styles.titleWithHelp}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
            {t(
              resolveMobileCloudCopyKey('official_cloud.sync_console_title'),
              '白守官方云同步控制台'
            )}
          </Text>
          <SettingsHelpIconButton
            accessibilityLabel={t(
              'official_cloud.capabilities_help_aria',
              '查看官方云核心守护能力说明'
            )}
            onPress={() => setCapabilitiesHelpVisible(true)}
          />
        </View>
        <View
          style={[
            styles.statusPill,
            {
              backgroundColor: isGuardActive ? colors.primaryLight : colors.bgSurface,
              borderColor: isGuardActive
                ? colors.primary
                : isSubExpired
                  ? colors.warning
                  : colors.borderSubtle
            }
          ]}
        >
          <Text
            style={[
              styles.statusPillText,
              {
                color: isGuardActive
                  ? colors.primary
                  : isSubExpired
                    ? colors.warning
                    : colors.textTertiary
              }
            ]}
          >
            {statusPillLabel}
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.switchCard,
          {
            backgroundColor: isGuardActive ? colors.primaryLight : colors.bgSurface,
            borderColor: isGuardActive ? colors.primary : colors.borderSubtle
          }
        ]}
      >
        <View style={styles.flex1}>
          <Text style={[styles.itemTitle, { color: colors.textPrimary }]}>
            {t('official_cloud.auto_sync_switch_title', '开启无感自动云同步')}
          </Text>
          {switchSubtext ? (
            <Text style={[styles.caption, { color: colors.textSecondary }]}>{switchSubtext}</Text>
          ) : null}
        </View>
        <Switch value={isCloudSwitchOn} onValueChange={onToggleCloudSync} />
      </View>

      <View style={styles.actionRow}>
        <Button
          variant="outline"
          size="md"
          isDisabled={!unlocked || testingConn}
          isLoading={testingConn}
          onPress={onTestConn}
          style={styles.flex1}
        >
          {testingConn
            ? t('official_cloud.btn_testing_conn', '检测中…')
            : t('official_cloud.btn_test_conn', '测试连接')}
        </Button>
        <Button
          variant="primary"
          size="md"
          isDisabled={!unlocked || isSyncBusy || isAutoSyncing}
          isLoading={isSyncBusy || isAutoSyncing}
          onPress={onSyncNow}
          style={styles.flex1}
        >
          {isSyncBusy || isAutoSyncing
            ? t('official_cloud.btn_syncing', '同步中…')
            : t('official_cloud.btn_sync_now', '立即同步')}
        </Button>
      </View>

      <MobileSyncErrorBanner error={lastSyncError} />

      {lastSyncSummary ? (
        <Text style={[styles.caption, { color: colors.textSecondary }]}>
          {t('data_sync.sync_completed_inline', '最近一次同步已完成（耗时 {{duration}} 秒）', {
            duration: ((lastSyncSummary.durationMs || 0) / 1000).toFixed(1)
          })}
        </Text>
      ) : null}

      <View style={[styles.divider, { backgroundColor: colors.borderSubtle }]} />

      <View style={styles.quickEntryList}>
        <Pressable
          onPress={onOpenVersions}
          accessibilityRole="button"
          style={({ pressed }) => [styles.quickEntryRow, { opacity: pressed ? 0.65 : 1 }]}
        >
          <View style={[styles.quickIconBox, { backgroundColor: colors.primaryLight }]}>
            <Clock size={16} color={colors.primary} strokeWidth={2} />
          </View>
          <Text style={[styles.quickEntryTitle, { color: colors.textPrimary }]} numberOfLines={1}>
            {t('official_cloud.versions_page_title', '历史版本时光机')}
          </Text>
          <ChevronRight size={16} color={colors.textTertiary} strokeWidth={2} />
        </Pressable>

        <View style={[styles.quickEntryDivider, { backgroundColor: colors.borderSubtle }]} />

        <Pressable
          onPress={onOpenDevices}
          accessibilityRole="button"
          style={({ pressed }) => [styles.quickEntryRow, { opacity: pressed ? 0.65 : 1 }]}
        >
          <View style={[styles.quickIconBox, { backgroundColor: colors.primaryLight }]}>
            <Smartphone size={16} color={colors.primary} strokeWidth={2} />
          </View>
          <Text style={[styles.quickEntryTitle, { color: colors.textPrimary }]} numberOfLines={1}>
            {t('official_cloud.btn_open_devices', '已绑设备管理')}
          </Text>
          <ChevronRight size={16} color={colors.textTertiary} strokeWidth={2} />
        </Pressable>
      </View>

      <OfficialCloudMobileCapabilitiesHelpModal
        visible={capabilitiesHelpVisible}
        onClose={() => setCapabilitiesHelpVisible(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  flex1: { flex: 1, flexBasis: 0, flexShrink: 1, minWidth: 0 },
  card: {
    borderRadius: sharedTokens.radius.card,
    borderWidth: 1,
    padding: sharedTokens.spacing.md,
    gap: sharedTokens.spacing.smPlus
  },
  titleWithHelp: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: sharedTokens.spacing.xs
  },
  sectionTitle: {
    flexShrink: 1,
    fontSize: mobileTypography.primary.fontSize,
    fontWeight: mobileTypography.title.fontWeight
  },
  statusPill: {
    paddingHorizontal: sharedTokens.spacing.sm,
    paddingVertical: sharedTokens.spacing.xxs,
    borderRadius: sharedTokens.radius.full,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0
  },
  statusPillText: { fontSize: mobileTypography.caption.fontSize, fontWeight: '600' },
  switchCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: sharedTokens.spacing.sm,
    padding: sharedTokens.spacing.smPlus,
    borderRadius: sharedTokens.radius.md,
    borderWidth: 1
  },
  itemTitle: { fontSize: mobileTypography.body.fontSize, fontWeight: '600' },
  caption: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: sharedTokens.spacing.xs },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: sharedTokens.spacing.sm
  },
  actionRow: { flexDirection: 'row', gap: sharedTokens.spacing.sm },
  quickEntryList: {
    gap: sharedTokens.spacing.xs
  },
  quickEntryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: sharedTokens.spacing.sm,
    paddingVertical: sharedTokens.spacing.xsPlus
  },
  quickEntryDivider: {
    height: StyleSheet.hairlineWidth
  },
  quickIconBox: {
    width: 30,
    height: 30,
    borderRadius: sharedTokens.radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0
  },
  quickEntryTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: mobileTypography.body.fontSize,
    fontWeight: '500'
  }
})
