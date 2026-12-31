import { describe, it, expect } from 'vitest'
import { guardedS3Transport, type S3FetchLike } from '../self-hosted-s3-transport'
import type { S3SyncConfig } from '../../types/version-control.types'

function fixture(path: string, ignoresGuard = false) {
  const config: S3SyncConfig = {
    target: 's3',
    enabled: true,
    bucket: 'fixture',
    path,
    endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'cn-hangzhou',
    accessKey: 'test',
    secretKey: 'test'
  }
  const map = new Map<string, { tag: string; body: ArrayBuffer }>()
  let version = 0
  const transport: S3FetchLike = async (url, init) => {
    const headers = new Headers(init?.headers)
    const old = map.get(url)
    if (init?.method === 'GET') {
      if (!old) return new Response(null, { status: 404 })
      if (headers.get('accept-encoding') !== 'identity') return new Response(old.body)
      return new Response(old.body, { headers: { etag: old.tag } })
    }
    if (init?.method === 'DELETE') {
      map.delete(url)
      return new Response(null, { status: 204 })
    }
    if (headers.has('if-match') || headers.has('if-none-match'))
      return new Response(null, { status: 400 })
    if (!ignoresGuard && old && headers.get('x-oss-forbid-overwrite') === 'true')
      return new Response(null, { status: 409 })
    map.set(url, { body: init!.body!, tag: '"' + ++version + '"' })
    return new Response(null)
  }
  return { map, client: () => guardedS3Transport(config, async () => {}, transport) }
}

describe('OSS', () => {
  it('读取保留 ETag，旧版本与并发覆盖被拒绝，锁和探针释放', async () => {
    const { map, client } = fixture('race')
    const a = client(),
      b = client(),
      key = 'session.json'
    await a.put(key, new Uint8Array([1]))
    const { tag } = await b.get(key)
    await expect(b.put(key, new Uint8Array([0]))).rejects.toMatchObject({
      report: { retryable: true }
    })
    const results = await Promise.allSettled([
      a.put(key, new Uint8Array([2]), tag),
      b.put(key, new Uint8Array([3]), tag)
    ])
    expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
    await expect(a.put(key, new Uint8Array([4]), tag)).rejects.toMatchObject({
      report: { retryable: true }
    })
    expect([2, 3]).toContain((await b.get(key)).bytes[0])
    expect(map.size).toBe(1)
  })
  it('拒绝忽略禁止覆盖头的桶，业务对象保持不变', async () => {
    const { map, client } = fixture('unsupported', true)
    await expect(client().put('never.json', new Uint8Array([1]))).rejects.toMatchObject({
      report: { outcome: 'review' }
    })
    expect(map.size).toBe(0)
  })
})
