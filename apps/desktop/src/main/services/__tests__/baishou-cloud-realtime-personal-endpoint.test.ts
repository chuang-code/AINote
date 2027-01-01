import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getVersion: () => '1.0.0' },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] }
}))

vi.mock('../../ipc/vault.ipc', () => ({
  pathService: { getRootDirectory: async () => os.tmpdir() }
}))

import { baishouCloudSessionStore } from '../baishou-cloud-session.store'
import { DesktopBaiShouCloudRealtimeService } from '../baishou-cloud-realtime.service'

const USER = {
  id: 'user-desktop-1',
  email: 'user@example.com',
  nickname: 'Alice',
  avatarUrl: null,
  hasE2eeMasterKey: true,
  createdAt: '2026-11-01T00:00:00.000Z'
}

function createStreamFetch() {
  const encoder = new TextEncoder()
  return vi.fn(async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'event: sync-connected\ndata: {"headRevision":10,"subscriptionStatus":"active"}\n\n'
          )
        )
      }
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as unknown as typeof fetch
}

describe('desktop realtime personal endpoint guard', () => {
  let tmpDir = ''
  const originalPersonal = process.env.AINOTE_PERSONAL

  beforeEach(() => {
    process.env.AINOTE_PERSONAL = '1'
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'baishou-realtime-personal-'))
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(
      path.join(tmpDir, 'cloud-session.json')
    )
    baishouCloudSessionStore.saveAuthSession({
      apiBaseUrl: 'https://api.example.com',
      accessToken: 'desktop-token-1',
      refreshToken: 'desktop-refresh-1',
      user: USER
    })
    baishouCloudSessionStore.setDekHex('b'.repeat(64))
    baishouCloudSessionStore.setSubscriptionStatus('active')
  })

  afterEach(() => {
    if (originalPersonal === undefined) delete process.env.AINOTE_PERSONAL
    else process.env.AINOTE_PERSONAL = originalPersonal
    baishouCloudSessionStore.setCustomStoreFilePathForTesting(null)
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('never opens the event stream before the endpoint is confirmed', async () => {
    const fetchImpl = createStreamFetch()
    const service = new DesktopBaiShouCloudRealtimeService(fetchImpl)

    service.setForegroundActive(true, { forceRetry: true })
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(baishouCloudSessionStore.isPersonalEndpointBlocked()).toBe(true)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(service.getConnectionStatus()).toBe('idle')
    service.stop()
  })

  it('connects again once the user explicitly saved the address', async () => {
    baishouCloudSessionStore.setApiBaseUrl('https://api.example.com', { explicit: true })
    const fetchImpl = createStreamFetch()
    const service = new DesktopBaiShouCloudRealtimeService(fetchImpl)

    service.setForegroundActive(true, { forceRetry: true })

    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    service.stop()
  })
})
