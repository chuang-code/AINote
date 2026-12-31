import { useEffect, useRef, useSyncExternalStore, type MutableRefObject } from 'react'
import { AppState, Platform } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { domainMutationBus } from '@baishou/core-mobile'
import {
  S3AutoScheduler,
  s3DeviceState,
  i18n,
  type S3PendingItem,
  type S3Report,
  type S3State,
  type S3Preferences
} from '@baishou/shared'
import { subscribeDiaryListSavedPatch } from '@baishou/shared/cache'
import { MobileChatFastController } from '../services/mobile-chat-fast'
import {
  captureMobileChatFastCarry,
  releaseMobileChatFastQueuedSaves,
  setMobileChatFastController
} from '../services/mobile-chat-fast-runtime'
import {
  recordChatFastDiagnostic,
  setMobileChatFastDiagnosticSink
} from '../services/mobile-chat-fast-diagnostics'
import { appendDiagnosticBreadcrumb } from '../services/mobile-diagnostic-log.service'
import { flushS3Editors, onMobileS3 } from '../services/mobile-s3-events'
import { applyS3TransferResult, mergeS3StateMonotonic } from '../services/mobile-s3-state.util'
import {
  mobileDeviceKey,
  pendingKey,
  readS3Device,
  scheduleS3Background,
  setLiveS3Check
} from '../services/mobile-s3-background'
import type { MobileIncrementalSyncService } from '../services/mobile-incremental-sync.service'

const listeners = new Set<() => void>()
let state = s3DeviceState('')
let scheduler: S3AutoScheduler | undefined
let chatFast: MobileChatFastController | undefined
let writing = Promise.resolve()
/** 效果重挂次数：区分首次挂载与工作区刷新导致的重建，用于诊断。 */
let effectRuns = 0
function publish(next: S3State): void {
  // 同一范围内的检查 / 成功 / 传输时间只能前进：调度器实例可能持有重建前的旧状态
  // （重建窗口内的聊天轮次已经记下传输），直接覆盖会把「最近成功传输」拉回旧值。
  state = mergeS3StateMonotonic(state, next)
  // 调度器持有的必须是同一份状态，否则外部更新会被下一次调度覆盖。
  if (scheduler) scheduler.state = state
  if (state.scope)
    writing = writing
      .catch(() => {})
      .then(() => AsyncStorage.setItem(mobileDeviceKey, JSON.stringify(state)))
  listeners.forEach((fn) => fn())
}
function schedule(): void {
  void scheduleS3Background(state).catch(() =>
    publish({
      ...state,
      detail: String(i18n.t('data_sync.s3_detail_background_unavailable'))
    })
  )
}
export function updateMobileS3(patch: Partial<S3Preferences>): void {
  scheduler?.configure(patch)
  chatFast?.refresh()
  schedule()
}
/** 人工裁决后刷新待处理列表：清单以设备本地存储为准，不依赖上一轮报告。 */
export function setMobileS3PendingItems(items: S3PendingItem[]): void {
  publish({ ...state, pendingItems: items })
}
export function useMobileS3State(): S3State {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    () => state
  )
}

export function useMobileS3Auto(
  service: MobileIncrementalSyncService | undefined,
  revision: number,
  online: boolean,
  syncing: MutableRefObject<boolean>,
  blocked: boolean
): void {
  const runtime = useRef({ online, blocked })
  runtime.current = { online, blocked }
  useEffect(() => {
    scheduler?.setOnline(online)
    chatFast?.setOnline(online)
  }, [online])
  useEffect(() => {
    if (!service || Platform.OS !== 'android') return
    let generation = 0
    let systemWake = false
    setMobileChatFastDiagnosticSink((event, detail) => {
      appendDiagnosticBreadcrumb(
        `[chat-fast] ${event}${detail ? ` ${JSON.stringify(detail)}` : ''}`
      )
    })
    const reset = async (reason: string): Promise<void> => {
      const id = ++generation
      // 重建前先抓未完成工作：等待中的会话、普通编辑窗口与待补查标记都要带到新实例。
      const carry = captureMobileChatFastCarry()
      scheduler?.dispose()
      scheduler = undefined
      chatFast?.dispose()
      chatFast = undefined
      setMobileChatFastController(undefined, undefined, { reason })
      await writing.catch(() => {})
      const scope = await service.s3Scope().catch(() => '')
      const saved = await readS3Device()
      const pending = await AsyncStorage.getItem(pendingKey)
      if (id !== generation) return
      const next = s3DeviceState(scope, saved)
      if (scope && pending === scope) next.pending = true
      // 待处理冲突以设备本地清单为准：重启后仍能找回，不依赖上一轮报告。
      if (scope) next.pendingItems = await service.getS3PendingConflicts().catch(() => undefined)
      // 调度器重建不能把「最近检查 / 最近成功传输」拉回旧值：与内存里的状态单调合并。
      publish(mergeS3StateMonotonic(state, next))
      schedule()
      if (!scope) {
        // 没有可用目标：排队中的保存交回普通调度，不能一直挂着。
        releaseMobileChatFastQueuedSaves()
        return
      }
      const valid = (): boolean =>
        id === generation && state.preferences.enabled && scope === state.scope
      /**
       * 唯一的串行同步入口：普通调度与聊天快速通道都走这里，
       * 因此两套触发撞车时只会执行一次，等待中的对象由 shouldDeferPath 保护。
       */
      const executeSync = async (
        trigger: string,
        shouldDeferPath?: (path: string) => boolean
      ): Promise<{ report: S3Report; deferred: boolean }> => {
        const waiting = (detail: string): { report: S3Report; deferred: boolean } => {
          if (trigger === 'edit') void service.recordSyncWaiting(trigger, detail)
          return { report: { outcome: 'busy' }, deferred: false }
        }
        if (syncing.current || runtime.current.blocked || !valid())
          // eslint-disable-next-line i18n-chinese/no-hardcoded-chinese -- 写入本机同步历史的说明，界面原样展示
          return waiting('已有同步在进行或当前不可执行，等待下一次检查')
        if (AppState.currentState !== 'active' && !systemWake)
          // eslint-disable-next-line i18n-chinese/no-hardcoded-chinese -- 写入本机同步历史的说明，界面原样展示
          return waiting('应用不在前台，等待回到前台')
        syncing.current = true
        let deferred = false
        const defer = shouldDeferPath
          ? (path: string): boolean => {
              const hit = shouldDeferPath(path)
              if (hit) deferred = true
              return hit
            }
          : undefined
        try {
          // eslint-disable-next-line i18n-chinese/no-hardcoded-chinese -- 写入本机同步历史的说明，界面原样展示
          if (!(await flushS3Editors())) return waiting('编辑器内容尚未落盘，等待写入完成')
          const startedAt = Date.now()
          const result = await service.autoSyncS3(scope, valid, trigger, {
            ...(defer ? { shouldDeferPath: defer } : {}),
            ...(trigger === 'chat' ? { quietWhenNoChange: true } : {})
          })
          // 传输结果只认「目标 + 工作区」：本轮期间调度器被重建（下载导入触发刷新、
          // 配置保存）会让 generation 失效，但这一轮的真实传输仍然属于当前范围，
          // 不能因为重建或紧跟的空检查而丢掉；换了范围则一律不写。
          if (result.outcome === 'ok' && scope === state.scope) {
            publish(
              applyS3TransferResult(state, {
                scope,
                startedAt,
                at: Date.now(),
                uploaded: result.uploaded ?? 0,
                downloaded: result.downloaded ?? 0,
                merged: result.merged ?? 0
              })
            )
            await AsyncStorage.removeItem(pendingKey)
            // 普通/手动通道跑完整范围：等待中的聊天与普通编辑都已被覆盖。
            if (trigger !== 'chat') chatFast?.onFullSyncOk(startedAt)
          }
          return { report: result, deferred }
        } finally {
          syncing.current = false
        }
      }
      scheduler = new S3AutoScheduler(
        state,
        publish,
        async () => (await executeSync(scheduler?.triggerReason ?? 'auto')).report
      )
      scheduler.start(runtime.current.online, AppState.currentState === 'active')
      chatFast = new MobileChatFastController({
        prefs: () => ({
          enabled: state.preferences.enabled,
          edit: state.preferences.edit,
          chatFast: state.preferences.chatFast,
          delaySeconds: state.preferences.delaySeconds
        }),
        checkRemote: () => service.checkS3RemoteVersion(),
        run: async ({ shouldDeferPath }) => {
          try {
            const { report, deferred } = await executeSync('chat', shouldDeferPath)
            return { outcome: report.outcome, deferred }
          } catch (error) {
            const text = `${(error as Error)?.message ?? ''} ${String(error)}`
            return { outcome: /\b(401|403)\b/.test(text) ? 'auth' : 'network' }
          }
        },
        onFallbackToOrdinary: () => scheduler?.trigger('edit'),
        onDiagnostic: (event, detail) => recordChatFastDiagnostic(event, detail)
      })
      chatFast.setOnline(runtime.current.online)
      chatFast.setForeground(AppState.currentState === 'active')
      setMobileChatFastController(chatFast, () => scheduler?.trigger('edit'), {
        scope,
        reason,
        carry
      })
    }
    setLiveS3Check(async () => {
      if (!scheduler?.state.preferences.background || !scheduler.state.preferences.enabled) return
      systemWake = true
      try {
        await scheduler.flush()
        await writing
      } finally {
        systemWake = false
      }
    })
    const off = onMobileS3((signal) => {
      if (signal === 'configuration') void reset('configuration')
      else if (signal === 'pending') {
        void service
          .getS3PendingConflicts()
          .then((items) => setMobileS3PendingItems(items))
          .catch(() => {})
      } else
        void service.s3Scope().then((scope) => {
          if (state.scope === scope) scheduler?.aligned()
        })
    })
    const edit = (): void => {
      chatFast?.markOrdinarySave()
      scheduler?.trigger('edit')
    }
    const diary = subscribeDiaryListSavedPatch(edit)
    const domain = domainMutationBus.subscribe((e) => {
      if (
        ['diary', 'summary', 'settings', 'vault', 'assistant', 'session', 'notebook'].includes(
          e.domain
        )
      )
        edit()
    })
    const app = AppState.addEventListener('change', (value) => {
      const active = value === 'active'
      scheduler?.setForeground(active)
      chatFast?.setForeground(active)
    })
    void reset(effectRuns === 0 ? 'mount' : 'revision')
    effectRuns += 1
    return () => {
      ++generation
      scheduler?.dispose()
      scheduler = undefined
      chatFast?.dispose()
      chatFast = undefined
      // 保留排队中的保存：下次挂载会绑定新控制器并回放，这里不释放。
      setMobileChatFastController(undefined, undefined, { reason: 'unmount' })
      setMobileChatFastDiagnosticSink()
      setLiveS3Check()
      off()
      diary()
      domain()
      app.remove()
    }
  }, [service, revision, syncing])
}
