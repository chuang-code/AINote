import React, { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import styles from './TitleBar.module.css'
import { useTranslation } from 'react-i18next'
import {
  applySyncConfirmDelayFromConfig,
  isIncrementalSyncReady,
  s3Label,
  type S3Trigger,
  type SyncSessionLog
} from '@baishou/shared'
import { useSettingsStore } from '@baishou/store'
import {
  IncrementalSyncPanel,
  WorkspaceScopeHelpTooltip,
  withAppContentOverlay,
  type IncrementalSyncHistoryItem
} from '@baishou/ui'

import { hasDesktopCrossAccountSyncConflict } from '../../hooks/official-cloud-sync-guard.helper'
import { useOrchestratedSync } from '../../hooks/useOrchestratedSync'
import { switchActiveVault, persistActiveVaultName } from '../../lib/vault-runtime.util'
import { requestSyncHistoryFocus } from '../../lib/sync-history-focus'
import { subscribeOpenSyncConflict } from '../../lib/sync-conflict-bridge'
import { refreshSyncConflicts, useSyncConflictState } from '../../lib/sync-conflict-store'
import { settingsPathForScope } from '../../features/settings/settings-route.util'
import {
  BAISHOU_CLOUD_STATUS_CHANGED_EVENT,
  INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT
} from '../../lib/incremental-sync-config-events'
import {
  ChevronDown,
  Copy as RestoreWindowGlyph,
  FolderSync,
  Minus,
  Square as MaximizeWindowGlyph,
  X
} from 'lucide-react'
import {
  AgentGatePendingBadgeButton,
  AgentGatePendingDrawer
} from '../../features/agent/AgentGatePendingDrawer'
import { SyncConflictDrawer } from '../../features/sync/SyncConflictDrawer'
import { OfficialCloudTitleBarPill } from './OfficialCloudTitleBarPill'
import { useS3State } from '../../hooks/useSelfHostedS3'

function useFrameMaximizedFlag(): boolean {
  const [frameMaximized, setFrameMaximized] = useState(false)
  useEffect(() => {
    const subscribe = (
      window as Window & {
        api?: { window?: { onMaximizedChanged?: (cb: (val: boolean) => void) => () => void } }
      }
    ).api?.window?.onMaximizedChanged
    if (typeof subscribe !== 'function') {
      return undefined
    }
    return subscribe(setFrameMaximized)
  }, [])
  return frameMaximized
}

export const TitleBar: React.FC = () => {
  const { t } = useTranslation()

  const location = useLocation()
  const navigate = useNavigate()
  const isOnboarding = location.pathname.startsWith('/welcome')
  const showTopBarVaultSwitcher = useSettingsStore((s) => s.showTopBarVaultSwitcher)
  const frameMaximized = useFrameMaximizedFlag()

  const [vaults, setVaults] = useState<any[]>([])
  const [activeVault, setActiveVault] = useState<any>(null)
  const [showVaultMenu, setShowVaultMenu] = useState(false)
  const [showGateDrawer, setShowGateDrawer] = useState(false)
  const [showConflictDrawer, setShowConflictDrawer] = useState(false)
  // 顶栏、设置页与抽屉共用同一份冲突清单，避免各处各读一份、状态互相打架。
  const conflictState = useSyncConflictState()
  const conflictCount = conflictState.items.length
  const [isSwitchingVault, setIsSwitchingVault] = useState(false)
  const vaultMenuRef = useRef<HTMLDivElement>(null)
  const wasOnboardingRef = useRef(isOnboarding)
  const preloadedVaultsRef = useRef<Set<string>>(new Set())
  const [s3Configured, setS3Configured] = useState(false)
  const s3State = useS3State()
  const [syncHistory, setSyncHistory] = useState<IncrementalSyncHistoryItem[]>([])
  const [isOfficialCloudTarget, setIsOfficialCloudTarget] = useState(false)
  const [isOfficialCloudPillVisible, setIsOfficialCloudPillVisible] = useState(false)
  const instanceInfo = window.appInstance
  const instanceBadge =
    process.env.AINOTE_CLOUD_LAB === '1'
      ? '云同步测试版 · 独立目录'
      : instanceInfo?.label
        ? `测试端 ${instanceInfo.label}${instanceInfo.buildTag ? ` · #${instanceInfo.buildTag}` : ''}`
        : ''
  const {
    status: syncStatus,
    isSyncing,
    isPlanning,
    progress,
    progressPercent,
    startSync,
    runBackgroundOfficialCloudSync
  } = useOrchestratedSync()

  // 同步历史：自动同步与手动同步都会写入持久化日志，默认倒序展示
  useEffect(() => {
    if (!s3Configured) return undefined
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const logs = (await window.api.incrementalSync.getSyncHistory(50)) as SyncSessionLog[]
        if (cancelled) return
        setSyncHistory(
          logs.map((log) => ({
            id: log.sessionId,
            time: new Date(log.completedAt).getTime(),
            trigger: log.trigger ? s3Label(log.trigger as S3Trigger) : log.direction,
            direction: log.direction,
            uploaded: log.summary?.uploaded ?? 0,
            downloaded: log.summary?.downloaded ?? 0,
            pending: log.pending ?? 0,
            outcome: log.outcome,
            detail: log.detail
          }))
        )
      } catch {
        // 历史读取失败不影响同步本身
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), 60000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [s3Configured])

  // 自动同步关闭时没有轮次报告，这里兜底定时重读，保证待处理数量不会长期停在旧值。
  useEffect(() => {
    if (!s3Configured) return undefined
    void refreshSyncConflicts()
    const timer = window.setInterval(() => void refreshSyncConflicts(), 30000)
    return () => window.clearInterval(timer)
  }, [s3Configured])

  // 日记页与同步历史的「查看两版」入口：统一在这里打开冲突抽屉。
  const [conflictInitialPath, setConflictInitialPath] = useState<string | undefined>(undefined)
  useEffect(() => {
    return subscribeOpenSyncConflict((detail) => {
      setConflictInitialPath(detail?.path)
      setShowConflictDrawer(true)
    })
  }, [])

  const fetchVaults = useCallback(async (): Promise<boolean> => {
    try {
      const [vList, active] = await Promise.all([
        (window as any).api?.vault?.list(),
        (window as any).api?.vault?.getActive()
      ])
      if (Array.isArray(vList)) setVaults(vList)
      if (active?.name) {
        setActiveVault(active)
        persistActiveVaultName(active.name)
      }
      return Array.isArray(vList) && vList.length > 0
    } catch {
      return false
    }
  }, [])

  // TitleBar 在引导页即挂载，vault 系统可能尚未就绪；需持续重试并在进入主界面后再拉一次
  useEffect(() => {
    let cancelled = false
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    const maxRetries = 120

    const pollVaults = async () => {
      if (cancelled) return
      const ready = await fetchVaults()
      if (ready || retries >= maxRetries) return
      retries++
      timeoutId = setTimeout(pollVaults, 500)
    }

    void pollVaults()
    return () => {
      cancelled = true
      if (timeoutId) clearTimeout(timeoutId)
    }
  }, [fetchVaults])

  useEffect(() => {
    const wasOnboarding = wasOnboardingRef.current
    wasOnboardingRef.current = isOnboarding
    if (wasOnboarding && !isOnboarding) {
      void fetchVaults()
    }
  }, [isOnboarding, fetchVaults])

  useEffect(() => {
    const unsubRegistry = (window as any).api?.vault?.onRegistryUpdated?.(() => {
      void fetchVaults()
    })
    const unsubMutation = (window as any).api?.cache?.onDomainMutation?.(
      (event: { domain?: string; action?: string }) => {
        if (event.domain === 'vault' && event.action === 'switch') {
          void fetchVaults()
        }
      }
    )
    return () => {
      unsubRegistry?.()
      unsubMutation?.()
    }
  }, [fetchVaults])

  useEffect(() => {
    if (!showVaultMenu) return undefined

    const handleClickOutside = (e: MouseEvent) => {
      if (vaultMenuRef.current?.contains(e.target as Node)) return
      setShowVaultMenu(false)
    }

    // 延迟注册，避免与打开菜单的同一次点击冲突
    const timerId = window.setTimeout(() => {
      document.addEventListener('click', handleClickOutside, true)
    }, 0)

    return () => {
      clearTimeout(timerId)
      document.removeEventListener('click', handleClickOutside, true)
    }
  }, [showVaultMenu])

  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    let verifySeq = 0

    const fetchSyncConfig = async () => {
      const seq = ++verifySeq
      try {
        const cfg = await (window as any).api?.incrementalSync?.getConfig?.()
        if (cancelled || seq !== verifySeq) return
        applySyncConfirmDelayFromConfig(cfg)

        const isCloudTarget = cfg?.target === 'baishou-cloud'
        setIsOfficialCloudTarget(Boolean(isCloudTarget))

        if (isCloudTarget) {
          setS3Configured(false)
          const session = await (window as any).api?.baishouCloud?.getSessionState?.()
          if (cancelled || seq !== verifySeq) return

          const authedAndUnlocked = Boolean(session?.loggedIn && session?.unlocked)
          if (!authedAndUnlocked) {
            setIsOfficialCloudPillVisible(false)
            return
          }

          const hasUidConflict = hasDesktopCrossAccountSyncConflict(cfg, session?.user?.id)
          const switchPrompt = await (window as any).api?.baishouCloud
            ?.inspectWorkspaceBinding?.()
            ?.catch?.(() => null)
          if (cancelled || seq !== verifySeq) return

          if (hasUidConflict || switchPrompt?.required) {
            setIsOfficialCloudPillVisible(false)
            return
          }

          if (!cfg?.enabled) {
            if (!session?.userExplicitlyDisabledSync && session?.subscriptionStatus === 'active') {
              await (window as any).api?.incrementalSync
                ?.updateConfig?.({
                  ...cfg,
                  target: 'baishou-cloud',
                  enabled: true,
                  cloudReady: true,
                  cloudApiBaseUrl: session.apiBaseUrl,
                  ...(session.user?.id ? { cloudUserId: session.user.id } : {})
                })
                ?.catch?.(() => {})
            } else {
              setIsOfficialCloudPillVisible(false)
              return
            }
          }

          // Strict visibility rule: ONLY show pill when subscriptionStatus === 'active'
          setIsOfficialCloudPillVisible(session?.subscriptionStatus === 'active')

          // Silently verify real-time subscription status in background (no error toasts)
          void (window as any).api?.baishouCloud
            ?.getAccountOverview?.()
            ?.then((overview: { subscription?: { status?: string } | null } | null) => {
              if (cancelled || seq !== verifySeq) return
              setIsOfficialCloudPillVisible(overview?.subscription?.status === 'active')
            })
            ?.catch(() => {
              // Keep persisted subscriptionStatus === 'active' when offline
            })
        } else {
          const ready = isIncrementalSyncReady(cfg)
          setIsOfficialCloudPillVisible(false)
          setS3Configured(ready)
        }
        retries = 0
      } catch {
        if (!cancelled && retries < 5) {
          retries++
          retryTimer = setTimeout(fetchSyncConfig, 1000)
        }
      }
    }

    void fetchSyncConfig()
    window.addEventListener(INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT, fetchSyncConfig)
    window.addEventListener(BAISHOU_CLOUD_STATUS_CHANGED_EVENT, fetchSyncConfig)
    const unsubCloudSession = (window as any).api?.baishouCloud?.onSessionUpdated?.(() => {
      void fetchSyncConfig()
    })
    const unsubCloudRevoked = (window as any).api?.baishouCloud?.onAuthRevoked?.(() => {
      setIsOfficialCloudPillVisible(false)
    })

    return () => {
      cancelled = true
      if (retryTimer) clearTimeout(retryTimer)
      window.removeEventListener(INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT, fetchSyncConfig)
      window.removeEventListener(BAISHOU_CLOUD_STATUS_CHANGED_EVENT, fetchSyncConfig)
      unsubCloudSession?.()
      unsubCloudRevoked?.()
    }
  }, [isOnboarding])

  const preloadVault = (vaultName: string) => {
    if (!vaultName || vaultName === activeVault?.name) return
    if (preloadedVaultsRef.current.has(vaultName)) return
    preloadedVaultsRef.current.add(vaultName)
    void (window as any).api?.vault?.preload?.(vaultName)?.catch?.(() => {
      preloadedVaultsRef.current.delete(vaultName)
    })
  }

  const handleSwitchVault = async (vaultName: string) => {
    if (isSwitchingVault || vaultName === activeVault?.name) return
    setIsSwitchingVault(true)
    setShowVaultMenu(false)
    try {
      await switchActiveVault(vaultName)
      await fetchVaults()
    } catch (e) {
      console.error(e)
    } finally {
      setIsSwitchingVault(false)
    }
  }

  const toggleVaultMenu = () => {
    if (isSwitchingVault) return
    setShowVaultMenu((open) => {
      const next = !open
      if (next && vaults.length === 0) {
        void fetchVaults()
      }
      return next
    })
  }

  return (
    <div className={styles.titleBar}>
      <div className={styles.dragRegion}>
        {instanceBadge ? (
          <span className={styles.instanceBadge} data-testid="desktop-instance-badge">
            {instanceBadge}
          </span>
        ) : null}
      </div>
      <div className={styles.actions}>
        {!isOnboarding && (
          <>
            <AgentGatePendingBadgeButton onClick={() => setShowGateDrawer(true)} />
            <AgentGatePendingDrawer
              open={showGateDrawer}
              onClose={() => setShowGateDrawer(false)}
            />
            {isOfficialCloudTarget ? (
              isOfficialCloudPillVisible ? (
                <OfficialCloudTitleBarPill
                  isSyncing={isSyncing || isPlanning}
                  syncCompleted={syncStatus === 'success'}
                  progress={progress}
                  progressPercent={progressPercent}
                  onManualSync={() => void startSync()}
                  onAutoSyncTick={runBackgroundOfficialCloudSync}
                />
              ) : null
            ) : s3Configured ? (
              <div className={styles.syncPanelWrap}>
                <IncrementalSyncPanel
                  onSync={startSync}
                  isConfigured={s3Configured}
                  isSyncing={isSyncing || isPlanning}
                  progress={progress}
                  progressPercent={progressPercent}
                  autoStatus={{
                    phase: s3State.phase,
                    pendingCount: conflictCount,
                    lastCheck: s3State.lastCheck,
                    lastSuccess: s3State.lastSuccess,
                    lastTransfer: s3State.lastTransfer
                      ? {
                          uploaded: s3State.lastTransfer.uploaded,
                          downloaded: s3State.lastTransfer.downloaded,
                          merged: s3State.lastTransfer.merged
                        }
                      : undefined,
                    detail: s3State.detail
                  }}
                  historyItems={syncHistory}
                  onOpenHistory={() => {
                    requestSyncHistoryFocus()
                    navigate(settingsPathForScope('overlay', 'sync-overview'))
                  }}
                  onOpenConflicts={() => setShowConflictDrawer(true)}
                  conflictCount={conflictCount}
                />
              </div>
            ) : null}

            {showTopBarVaultSwitcher ? (
              <div
                className={styles.vaultSwitcherWrapper}
                ref={vaultMenuRef}
                style={{ position: 'relative' }}
              >
                <WorkspaceScopeHelpTooltip size={15} className={styles.vaultHelpIcon} />
                <button
                  type="button"
                  className={styles.vaultSwitcher}
                  onClick={toggleVaultMenu}
                  onMouseDown={(e) => e.stopPropagation()}
                  onPointerDown={(e) => e.stopPropagation()}
                  disabled={isSwitchingVault}
                  aria-expanded={showVaultMenu}
                  aria-haspopup="menu"
                  style={{ opacity: isSwitchingVault ? 0.65 : 1 }}
                >
                  <FolderSync className={styles.actionIconSm} />
                  <span className={styles.vaultName}>
                    {isSwitchingVault
                      ? t('workspace.switching', 'Switching…')
                      : activeVault?.name || t('workspace.no_active', '未选择小窝')}
                  </span>
                  <ChevronDown className={styles.actionIconSm} />
                </button>
                {showVaultMenu && (
                  <div className={styles.vaultMenu} role="menu">
                    {vaults.length > 0 ? (
                      vaults.map((v) => (
                        <button
                          key={v.name}
                          type="button"
                          role="menuitem"
                          className={`${styles.vaultMenuItem} ${
                            v.name === activeVault?.name ? styles.vaultMenuItemActive : ''
                          }`}
                          onMouseEnter={() => preloadVault(v.name)}
                          onClick={() => void handleSwitchVault(v.name)}
                        >
                          {v.name}
                        </button>
                      ))
                    ) : (
                      <div className={styles.vaultMenuPlaceholder} role="presentation">
                        {t('common.loading', '加载中…')}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : null}

            {(isOfficialCloudTarget ? isOfficialCloudPillVisible : s3Configured) ||
            showTopBarVaultSwitcher ? (
              <div className={styles.divider}></div>
            ) : null}
          </>
        )}

        {createPortal(
          <div className={withAppContentOverlay(styles.conflictPortalHost)}>
            <SyncConflictDrawer
              open={showConflictDrawer}
              initialPath={conflictInitialPath}
              onClose={() => {
                setShowConflictDrawer(false)
                setConflictInitialPath(undefined)
              }}
              onResolved={() => {
                void refreshSyncConflicts()
                void startSync()
              }}
            />
          </div>,
          document.body
        )}

        <div className={styles.windowControls}>
          {' '}
          <button
            className={styles.winBtn}
            onClick={() => (window as any).api?.window?.minimize()}
            title={t('titlebar.minimize', '最小化')}
          >
            <Minus />
          </button>
          <button
            className={styles.winBtn}
            onClick={() => (window as any).api?.window?.toggleMaximize()}
            title={frameMaximized ? t('common.restore', '还原') : t('titlebar.maximize', '最大化')}
          >
            {frameMaximized ? <RestoreWindowGlyph /> : <MaximizeWindowGlyph />}
          </button>
          <button
            className={`${styles.winBtn} ${styles.winCloseBtn}`}
            onClick={() => (window as any).api?.window?.close()}
            title={t('titlebar.close', '关闭')}
          >
            <X />
          </button>
        </div>
      </div>
    </div>
  )
}
