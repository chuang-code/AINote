import React, { useRef, useState } from 'react'
import { BookMarked, Camera, Check, KeyRound, LogOut, Pencil, RefreshCw, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  clearCachedKeepsakes,
  normalizeBaiShouCloudClientErrorMessage,
  type BaiShouCloudAccountOverviewDto,
  type BaiShouCloudKeyEnvelopeStatusDto,
  type BaiShouCloudSessionStateDto,
  type BaiShouCloudUserTitleDto,
  type S3SyncConfig
} from '@baishou/shared'
import { Button, Input, useToast } from '@baishou/ui'
import { CloudUserTitleBadge } from '@baishou/ui/desktop/CloudUserTitleBadge'
import { OfficialCloudAccountPasswordModal } from './OfficialCloudAccountPasswordModal'
import { OfficialCloudKeepsakeModal } from './OfficialCloudKeepsakeModal'
import { compressCloudAvatarFileToDataUrl } from './official-cloud-format.util'
import { resolveCloudCopyKey } from './official-cloud-personal-copy'
import pane from '../components/GeneralSettingsPane.module.css'
import layerStyles from './OfficialCloudLayers.module.css'
import styles from './OfficialCloudSync.module.css'

export interface OfficialCloudAccountHeaderProps {
  session: BaiShouCloudSessionStateDto
  overview?: BaiShouCloudAccountOverviewDto | null
  overviewError?: string | null
  keyStatus: BaiShouCloudKeyEnvelopeStatusDto | null
  refreshing: boolean
  onRefreshAll: () => void
  onManualRefresh?: () => void
  onLoggedOut: (nextSession: BaiShouCloudSessionStateDto) => void
  embedded?: boolean
}

export const OfficialCloudAccountHeader: React.FC<OfficialCloudAccountHeaderProps> = ({
  session,
  overview,
  overviewError = null,
  refreshing,
  onRefreshAll,
  onManualRefresh,
  onLoggedOut,
  embedded = false
}) => {
  const { t } = useTranslation()
  const toast = useToast()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const [loggingOut, setLoggingOut] = useState(false)
  const [uploadingAvatar, setUploadingAvatar] = useState(false)
  const [editingNickname, setEditingNickname] = useState(false)
  const [nicknameDraft, setNicknameDraft] = useState('')
  const [savingNickname, setSavingNickname] = useState(false)
  const [keepsakeModalOpen, setKeepsakeModalOpen] = useState(false)
  const [passwordModalOpen, setPasswordModalOpen] = useState(false)
  const [optimisticTitle, setOptimisticTitle] = useState<{
    baseOverviewUser: unknown
    userId: string | null
    title: BaiShouCloudUserTitleDto | null
  } | null>(null)

  const cloudUser = overview?.user ?? session.user
  const hasOptimisticTitle =
    optimisticTitle !== null &&
    optimisticTitle.userId === (cloudUser?.id ?? null) &&
    optimisticTitle.baseOverviewUser === overview?.user
  const equippedTitle = hasOptimisticTitle
    ? optimisticTitle.title
    : overview?.user?.equippedTitle !== undefined
      ? overview.user.equippedTitle
      : (session.user?.equippedTitle ?? null)
  const cloudEmail = cloudUser?.email || '-'
  const cloudNickname =
    cloudUser?.nickname?.trim() ||
    (cloudEmail.includes('@') ? cloudEmail.split('@')[0] : cloudEmail)
  const cloudAvatarUrl = cloudUser?.avatarUrl || null
  const avatarInitial = (cloudNickname || 'B').slice(0, 1).toUpperCase()

  const isOfflineWithoutOverview = !overview?.subscription && Boolean(overviewError)
  const hasRefreshFailure = Boolean(overviewError)
  const hasCachedOverview = Boolean(overview?.subscription)
  const subStatus = overview?.subscription?.status ?? session.subscriptionStatus ?? null
  const isAbnormalSubscription = subStatus !== null && subStatus !== 'active'

  const handleAvatarFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setUploadingAvatar(true)
    try {
      const dataUrl = await compressCloudAvatarFileToDataUrl(file)
      await window.api.baishouCloud.updateProfile({ avatarUrl: dataUrl })
      toast.showSuccess(t('official_cloud.toast_avatar_updated', '云端账户头像已更新'))
      onRefreshAll()
    } catch (err: unknown) {
      const msg = normalizeBaiShouCloudClientErrorMessage(err)
      if (msg === 'INVALID_IMAGE_FILE') {
        toast.showError(t('official_cloud.toast_avatar_invalid', '请选择有效的图片文件'))
      } else {
        toast.showError(msg || t('official_cloud.toast_avatar_invalid', '请选择有效的图片文件'))
      }
    } finally {
      setUploadingAvatar(false)
    }
  }

  const handleStartEditNickname = () => {
    setNicknameDraft(cloudUser?.nickname || '')
    setEditingNickname(true)
  }

  const handleSaveNickname = async () => {
    setSavingNickname(true)
    try {
      const trimmed = nicknameDraft.trim()
      await window.api.baishouCloud.updateProfile({ nickname: trimmed || null })
      setEditingNickname(false)
      toast.showSuccess(t('official_cloud.toast_profile_updated', '云端昵称已更新'))
      onRefreshAll()
    } catch (err: unknown) {
      const msg = normalizeBaiShouCloudClientErrorMessage(err)
      if (msg) toast.showError(msg)
    } finally {
      setSavingNickname(false)
    }
  }

  const handleLogout = async () => {
    setLoggingOut(true)
    try {
      const cfg = (await window.api.incrementalSync
        .getConfig()
        .catch(() => null)) as Partial<S3SyncConfig> | null
      if (cfg?.target === 'baishou-cloud' && cfg.enabled) {
        await window.api.incrementalSync.updateConfig({ ...cfg, enabled: false }).catch(() => {})
      }
      const next = await window.api.baishouCloud.logout()
      clearCachedKeepsakes()
      toast.showSuccess(t('official_cloud.toast_logged_out', '已退出官方云账号'))
      onLoggedOut(next)
    } catch (err: unknown) {
      const msg = normalizeBaiShouCloudClientErrorMessage(err)
      toast.showError(msg || t('official_cloud.toast_auth_failed', '认证失败，请检查账号或验证码'))
    } finally {
      setLoggingOut(false)
    }
  }

  const content = (
    <>
      <div className={layerStyles.accountProfileRow}>
        <div className={layerStyles.accountProfileLeft}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className={layerStyles.hiddenFileInput}
            onChange={(e) => void handleAvatarFileChange(e)}
          />
          <button
            type="button"
            className={layerStyles.cloudAvatarBtn}
            disabled={uploadingAvatar}
            onClick={() => fileInputRef.current?.click()}
            title={
              uploadingAvatar
                ? t('official_cloud.avatar_uploading', '上传中…')
                : t('official_cloud.avatar_upload_hint', '更换云头像')
            }
            aria-label={t('official_cloud.avatar_upload_hint', '更换云头像')}
          >
            {cloudAvatarUrl ? (
              <img
                src={cloudAvatarUrl}
                alt={cloudNickname}
                className={layerStyles.cloudAvatarImg}
              />
            ) : (
              <span className={layerStyles.cloudAvatarFallback}>{avatarInitial}</span>
            )}
            <span
              className={`${layerStyles.cloudAvatarOverlay}${
                uploadingAvatar ? ` ${layerStyles.cloudAvatarOverlayVisible}` : ''
              }`}
            >
              <Camera size={15} />
            </span>
          </button>

          <div className={styles.accountIdentity}>
            {editingNickname ? (
              <div className={styles.inlineRow}>
                <div className={layerStyles.nicknameInputBox}>
                  <Input
                    fieldSize="small"
                    value={nicknameDraft}
                    onChange={(e) => setNicknameDraft(e.target.value)}
                    placeholder={t('official_cloud.placeholder_cloud_nickname', '输入云端账户昵称')}
                    maxLength={32}
                  />
                </div>
                <Button
                  type="button"
                  variant="elevated"
                  size="small"
                  className={styles.primaryBtn}
                  isLoading={savingNickname}
                  onClick={() => void handleSaveNickname()}
                >
                  {!savingNickname ? <Check size={13} /> : null}
                  {t('official_cloud.btn_save_nickname', '保存')}
                </Button>
                <Button
                  type="button"
                  variant="outlined"
                  size="small"
                  disabled={savingNickname}
                  onClick={() => setEditingNickname(false)}
                >
                  <X size={13} />
                </Button>
              </div>
            ) : (
              <div className={styles.emailRow}>
                <span className={styles.emailText} title={cloudNickname}>
                  {cloudNickname}
                </span>
                {equippedTitle ? (
                  <CloudUserTitleBadge
                    title={equippedTitle}
                    data-testid="official-cloud-header-title-badge"
                  />
                ) : null}
                <button
                  type="button"
                  className={layerStyles.nicknameEditBtn}
                  onClick={handleStartEditNickname}
                >
                  <Pencil size={12} />
                  {t('official_cloud.btn_edit_nickname', '修改昵称')}
                </button>
              </div>
            )}
            <div className={styles.metaText}>{cloudEmail}</div>
          </div>
        </div>

        <div className={styles.actionRow}>
          {session.loggedIn ? (
            <>
              <Button
                type="button"
                variant="outlined"
                size="small"
                onClick={() => setPasswordModalOpen(true)}
                data-testid="official-cloud-account-password-btn"
              >
                <KeyRound size={13} />
                {cloudUser?.hasPassword === false
                  ? t('official_cloud.btn_set_login_password', '设置登录密码')
                  : t('official_cloud.btn_change_login_password', '修改登录密码')}
              </Button>
              <Button
                type="button"
                variant="outlined"
                size="small"
                onClick={() => setKeepsakeModalOpen(true)}
                data-testid="official-cloud-keepsake-btn"
              >
                <BookMarked size={13} style={{ color: 'var(--keepsake-leather-accent)' }} />
                {t('official_cloud.keepsake_entry_btn', '纪念册')}
              </Button>
            </>
          ) : null}
          <Button
            type="button"
            variant="outlined"
            size="small"
            onClick={() => void handleLogout()}
            isLoading={loggingOut}
          >
            {!loggingOut ? <LogOut size={13} /> : null}
            {t('official_cloud.btn_logout', '退出登录')}
          </Button>
        </div>
      </div>

      {hasRefreshFailure ? (
        <div className={styles.alertBox}>
          <div className={styles.alertTextCol}>
            <div className={styles.alertTitle}>
              <RefreshCw size={14} />
              {isOfflineWithoutOverview
                ? t('official_cloud.member_plaque_offline_title', '暂无法连接白守云服务')
                : t('official_cloud.overview_refresh_failed_title', '刷新账户状态失败')}
            </div>
            {hasCachedOverview ? (
              <div className={styles.metaText}>
                {t(
                  'official_cloud.overview_refresh_failed_cached_desc',
                  '当前显示的是上次成功获取的账户信息，最新状态刷新失败，请稍后重试。'
                )}
              </div>
            ) : null}
            <div className={styles.metaText}>{overviewError}</div>
          </div>
          <Button
            type="button"
            variant="outlined"
            size="small"
            onClick={onManualRefresh ?? onRefreshAll}
            disabled={refreshing}
            isLoading={refreshing}
          >
            {!refreshing ? <RefreshCw size={13} /> : null}
            {t('official_cloud.btn_refresh_overview', '刷新状态')}
          </Button>
        </div>
      ) : null}

      {isAbnormalSubscription ? (
        <div className={styles.alertBox}>
          <div className={styles.alertTextCol}>
            <div className={styles.metaText}>
              {t(
                'official_cloud.subscription_abnormal_admin_hint',
                '当前账户订阅状态异常，请联系服务管理员处理。'
              )}
            </div>
          </div>
        </div>
      ) : null}
      <OfficialCloudKeepsakeModal
        isOpen={keepsakeModalOpen}
        userId={cloudUser?.id ?? null}
        accountNickname={cloudNickname}
        createdAt={cloudUser?.createdAt ?? null}
        equippedTitle={equippedTitle}
        onClose={() => setKeepsakeModalOpen(false)}
        onEquippedChanged={(nextTitle) => {
          setOptimisticTitle({
            baseOverviewUser: overview?.user,
            userId: cloudUser?.id ?? null,
            title: nextTitle
          })
          onRefreshAll()
        }}
      />
      <OfficialCloudAccountPasswordModal
        isOpen={passwordModalOpen}
        userEmail={cloudUser?.email ?? ''}
        hasPassword={cloudUser?.hasPassword !== false}
        apiBaseUrl={session.apiBaseUrl}
        onClose={() => setPasswordModalOpen(false)}
        onUpdated={onRefreshAll}
      />
    </>
  )

  if (embedded) {
    return content
  }

  return (
    <div className={pane.stackGroup}>
      <div className={pane.sectionLabelRow}>
        <h3 className={pane.sectionLabel}>
          {t(resolveCloudCopyKey('official_cloud.account_section_title'), '云端账户与会员身份')}
        </h3>
      </div>

      <section className={pane.cardSection}>
        <div className={styles.sectionBody}>{content}</div>
      </section>
    </div>
  )
}
