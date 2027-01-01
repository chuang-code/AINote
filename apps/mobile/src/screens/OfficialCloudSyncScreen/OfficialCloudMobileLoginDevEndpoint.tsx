import React, { useEffect, useState } from 'react'
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native'
import { ChevronDown, ChevronRight } from 'lucide-react-native'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_BAISHOU_CLOUD_API_URL,
  LOCAL_DEV_BAISHOU_CLOUD_API_URL,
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
  const [showEndpoint, setShowEndpoint] = useState(false)
  const [savedUrl, setSavedUrl] = useState(() => resolveMobileCloudEndpointDraft(initialApiBaseUrl))
  const [endpointDraft, setEndpointDraft] = useState(() =>
    resolveMobileCloudEndpointDraft(initialApiBaseUrl)
  )

  useEffect(() => {
    const normalized = resolveMobileCloudEndpointDraft(initialApiBaseUrl)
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
      await mobileBaiShouCloudSessionStore.setApiBaseUrl(normalized, {
        forceSwitch: true,
        explicit: true
      })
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
          <Input
            value={endpointDraft}
            onChangeText={(val) => {
              setEndpointDraft(val)
            }}
            autoCapitalize="none"
            keyboardType="url"
          />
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
              {t('official_cloud.endpoint_save', '保存节点')}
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
