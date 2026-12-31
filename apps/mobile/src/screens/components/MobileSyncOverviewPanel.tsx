import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, Modal, ScrollView, StyleSheet, Text, View } from 'react-native'
import { useTranslation } from 'react-i18next'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import type { S3PendingItem, SyncConflictResolvedEvent } from '@baishou/shared'
import { Button } from '@baishou/ui/native'
import type { useNativeTheme } from '@baishou/ui/native'
import { mobileControlTokens, mobileTypography, sharedTokens } from '@baishou/ui/theme/tokens'
import { useBaishou } from '../../providers/BaishouProvider'
import { setMobileS3PendingItems, useMobileS3State } from '../../providers/useMobileS3Auto'
import type { MobileSyncHistoryRecord } from '../../services/mobile-sync-history'
import {
  MobileS3LocalStoreError,
  type MobileS3QuarantineTarget
} from '../../services/mobile-s3-local-store'
import { onMobileS3 } from '../../services/mobile-s3-events'
import {
  subscribeMobileS3StoreChanged,
  type MobileS3WriteFailure
} from '../../services/mobile-s3-store-diagnostics'
import type { MobileS3AutoBlockInfo } from '../../services/mobile-s3-auto'
import { groupMobileSyncHistory } from '../../services/mobile-sync-history-group'
import { sessionIdFromSyncPath } from '../../services/mobile-chat-fast'
import {
  collectHistorySessionIds,
  normalizeHistoryPath,
  readableSyncObjectName
} from '../../services/mobile-sync-history-view'
import { canResolveConflictText, MobileSyncConflictModal } from './MobileSyncConflictModal'
import {
  formatTime,
  MobileSyncAlertBlocks,
  MobileSyncStatusBlock,
  MobileSyncCollapsibleSection,
  MobileSyncHistoryRow,
  MobileSyncSelfCheckSection,
  MobileSyncStoreErrorBlock,
  type OverviewSectionError
} from './MobileSyncOverviewParts'

type ThemeColors = ReturnType<typeof useNativeTheme>['colors']

function toSectionError(error: unknown): OverviewSectionError {
  const corrupt = error instanceof MobileS3LocalStoreError && error.state === 'corrupt'
  return {
    message: error instanceof Error ? error.message : String(error),
    corrupt
  }
}

export const MobileSyncOverviewPanel: React.FC<{
  visible: boolean
  colors: ThemeColors
  onClose: () => void
}> = ({ visible, colors, onClose }) => {
  const { t } = useTranslation()
  const insets = useSafeAreaInsets()
  const { services } = useBaishou()
  const service = services?.incrementalSyncService
  const s3 = useMobileS3State()
  const [pending, setPending] = useState<S3PendingItem[]>([])
  const [resolved, setResolved] = useState<SyncConflictResolvedEvent[]>([])
  const [history, setHistory] = useState<MobileSyncHistoryRecord[]>([])
  const [pendingError, setPendingError] = useState<OverviewSectionError | null>(null)
  const [resolvedError, setResolvedError] = useState<OverviewSectionError | null>(null)
  const [historyError, setHistoryError] = useState<OverviewSectionError | null>(null)
  const [writeFailures, setWriteFailures] = useState<MobileS3WriteFailure[]>([])
  const [autoBlock, setAutoBlock] = useState<MobileS3AutoBlockInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [sessionTitles, setSessionTitles] = useState<ReadonlyMap<string, string>>(new Map())
  const [active, setActive] = useState<S3PendingItem | null>(null)
  const [reconciling, setReconciling] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [confirmAdopt, setConfirmAdopt] = useState(false)
  const [resolvedOpen, setResolvedOpen] = useState(false)
  const loadSeq = useRef(0)

  const reload = useCallback(async () => {
    if (!service) return
    const seq = (loadSeq.current += 1)
    setLoading(true)
    const [pendingRes, resolvedRes, historyRes] = await Promise.allSettled([
      service.getS3PendingConflicts(),
      service.getS3ResolvedConflictEvents(),
      service.getSyncHistory()
    ])
    // 旧读取结果不覆盖新值：并发刷新时只认最后一次。
    if (seq !== loadSeq.current) return
    if (pendingRes.status === 'fulfilled') {
      setPending(pendingRes.value)
      setMobileS3PendingItems(pendingRes.value)
      setPendingError(null)
    } else {
      setPendingError(toSectionError(pendingRes.reason))
    }
    if (resolvedRes.status === 'fulfilled') {
      setResolved(resolvedRes.value)
      setResolvedError(null)
    } else {
      setResolvedError(toSectionError(resolvedRes.reason))
    }
    if (historyRes.status === 'fulfilled') {
      setHistory(historyRes.value)
      setHistoryError(null)
    } else {
      setHistoryError(toSectionError(historyRes.reason))
    }
    setWriteFailures(service.getStoreWriteFailures())
    setAutoBlock(service.getLastAutoSyncBlock())
    setLoading(false)
  }, [service])

  useEffect(() => {
    if (visible) void reload()
  }, [visible, reload])

  // 每次打开都回到收起状态：历史与已处理冲突不预先展开。
  useEffect(() => {
    if (!visible) return
    setExpanded({})
    setResolvedOpen(false)
  }, [visible])

  // 面板可见时实时刷新：元数据一落盘（成功或失败）就合并刷新，避免看到过期状态。
  useEffect(() => {
    if (!visible) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        void reload()
      }, 400)
    }
    const offStore = subscribeMobileS3StoreChanged(schedule)
    const offSignal = onMobileS3(schedule)
    return () => {
      if (timer) clearTimeout(timer)
      offStore()
      offSignal()
    }
  }, [visible, reload])

  const dedupedPending = useMemo(() => {
    const seen = new Set<string>()
    return pending.filter((item) => {
      const key = item.path.replace(/\\/g, '/')
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }, [pending])

  const historyGroups = useMemo(() => groupMobileSyncHistory(history), [history])

  // 历史明细里的会话优先显示可读会话名；解析不出来的走友好回退文案。
  useEffect(() => {
    if (!visible || !services) return
    const ids = collectHistorySessionIds(history).slice(0, 50)
    if (ids.length === 0) {
      setSessionTitles(new Map())
      return
    }
    let cancelled = false
    void (async () => {
      const next = new Map<string, string>()
      for (const id of ids) {
        try {
          const session = await services.sessionRepo.getSessionById(id)
          const title = typeof session?.title === 'string' ? session.title.trim() : ''
          if (title) next.set(id, title)
        } catch {
          // 读不到就按未命名展示，不影响历史本身。
        }
      }
      if (!cancelled) setSessionTitles(next)
    })()
    return () => {
      cancelled = true
    }
  }, [visible, history, services])

  const readableName = useCallback(
    (path: string): string => {
      const sessionId = sessionIdFromSyncPath(path)
      return readableSyncObjectName(path, sessionId ? sessionTitles.get(sessionId) : undefined)
    },
    [sessionTitles]
  )

  const livePending = useMemo(
    () => new Set(dedupedPending.map((item) => normalizeHistoryPath(item.path))),
    [dedupedPending]
  )

  const openPendingPath = useCallback(
    (path: string) => {
      const target = normalizeHistoryPath(path)
      const item = dedupedPending.find((entry) => normalizeHistoryPath(entry.path) === target)
      if (item) setActive(item)
    },
    [dedupedPending]
  )

  const hasUnknownIdentity = useMemo(
    () => dedupedPending.some((item) => item.identityUnknown === true),
    [dedupedPending]
  )

  const reconcile = useCallback(async () => {
    if (!service) return
    setReconciling(true)
    setNotice(null)
    try {
      const result = await service.reconcileS3PendingConflicts()
      setNotice(
        t(
          'data_sync.s3_overview_reconcile_done',
          '重新核对完成：解除 {{cleared}} 项，仍需处理 {{kept}} 项',
          {
            cleared: result.cleared.length,
            kept: result.kept.length
          }
        )
      )
      await reload()
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setReconciling(false)
    }
  }, [service, reload, t])

  const quarantine = useCallback(
    async (targets: MobileS3QuarantineTarget[]) => {
      if (!service) return
      try {
        await service.quarantineS3LocalStore(targets)
        setNotice(t('data_sync.s3_overview_quarantine_done', '已另存损坏文件，可重新核对'))
        await reload()
      } catch (e) {
        setNotice(e instanceof Error ? e.message : String(e))
      }
    },
    [service, reload, t]
  )

  const adopt = useCallback(async () => {
    if (!service) return
    setConfirmAdopt(false)
    setAdopting(true)
    setNotice(null)
    try {
      const count = await service.adoptS3UnknownIdentityPending()
      setNotice(
        t('data_sync.s3_overview_adopt_done', '已确认 {{count}} 项归属当前同步目标', { count })
      )
      await reload()
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    } finally {
      setAdopting(false)
    }
  }, [service, reload, t])

  const runSelfCheck = useCallback(async () => {
    if (!service) throw new Error(t('data_sync.s3_overview_service_not_ready', '同步服务尚未就绪'))
    return service.runStorageSelfCheck()
  }, [service, t])

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View
        style={[
          styles.root,
          {
            backgroundColor: colors.bgSurface,
            paddingTop: insets.top,
            paddingBottom: insets.bottom
          }
        ]}
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.textPrimary }]}>
            {t('data_sync.s3_overview_title', '同步概况')}
          </Text>
          <Button variant="text" size="sm" onPress={onClose}>
            {t('common.close', '关闭')}
          </Button>
        </View>
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={[styles.scrollContent, { paddingBottom: insets.bottom + 24 }]}
        >
          {loading ? <ActivityIndicator /> : null}
          {notice ? (
            <Text style={[styles.hint, { color: colors.textSecondary }]}>{notice}</Text>
          ) : null}

          <MobileSyncAlertBlocks
            autoBlock={autoBlock}
            writeFailures={writeFailures}
            colors={colors}
          />

          <MobileSyncStatusBlock state={s3} colors={colors} />

          <View style={[styles.block, { borderColor: colors.borderSubtle }]}>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
              {t('data_sync.s3_overview_pending', '待处理（{{count}}）', {
                count: dedupedPending.length
              })}
            </Text>
            <MobileSyncStoreErrorBlock
              error={pendingError}
              targets={['pending']}
              colors={colors}
              onQuarantine={(targets) => void quarantine(targets)}
              onRetry={() => void reload()}
            />
            {dedupedPending.length === 0 ? (
              <Text style={[styles.line, { color: colors.textSecondary }]}>
                {t('data_sync.s3_overview_pending_empty', '没有待处理项')}
              </Text>
            ) : (
              dedupedPending.map((item) => (
                <View key={item.path} style={styles.pendingRow}>
                  <Text style={[styles.pendingDate, { color: colors.textPrimary }]}>
                    {item.date ?? item.path}
                  </Text>
                  <Text style={[styles.line, { color: colors.textSecondary }]}>{item.reason}</Text>
                  {item.reviewReason ? (
                    <Text style={[styles.line, { color: colors.warning }]}>
                      {item.reviewReason}
                    </Text>
                  ) : null}
                  {item.identityUnknown ? (
                    <Text style={[styles.hint, { color: colors.warning }]}>
                      {t(
                        'data_sync.s3_overview_unknown_identity',
                        '首包遗留记录，归属尚未确认：确认归属后才能裁决'
                      )}
                    </Text>
                  ) : null}
                  <Text style={[styles.hint, { color: colors.textTertiary }]}>
                    {t('data_sync.s3_overview_first_detected', '首次发现：{{time}}', {
                      time: formatTime(item.firstDetectedAt)
                    })}
                  </Text>
                  <View style={styles.actionRow}>
                    {canResolveConflictText(item) && !item.identityUnknown ? (
                      <Button variant="text" size="sm" onPress={() => setActive(item)}>
                        {t('data_sync.s3_pending_view_action', '查看并处理')}
                      </Button>
                    ) : null}
                  </View>
                </View>
              ))
            )}
            {dedupedPending.length > 0 ? (
              <Button
                variant="text"
                size="sm"
                isLoading={reconciling}
                onPress={() => void reconcile()}
              >
                {t('data_sync.s3_overview_reconcile_action', '重新核对')}
              </Button>
            ) : null}
            {hasUnknownIdentity ? (
              confirmAdopt ? (
                <View style={styles.actionRow}>
                  <Button
                    variant="text"
                    size="sm"
                    isLoading={adopting}
                    onPress={() => void adopt()}
                  >
                    {t('data_sync.s3_overview_adopt_confirm', '确认这些条目属于当前同步目标')}
                  </Button>
                  <Button variant="text" size="sm" onPress={() => setConfirmAdopt(false)}>
                    {t('common.cancel', '取消')}
                  </Button>
                </View>
              ) : (
                <Button variant="text" size="sm" onPress={() => setConfirmAdopt(true)}>
                  {t('data_sync.s3_overview_adopt_action', '确认归属当前同步目标')}
                </Button>
              )
            ) : null}
          </View>

          <View style={[styles.block, { borderColor: colors.borderSubtle }]}>
            <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>
              {t('data_sync.s3_overview_history', '同步历史')}
            </Text>
            <MobileSyncStoreErrorBlock
              error={historyError}
              targets={['history']}
              colors={colors}
              onQuarantine={(targets) => void quarantine(targets)}
              onRetry={() => void reload()}
            />
            {historyGroups.length === 0 ? (
              <Text style={[styles.line, { color: colors.textSecondary }]}>
                {t('data_sync.s3_overview_history_empty', '暂无记录')}
              </Text>
            ) : (
              historyGroups.map((group) => (
                <MobileSyncHistoryRow
                  key={group.key}
                  group={group}
                  colors={colors}
                  expanded={Boolean(expanded[group.key])}
                  livePending={livePending}
                  onToggle={() =>
                    setExpanded((prev) => ({ ...prev, [group.key]: !prev[group.key] }))
                  }
                  onOpenPending={openPendingPath}
                  sessionTitles={sessionTitles}
                />
              ))
            )}
          </View>

          <MobileSyncCollapsibleSection
            title={t('data_sync.s3_overview_resolved', '已处理的冲突（{{count}}）', {
              count: resolved.length
            })}
            colors={colors}
            open={resolvedOpen}
            onToggle={() => setResolvedOpen((prev) => !prev)}
          >
            <MobileSyncStoreErrorBlock
              error={resolvedError}
              targets={['resolved']}
              colors={colors}
              onQuarantine={(targets) => void quarantine(targets)}
              onRetry={() => void reload()}
            />
            {resolved.length === 0 ? (
              <Text style={[styles.line, { color: colors.textSecondary }]}>
                {t('data_sync.s3_overview_resolved_empty', '暂无记录')}
              </Text>
            ) : (
              resolved.slice(0, 20).map((event) => (
                <Text
                  key={`${event.eventId}-${event.resolvedAt}`}
                  style={[styles.line, { color: colors.textSecondary }]}
                >
                  {formatTime(event.resolvedAt)} · {readableName(event.path)} ·{' '}
                  {t('data_sync.s3_overview_resolved_mark', '已处理')}
                </Text>
              ))
            )}
          </MobileSyncCollapsibleSection>

          <MobileSyncSelfCheckSection
            colors={colors}
            onRun={runSelfCheck}
            onAfterRun={() => void reload()}
          />
        </ScrollView>
        {active ? (
          <MobileSyncConflictModal
            item={active}
            colors={colors}
            onClose={() => {
              setActive(null)
              void reload()
            }}
          />
        ) : null}
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: sharedTokens.spacing.md,
    minHeight: mobileControlTokens.height
  },
  title: { fontSize: mobileTypography.body.fontSize, fontWeight: '600' },
  scroll: { flex: 1 },
  scrollContent: { padding: sharedTokens.spacing.md, gap: sharedTokens.spacing.sm },
  block: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: sharedTokens.radius.md,
    padding: sharedTokens.spacing.sm,
    gap: sharedTokens.spacing.xs
  },
  sectionTitle: { fontSize: mobileTypography.secondary.fontSize, fontWeight: '600' },
  line: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  hint: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  error: { fontSize: mobileTypography.caption.fontSize, lineHeight: 18 },
  pendingRow: { gap: 2, paddingVertical: sharedTokens.spacing.xs },
  pendingDate: { fontSize: mobileTypography.secondary.fontSize, fontWeight: '500' },
  actionRow: { flexDirection: 'row', gap: sharedTokens.spacing.xs }
})
