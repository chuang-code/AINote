import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject
} from 'react'
import type { NativeScrollEvent, ScrollView } from 'react-native'
import { logAgentScrollEvent, type AgentScrollSnapshot } from '../utils/agent-scroll-diagnostics'
import { recordChatFastDiagnostic } from '../services/mobile-chat-fast-diagnostics'
import { resolveNewMessageFollowAction } from './agent-chat-scroll.decisions'
import type { ScrollFollowMode, UseAgentChatScrollParams } from './agent-chat-scroll.helpers'

export const INITIAL_BOTTOM_PIN_MS = 1200

export interface UseAgentChatScrollSessionEffectsParams {
  sessionId: string | null
  messages: UseAgentChatScrollParams['messages']
  activeTool: UseAgentChatScrollParams['activeTool']
  viewportHeight: number
  prevSessionIdRef: MutableRefObject<string | null>
  staleSessionMessagesRef: MutableRefObject<UseAgentChatScrollParams['messages'] | null>
  pendingInstantBottomRef: MutableRefObject<boolean>
  initialBottomPinUntilRef: MutableRefObject<number>
  prevMessagesLengthRef: MutableRefObject<number>
  prevNewestIdRef: MutableRefObject<string | null>
  lastScrollMetricsRef: MutableRefObject<NativeScrollEvent | null>
  lastScrollOffsetRef: MutableRefObject<number>
  lastContentHeightRef: MutableRefObject<number>
  lastIntrinsicContentHeightRef: MutableRefObject<number>
  peakContentHeightRef: MutableRefObject<number>
  dragStartOffsetRef: MutableRefObject<number | null>
  wasLockedAwayBeforeDragRef: MutableRefObject<boolean>
  userLockedAwayRef: MutableRefObject<boolean>
  followModeRef: MutableRefObject<ScrollFollowMode>
  isUserDraggingRef: MutableRefObject<boolean>
  scrollViewRefHolder: MutableRefObject<RefObject<ScrollView | null> | null>
  isInInitialBottomPin: () => boolean
  cancelPendingProgrammaticScroll: () => void
  releaseContentHandoff: () => void
  enterFollowing: () => void
  setShowScrollButton: (show: boolean) => void
  snapshotScroll: () => AgentScrollSnapshot
  jumpToBottomInstant: (scrollViewRef: RefObject<ScrollView | null>, reason?: string) => void
  followScrollToBottom: (scrollViewRef: RefObject<ScrollView | null>, reason?: string) => void
  /** 新消息抵达且用户停在最新处：登记「渲染与内容尺寸更新后跟随」，不能只更新数据 */
  requestFollowAfterRender: (reason: string) => void
  /** 用户在上翻历史时来了新消息：保持位置，只给可点的提示 */
  markNewMessagesBelow: () => void
  /** 切会话等场景清掉待跟随与提示 */
  clearNewMessagesBelow: () => void
}

/**
 * 会话切换首屏贴底、消息抵达落底、切回聚焦贴底与新用户消息/工具触发跟随副作用。
 */
export function useAgentChatScrollSessionEffects({
  sessionId,
  messages,
  activeTool,
  viewportHeight,
  prevSessionIdRef,
  staleSessionMessagesRef,
  pendingInstantBottomRef,
  initialBottomPinUntilRef,
  prevMessagesLengthRef,
  prevNewestIdRef,
  lastScrollMetricsRef,
  lastScrollOffsetRef,
  lastContentHeightRef,
  lastIntrinsicContentHeightRef,
  peakContentHeightRef,
  dragStartOffsetRef,
  wasLockedAwayBeforeDragRef,
  userLockedAwayRef,
  followModeRef,
  isUserDraggingRef,
  scrollViewRefHolder,
  isInInitialBottomPin,
  cancelPendingProgrammaticScroll,
  releaseContentHandoff,
  enterFollowing,
  setShowScrollButton,
  snapshotScroll,
  jumpToBottomInstant,
  followScrollToBottom,
  requestFollowAfterRender,
  markNewMessagesBelow,
  clearNewMessagesBelow
}: UseAgentChatScrollSessionEffectsParams) {
  /** 记录上一次渲染提交时的 messages 数组引用，用于区分「旧会话残留引用」与「同帧原子切入的新会话消息」 */
  const lastCommittedMessagesRef = useRef<UseAgentChatScrollParams['messages'] | null>(null)
  const [scrollSettledSessionId, setScrollSettledSessionId] = useState<string | null>(null)

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      const isStalePreviousMessages =
        prevSessionIdRef.current !== null &&
        messages.length > 0 &&
        messages === lastCommittedMessagesRef.current
      prevSessionIdRef.current = sessionId
      setScrollSettledSessionId((prev) => (prev === null ? prev : null))
      staleSessionMessagesRef.current = isStalePreviousMessages ? messages : null
      pendingInstantBottomRef.current = true
      initialBottomPinUntilRef.current = Date.now() + INITIAL_BOTTOM_PIN_MS
      prevNewestIdRef.current = null
      lastScrollMetricsRef.current = null
      lastScrollOffsetRef.current = 0
      lastContentHeightRef.current = 0
      lastIntrinsicContentHeightRef.current = 0
      peakContentHeightRef.current = 0
      dragStartOffsetRef.current = null
      wasLockedAwayBeforeDragRef.current = false
      userLockedAwayRef.current = false
      cancelPendingProgrammaticScroll()
      releaseContentHandoff()
      enterFollowing()
      setShowScrollButton(false)
      clearNewMessagesBelow()
      logAgentScrollEvent('session_change', {
        sessionId,
        hadPreviousSession: isStalePreviousMessages
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在 sessionId 变化时抓取旧 messages 引用快照
  }, [
    sessionId,
    cancelPendingProgrammaticScroll,
    clearNewMessagesBelow,
    enterFollowing,
    releaseContentHandoff
  ])

  useEffect(() => {
    lastCommittedMessagesRef.current = messages
    if (messages.length === 0) {
      staleSessionMessagesRef.current = null
      prevMessagesLengthRef.current = 0
      return
    }

    // 切会话后的首帧 store 里仍可能挂着上一个会话的旧消息，绝不提前消费待贴底标记
    if (pendingInstantBottomRef.current && messages === staleSessionMessagesRef.current) {
      return
    }

    const ref = scrollViewRefHolder.current
    const reloadedFromEmpty =
      prevMessagesLengthRef.current === 0 &&
      messages.length > 0 &&
      followModeRef.current === 'following' &&
      !userLockedAwayRef.current

    if (pendingInstantBottomRef.current || reloadedFromEmpty) {
      const reason = reloadedFromEmpty ? 'reload_from_empty' : 'pending_instant_bottom'
      staleSessionMessagesRef.current = null
      pendingInstantBottomRef.current = false
      initialBottomPinUntilRef.current = Date.now() + INITIAL_BOTTOM_PIN_MS
      enterFollowing()
      logAgentScrollEvent('pending_instant_bottom', {
        messagesCount: messages.length,
        reloadedFromEmpty
      })
      const targetSessionId = sessionId
      if (ref) {
        jumpToBottomInstant(ref, reason)
        requestAnimationFrame(() => {
          if (prevSessionIdRef.current !== targetSessionId) return
          if (
            !userLockedAwayRef.current &&
            followModeRef.current === 'following' &&
            !isUserDraggingRef.current
          ) {
            jumpToBottomInstant(ref, `${reason}_rAF`)
          }
          setScrollSettledSessionId(targetSessionId)
          requestAnimationFrame(() => {
            if (
              prevSessionIdRef.current !== targetSessionId ||
              userLockedAwayRef.current ||
              followModeRef.current !== 'following' ||
              isUserDraggingRef.current
            ) {
              return
            }
            jumpToBottomInstant(ref, `${reason}_rAF2`)
          })
        })
      } else if (targetSessionId) {
        setScrollSettledSessionId(targetSessionId)
      }
    }

    prevMessagesLengthRef.current = messages.length
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs 经参数传入，依赖保持与单文件一致
  }, [sessionId, messages, jumpToBottomInstant, enterFollowing])

  useEffect(() => {
    if (viewportHeight <= 0 || messages.length === 0) return
    if (!isInInitialBottomPin()) return
    if (userLockedAwayRef.current || followModeRef.current !== 'following') return
    if (isUserDraggingRef.current) return
    const ref = scrollViewRefHolder.current
    if (!ref) return
    requestAnimationFrame(() => {
      if (
        userLockedAwayRef.current ||
        followModeRef.current !== 'following' ||
        isUserDraggingRef.current
      ) {
        return
      }
      jumpToBottomInstant(ref, 'initial_viewport_layout')
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs 经参数传入，依赖保持与单文件一致
  }, [viewportHeight, messages.length, isInInitialBottomPin, jumpToBottomInstant])

  const newestMessageId = messages[messages.length - 1]?.id ?? null
  const newestMessageRole = messages[messages.length - 1]?.role ?? null

  useEffect(() => {
    if (pendingInstantBottomRef.current) return
    const isNewMessageAdded = Boolean(
      newestMessageId && newestMessageId !== prevNewestIdRef.current
    )
    const isNewUserMessage = isNewMessageAdded && newestMessageRole === 'user'
    const action = resolveNewMessageFollowAction({
      isNewMessageAdded,
      followMode: followModeRef.current,
      userLockedAway: userLockedAwayRef.current,
      isUserDragging: isUserDraggingRef.current
    })
    prevNewestIdRef.current = newestMessageId
    if (isNewMessageAdded) recordChatFastDiagnostic('ui-new-message', { sessionId, action })

    if (action === 'hint') {
      markNewMessagesBelow()
      return
    }
    if (action === 'follow') {
      // 停在最新消息处：数据更新后必须真的跟到新消息（列表渲染与内容尺寸更新后再贴底）。
      requestFollowAfterRender(isNewUserMessage ? 'new_user_message' : 'new_message')
      const ref = scrollViewRefHolder.current
      if (isNewUserMessage && ref) followScrollToBottom(ref, 'new_user_message')
      return
    }
    if (
      activeTool &&
      !userLockedAwayRef.current &&
      followModeRef.current === 'following' &&
      !isUserDraggingRef.current
    ) {
      const ref = scrollViewRefHolder.current
      if (ref) {
        followScrollToBottom(ref, `active_tool:${activeTool?.name ?? 'unknown'}`)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs 经参数传入，依赖保持与单文件一致
  }, [
    newestMessageId,
    newestMessageRole,
    activeTool,
    followScrollToBottom,
    markNewMessagesBelow,
    requestFollowAfterRender
  ])

  const scrollToBottomOnFocus = useCallback(() => {
    // 用户已主动离开底部：切回页面也不该解锁/清托底/强制贴底
    if (userLockedAwayRef.current || followModeRef.current === 'idle') {
      logAgentScrollEvent('focus_bottom_skipped', {
        reason: 'locked_or_idle',
        ...snapshotScroll()
      })
      return
    }

    pendingInstantBottomRef.current = true
    enterFollowing()

    const ref = scrollViewRefHolder.current
    if (!ref || messages.length === 0) {
      pendingInstantBottomRef.current = false
      return
    }

    requestAnimationFrame(() => {
      if (userLockedAwayRef.current || followModeRef.current === 'idle') {
        pendingInstantBottomRef.current = false
        logAgentScrollEvent('focus_bottom_skipped', {
          reason: 'locked_before_rAF',
          ...snapshotScroll()
        })
        return
      }
      jumpToBottomInstant(ref, 'focus_bottom')
      pendingInstantBottomRef.current = false
      requestAnimationFrame(() => {
        if (userLockedAwayRef.current || followModeRef.current === 'idle') return
        jumpToBottomInstant(ref, 'focus_bottom_rAF2')
      })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs 经参数传入，依赖保持与单文件一致
  }, [messages.length, jumpToBottomInstant, enterFollowing, snapshotScroll])

  return { scrollToBottomOnFocus, scrollSettledSessionId }
}
