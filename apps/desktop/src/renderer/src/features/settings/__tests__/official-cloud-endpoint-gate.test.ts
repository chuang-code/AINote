import { beforeEach, describe, expect, it, vi } from 'vitest'

async function loadGate(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../lib/personal-build', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  return import('../official-cloud/official-cloud-endpoint-gate')
}

const t = ((key: string, fallback: string) => fallback) as never

describe('desktop cloud endpoint gate', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('keeps the saved address and never blocks official builds', async () => {
    const gate = await loadGate(false)

    expect(
      gate.requiresExplicitCloudEndpoint({ apiBaseUrl: 'https://x', apiBaseUrlExplicit: false })
    ).toBe(false)
    expect(gate.resolveCloudLoginInitialEndpoint(null)).toBe('https://sync.foxletters.com')
    expect(gate.resolveCloudEndpointDraft('')).toBe('https://sync.foxletters.com')
    expect(gate.guardCloudEndpoint(false, 'https://sync.foxletters.com', t, () => {})).toBe(true)
  })

  it('blocks address-less personal sessions from falling back to upstream', async () => {
    const gate = await loadGate(true)
    const messages: string[] = []

    expect(
      gate.requiresExplicitCloudEndpoint({
        apiBaseUrl: 'https://sync.foxletters.com',
        apiBaseUrlExplicit: false
      })
    ).toBe(true)
    expect(
      gate.resolveCloudLoginInitialEndpoint({
        apiBaseUrl: 'https://sync.foxletters.com',
        apiBaseUrlExplicit: false
      })
    ).toBe('')
    expect(gate.resolveCloudEndpointDraft('')).toBe('')
    expect(gate.guardCloudEndpoint(false, '', t, (m) => messages.push(m))).toBe(false)
    expect(gate.requiresExplicitCloudEndpoint(null)).toBe(true)
    expect(gate.resolveCloudLoginInitialEndpoint(null)).toBe('')
    expect(messages).toEqual(['请先在高级连接设置中填写并保存自建服务器地址'])
  })

  it('preserves already confirmed personal addresses and saved login state', async () => {
    const gate = await loadGate(true)

    expect(
      gate.requiresExplicitCloudEndpoint({
        apiBaseUrl: 'https://self.example.org',
        apiBaseUrlExplicit: true
      })
    ).toBe(false)
    expect(
      gate.resolveCloudLoginInitialEndpoint({
        apiBaseUrl: 'https://self.example.org',
        apiBaseUrlExplicit: true
      })
    ).toBe('https://self.example.org')
    expect(gate.resolveCloudEndpointDraft('https://self.example.org')).toBe(
      'https://self.example.org'
    )
    expect(gate.guardCloudEndpoint(false, 'https://self.example.org', t, () => {})).toBe(true)
  })

  it('blocks unsaved endpoint drafts in every build', async () => {
    const gate = await loadGate(true)
    const messages: string[] = []

    expect(
      gate.guardCloudEndpoint(true, 'https://self.example.org', t, (m) => messages.push(m))
    ).toBe(false)
    expect(messages).toEqual(['服务器地址尚未保存，请先保存节点'])
  })
})
