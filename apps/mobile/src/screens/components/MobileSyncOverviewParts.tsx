import React, { useCallback, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { describeS3State, type S3State } from '@baishou/shared'
import { Button } from '@baishou/ui/native'
import type { useNativeTheme } from '@baishou/ui/native'
import { mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import type { MobileSyncHistoryRecord } from '../../services/mobile-sync-history'
import type { MobileS3QuarantineTarget } from '../../services/mobile-s3-local-store'
import {
  describeMobileS3AutoBlock,
  type MobileS3AutoBlockInfo
} from '../../services/mobile-s3-auto'
import {
  describeMobileS3WriteFailure,
  type MobileS3WriteFailure
} from '../../services/mobile-s3-store-diagnostics'
import type { MobileS3SelfCheckResult } from '../../services/mobile-s3-selfcheck'
import {
  groupTimeRange,
  type MobileSyncHistoryGroup
} from '../../services/mobile-sync-history-group'
import { sessionIdFromSyncPath } from '../../services/mobile-chat-fast'
import {
  formatHistoryClock,
  historyNextStep,
  historyRecordHasDetails,
  historyResultText,
  historyTriggerLabel,
  isHistoryRecordStillPending,
  liveHistoryPendingPaths,
  readableSyncObjectName,
  type HistoryTranslate
} from '../../services/mobile-sync-history-view'

export type OverviewThemeColors = ReturnType<typeof useNativeTheme>['colors']

const formatTime = (value?: number): string => (value ? new Date(value).toLocaleString() : '—')

/** 某一段读失败：区分「暂时读不出来」与「已确认损坏」，只有后者才允许另存。 */
export interface OverviewSectionError {
  message: string
  corrupt: boolean
}

/** 损坏文件的另存入口：必须二次确认，且只动点名的那一份。 */
export const MobileSyncStoreErrorBlock: React.FC<{
  error: OverviewSectionError | null
  targets: MobileS3QuarantineTarget[]
  colors: OverviewThemeColors
  onQuarantine: (targets: MobileS3QuarantineTarget[]) => void
  onRetry: () => void
}> = ({ error, targets, colors, onQuarantine, onRetry }) => {
  const { t } = useTranslation()
  const [confirming, setConfirming] = useState(false)
  if (!error) return null
  return (
    <View style={[styles.block, { borderColor: colors.error }]}>
      <Text style={[styles.error, { color: colors.error }]}>{error.message}</Text>
      {!error.corrupt ? (
        <Button variant="text" size="sm" onPress={onRetry}>
          {t('common.retry', '重试')}
        </Button>
      ) : confirming ? (
        <View style={styles.actionRow}>
          <Button variant="text" size="sm" onPress={() => onQuarantine(targets)}>
            {t('data_sync.s3_overview_quarantine_confirm', '确认另存这份损坏文件')}
          </Button>
          <Button variant="text" size="sm" onPress={() => setConfirming(false)}>
            {t('common.cancel', '取消')}
          </Button>
        </View>
      ) : (
        <Button variant="text" size="sm" onPress={() => setConfirming(true)}>
          {t('data_sync.s3_overview_quarantine_action', '另存损坏清单并继续')}
        </Button>
      )}
    </View>
  )
}

/** 当前状态：进入概况第一眼就能看到状态、最近检查与最近成功传输（含起止时间）。 */
export const MobileSyncStatusBlock: React.FC<{
  state: S3State
  colors: OverviewThemeColors
}> = ({ state, colors }) => {
  const { t } = useTranslation()
  return (
    <View style={[styles.block, { borderColor: colors.borderSubtle }]}>
      <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
        {t('data_sync.s3_overview_state', '当前状态')}
      </Text>
      <Text style={[styles.line, { color: colors.textSecondary }]}>{describeS3State(state)}</Text>
      <Text style={[styles.line, { color: colors.textSecondary }]}>
        {t('data_sync.s3_overview_last_check', '最近检查：{{time}}', {
          time: formatTime(state.lastCheck)
        })}
      </Text>
      <Text style={[styles.line, { color: colors.textSecondary }]}>
        {t('data_sync.s3_overview_last_transfer', '最近成功传输：{{time}}', {
          time: formatTime(state.lastTransfer?.at)
        })}
      </Text>
      {state.lastTransfer?.startedAt ? (
        <Text style={[styles.hint, { color: colors.textTertiary }]}>
          {t('data_sync.s3_overview_last_transfer_range', '本轮开始：{{time}}', {
            time: formatTime(state.lastTransfer.startedAt)
          })}
        </Text>
      ) : null}
      {state.lastTransfer ? (
        <Text style={[styles.line, { color: colors.textSecondary }]}>
          {t(
            'data_sync.s3_overview_last_transfer_detail',
            '上传 {{up}} · 下载 {{down}} · 合并 {{merged}}',
            {
              up: state.lastTransfer.uploaded,
              down: state.lastTransfer.downloaded,
              merged: state.lastTransfer.merged ?? 0
            }
          )}
        </Text>
      ) : null}
    </View>
  )
}

/** 自动同步暂停与本机元数据写入失败：只在真的发生时出现。 */
export const MobileSyncAlertBlocks: React.FC<{
  autoBlock: MobileS3AutoBlockInfo | null
  writeFailures: readonly MobileS3WriteFailure[]
  colors: OverviewThemeColors
}> = ({ autoBlock, writeFailures, colors }) => {
  const { t } = useTranslation()
  return (
    <>
      {autoBlock ? (
        <View style={[styles.block, { borderColor: colors.warning }]}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
            {t('data_sync.s3_overview_auto_blocked', '自动同步已暂停')}
          </Text>
          <Text style={[styles.line, { color: colors.textSecondary }]}>
            {describeMobileS3AutoBlock(autoBlock)}
          </Text>
          <Text style={[styles.hint, { color: colors.textTertiary }]}>
            {t('data_sync.s3_overview_auto_blocked_state', '本机基线状态：{{state}}', {
              state: autoBlock.storageHistory
            })}
          </Text>
          {autoBlock.session ? (
            <Text style={[styles.hint, { color: colors.textTertiary }]}>
              {t(
                'data_sync.s3_overview_auto_blocked_session',
                '中断会话：{{completed}}/{{total}}，上次更新 {{time}}',
                {
                  completed: autoBlock.session.completed,
                  total: autoBlock.session.total,
                  time: formatTime(autoBlock.session.updatedAt)
                }
              )}
            </Text>
          ) : null}
          <Text style={[styles.hint, { color: colors.warning }]}>
            {t(
              'data_sync.s3_overview_auto_blocked_next',
              '处理方式：手动同步一次（会先让你确认差异），确认后再恢复自动同步'
            )}
          </Text>
        </View>
      ) : null}
      {writeFailures.length ? (
        <View style={[styles.block, { borderColor: colors.error }]}>
          <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
            {t('data_sync.s3_overview_write_failures', '本机元数据写入失败')}
          </Text>
          {writeFailures.map((failure) => (
            <Text
              key={`${failure.store}-${failure.stage}`}
              style={[styles.error, { color: colors.error }]}
            >
              {formatTime(failure.at)} · {describeMobileS3WriteFailure(failure)}
            </Text>
          ))}
        </View>
      ) : null}
    </>
  )
}

/** 可折叠的小节标题：已处理冲突等次要内容默认收起。 */
export const MobileSyncCollapsibleSection: React.FC<{
  title: string
  colors: OverviewThemeColors
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}> = ({ title, colors, open, onToggle, children }) => (
  <View style={[styles.block, { borderColor: colors.borderSubtle }]}>
    <Pressable onPress={onToggle} style={styles.sectionHeader}>
      <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>{title}</Text>
      <Text style={[styles.arrow, { color: colors.textTertiary }]}>{open ? '⌃' : '⌄'}</Text>
    </Pressable>
    {open ? children : null}
  </View>
)

const ObjectList: React.FC<{
  label: string
  paths: readonly string[]
  colors: OverviewThemeColors
  sessionTitles?: ReadonlyMap<string, string>
}> = ({ label, paths, colors, sessionTitles }) => {
  if (!paths.length) return null
  return (
    <View style={styles.objectList}>
      <Text style={[styles.hint, { color: colors.textSecondary }]}>{label}</Text>
      {paths.map((path) => {
        const sessionId = sessionIdFromSyncPath(path)
        return (
          <View key={`${label}-${path}`} style={styles.objectRow}>
            <Text style={[styles.line, { color: colors.textPrimary }]}>
              {readableSyncObjectName(path, sessionId ? sessionTitles?.get(sessionId) : undefined)}
            </Text>
            <Text style={[styles.path, { color: colors.textTertiary }]} numberOfLines={1}>
              {path}
            </Text>
          </View>
        )
      })}
    </View>
  )
}

const HistoryRecordDetail: React.FC<{
  record: MobileSyncHistoryRecord
  colors: OverviewThemeColors
  livePending: ReadonlySet<string>
  onOpenPending?: (path: string) => void
  sessionTitles?: ReadonlyMap<string, string>
}> = ({ record, colors, livePending, onOpenPending, sessionTitles }) => {
  const { t } = useTranslation()
  const translate = t as unknown as HistoryTranslate
  const stillPending = isHistoryRecordStillPending(record, livePending)
  const actionable = liveHistoryPendingPaths(record, livePending)
  return (
    <View style={styles.detailBlock}>
      <Text style={[styles.line, { color: colors.textPrimary }]}>
        {formatHistoryClock(record.startedAt)} · {historyTriggerLabel(record, translate)} ·{' '}
        {historyResultText(record, translate, { stillPending })}
      </Text>
      <ObjectList
        label={t('data_sync.s3_history_uploaded', '上传 {{n}} 项', {
          n: record.uploadedPaths?.length ?? 0
        })}
        paths={record.uploadedPaths ?? []}
        colors={colors}
        sessionTitles={sessionTitles}
      />
      <ObjectList
        label={t('data_sync.s3_history_downloaded', '下载 {{n}} 项', {
          n: record.downloadedPaths?.length ?? 0
        })}
        paths={record.downloadedPaths ?? []}
        colors={colors}
        sessionTitles={sessionTitles}
      />
      <ObjectList
        label={t('data_sync.s3_history_merged', '合并：')}
        paths={record.mergedPaths ?? []}
        colors={colors}
        sessionTitles={sessionTitles}
      />
      <ObjectList
        label={t('data_sync.s3_history_skipped', '跳过：')}
        paths={record.skippedPaths ?? []}
        colors={colors}
        sessionTitles={sessionTitles}
      />
      <ObjectList
        label={t('data_sync.s3_history_pending_paths', '待处理：')}
        paths={record.pendingPaths ?? []}
        colors={colors}
        sessionTitles={sessionTitles}
      />
      {record.detail ? (
        <Text style={[styles.hint, { color: colors.textSecondary }]}>
          {t('data_sync.s3_history_detail_label', '原因：{{detail}}', { detail: record.detail })}
        </Text>
      ) : null}
      {record.errorCode ? (
        <Text style={[styles.hint, { color: colors.warning }]}>{record.errorCode}</Text>
      ) : null}
      {historyNextStep(record, translate) ? (
        <Text style={[styles.hint, { color: colors.warning }]}>
          {historyNextStep(record, translate)}
        </Text>
      ) : null}
      {actionable.length && onOpenPending
        ? actionable.map((path) => (
            <Button
              key={`${record.id}-${path}`}
              variant="text"
              size="sm"
              onPress={() => onOpenPending(path)}
            >
              {t('data_sync.s3_pending_view_action', '查看并处理')}
            </Button>
          ))
        : null}
    </View>
  )
}

/**
 * 一条（或一组）同步历史：摘要最多两行，默认收起；
 * 只有仍存在的冲突才给出处理入口，已处理的记录不再写成待处理。
 */
export const MobileSyncHistoryRow: React.FC<{
  group: MobileSyncHistoryGroup
  colors: OverviewThemeColors
  expanded: boolean
  livePending: ReadonlySet<string>
  onToggle: () => void
  onOpenPending?: (path: string) => void
  sessionTitles?: ReadonlyMap<string, string>
}> = ({ group, colors, expanded, livePending, onToggle, onOpenPending, sessionTitles }) => {
  const { t } = useTranslation()
  const translate = t as unknown as HistoryTranslate
  const newest = group.records[0]!
  const grouped = group.records.length > 1
  const range = groupTimeRange(group)
  const stillPending = isHistoryRecordStillPending(newest, livePending)
  const hasDetails = group.records.some((record) =>
    historyRecordHasDetails(record, {
      stillPending: isHistoryRecordStillPending(record, livePending)
    })
  )
  const timeText = grouped
    ? `${formatHistoryClock(range.oldestAt)}–${formatHistoryClock(range.newestAt)}`
    : formatHistoryClock(newest.startedAt)
  const label = grouped
    ? group.kind === 'no-change'
      ? t('data_sync.s3_history_group_no_change', '无变化检查')
      : t('data_sync.s3_history_group_pending', '相同待处理项')
    : historyTriggerLabel(newest, translate)
  const result = grouped
    ? t('data_sync.s3_history_group_count', '共 {{count}} 次', { count: group.records.length })
    : historyResultText(newest, translate, { stillPending })

  return (
    <View style={[styles.historyRow, { borderBottomColor: colors.borderSubtle }]}>
      <Pressable onPress={hasDetails ? onToggle : undefined} style={styles.summaryRow}>
        <Text style={[styles.time, { color: colors.textTertiary }]}>{timeText}</Text>
        <Text style={[styles.summary, { color: colors.textPrimary }]} numberOfLines={2}>
          {`${label}  ${result}`}
        </Text>
        {hasDetails ? (
          <Text style={[styles.arrow, { color: colors.textTertiary }]}>{expanded ? '⌃' : '⌄'}</Text>
        ) : null}
      </Pressable>
      {expanded && hasDetails
        ? group.records.map((record) => (
            <HistoryRecordDetail
              key={record.id}
              record={record}
              colors={colors}
              livePending={livePending}
              onOpenPending={onOpenPending}
              sessionTitles={sessionTitles}
            />
          ))
        : null}
    </View>
  )
}

/** 真实文件系统自检：结论直接显示，不依赖写不进去的日志。 */
export const MobileSyncSelfCheckSection: React.FC<{
  colors: OverviewThemeColors
  onRun: () => Promise<MobileS3SelfCheckResult>
  onAfterRun?: () => void
}> = ({ colors, onRun, onAfterRun }) => {
  const { t } = useTranslation()
  const [result, setResult] = useState<MobileS3SelfCheckResult | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(async () => {
    setRunning(true)
    setError(null)
    try {
      setResult(await onRun())
      onAfterRun?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRunning(false)
    }
  }, [onAfterRun, onRun])

  return (
    <View style={[styles.block, { borderColor: colors.borderSubtle }]}>
      <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
        {t('data_sync.s3_overview_selfcheck', '存储自检（真实文件系统）')}
      </Text>
      <Text style={[styles.hint, { color: colors.textTertiary }]}>
        {t(
          'data_sync.s3_overview_selfcheck_hint',
          '在应用缓存目录与真实元数据目录下各写一份探针文件并连续更新两次，不触碰任何真实清单'
        )}
      </Text>
      <Button variant="text" size="sm" isLoading={running} onPress={() => void run()}>
        {t('data_sync.s3_overview_selfcheck_action', '运行存储自检')}
      </Button>
      {error ? <Text style={[styles.error, { color: colors.error }]}>{error}</Text> : null}
      {result ? (
        <>
          <Text
            style={[styles.line, { color: result.passed ? colors.textSecondary : colors.error }]}
          >
            {result.passed
              ? t('data_sync.s3_overview_selfcheck_pass', '连续两次更新均成功，回读为新值')
              : t('data_sync.s3_overview_selfcheck_fail', '连续更新失败或回读不是新值')}
          </Text>
          {result.probes.map((probe) => (
            <Text key={probe.label} style={[styles.hint, { color: colors.textTertiary }]}>
              {probe.location} · {probe.renameImpl} ·{' '}
              {t('data_sync.s3_overview_selfcheck_rename', 'rename 覆盖：{{state}}', {
                state:
                  probe.renameOverwrites === null
                    ? t('data_sync.s3_overview_selfcheck_untested', '未测')
                    : probe.renameOverwrites
                      ? t('data_sync.s3_overview_selfcheck_allowed', '允许')
                      : t('data_sync.s3_overview_selfcheck_denied', '不允许（{{code}}）', {
                          code:
                            probe.renameErrorCode ??
                            t('data_sync.s3_overview_selfcheck_unknown', '未知')
                        })
              })}
              {'\n'}
              {t(
                'data_sync.s3_overview_selfcheck_writes',
                '首次写入 {{first}} · 第二次写入 {{second}} · 回读 {{readBack}}',
                {
                  first: probe.firstWrite,
                  second: probe.secondWrite,
                  readBack: probe.readBack
                }
              )}
              {probe.errorCode ? ` · ${probe.errorCode}` : ''}
            </Text>
          ))}
        </>
      ) : null}
    </View>
  )
}

export { formatTime }

const styles = StyleSheet.create({
  block: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: sharedTokens.radius.md,
    padding: sharedTokens.spacing.sm,
    gap: sharedTokens.spacing.xs
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: sharedTokens.spacing.xs },
  sectionTitle: { flex: 1, fontSize: mobileTypography.secondary.fontSize, fontWeight: '600' },
  line: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  hint: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  path: { fontSize: mobileTypography.caption.fontSize, lineHeight: 16 },
  error: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  actionRow: { flexDirection: 'row', gap: sharedTokens.spacing.xs },
  historyRow: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: sharedTokens.spacing.xs,
    gap: 2
  },
  summaryRow: { flexDirection: 'row', alignItems: 'flex-start', gap: sharedTokens.spacing.xs },
  time: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18, minWidth: 92 },
  summary: { flex: 1, fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  arrow: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  detailBlock: {
    paddingTop: sharedTokens.spacing.xs,
    paddingLeft: sharedTokens.spacing.sm,
    gap: 2
  },
  objectList: { gap: 2, paddingTop: 2 },
  objectRow: { paddingLeft: sharedTokens.spacing.xs }
})
