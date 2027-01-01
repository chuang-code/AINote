import React, { useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_BAISHOU_CLOUD_API_URL,
  LOCAL_DEV_BAISHOU_CLOUD_API_URL,
  validateCloudEndpoint,
  normalizeBaiShouCloudClientErrorMessage
} from '@baishou/shared'
import { Button, Input, useToast } from '@baishou/ui'
import { IS_PERSONAL_BUILD } from '../../../lib/personal-build'
import { resolveCloudEndpointDraft } from './official-cloud-endpoint-gate'
import loginStyles from './OfficialCloudLogin.module.css'
import styles from './OfficialCloudSync.module.css'

export interface OfficialCloudLoginDevEndpointProps {
  initialApiBaseUrl: string
  onDirtyChange: (dirty: boolean) => void
  onEndpointChange: (normalizedUrl: string) => void
}

export const OfficialCloudLoginDevEndpoint: React.FC<OfficialCloudLoginDevEndpointProps> = ({
  initialApiBaseUrl,
  onDirtyChange,
  onEndpointChange
}) => {
  const { t } = useTranslation()
  const toast = useToast()
  const [showEndpoint, setShowEndpoint] = useState(false)
  const [savedUrl, setSavedUrl] = useState(() => resolveCloudEndpointDraft(initialApiBaseUrl))
  const [endpointDraft, setEndpointDraft] = useState(() =>
    resolveCloudEndpointDraft(initialApiBaseUrl)
  )

  useEffect(() => {
    const normalized = resolveCloudEndpointDraft(initialApiBaseUrl)
    setSavedUrl(normalized)
    setEndpointDraft(normalized)
    onEndpointChange(normalized)
  }, [initialApiBaseUrl, onEndpointChange])

  const effectiveUrl = savedUrl

  useEffect(() => {
    onDirtyChange(endpointDraft.trim() !== savedUrl)
  }, [endpointDraft, savedUrl, onDirtyChange])

  const handleSaveEndpoint = async (nextUrlRaw?: string) => {
    try {
      if (!(nextUrlRaw ?? endpointDraft).trim()) {
        throw new Error(t('official_cloud.endpoint_required_error', '请填写服务器地址'))
      }
      const normalized = validateCloudEndpoint(nextUrlRaw ?? endpointDraft)
      await window.api.baishouCloud.setApiBaseUrl(normalized)
      setSavedUrl(normalized)
      setEndpointDraft(normalized)
      onEndpointChange(normalized)
      toast.showSuccess(
        t('official_cloud.endpoint_saved_toast', '服务器节点已更新为 {{url}}', { url: normalized })
      )
    } catch (err: unknown) {
      const msg = normalizeBaiShouCloudClientErrorMessage(err)
      toast.showError(msg || t('official_cloud.toast_auth_failed', '认证失败，请检查账号或验证码'))
    }
  }

  return (
    <>
      <button
        type="button"
        className={styles.collapseToggle}
        aria-expanded={showEndpoint}
        onClick={() => setShowEndpoint((v) => !v)}
      >
        <ChevronRight
          size={14}
          className={`${loginStyles.endpointChevron}${showEndpoint ? ` ${loginStyles.endpointChevronOpen}` : ''}`}
        />
        {t('official_cloud.advanced_endpoint_toggle', '高级连接设置（服务器地址）')}
      </button>
      <div className={styles.metaText}>
        {effectiveUrl || t('official_cloud.endpoint_unset', '尚未设置服务器地址')}
      </div>

      <div
        className={`${loginStyles.endpointDrawer}${showEndpoint ? ` ${loginStyles.endpointDrawerOpen}` : ''}`}
        aria-hidden={!showEndpoint}
      >
        <div className={loginStyles.endpointDrawerInner}>
          <div className={loginStyles.endpointBox}>
            <div className={styles.metaText}>
              {t(
                'official_cloud.endpoint_self_hosted_hint',
                '仅使用可信的 HTTPS 地址或本机地址。保存后再登录自建账号。'
              )}
            </div>
            <div className={styles.inlineRow}>
              <div className={styles.flex1}>
                <Input
                  fieldSize="small"
                  value={endpointDraft}
                  onChange={(e) => {
                    setEndpointDraft(e.target.value)
                  }}
                  placeholder={IS_PERSONAL_BUILD ? '' : DEFAULT_BAISHOU_CLOUD_API_URL}
                />
              </div>
              <Button
                type="button"
                variant="outlined"
                size="small"
                onClick={() => void handleSaveEndpoint()}
              >
                {t('official_cloud.endpoint_save', '保存节点')}
              </Button>
            </div>
            <div className={`${styles.actionRow} ${loginStyles.endpointActions}`}>
              {IS_PERSONAL_BUILD ? null : (
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  onClick={() => void handleSaveEndpoint(DEFAULT_BAISHOU_CLOUD_API_URL)}
                >
                  {t('official_cloud.endpoint_official', '官方节点')}
                </Button>
              )}
              <Button
                type="button"
                variant="outlined"
                size="small"
                onClick={() => void handleSaveEndpoint(LOCAL_DEV_BAISHOU_CLOUD_API_URL)}
              >
                {t('official_cloud.endpoint_local_dev', '本地联调 (3100)')}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
