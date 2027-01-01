import { beforeEach, describe, expect, it, vi } from 'vitest'

async function loadGate(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../constants/personal-build-flag', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  return import('../official-cloud-mobile-endpoint-gate')
}

const t = ((key: string, fallback: string) => fallback) as never

describe('mobile cloud endpoint gate', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('keeps the saved address and never blocks official builds', async () => {
    const gate = await loadGate(false)

    expect(
      gate.requiresExplicitMobileCloudEndpoint({
        apiBaseUrl: 'https://x',
        apiBaseUrlExplicit: false
      })
    ).toBe(false)
    expect(gate.resolveMobileCloudLoginInitialEndpoint(null)).toBe('https://sync.foxletters.com')
    expect(gate.resolveMobileCloudEndpointDraft('')).toBe('https://sync.foxletters.com')
    expect(gate.guardMobileCloudEndpoint(false, 'https://sync.foxletters.com', t, () => {})).toBe(
      true
    )
  })

  it('blocks address-less personal sessions from falling back to upstream', async () => {
    const gate = await loadGate(true)
    const messages: string[] = []

    expect(
      gate.resolveMobileCloudLoginInitialEndpoint({
        apiBaseUrl: 'https://sync.foxletters.com',
        apiBaseUrlExplicit: false
      })
    ).toBe('')
    expect(gate.resolveMobileCloudEndpointDraft('')).toBe('')
    expect(gate.guardMobileCloudEndpoint(false, '', t, (m) => messages.push(m))).toBe(false)
    expect(gate.requiresExplicitMobileCloudEndpoint(null)).toBe(true)
    expect(gate.resolveMobileCloudLoginInitialEndpoint(null)).toBe('')
    expect(messages).toEqual(['请先在高级连接设置中填写并保存自建服务器地址'])
  })

  it('preserves confirmed personal addresses and blocks unsaved drafts', async () => {
    const gate = await loadGate(true)
    const messages: string[] = []

    expect(
      gate.resolveMobileCloudLoginInitialEndpoint({
        apiBaseUrl: 'https://self.example.org',
        apiBaseUrlExplicit: true
      })
    ).toBe('https://self.example.org')
    expect(gate.guardMobileCloudEndpoint(false, 'https://self.example.org', t, () => {})).toBe(true)
    expect(
      gate.guardMobileCloudEndpoint(true, 'https://self.example.org', t, (m) => messages.push(m))
    ).toBe(false)
    expect(messages).toEqual(['服务器地址尚未保存，请先保存节点'])
  })
})
