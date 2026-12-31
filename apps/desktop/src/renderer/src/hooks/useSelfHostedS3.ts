import { useEffect, useSyncExternalStore } from 'react'
import { useSyncStore } from '@baishou/store'
import { S3AutoScheduler, s3DeviceState, type S3Preferences, type S3State } from '@baishou/shared'
import { i18n } from '@baishou/shared'
import { subscribeDesktopVaultScope } from '../cache/desktop-vault-scope'
import { INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT } from '../lib/incremental-sync-config-events'
import { flushActiveDiaryEditorBeforeSync } from '../lib/active-diary-editor-sync-bridge'
import { sharedDesktopSyncCoordinator } from './official-cloud-sync-guard.helper'

/** 把渲染进程的调度决策写进主进程诊断日志，便于事后判定「为什么没同步」。 */
function trace(message: string, meta?: Record<string, unknown>): void {
  void window.api?.incrementalSync?.s3Trace?.({ message, ...meta }).catch(() => {})
}

const deviceKey = 'ainote.s3.device.v1'
const listeners = new Set<() => void>()
let scheduler: S3AutoScheduler | undefined
let state = s3DeviceState('')
/** 已下发给主进程的偏好，避免重复投递。 */
let pushedPrefs = ''
/** 已经执行过「启动即同步」的作用域：设置变更、工作区重算不能当成应用启动。 */
let startupScope = ''

/**
 * 把用户偏好下发给主进程。
 *
 * 计时与执行在主进程完成，这里只负责配置与显示。
 */
function pushPrefs(): void {
  const payload = JSON.stringify(state.preferences)
  if (payload === pushedPrefs) return
  pushedPrefs = payload
  try {
    window.api?.incrementalSync?.s3Prefs?.(state.preferences)
  } catch {
    // 下发失败不影响界面，下一次状态更新会重试
  }
}
function publish(next: S3State): void {
  state = next
  // 调度器持有的必须是同一份状态，否则外部更新会被下一次调度覆盖。
  if (scheduler) scheduler.state = next
  if (next.scope) localStorage.setItem(deviceKey, JSON.stringify(next))
  pushPrefs()
  listeners.forEach((fn) => fn())
}
function watch(): void {
  const prefs = state.preferences
  window.api.incrementalSync.s3Watch(prefs.enabled ? state.scope : '', prefs.exit)
}
export function updateDesktopS3(patch: Partial<S3Preferences>): void {
  scheduler?.configure(patch)
  watch()
  pushPrefs()
}
export function useS3State(): S3State {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => state
  )
}

export function useSelfHostedS3(active: boolean): void {
  useEffect(() => {
    const api = window.api?.incrementalSync
    if (!active || !api?.s3Scope) return
    let generation = 0
    const reset = async (): Promise<void> => {
      const id = ++generation
      scheduler?.dispose()
      scheduler = undefined
      api.s3Watch('', false)
      const scope = await api.s3Scope().catch(() => '')
      if (generation !== id) return
      let saved: S3State | undefined
      try {
        saved = JSON.parse(localStorage.getItem(deviceKey) ?? 'null') ?? undefined
      } catch {
        saved = undefined
      }
      // 保留用户原样选择的等待时间：数值猜测式迁移会把显式设置改回默认。
      publish(s3DeviceState(scope, saved))
      if (!scope) {
        trace('scope-empty', { generation: id })
        startupScope = ''
        return
      }
      scheduler = new S3AutoScheduler(
        state,
        publish,
        async () => {
          const store = useSyncStore.getState()
          if (
            store.planDialogOpen ||
            store.status === 'syncing' ||
            store.status === 'planning' ||
            sharedDesktopSyncCoordinator.inFlightPromise
          ) {
            trace('run-busy', {
              planDialogOpen: store.planDialogOpen,
              status: store.status,
              officialSync: !!sharedDesktopSyncCoordinator.inFlightPromise
            })
            return { outcome: 'busy' }
          }
          store.setStatus('syncing')
          try {
            if ((await flushActiveDiaryEditorBeforeSync()) === 'failed')
              return {
                outcome: 'review',
                detail: String(i18n.t('data_sync.s3_detail_editor_save_failed'))
              }
            if (generation !== id || !state.preferences.enabled) return { outcome: 'busy' }
            return await api.s3Run(scope, scheduler?.triggerReason)
          } finally {
            store.setStatus('idle')
          }
        },
        trace,
        // 定时检查由主进程统一计时，界面不再另建分钟级定时器。
        { managePoll: false }
      )
      trace('scheduler-ready', {
        generation: id,
        aligned: state.aligned,
        enabled: state.preferences.enabled,
        phase: state.phase
      })
      watch()
      const online = navigator.onLine
      const foreground = document.visibilityState !== 'hidden'
      if (scope === startupScope) {
        // 同一作用域内重建调度器（设置变更、页面切换）：不能当成应用启动立即同步，
        // 否则用户设置的等待时间会被一次立即同步绕过。
        scheduler.resume(online, foreground)
      } else {
        startupScope = scope
        scheduler.start(online, foreground)
      }
    }
    const off = api.onS3Event((reason) => {
      trace('event', { reason })
      if (reason === 'exit') {
        // 退出行为同样遵守用户配置：关闭「退出时同步」就不在退出前跑一轮。
        if (state.preferences.exit) void scheduler?.flush().finally(() => api.s3Exited())
        else api.s3Exited()
      } else if (reason === 'edit') {
        // 本地保存的计时与执行由主进程负责，这里不重复触发同步。
        trace('edit-deferred-to-main')
      } else if (reason === 'aligned') {
        void api.s3Scope().then((scope) => {
          if (scope === state.scope) scheduler?.aligned()
        })
      } else if (reason === 'watchError') {
        publish({
          ...state,
          detail: String(i18n.t('data_sync.s3_detail_watch_unavailable'))
        })
      }
    })
    const network = (): void => scheduler?.setOnline(navigator.onLine)
    const visible = (): void => scheduler?.setForeground(document.visibilityState !== 'hidden')
    /**
     * 主进程直接驱动的同步不经过渲染进程的调度器，这里接收它的结果，
     * 避免界面上的「最近传输」「待处理」停留在上一轮。
     */
    const offReport = api.onS3Report?.((report) => {
      const at = Date.now()
      publish({
        ...state,
        lastSuccess: report.outcome === 'ok' ? at : state.lastSuccess,
        lastCheck: at,
        lastTransfer: {
          uploaded: report.uploaded ?? 0,
          downloaded: report.downloaded ?? 0,
          merged: report.merged ?? 0,
          at
        },
        pendingItems: report.pending ?? state.pendingItems
      })
    })
    const unbind = subscribeDesktopVaultScope(() => void reset())
    window.addEventListener(INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT, reset)
    window.addEventListener('focus', visible)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', network)
    window.addEventListener('offline', network)
    void reset()
    return () => {
      ++generation
      scheduler?.dispose()
      scheduler = undefined
      api.s3Watch('', false)
      unbind()
      off()
      window.removeEventListener(INCREMENTAL_SYNC_CONFIG_CHANGED_EVENT, reset)
      window.removeEventListener('focus', visible)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('online', network)
      window.removeEventListener('offline', network)
      offReport?.()
    }
  }, [active])
}
