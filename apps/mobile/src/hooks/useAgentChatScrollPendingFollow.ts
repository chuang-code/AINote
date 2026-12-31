import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject
} from 'react'
import type { ScrollView } from 'react-native'
import { recordChatFastDiagnostic } from '../services/mobile-chat-fast-diagnostics'
import type { ScrollFollowMode } from './agent-chat-scroll.helpers'

/** 待跟随窗口：新消息进数据后，列表渲染与内容尺寸更新必须在这个窗口内完成才贴底。 */
const PENDING_FOLLOW_WINDOW_MS = 2000

type ScrollRef = RefObject<ScrollView | null>
type FollowBottom = (scrollViewRef: ScrollRef, reason?: string) => void

export interface UseAgentChatScrollPendingFollowParams {
  streamingActiveRef: MutableRefObject<boolean>
  userLockedAwayRef: MutableRefObject<boolean>
  followModeRef: MutableRefObject<ScrollFollowMode>
  isUserDraggingRef: MutableRefObject<boolean>
  isMomentumScrollingRef: MutableRefObject<boolean>
  scrollViewRefHolder: MutableRefObject<ScrollRef | null>
  jumpToBottomInstantRef: MutableRefObject<FollowBottom>
  scheduleFollowBottomRef: MutableRefObject<FollowBottom>
}

export interface UseAgentChatScrollPendingFollow {
  hasNewMessagesBelow: boolean
  markNewMessagesBelow: () => void
  clearNewMessagesBelow: () => void
  requestFollowAfterRender: (reason: string) => void
  consumePendingFollow: (scrollViewRef: ScrollRef) => void
}

/**
 * 新消息抵达后的跟随登记与「有新消息」提示：
 * 用户停在最新处时，列表渲染与内容尺寸更新后必须真的跟到新消息；
 * 用户上翻历史或正在拖动时保持位置，只给可点的提示。
 */
export function useAgentChatScrollPendingFollow({
  streamingActiveRef,
  userLockedAwayRef,
  followModeRef,
  isUserDraggingRef,
  isMomentumScrollingRef,
  scrollViewRefHolder,
  jumpToBottomInstantRef,
  scheduleFollowBottomRef
}: UseAgentChatScrollPendingFollowParams): UseAgentChatScrollPendingFollow {
  const [hasNewMessagesBelow, setHasNewMessagesBelow] = useState(false)
  const hasNewMessagesBelowRef = useRef(false)
  const pendingFollowRef = useRef<{ until: number; reason: string } | null>(null)

  const setNewMessagesBelow = useCallback((value: boolean) => {
    if (hasNewMessagesBelowRef.current === value) return
    hasNewMessagesBelowRef.current = value
    setHasNewMessagesBelow(value)
  }, [])

  const markNewMessagesBelow = useCallback(() => setNewMessagesBelow(true), [setNewMessagesBelow])

  const clearNewMessagesBelow = useCallback(() => {
    pendingFollowRef.current = null
    setNewMessagesBelow(false)
  }, [setNewMessagesBelow])

  const requestFollowAfterRender = useCallback(
    (reason: string) => {
      if (streamingActiveRef.current) return
      if (userLockedAwayRef.current || followModeRef.current !== 'following') return
      if (isUserDraggingRef.current || isMomentumScrollingRef.current) return
      pendingFollowRef.current = { until: Date.now() + PENDING_FOLLOW_WINDOW_MS, reason }
      const ref = scrollViewRefHolder.current
      if (ref) scheduleFollowBottomRef.current(ref, reason)
    },
    [
      followModeRef,
      isMomentumScrollingRef,
      isUserDraggingRef,
      scheduleFollowBottomRef,
      scrollViewRefHolder,
      streamingActiveRef,
      userLockedAwayRef
    ]
  )

  const consumePendingFollow = useCallback(
    (scrollViewRef: ScrollRef) => {
      const pending = pendingFollowRef.current
      if (!pending) return
      pendingFollowRef.current = null
      if (Date.now() > pending.until) return
      if (streamingActiveRef.current) return
      if (userLockedAwayRef.current || followModeRef.current !== 'following') return
      if (isUserDraggingRef.current || isMomentumScrollingRef.current) return
      recordChatFastDiagnostic('ui-follow', { reason: pending.reason })
      jumpToBottomInstantRef.current(scrollViewRef, `${pending.reason}_content_resize`)
    },
    [
      followModeRef,
      isMomentumScrollingRef,
      isUserDraggingRef,
      jumpToBottomInstantRef,
      streamingActiveRef,
      userLockedAwayRef
    ]
  )

  return useMemo(
    () => ({
      hasNewMessagesBelow,
      markNewMessagesBelow,
      clearNewMessagesBelow,
      requestFollowAfterRender,
      consumePendingFollow
    }),
    [
      clearNewMessagesBelow,
      consumePendingFollow,
      hasNewMessagesBelow,
      markNewMessagesBelow,
      requestFollowAfterRender
    ]
  )
}

export interface UsePendingFollowContentSizeHandlersParams {
  handleContentSizeChange: (scrollViewRef: ScrollRef, contentHeight: number) => void
  handleIntrinsicContentHeightChange: (intrinsicHeight: number) => void
  consumePendingFollow: (scrollViewRef: ScrollRef) => void
  scrollViewRefHolder: MutableRefObject<ScrollRef | null>
}

/** 内容尺寸更新后消费待跟随：数据变了但只更新列表不算跟随到位。 */
export function usePendingFollowContentSizeHandlers({
  handleContentSizeChange,
  handleIntrinsicContentHeightChange,
  consumePendingFollow,
  scrollViewRefHolder
}: UsePendingFollowContentSizeHandlersParams) {
  const handleContentSizeChangeWithFollow = useCallback(
    (scrollViewRef: ScrollRef, contentHeight: number) => {
      handleContentSizeChange(scrollViewRef, contentHeight)
      consumePendingFollow(scrollViewRef)
    },
    [consumePendingFollow, handleContentSizeChange]
  )

  const handleIntrinsicContentHeightChangeWithFollow = useCallback(
    (intrinsicHeight: number) => {
      handleIntrinsicContentHeightChange(intrinsicHeight)
      const ref = scrollViewRefHolder.current
      if (ref) consumePendingFollow(ref)
    },
    [consumePendingFollow, handleIntrinsicContentHeightChange, scrollViewRefHolder]
  )

  return { handleContentSizeChangeWithFollow, handleIntrinsicContentHeightChangeWithFollow }
}
