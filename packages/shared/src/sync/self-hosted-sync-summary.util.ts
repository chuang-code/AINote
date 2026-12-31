/**
 * 自建 S3 同步完成后的结果说明。
 *
 * 自建 S3 下日记冲突不会按时间自动覆盖：受保护的对象本轮既不上传也不下载，
 * 本机内容保持原样。因此这里绝不能复用「已按最新修改时间覆盖」的文案，
 * 官方云与 WebDAV 的文案保持不变。
 */

export type SyncSummaryTranslateFn = (
  key: string,
  options?: Record<string, unknown>
) => string

export interface SelfHostedSyncSummaryInput {
  uploaded: number
  downloaded: number
  merged: number
  /** 本轮结束后仍需人工裁决的冲突数量 */
  pendingCount: number
  t: SyncSummaryTranslateFn
}

export interface SelfHostedSyncSummaryContent {
  title: string
  message: string
  /** 仍有未解决冲突：界面应提供「查看两版并处理」入口 */
  hasPending: boolean
  /** 建议的操作按钮文案；没有待处理项时为空 */
  actionLabel?: string
}

export function formatSelfHostedSyncSummary(
  input: SelfHostedSyncSummaryInput
): SelfHostedSyncSummaryContent {
  const { uploaded, downloaded, merged, pendingCount, t } = input
  const title = t('data_sync.sync_complete_title', { defaultValue: '同步完成' })
  const actionLabel = pendingCount > 0
    ? t('data_sync.s3_summary_view_both', { defaultValue: '查看两版并处理' })
    : undefined

  const statParts: string[] = []
  if (uploaded > 0) {
    statParts.push(
      t('data_sync.plan_stat_upload', { count: uploaded, defaultValue: `上传 ${uploaded}` })
    )
  }
  if (downloaded > 0) {
    statParts.push(
      t('data_sync.plan_stat_download', {
        count: downloaded,
        defaultValue: `下载 ${downloaded}`
      })
    )
  }
  if (merged > 0) {
    statParts.push(
      t('data_sync.s3_summary_stat_merged', { count: merged, defaultValue: `自动合并 ${merged}` })
    )
  }

  const lines: string[] = []
  const hasTransfer = statParts.length > 0
  if (hasTransfer) {
    lines.push(
      t('data_sync.sync_complete_summary_with_stats', {
        stats: statParts.join(' · '),
        defaultValue: `本次同步已完成（${statParts.join(' · ')}）。`
      })
    )
  }

  if (pendingCount > 0) {
    lines.push(
      hasTransfer
        ? t('data_sync.s3_summary_pending_with_transfer', {
            count: pendingCount,
            defaultValue: `其他内容已同步，${pendingCount} 篇日记仍待处理，本机内容未被覆盖。`
          })
        : t('data_sync.s3_summary_pending_no_transfer', {
            count: pendingCount,
            defaultValue: `本次没有传输，仍有 ${pendingCount} 篇日记待处理。`
          })
    )
    return { title, message: lines.join('\n\n'), hasPending: true, actionLabel }
  }

  if (!hasTransfer) {
    lines.push(
      t('data_sync.sync_complete_summary_plain', {
        defaultValue: '本次同步已完成，本地与云端数据已保持一致。'
      })
    )
  }
  return { title, message: lines.join('\n\n'), hasPending: false }
}
