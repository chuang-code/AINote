import { it, expect } from 'vitest'
import { subscribeMobileCloudAutoSyncTrigger } from '../mobile-baishou-cloud-session.events'
import {
  notifyMobileChatSessionSaved,
  notifyMobileChatUserMessageCommitted,
  resetMobileChatFastRuntimeForTests
} from '../mobile-chat-fast-runtime'

it('notifies official cloud after user flush and final save, without an S3 controller', async () => {
  resetMobileChatFastRuntimeForTests()
  const events: string[] = []
  const off = subscribeMobileCloudAutoSyncTrigger((reason) => events.push(reason))
  try {
    const sessionManager = {
      flushSessionToDisk: async () => {
        events.push('flush')
      }
    }
    await notifyMobileChatUserMessageCommitted({ sessionId: 's', sessionManager, allow: false })
    await notifyMobileChatUserMessageCommitted({ sessionId: 's', sessionManager, allow: true })
    notifyMobileChatSessionSaved('s')
    expect(events).toEqual(['flush', 'local-chat-saved', 'local-chat-saved'])
  } finally {
    off()
    resetMobileChatFastRuntimeForTests()
  }
})
