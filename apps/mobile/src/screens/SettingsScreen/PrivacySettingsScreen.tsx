import React, { useCallback } from 'react'
import { ScrollView, StyleSheet } from 'react-native'
import * as Clipboard from 'expo-clipboard'
import { useTranslation } from 'react-i18next'
import { scrollIndicatorStyle, useNativeTheme, useNativeToast } from '@baishou/ui/native'
import { AboutSettingsPrivacyContent } from '@baishou/ui/native'
import { StackScreenLayout } from '../../components/StackScreenLayout'
import { getStackScreenChrome } from '../../components/stackScreenChrome'
import { IS_PERSONAL_BUILD } from '../../constants/app-identity'
import { sharedTokens } from '@baishou/ui/theme/tokens'

export const PrivacySettingsScreen: React.FC = () => {
  const { t } = useTranslation()
  const { colors, isDark } = useNativeTheme()
  const toast = useNativeToast()
  const chrome = getStackScreenChrome(colors)

  const handleCopySupportEmail = useCallback(
    async (email: string) => {
      try {
        await Clipboard.setStringAsync(email)
        toast.showSuccess(
          t('official_cloud.toast_copied_email', '已复制官方联系邮箱：ansontrio1004@gmail.com')
        )
      } catch {
        toast.showError(t('common.copy_failed', '复制失败，请手动复制'))
      }
    },
    [t, toast]
  )

  return (
    <StackScreenLayout
      title={
        IS_PERSONAL_BUILD
          ? t('settings.personal_privacy_title', '数据与隐私说明')
          : t('settings.development_philosophy', '开发哲学与无痕承诺')
      }
      {...chrome}
      contentStyle={styles.layoutContent}
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        indicatorStyle={scrollIndicatorStyle(isDark)}
      >
        <AboutSettingsPrivacyContent
          personalBuild={IS_PERSONAL_BUILD}
          onCopySupportEmail={handleCopySupportEmail}
        />
      </ScrollView>
    </StackScreenLayout>
  )
}

const styles = StyleSheet.create({
  layoutContent: { flex: 1 },
  scroll: { flex: 1 },
  scrollContent: {
    padding: sharedTokens.spacing.md,
    paddingBottom: sharedTokens.spacing.xl,
    gap: sharedTokens.spacing.mdPlus
  }
})
