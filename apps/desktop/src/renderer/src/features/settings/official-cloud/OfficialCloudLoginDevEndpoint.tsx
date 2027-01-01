import React, { useEffect, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  DEFAULT_BAISHOU_CLOUD_API_URL,
  LOCAL_DEV_BAISHOU_CLOUD_API_URL,
  isLanHttpEndpoint,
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
  const [pendingLan, setPendingLan] = useState('')
  const [showEndpoint, setShowEndpoint] = useState(false)
  const [savedUrl, setSavedUrl] = useState(() => resolveCloudEndpointDraft(initialApiBaseUrl))
  const [endpointDraft, setEndpointDraft] = useState(() =>
    resolveCloudEndpointDraft(initialApiBaseUrl)
  )

  useEffect(() => {
    const normalized = resolveCloudEndpointDraft(initialApiBaseUrl)
    setPendingLan('')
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
      if (isLanHttpEndpoint(normalized) && normalized !== savedUrl && pendingLan !== normalized) {
        setPendingLan(normalized)
        return
      }
      await window.api.baishouCloud.setApiBaseUrl(normalized)
      setPendingLan('')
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
              {IS_PERSONAL_BUILD
                ? '本机 WSL 默认地址为 http://127.0.0.1:3100，局域网可填 http://电脑的内网IP:3100，公网请使用 HTTPS。保存地址后再登录。'
                : t(
                    'official_cloud.endpoint_self_hosted_hint',
                    '仅使用可信的 HTTPS 地址或本机地址。保存后再登录自建账号。'
                  )}
            </div>
            {pendingLan && (
              <div role="alert" className={styles.metaText}>
                HTTP 不加密传输，登录密码和会话令牌可能被截获。请仅在可信局域网内连接 {pendingLan}。
              </div>
            )}
            <div className={styles.inlineRow}>
              <div className={styles.flex1}>
                <Input
                  fieldSize="small"
                  value={endpointDraft}
                  onChange={(e) => {
                    setPendingLan('')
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
                {pendingLan ? '确认使用 HTTP' : t('official_cloud.endpoint_save', '保存节点')}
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
