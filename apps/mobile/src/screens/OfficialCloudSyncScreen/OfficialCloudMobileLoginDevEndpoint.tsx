import React, { useEffect, useState } from 'react'
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { ChevronDown, ChevronRight } from 'lucide-react-native'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_BAISHOU_CLOUD_API_URL,
  LOCAL_DEV_BAISHOU_CLOUD_API_URL,
  isLanHttpEndpoint,
  validateCloudEndpoint
} from '@baishou/shared'
import { Button, Input, useNativeToast, type useNativeTheme } from '@baishou/ui/native'
import { mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import { IS_PERSONAL_BUILD } from '../../constants/personal-build-flag'
import { mobileBaiShouCloudSessionStore } from '../../services/mobile-baishou-cloud-session.store'
import { resolveMobileCloudEndpointDraft } from './official-cloud-mobile-endpoint-gate'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

export interface OfficialCloudMobileLoginDevEndpointProps {
  initialApiBaseUrl: string
  colors: ThemeColors
  onDirtyChange: (dirty: boolean) => void
  onEndpointChange: (normalizedUrl: string) => void
}

export const OfficialCloudMobileLoginDevEndpoint: React.FC<
  OfficialCloudMobileLoginDevEndpointProps
> = ({ initialApiBaseUrl, colors, onDirtyChange, onEndpointChange }) => {
  const { t } = useTranslation()
  const toast = useNativeToast()
  const [pendingLan, setPendingLan] = useState('')
  const [showEndpoint, setShowEndpoint] = useState(false)
  const [savedUrl, setSavedUrl] = useState(() => resolveMobileCloudEndpointDraft(initialApiBaseUrl))
  const [endpointDraft, setEndpointDraft] = useState(() =>
    resolveMobileCloudEndpointDraft(initialApiBaseUrl)
  )

  useEffect(() => {
    const normalized = resolveMobileCloudEndpointDraft(initialApiBaseUrl)
    setPendingLan('')
    setSavedUrl(normalized)
    setEndpointDraft(normalized)
    onEndpointChange(normalized)
  }, [initialApiBaseUrl, onEndpointChange])

  useEffect(() => {
    onDirtyChange(endpointDraft.trim() !== savedUrl)
  }, [endpointDraft, savedUrl, onDirtyChange])

  const handleSaveEndpoint = async (nextRaw?: string) => {
    try {
      if (!(nextRaw ?? endpointDraft).trim()) {
        throw new Error(t('official_cloud.endpoint_required_error', '请填写服务器地址'))
      }
      const normalized = validateCloudEndpoint(nextRaw ?? endpointDraft)
      if (isLanHttpEndpoint(normalized) && normalized !== savedUrl && pendingLan !== normalized) {
        setPendingLan(normalized)
        return
      }
      await mobileBaiShouCloudSessionStore.setApiBaseUrl(normalized, {
        forceSwitch: true,
        explicit: true
      })
      setPendingLan('')
      setSavedUrl(normalized)
      setEndpointDraft(normalized)
      onEndpointChange(normalized)
      toast.showSuccess(
        t('official_cloud.endpoint_saved_toast', '服务器节点已更新为 {{url}}', { url: normalized })
      )
    } catch (error) {
      toast.showError(String(error))
    }
  }

  return (
    <>
      <TouchableOpacity
        style={styles.endpointToggle}
        onPress={() => setShowEndpoint((v) => !v)}
        activeOpacity={0.7}
      >
        {showEndpoint ? (
          <ChevronDown size={15} color={colors.textTertiary} />
        ) : (
          <ChevronRight size={15} color={colors.textTertiary} />
        )}
        <Text style={[styles.caption, { color: colors.textTertiary }]}>
          {t('official_cloud.advanced_endpoint_toggle', '高级连接设置（服务器地址）')}
        </Text>
      </TouchableOpacity>

      <Text style={[styles.caption, { color: colors.textTertiary }]}>
        {savedUrl || t('official_cloud.endpoint_unset', '尚未设置服务器地址')}
      </Text>
      {showEndpoint && (
        <View
          style={[
            styles.endpointBox,
            { backgroundColor: colors.bgSurface, borderColor: colors.borderSubtle }
          ]}
        >
          {IS_PERSONAL_BUILD && (
            <Text style={[styles.caption, { color: colors.textSecondary }]}>
              局域网可填 http://电脑的内网IP:3100，公网请使用 HTTPS。通过 USB 调试连接电脑上的 WSL
              时，在电脑执行 adb reverse tcp:3100 tcp:3100，再填写 http://127.0.0.1:3100。
            </Text>
          )}
          <Input
            value={endpointDraft}
            onChangeText={(val) => {
              setPendingLan('')
              setEndpointDraft(val)
            }}
            autoCapitalize="none"
            keyboardType="url"
          />
          {pendingLan && (
            <Text style={[styles.caption, { color: colors.textPrimary }]}>
              HTTP 不加密传输，登录密码和会话令牌可能被截获。请仅在可信局域网内连接 {pendingLan}。
            </Text>
          )}
          <View style={styles.rowEnd}>
            {IS_PERSONAL_BUILD ? null : (
              <Button
                variant="outline"
                size="md"
                onPress={() => void handleSaveEndpoint(DEFAULT_BAISHOU_CLOUD_API_URL)}
              >
                {t('official_cloud.endpoint_official', '官方节点')}
              </Button>
            )}
            <Button
              variant="outline"
              size="md"
              onPress={() => void handleSaveEndpoint(LOCAL_DEV_BAISHOU_CLOUD_API_URL)}
            >
              {t('official_cloud.endpoint_local_dev', '本地联调 (3100)')}
            </Button>
            <Button variant="primary" size="md" onPress={() => void handleSaveEndpoint()}>
              {pendingLan ? '确认使用 HTTP' : t('official_cloud.endpoint_save', '保存节点')}
            </Button>
          </View>
        </View>
      )}
    </>
  )
}

const styles = StyleSheet.create({
  caption: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  endpointToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: sharedTokens.spacing.xs,
    paddingTop: sharedTokens.spacing.xs
  },
  endpointBox: {
    borderWidth: 1,
    borderRadius: sharedTokens.radius.md,
    padding: sharedTokens.spacing.sm,
    gap: sharedTokens.spacing.sm
  },
  rowEnd: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: sharedTokens.spacing.sm,
    flexWrap: 'wrap'
  }
})
