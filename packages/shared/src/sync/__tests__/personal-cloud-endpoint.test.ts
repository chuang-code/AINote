import { describe, expect, it } from 'vitest'
import { validateCloudEndpoint } from '../baishou-cloud-api.helpers'

describe('personal cloud origin', () => {
  it('preserves the official default and allows HTTPS or local development', () => {
    expect(validateCloudEndpoint()).toBe('https://sync.foxletters.com')
    expect(validateCloudEndpoint(' https://Sync.example.org:443/ ')).toBe(
      'https://sync.example.org'
    )
    expect(validateCloudEndpoint('http://127.0.0.1:3100')).toBe('http://127.0.0.1:3100')
  })
  it.each(['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.20'])(
    'allows private IPv4 %s',
    (ip) => {
      const url = 'http://' + ip + ':3100'
      expect(validateCloudEndpoint(url + '/')).toBe(url)
    }
  )
  it.each([
    'http://172.15.255.255',
    'http://172.32.0.1',
    'http://169.254.169.254',
    'http://192.168.1.1.example.org',
    'http://192.168.1.1@public.example',
    'http://10.0.0.999',
    'http://010.0.0.1',
    'http://10.1',
    'http://8.8.8.8',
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
