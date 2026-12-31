import { Switch, Select, settingsTypography } from '@baishou/ui'
import { sharedTokens } from '@baishou/ui/theme/tokens'
import { describeS3State, s3Label, type S3Trigger } from '@baishou/shared'
import { useTranslation } from 'react-i18next'
import { useS3State, updateDesktopS3 } from '../../../../hooks/useSelfHostedS3'
import styles from './SyncForms.module.css'

const triggers: S3Trigger[] = ['edit', 'startup', 'foreground', 'online', 'poll', 'exit']

/**
 * 自动同步设置。
 *
 * 待处理对象列表与「重新对齐」入口在「同步概况」页，这里只保留设置项。
 */
export function S3AutoSettings(): React.JSX.Element {
  const { t } = useTranslation()
  const state = useS3State()
  const p = state.preferences
  const row = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: sharedTokens.spacing.md,
    fontSize: settingsTypography.row.fontSize
  }

  return (
    <div
      style={{ display: 'grid', gap: sharedTokens.spacing.sm, marginTop: sharedTokens.spacing.md }}
    >
      <label style={row}>
        {t('data_sync.s3_auto_enable', '此设备自动同步 S3')}
        <Switch
          checked={p.enabled}
          disabled={!state.aligned}
          onChange={(e) => updateDesktopS3({ enabled: e.target.checked })}
        />
      </label>
      <div role="status" className={styles.hintText}>
        {describeS3State(state)}
      </div>
      {p.enabled && (
        <>
          {triggers.map((k) => (
            <label style={row} key={k}>
              {s3Label(k)}
              <Switch checked={p[k]} onChange={(e) => updateDesktopS3({ [k]: e.target.checked })} />
            </label>
          ))}
          <label style={row}>
            {t('data_sync.s3_auto_chat_fast_label', '伙伴聊天快速同步')}
            <Switch
              checked={p.chatFast}
              onChange={(e) => updateDesktopS3({ chatFast: e.target.checked })}
            />
          </label>
          <div role="note" className={styles.hintText}>
            {t(
              'data_sync.s3_auto_chat_fast_hint',
              '开启后聊天消息和回复会优先同步，活跃时每隔几秒检查新消息。关闭后聊天按普通文件规则处理。'
            )}
          </div>
          {p.edit && (
            <label style={row}>
              {t('data_sync.s3_auto_delay_label', '普通文件保存后等待')}
              <Select
                size="small"
                value={String(p.delaySeconds)}
                options={[1, 3, 5, 10, 30].map((v) => ({
                  value: String(v),
                  label: t('data_sync.s3_auto_seconds_option', { value: v })
                }))}
                onChange={(e) => updateDesktopS3({ delaySeconds: Number(e.target.value) })}
              />
            </label>
          )}
          {p.edit && (
            <div role="note" className={styles.hintText}>
              {t(
                'data_sync.s3_auto_delay_hint',
                '日记等普通文件在本地保存后等待这段时间再上传；连续保存会重新计时。'
              )}
            </div>
          )}
          {p.poll && (
            <label style={row}>
              {t('data_sync.s3_auto_poll_label', '常规定时检查间隔')}
              <Select
                size="small"
                value={String(p.pollMinutes)}
                options={[1, 3, 5, 10, 15, 30, 60].map((v) => ({
                  value: String(v),
                  label: t('data_sync.s3_auto_minutes_option', { value: v })
                }))}
                onChange={(e) => updateDesktopS3({ pollMinutes: Number(e.target.value) })}
              />
            </label>
          )}
          {p.poll && (
            <div role="note" className={styles.hintText}>
              {t(
                'data_sync.s3_auto_poll_hint',
                '每隔这段时间检查一次云端是否有新内容；关闭「定时检查」后不再自动轮询。'
              )}
            </div>
          )}
        </>
      )}
    </div>
  )
}
