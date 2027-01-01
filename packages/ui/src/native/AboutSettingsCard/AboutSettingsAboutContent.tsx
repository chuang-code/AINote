import React from 'react'
import { View, Text, Pressable, Image, ImageSourcePropType, Linking } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useNativeTheme } from '../theme'
import { Button } from '../Button'
import { mobileTypography } from '../../theme/tokens'
import { legalTitle } from '../../shared/ainote-legal'
import { AboutCloudLegalSection } from './AboutCloudLegalSection'

export interface AboutSettingsAboutContentProps {
  version: string
  heroImageSrc?: string | ImageSourcePropType
  onOpenGithubHost: () => void
  onOpenLegal?: () => void
  onLogoTap: () => void
  onDevTap: () => void
  onCopySupportEmail?: (email: string) => void | Promise<void>
  /** 版本来源标注（如「自用版」），仅在需要区分构建时传入 */
  editionLabel?: string
  personalBuild?: boolean
}

export const AboutSettingsAboutContent: React.FC<AboutSettingsAboutContentProps> = ({
  version,
  heroImageSrc,
  onOpenGithubHost,
  onOpenLegal,
  onLogoTap,
  onDevTap,
  onCopySupportEmail,
  editionLabel,
  personalBuild = false
}) => {
  const { t } = useTranslation()
  const { colors, tokens } = useNativeTheme()

  const heroSource = typeof heroImageSrc === 'string' ? { uri: heroImageSrc } : heroImageSrc
  const innerCardStyle = {
    backgroundColor: colors.bgSurface,
    borderRadius: tokens.radius.md,
    borderWidth: 1.5,
    borderColor: colors.borderControl,
    padding: tokens.spacing.md,
    gap: tokens.spacing.xs
  } as const

  return (
    <View
      style={{
        backgroundColor: colors.bgSurface,
        borderRadius: tokens.radius.lg,
        padding: tokens.spacing.lg,
        gap: tokens.spacing.md
      }}
    >
      <Pressable onPress={onLogoTap}>
        <View
          style={{
            width: '100%',
            height: 200,
            backgroundColor: colors.primaryContainer,
            borderRadius: tokens.radius.lg,
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden'
          }}
        >
          {heroSource ? (
            <Image
              source={heroSource}
              style={{ width: '100%', height: '100%' }}
              resizeMode="cover"
            />
          ) : null}
        </View>
      </Pressable>

      <View style={{ alignItems: 'center', gap: tokens.spacing.xs }}>
        <Text
          style={{
            fontSize: mobileTypography.display.fontSize,
            fontWeight: '600',
            color: colors.textPrimary
          }}
        >
          {personalBuild ? 'AINote' : t('about.app_name', '白守')}
        </Text>
        {editionLabel ? (
          <Text
            style={{ fontSize: mobileTypography.secondary.fontSize, color: colors.textSecondary }}
          >
            {editionLabel}
          </Text>
        ) : null}
        <Text style={{ fontSize: mobileTypography.primary.fontSize, color: colors.textSecondary }}>
          {version}
        </Text>
      </View>

      <Pressable onPress={onDevTap}>
        <View style={innerCardStyle}>
          <Text
            style={{
              fontSize: mobileTypography.secondary.fontSize,
              fontWeight: '600',
              color: colors.textPrimary
            }}
          >
            {personalBuild ? '开发维护' : t('about.core_developer_label', '核心开发者')}
          </Text>
          <Text style={{ fontSize: mobileTypography.primary.fontSize, color: colors.textPrimary }}>
            {personalBuild ? 'chuang' : 'Anson & Kasumiame Sakura & Tenkou Akatsuki'}
          </Text>
          {!personalBuild && (
            <Text
              style={{ fontSize: mobileTypography.secondary.fontSize, color: colors.textSecondary }}
            >
              The Trio
            </Text>
          )}
        </View>
      </Pressable>

      {personalBuild ? (
        <Pressable accessibilityRole="button" accessibilityLabel={legalTitle} onPress={onOpenLegal}>
          <View
            style={[
              innerCardStyle,
              { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }
            ]}
          >
            <Text
              style={{
                flex: 1,
                fontSize: mobileTypography.primary.fontSize,
                color: colors.textPrimary
              }}
            >
              {legalTitle}
            </Text>
            <Text style={{ color: colors.textSecondary, fontSize: 22 }}>›</Text>
          </View>
        </Pressable>
      ) : (
        <>
          <View style={innerCardStyle}>
            <Text
              style={{
                fontSize: mobileTypography.secondary.fontSize,
                fontWeight: '600',
                color: colors.textPrimary
              }}
            >
              {t('about.copyright_label', '版权信息')}
            </Text>
            <Text
              style={{ fontSize: mobileTypography.primary.fontSize, color: colors.textPrimary }}
            >
              {t('about.copyright_owner', '狐信科技 (Foxletters)')}
            </Text>
            <Text
              style={{ fontSize: mobileTypography.secondary.fontSize, color: colors.textSecondary }}
            >
              {t('about.copyright_statement', 'Copyright © 2026')}
            </Text>
          </View>

          <Pressable onPress={() => Linking.openURL('https://www.gnu.org/licenses/agpl-3.0.html')}>
            <View style={innerCardStyle}>
              <Text
                style={{
                  fontSize: mobileTypography.secondary.fontSize,
                  fontWeight: '600',
                  color: colors.textPrimary
                }}
              >
                {t('about.oss_license_label', '开源协议')}
              </Text>
              <Text
                style={{ fontSize: mobileTypography.primary.fontSize, color: colors.textPrimary }}
              >
                AGPL v3.0
              </Text>
              <Text
                style={{
                  fontSize: mobileTypography.secondary.fontSize,
                  color: colors.textSecondary
                }}
              >
                GNU Affero General Public License v3.0
              </Text>
            </View>
          </Pressable>

          <AboutCloudLegalSection onCopySupportEmail={onCopySupportEmail} />
        </>
      )}

      {!personalBuild && (
        <View style={{ gap: tokens.spacing.sm, width: '100%' }}>
          <Button
            size="lg"
            variant="outlined"
            className="w-full"
            style={{ width: '100%' }}
            onPress={onOpenGithubHost}
          >
            {t('about.visit_github', '访问 GitHub 仓库')}
          </Button>
        </View>
      )}
    </View>
  )
}
