import { emitMobileCloudAutoSyncTrigger } from './mobile-baishou-cloud-session.events'
import type { ChatFastCarryState, MobileChatFastController } from './mobile-chat-fast'
import { recordChatFastDiagnostic } from './mobile-chat-fast-diagnostics'

/**
 * 聊天快速通道的运行时接线：把「会话落盘」「聊天页焦点」等真实信号转给控制器。
 *
 * 只有本机真实变更才会走这里：用户发言提交、助手最终回复落盘。
 * 同步导入、流式分片与普通配置变更都不经过这些入口，因此不会回传。
 *
 * 控制器会因配置变更或工作区刷新被重建：重建窗口内到达的焦点与保存不能丢，
 * 新控制器就绪时按同一目标与工作区校验后回放；换了目标就丢弃，绝不跨目标复用。
 */

export interface MobileChatFastCarry {
  scope: string
  state: ChatFastCarryState
}

export interface MobileChatFastBindOptions {
  /** 新控制器所属的「目标 + 工作区」 */
  scope?: string
  /** 重建原因，仅用于诊断 */
  reason?: string
  /** 重建前抓取的未完成工作；范围不同则不恢复 */
  carry?: MobileChatFastCarry | null
}

const MAX_QUEUED_SAVES = 50

let controller: MobileChatFastController | undefined
let ordinaryEdit: (() => void) | undefined
/** 当前绑定的范围；未绑定时为空串 */
let boundScope = ''
/** 最近一次绑定的范围：用来判断重建期间是否换了目标 */
let lastBoundScope = ''
let focus: { sessionId: string | null; scope: string } | null = null
/** 重建窗口内到达的会话保存，等新控制器就绪后回放 */
const queuedSaves = new Map<string, number>()

/** 重建前抓取未完成工作（必须在 dispose 之前调用）。 */
export function captureMobileChatFastCarry(): MobileChatFastCarry | null {
  if (!controller) return null
  return { scope: boundScope, state: controller.captureCarry() }
}

export function setMobileChatFastController(
  next: MobileChatFastController | undefined,
  onOrdinaryEdit?: () => void,
  options?: MobileChatFastBindOptions
): void {
  controller = next
  if (onOrdinaryEdit) ordinaryEdit = onOrdinaryEdit
  const scope = options?.scope ?? ''
  const reason = options?.reason ?? 'bind'
  boundScope = next ? scope : ''
  if (!next) {
    recordChatFastDiagnostic('controller-unbound', { reason, queuedSaves: queuedSaves.size })
    return
  }

  const carry = options?.carry
  if (carry && (carry.scope === '' || carry.scope === scope)) next.applyCarry(carry.state)

  // 焦点回放：只有仍属同一目标与工作区的前台焦点才有效；真正换目标时丢弃。
  if (focus) {
    const sameTarget = focus.scope === scope || (focus.scope === '' && scope === lastBoundScope)
    if (sameTarget || lastBoundScope === '') {
      focus.scope = scope
      next.setChatFocus(focus.sessionId)
      recordChatFastDiagnostic('focus-replayed', { sessionId: focus.sessionId, reason })
    } else {
      focus = null
      recordChatFastDiagnostic('focus-dropped', { reason: 'scope-changed' })
    }
  }
  lastBoundScope = scope

  if (queuedSaves.size > 0) {
    const count = queuedSaves.size
    for (const sessionId of queuedSaves.keys()) {
      if (next.isChatFastEnabled()) next.markChatSave(sessionId)
      else ordinaryEdit?.()
    }
    queuedSaves.clear()
    recordChatFastDiagnostic('queued-saves-replayed', { count, reason })
  }
}

export function getMobileChatFastController(): MobileChatFastController | undefined {
  return controller
}

/** 会话 JSON 已完整落盘：快同步开启时走快速通道，否则回归普通调度。 */
export function notifyMobileChatSessionSaved(sessionId: string): void {
  if (!sessionId) return
  emitMobileCloudAutoSyncTrigger('local-chat-saved')
  if (controller) {
    if (controller.isChatFastEnabled()) {
      controller.markChatSave(sessionId)
      return
    }
    ordinaryEdit?.()
    return
  }
  // 重建窗口内：先排队，等新控制器就绪后回放，绝不能把这次保存丢掉。
  if (queuedSaves.size >= MAX_QUEUED_SAVES) {
    queuedSaves.clear()
    ordinaryEdit?.()
  }
  queuedSaves.set(sessionId, Date.now())
  recordChatFastDiagnostic('save-queued', { sessionId, queued: queuedSaves.size })
}

/** 确实不会再有控制器接管（例如目标不可用）时，把排队中的保存交回普通调度。 */
export function releaseMobileChatFastQueuedSaves(): void {
  if (queuedSaves.size === 0) return
  queuedSaves.clear()
  ordinaryEdit?.()
}

/**
 * 用户发言已提交：先把这一条落盘再登记快速上传。
 *
 * 流式期间防抖落盘会被延后，若不主动落盘，发言要等整轮回复结束才上传。
 * 只在本次发送前该会话没有并发流时执行，避免把上一轮尚未收尾的半截回复一起传上去。
 */
export async function notifyMobileChatUserMessageCommitted(params: {
  sessionManager?: { flushSessionToDisk: (sessionId: string) => Promise<unknown> } | null
  sessionId: string
  allow: boolean
}): Promise<void> {
  const { sessionManager, sessionId, allow } = params
  if (!allow || !sessionId) return
  // 重建窗口内同样要落盘：排队中的保存稍后要上传的就是这份文件。
  if (!controller || controller.isChatFastEnabled()) {
    try {
      await sessionManager?.flushSessionToDisk(sessionId)
    } catch {
      // 落盘失败时交给普通调度补齐，不在这里反复重试。
      ordinaryEdit?.()
      return
    }
  }
  notifyMobileChatSessionSaved(sessionId)
}

/** 聊天页真正获得焦点（底部标签保活不算）与当前会话。 */
export function publishMobileChatFocus(sessionId: string | null): void {
  const changed = !focus || focus.sessionId !== sessionId
  focus = { sessionId, scope: boundScope }
  if (changed) recordChatFastDiagnostic('focus', { sessionId })
  controller?.setChatFocus(sessionId)
}

/** 仅供测试：清空运行时状态。 */
export function resetMobileChatFastRuntimeForTests(): void {
  controller = undefined
  ordinaryEdit = undefined
  boundScope = ''
  lastBoundScope = ''
  focus = null
  queuedSaves.clear()
}
