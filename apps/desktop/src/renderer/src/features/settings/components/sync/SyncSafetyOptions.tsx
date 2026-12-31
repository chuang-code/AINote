import React from 'react'
import { useTranslation } from 'react-i18next'
import {
  SYNC_CONFIRM_DELAY_OPTIONS,
  SYNC_DIVERGENCE_THRESHOLD_OPTIONS,
  setSyncConfirmDelayMs
} from '@baishou/shared'
import { Select, settingsTypography } from '@baishou/ui'
import { sharedTokens } from '@baishou/ui/theme/tokens'
import styles from './SyncForms.module.css'

export interface SyncSafetyOptionsProps {
  maxDivergencePercent?: number | null
  syncConfirmDelaySeconds?: number | null
  onChange: (patch: { maxDivergencePercent?: number; syncConfirmDelaySeconds?: number }) => void
}

/** 双向同步差异上限与「确认同步前等待」时长。 */
export const SyncSafetyOptions: React.FC<SyncSafetyOptionsProps> = ({
  maxDivergencePercent,
  syncConfirmDelaySeconds,
  onChange
}) => {
  const { t } = useTranslation()
  const divergence =
    maxDivergencePercent === null || maxDivergencePercent === undefined ? 100 : maxDivergencePercent
  const confirmDelay =
    syncConfirmDelaySeconds === null || syncConfirmDelaySeconds === undefined
      ? 3
      : syncConfirmDelaySeconds

  return (
    <>
      <div style={{ marginTop: sharedTokens.spacing.md }}>
        <label
          style={{
            fontSize: settingsTypography.meta.fontSize,
            color: 'var(--text-secondary)',
            display: 'block',
            marginBottom: sharedTokens.spacing.xsPlus
          }}
        >
          {t(
            'data_sync.max_divergence_label',
            'Max local/remote difference for bidirectional sync'
          )}
        </label>
        <Select
          size="small"
          value={String(divergence)}
          onChange={(e) => {
            onChange({ maxDivergencePercent: parseInt(e.target.value, 10) })
          }}
          options={SYNC_DIVERGENCE_THRESHOLD_OPTIONS.map((percent) => ({
            value: String(percent),
            label:
              percent === 100
                ? t('data_sync.max_divergence_remove_protection', '100 (remove protection)')
                : t('data_sync.max_divergence_option', '{{percent}}%', { percent })
          }))}
        />
        <p className={styles.hintText}>
          {t(
            'data_sync.max_divergence_hint',
            'Bidirectional sync is blocked when local and remote differ by more than this threshold. Upload-only is not affected. S3 and WebDAV use separate storage snapshots.'
          )}
        </p>
      </div>

      <div style={{ marginTop: sharedTokens.spacing.md }}>
        <label
          style={{
            fontSize: settingsTypography.meta.fontSize,
            color: 'var(--text-secondary)',
            display: 'block',
            marginBottom: sharedTokens.spacing.xsPlus
          }}
        >
          {t('data_sync.sync_confirm_delay_label', 'Wait before confirming sync')}
        </label>
        <Select
          size="small"
          value={String(confirmDelay)}
          onChange={(e) => {
            const seconds = parseInt(e.target.value, 10)
            onChange({ syncConfirmDelaySeconds: seconds })
            setSyncConfirmDelayMs(seconds * 1000)
          }}
          options={SYNC_CONFIRM_DELAY_OPTIONS.map((seconds) => ({
            value: String(seconds),
            label:
              seconds === 0
                ? t('data_sync.sync_confirm_delay_no_wait', 'No wait')
                : t('data_sync.sync_confirm_delay_option', '{{seconds}} seconds', { seconds })
          }))}
        />
        <p className={styles.hintText}>
          {t(
            'data_sync.sync_confirm_delay_hint',
            'The sync plan dialog counts down before the confirm button becomes available, so you can review changed files. Set it to 0 to confirm immediately.'
          )}
        </p>
      </div>
    </>
  )
}
