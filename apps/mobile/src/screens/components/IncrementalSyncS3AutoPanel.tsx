import React, { useState } from 'react'
import { View, Text, StyleSheet, Platform } from 'react-native'
import { useTranslation } from 'react-i18next'
import { s3Label, describeS3State, type S3PendingItem, type S3Trigger } from '@baishou/shared'
import { Button, Switch, Select } from '@baishou/ui/native'
import type { useNativeTheme } from '@baishou/ui/native'
import { mobileControlTokens, mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import { useMobileS3State, updateMobileS3 } from '../../providers/useMobileS3Auto'
import { canResolveConflictText, MobileSyncConflictModal } from './MobileSyncConflictModal'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

const TRIGGERS: S3Trigger[] = ['edit', 'startup', 'foreground', 'online', 'poll', 'background']
const INTERVAL_KEYS = ['delaySeconds', 'pollMinutes', 'backgroundMinutes'] as const

export const IncrementalSyncS3AutoPanel: React.FC<{ colors: ThemeColors }> = ({ colors }) => {
  const { t } = useTranslation()
  const s3 = useMobileS3State()
  const prefs = s3.preferences
  const [active, setActive] = useState<S3PendingItem | null>(null)

  if (Platform.OS !== 'android') {
    return (
      <Text style={[styles.hint, { color: colors.textSecondary }]}>
        {t('data_sync.s3_auto_android_only')}
      </Text>
    )
  }

  const pendingItems = s3.pendingItems ?? []

  return (
    <>
      <View style={styles.enableRow}>
        <Text style={[styles.enableTitle, { color: colors.textPrimary }]}>
          {t('data_sync.s3_auto_enable')}
        </Text>
        <Switch
          value={prefs.enabled}
          disabled={!s3.aligned}
          onValueChange={(enabled) => updateMobileS3({ enabled })}
        />
      </View>
      <Text style={[styles.hint, { color: colors.textSecondary }]}>{describeS3State(s3)}</Text>
      {pendingItems.length > 0 && (
        <View style={styles.pendingBlock}>
          <Text style={[styles.pendingTitle, { color: colors.textPrimary }]}>
            {t('data_sync.s3_pending_list_title', '待处理项')}
          </Text>
          {pendingItems.map((item) => (
            <View key={item.path} style={styles.pendingRow}>
              <View style={styles.pendingText}>
                <Text style={[styles.pendingDate, { color: colors.textPrimary }]}>
                  {item.date ?? item.path}
                </Text>
                <Text style={[styles.pendingReason, { color: colors.textSecondary }]}>
                  {item.reason}
                </Text>
              </View>
              {canResolveConflictText(item) && (
                <Button variant="text" size="sm" onPress={() => setActive(item)}>
                  {t('data_sync.s3_pending_view_action', '查看并处理')}
                </Button>
              )}
            </View>
          ))}
          <Text style={[styles.hint, { color: colors.textSecondary }]}>
            {t(
              'data_sync.s3_pending_list_hint',
              '未处理前该项不会上传也不会被覆盖，其余内容照常同步。'
            )}
          </Text>
        </View>
      )}
      {prefs.enabled && (
        <>
          {TRIGGERS.map((k) => (
            <View key={k} style={styles.inlineFieldRow}>
              <Text style={[styles.inlineFieldLabel, { color: colors.textSecondary }]}>
                {s3Label(k)}
              </Text>
              <Switch value={prefs[k]} onValueChange={(v) => updateMobileS3({ [k]: v })} />
            </View>
          ))}
          {INTERVAL_KEYS.map((k) => (
            <View key={k} style={styles.inlineFieldRow}>
              <Text style={[styles.inlineFieldLabel, { color: colors.textSecondary }]}>
                {k === 'delaySeconds'
                  ? t('data_sync.s3_auto_delay_label')
                  : k === 'pollMinutes'
                    ? t('data_sync.s3_auto_poll_label')
                    : t('data_sync.s3_auto_background_label')}
              </Text>
              <Select
                variant="settings"
                compact
                value={String(prefs[k])}
                triggerStyle={styles.compactSelectTrigger}
                options={(k === 'delaySeconds'
                  ? [10, 30, 60, 120]
                  : k === 'pollMinutes'
                    ? [1, 3, 5, 10, 15, 30, 60]
                    : [15, 30, 60, 120]
                ).map((v) => ({
                  value: String(v),
                  label: t(
                    k === 'delaySeconds'
                      ? 'data_sync.s3_auto_seconds_option'
                      : 'data_sync.s3_auto_minutes_option',
                    { value: v }
                  )
                }))}
                onValueChange={(v) => updateMobileS3({ [k]: Number(v) })}
              />
            </View>
          ))}
          <Text style={[styles.hint, { color: colors.textSecondary }]}>
            {t('data_sync.s3_auto_background_hint')}
          </Text>
          <View style={styles.inlineFieldRow}>
            <Text style={[styles.inlineFieldLabel, { color: colors.textSecondary }]}>
              {t('data_sync.s3_auto_chat_fast_label')}
            </Text>
            <Switch
              value={prefs.chatFast}
              onValueChange={(chatFast) => updateMobileS3({ chatFast })}
            />
          </View>
          <Text style={[styles.hint, { color: colors.textSecondary }]}>
            {t(
              'data_sync.s3_auto_chat_fast_hint_mobile',
              '开启后聊天页会更频繁检查新消息，离开聊天页后恢复常规频率；关闭后聊天按普通文件规则处理。'
            )}
          </Text>
        </>
      )}
      {active && (
        <MobileSyncConflictModal item={active} colors={colors} onClose={() => setActive(null)} />
      )}
    </>
  )
}

const styles = StyleSheet.create({
  enableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: sharedTokens.spacing.mdTight,
    marginBottom: sharedTokens.spacing.smPlus
  },
  enableTitle: { fontSize: mobileTypography.body.fontSize, fontWeight: '600' },
  hint: {
    fontSize: mobileTypography.caption.fontSize,
    lineHeight: 18,
    marginTop: sharedTokens.spacing.xsPlus,
    marginBottom: sharedTokens.spacing.xs
  },
  inlineFieldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: mobileControlTokens.height,
    marginTop: sharedTokens.spacing.smPlus,
    marginBottom: sharedTokens.spacing.xs,
    gap: sharedTokens.spacing.sm
  },
  inlineFieldLabel: {
    fontSize: mobileTypography.secondary.fontSize,
    fontWeight: '500',
    flex: 1
  },
  compactSelectTrigger: {
    minHeight: mobileControlTokens.height,
    paddingHorizontal: mobileControlTokens.inputPaddingHorizontal,
    paddingVertical: sharedTokens.spacing.xs,
    borderRadius: sharedTokens.radius.md
  },
  pendingBlock: { marginTop: sharedTokens.spacing.sm },
  pendingTitle: {
    fontSize: mobileTypography.secondary.fontSize,
    fontWeight: '600',
    marginBottom: sharedTokens.spacing.xs
  },
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: sharedTokens.spacing.sm,
    marginBottom: sharedTokens.spacing.xs
  },
  pendingText: { flex: 1 },
  pendingDate: { fontSize: mobileTypography.secondary.fontSize, fontWeight: '500' },
  pendingReason: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 }
})
