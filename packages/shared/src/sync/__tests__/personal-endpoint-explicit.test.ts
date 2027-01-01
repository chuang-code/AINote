import { describe, expect, it } from 'vitest'
import {
  isPersonalEndpointConfirmationRequired,
  resolvePersistedApiBaseUrlExplicit
} from '../baishou-cloud-endpoint-explicit'

describe('personal endpoint confirmation marker', () => {
  it('treats missing or malformed persisted markers as already confirmed', () => {
    expect(resolvePersistedApiBaseUrlExplicit(undefined)).toBe(true)
    expect(resolvePersistedApiBaseUrlExplicit(null)).toBe(true)
    expect(resolvePersistedApiBaseUrlExplicit('false')).toBe(true)
    expect(resolvePersistedApiBaseUrlExplicit(true)).toBe(true)
  })

  it('only an explicit false marks the endpoint as unconfirmed', () => {
    expect(resolvePersistedApiBaseUrlExplicit(false)).toBe(false)
  })

  it('requires confirmation only for personal builds with an unconfirmed endpoint', () => {
    expect(
      isPersonalEndpointConfirmationRequired({ personalBuild: true, apiBaseUrlExplicit: false })
    ).toBe(true)
    expect(
      isPersonalEndpointConfirmationRequired({ personalBuild: true, apiBaseUrlExplicit: true })
    ).toBe(false)
    expect(
      isPersonalEndpointConfirmationRequired({ personalBuild: true, apiBaseUrlExplicit: undefined })
    ).toBe(false)
    expect(
      isPersonalEndpointConfirmationRequired({ personalBuild: false, apiBaseUrlExplicit: false })
    ).toBe(false)
  })
})
