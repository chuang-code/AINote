import React from 'react'
import { View, Text } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useNativeTheme } from '../theme'
import { mobileTypography } from '../../theme/tokens'
import { AboutCloudLegalSection } from './AboutCloudLegalSection'

export interface AboutSettingsPrivacyContentProps {
  onCopySupportEmail?: (email: string) => void | Promise<void>
  personalBuild?: boolean
}

export const AboutSettingsPrivacyContent: React.FC<AboutSettingsPrivacyContentProps> = ({
  onCopySupportEmail,
  personalBuild = false
}) => {
  const { t } = useTranslation()
  const { colors, tokens } = useNativeTheme()

  const items = personalBuild
    ? [
        {
          title: t('privacy.personal_storage_title', '1. 本地数据'),
          desc: t(
            'privacy.personal_storage_desc',
            '日记、附件与本地索引数据库保存在本机工作区目录中，文件格式开放，可随时复制、导出或迁移。'
          )
        },
        {
          title: t('privacy.personal_network_title', '2. 网络请求'),
          desc: t(
            'privacy.personal_network_desc',
            '应用只在你主动配置并使用对应功能时，才向你指定的服务地址发起请求，例如模型接口、同步服务与联网搜索。'
          )
        },
        {
          title: t('privacy.personal_sync_title', '3. 自建同步'),
          desc: t(
            'privacy.personal_sync_desc',
            '同步目标由你自行部署或指定（自建服务、S3 兼容存储、WebDAV、Git）。请自行保管同步凭据与加密主密码，并将存储服务设为私有读写。'
          )
        }
      ]
    : [
        {
          title: t('privacy.data_ownership', '1. 数据主权'),
          desc: t(
            'privacy.data_ownership_desc',
            '白守始终认为，记忆是灵魂的延伸。你的日记以纯文本 Markdown 及附件形式完整保存在本地工作区（Vault）中，格式开放、永远属于你；本地 SQLite 仅作为影子索引与检索缓存，即使清空也可随时从文件安全重建。除你主动配置的模型服务与云同步目标外，白守绝不收集或上传你的任何数据。'
          )
        },
        {
          title: t('privacy.local_first', '2. 本地优先'),
          desc: t(
            'privacy.local_first_desc',
            '即便在离线断网环境下，你依然可以丝滑书写日记。所有的 AI 伙伴交互与记忆总结均由你按需主动发起，直连你配置的模型服务商或本地离线大模型。白守不设任何中心化中转服务器，记录与生成内容全部保存在本地，绝不被挪用于模型训练。'
          )
        },
        {
          title: t('privacy.transparency', '3. 透明与安全'),
          desc: t(
            'privacy.transparency_v2_desc',
            '白守支持多设备双向增量云同步与全量快照备份。你可以选择「白守官方云」（采用客户端本地零知识端到端加密，服务端仅存储密文且永不触碰明文与主密码），或将工作区安全同步至完全掌控的 WebDAV（如 NAS、坚果云）与 S3 兼容对象存储（如 Cloudflare R2、MinIO），桌面端亦支持 Git 版本管理。你也可随时通过 ZIP 一键导出带走全部回忆，实现真正的端到端自主掌控。'
          )
        }
      ]

  return (
    <View
      style={{
        backgroundColor: colors.bgSurface,
        borderRadius: tokens.radius.lg,
        padding: tokens.spacing.lg,
        gap: tokens.spacing.lg
      }}
    >
      <Text
        style={{
          fontSize: mobileTypography.title.fontSize,
          fontWeight: '600',
          color: colors.textPrimary
        }}
      >
        {personalBuild
          ? t('settings.personal_privacy_title', '数据与隐私说明')
          : t('settings.development_philosophy', '开发哲学与无痕承诺')}
      </Text>

      <View style={{ gap: tokens.spacing.md }}>
        {items.map((item) => (
          <View key={item.title} style={{ gap: tokens.spacing.xs }}>
            <Text
              style={{
                fontSize: mobileTypography.primary.fontSize,
                fontWeight: '600',
                color: colors.textPrimary
              }}
            >
              {item.title}
            </Text>
            <Text
              style={{
                fontSize: mobileTypography.secondary.fontSize,
                color: colors.textSecondary,
                lineHeight: 22
              }}
            >
              {item.desc}
            </Text>
          </View>
        ))}
      </View>

      {personalBuild ? null : (
        <View style={{ gap: tokens.spacing.md }}>
          <AboutCloudLegalSection onCopySupportEmail={onCopySupportEmail} />
        </View>
      )}
    </View>
  )
}
