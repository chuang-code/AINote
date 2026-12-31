import { describe, expect, it } from 'vitest'
import { validateCloudEndpoint } from '../baishou-cloud-api.helpers'

describe('personal cloud origin', () => {
  it('preserves the official default and allows HTTPS or local development', () => {
    expect(validateCloudEndpoint()).toBe('https://sync.foxletters.com')
    expect(validateCloudEndpoint(' https://Sync.example.org:443/ ')).toBe('https://sync.example.org')
    expect(validateCloudEndpoint('http://127.0.0.1:3100')).toBe('http://127.0.0.1:3100')
  })
  it.each([
    'http://127.0.0.1.example.org',
    'http://192.0.2.5',
    'https://user:secret@example.org',
    'https://host/path',
    'https://host?query',
    'file:///etc',
    'https://host:99999'
  ])('rejects %s', (url) => {
    expect(() => validateCloudEndpoint(url)).toThrow()
  })
})
