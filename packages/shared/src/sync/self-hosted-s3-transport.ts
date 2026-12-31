import type { S3SyncConfig, SyncManifest } from '../types/version-control.types'
import { signS3Request, s3FetchHeaders } from '../utils/aws-v4-sign'
import { normalizeIncrementalSyncPathPrefix } from '../utils/incremental-sync-config.util'
import { parseS3ListObjectsXml } from '../utils/s3-list.util'
import { buildS3ListUrl, buildS3ObjectUrl } from '../utils/s3-url'
import { SYNC_MANIFEST_FILENAME } from '../constants/incremental-sync.constants'
import type { S3Report } from './self-hosted-s3-scheduler'

export class S3AutoStop extends Error {
  constructor(public report: S3Report) {
    super(report.outcome)
  }
}
export function requireSafe(ok: unknown, detail = '状态有变化，已停止自动写入'): asserts ok {
  if (!ok) throw new S3AutoStop({ outcome: 'review', detail })
}

/** 传输层只依赖 fetch 的最小能力，便于各端注入不同的 HTTP 实现。 */
export interface S3FetchResponseLike {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  arrayBuffer(): Promise<ArrayBuffer>
  text(): Promise<string>
}
export type S3FetchLike = (
  input: string,
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: ArrayBuffer
    signal?: AbortSignal
    redirect?: 'follow' | 'error' | 'manual'
  }
) => Promise<S3FetchResponseLike>

/** 失败原因需可诊断但不得包含凭据、桶名或完整路径。 */
export function describeFailure(error: unknown): string {
  if (error instanceof Error) {
    const name = error.name && error.name !== 'Error' ? `${error.name}: ` : ''
    const message = error.message
      .replace(/https?:\/\/\S+/g, 'URL')
      .replace(/[A-Za-z]:[\\/]\S*/g, 'PATH')
      .replace(/(?:^|\s)\/\S+/g, ' PATH')
      .slice(0, 120)
    return `${name}${message}`
  }
  return '未知网络错误'
}

export async function checkSelfHostedS3Remote(config: S3SyncConfig): Promise<void> {
  requireSafe(config.enabled && config.target === 's3', '同步目标已关闭或已切换')
  await guardedS3Transport(config, async () => {}).view()
}

const manifestPath = '.baishou/' + SYNC_MANIFEST_FILENAME
const probePath = '.baishou/s3-auto-conditional-probe'
type RemoteView = { manifest: SyncManifest; tag: string; objects: Map<string, number> }
const manifestCache = new Map<string, { tag: string; manifest: SyncManifest }>()
/** 远端清单版本（ETag），用于轻量检查远端是否已有新提交 */
const versionCache = new Map<string, string>()
const verifiedOss = new Map<string, number>()

// OSS 动态压缩会移除 ETag。由 HTTP 层发送，不把可被代理重写的编码头加入签名。
function fetchHeaders(signed: Record<string, string>, method: string) {
  const headers = s3FetchHeaders(signed)
  if (method === 'GET') headers['Accept-Encoding'] = 'identity'
  return headers
}

/**
 * 轻量检查远端清单版本：只发一次条件 GET，不列举对象、不下载内容。
 * 远端未变化时返回 changed=false，供前台高频轮询使用。
 */
export async function checkSelfHostedS3RemoteVersion(
  config: S3SyncConfig,
  fetchImpl?: S3FetchLike
): Promise<{ changed: boolean }> {
  const base = normalizeIncrementalSyncPathPrefix(config.path, '')
  const prefix = base && base !== '/' ? base + '/' : ''
  const url = buildS3ObjectUrl({ ...config, objectKey: prefix + manifestPath })
  const doFetch: S3FetchLike =
    fetchImpl ??
    ((input, init) => fetch(input, init as RequestInit) as unknown as Promise<S3FetchResponseLike>)
  const cached = versionCache.get(url)
  const signed = await signS3Request(
    'GET',
    url,
    config.region || 'us-east-1',
    config.accessKey,
    config.secretKey,
    null,
    cached ? { 'If-None-Match': cached } : {}
  )
  const res = await doFetch(url, { method: 'GET', headers: fetchHeaders(signed, 'GET') })
  if (res.status === 304) return { changed: false }
  if (!res.ok) throw new Error(`远端版本检查失败：HTTP ${res.status}`)
  const tag = res.headers.get('etag')
  if (tag) versionCache.set(url, tag)
  return { changed: true }
}

/**
 * 读取响应体。RN 的 Blob/FileReader 链路在部分设备上会失败，
 * 此时退化为文本读取；下载内容的 MD5 校验会拦截可能的编码损坏。
 */
async function readBytes(res: S3FetchResponseLike): Promise<Uint8Array> {
  try {
    return new Uint8Array(await res.arrayBuffer())
  } catch {
    return new TextEncoder().encode(await res.text())
  }
}

/** 标准 S3 用条件 PUT，阿里云 OSS 用原生禁止覆盖和协作写锁。 */
export function guardedS3Transport(
  config: S3SyncConfig,
  check: () => Promise<void>,
  fetchImpl?: S3FetchLike
) {
  const doFetch: S3FetchLike =
    fetchImpl ??
    ((input, init) => fetch(input, init as RequestInit) as unknown as Promise<S3FetchResponseLike>)
  const base = normalizeIncrementalSyncPathPrefix(config.path, '')
  const prefix = base && base !== '/' ? base + '/' : ''
  const objectUrl = (path: string) => buildS3ObjectUrl({ ...config, objectKey: prefix + path })
  const oss = /(?:^|\.)oss(?:-[a-z\d-]+)?\.aliyuncs\.com$/i.test(
    new URL(objectUrl(manifestPath)).hostname
  )
  async function request(
    method: string,
    url: string,
    conditions: Record<string, string> = {},
    data?: Uint8Array,
    probe = false,
    cleanup = false
  ) {
    const body = data ? new Uint8Array(data).buffer : undefined
    const signed = await signS3Request(
      method,
      url,
      config.region || 'us-east-1',
      config.accessKey,
      config.secretKey,
      body,
      conditions
    )
    if (!cleanup) await check()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 30000)
    try {
      const res = await doFetch(url, {
        method,
        headers: fetchHeaders(signed, method),
        signal: controller.signal,
        body,
        redirect: 'error'
      })
      if (res.status === 401 || res.status === 403) throw new S3AutoStop({ outcome: 'auth' })
      if (res.status >= 500 || [408, 429].includes(res.status))
        throw new S3AutoStop({ outcome: 'network', detail: `服务端返回 ${res.status}` })
      if (probe || res.status === 304) return res.status
      if (!res.ok) {
        // 412/409 是对端抢写：重读远端后重跑即可收敛；404 与其余失败必须人工处理。
        if (res.status === 404)
          throw new S3AutoStop({ outcome: 'review', detail: '远端清单或对象缺失' })
        throw new S3AutoStop({
          outcome: 'review',
          detail: `对象已变化或存储端不支持条件请求（状态 ${res.status}）`,
          retryable: res.status === 409 || res.status === 412
        })
      }
      if (method === 'GET') return { tag: res.headers.get('etag'), bytes: await readBytes(res) }
      return res.status
    } catch (e) {
      if (e instanceof S3AutoStop) throw e
      throw new S3AutoStop({ outcome: 'network', detail: describeFailure(e) })
    } finally {
      clearTimeout(timer)
    }
  }
  async function get(path: string, cached?: { tag: string; manifest: SyncManifest }) {
    const res = await request('GET', objectUrl(path), cached ? { 'If-None-Match': cached.tag } : {})
    if (cached && res === 304)
      return { tag: cached.tag, bytes: new TextEncoder().encode(JSON.stringify(cached.manifest)) }
    requireSafe(
      typeof res !== 'number' && res.tag && /^"[^"]+"$/.test(res.tag),
      typeof res !== 'number' && !res.tag
        ? '远端读取缺少 ETag，请检查存储服务的压缩配置'
        : '无法取得可靠的对象版本'
    )
    return { tag: res.tag, bytes: res.bytes }
  }
  async function view(): Promise<RemoteView> {
    const objects = new Map<string, number>()
    const tokens = new Set<string>()
    let token: string | undefined
    do {
      const page = await request(
        'GET',
        buildS3ListUrl({ ...config, prefix, continuationToken: token })
      )
      requireSafe(typeof page !== 'number', '列举对象时存储端返回了意外状态')
      const xml = new TextDecoder().decode(page.bytes)
      requireSafe(
        xml.includes('</ListBucketResult>') && /<IsTruncated>(true|false)<\/IsTruncated>/.test(xml),
        '无法确认完整对象列表'
      )
      const parsed = parseS3ListObjectsXml(xml)
      requireSafe(
        parsed.objects.length === (xml.match(/<Contents>/g) ?? []).length,
        '对象列表解析结果与响应不一致'
      )
      for (const { key, size } of parsed.objects) {
        requireSafe(key.startsWith(prefix), '对象列表返回了同步前缀之外的键')
        objects.set(key.slice(prefix.length), size)
      }
      token = parsed.nextContinuationToken
      if (!parsed.isTruncated) break
      requireSafe(token && !tokens.has(token), '对象列表分页异常')
      tokens.add(token)
    } while (token)
    requireSafe(objects.has(manifestPath), '存储桶为空或缺少同步清单')
    const key = objectUrl(manifestPath)
    const cached = manifestCache.get(key)
    const { bytes, tag } = await get(manifestPath, cached)
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as SyncManifest
    requireSafe(
      manifest?.version === 1 && manifest.files && !Array.isArray(manifest.files),
      '同步清单格式异常'
    )
    manifestCache.clear()
    manifestCache.set(key, { manifest, tag })
    versionCache.set(key, tag)
    return { manifest, tag, objects }
  }

  async function verifyConditions() {
    if (oss) return verifyOss()
    // 在保留的元数据键上验证两种前置条件；即使服务商忽略条件，也只会写入空探针。
    const url = objectUrl(probePath)
    const empty = new Uint8Array()
    const missing = '此存储端未通过条件写入检查，请手动同步'
    // 先确保探针对象存在，再用不匹配的 ETag 验证 If-Match 真正生效。
    // 不直接对不存在的对象用 If-Match：部分实现会返回 404 而非 412，会误判为不支持条件写。
    const created = await request('PUT', url, { 'If-None-Match': '*' }, empty, true)
    requireSafe(created === 200 || created === 412, missing)
    requireSafe(
      (await request(
        'PUT',
        url,
        { 'If-Match': '"00000000000000000000000000000000"' },
        empty,
        true
      )) === 412,
      missing
    )
    requireSafe((await request('PUT', url, { 'If-None-Match': '*' }, empty, true)) === 412, missing)
  }
  const forbid = { 'x-oss-forbid-overwrite': 'true' }
  const lockPath = '.baishou/ainote-oss-write.lock'
  const marker = () => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
  const busy = (detail: string): never => {
    throw new S3AutoStop({ outcome: 'review', detail, retryable: true })
  }

  // 部分桶开启版本控制后会忽略禁止覆盖。使用一次性空白对象验证，不碰业务文件。
  async function verifyOss() {
    const key = objectUrl(lockPath)
    if ((verifiedOss.get(key) ?? 0) > Date.now()) return
    const url = objectUrl(probePath + '-' + marker())
    const data = new TextEncoder().encode('probe')
    requireSafe((await request('PUT', url, forbid, data, true)) === 200, 'OSS 无法创建写入探针')
    try {
      const status = await request('PUT', url, forbid, data, true)
      requireSafe(status === 409, 'OSS 禁止覆盖检查失败，请检查存储桶版本控制设置')
    } finally {
      await request('DELETE', url, {}, undefined, false, true)
    }
    verifiedOss.set(key, Date.now() + 60000)
  }

  async function putOss(path: string, bytes: Uint8Array, expected?: string) {
    await verifyOss()
    const url = objectUrl(path)
    if (!expected) {
      const created = await request('PUT', url, forbid, bytes, true)
      if (created === 409) busy('远端对象已创建，重新核对版本')
      requireSafe(created === 200, 'OSS 新建对象失败')
      return
    }
    // OSS 不接受 If-Match PUT。参与此协议的客户端先互斥，再在锁内复核原版本。
    // 永不按时间夺锁。若进程被杀，须确认全部设备停写后再人工恢复。
    const lock = objectUrl(lockPath)
    const owner = marker()
    const acquired = await request('PUT', lock, forbid, new TextEncoder().encode(owner), true)
    if (acquired === 409)
      busy('OSS 写入锁被占用，持续出现时请暂停各端并检查 .baishou/ainote-oss-write.lock')
    requireSafe(acquired === 200, 'OSS 无法取得写入锁')
    const confirmOwner = async (cleanup = false) => {
      const res = await request('GET', lock, {}, undefined, false, cleanup)
      requireSafe(
        typeof res !== 'number' && new TextDecoder().decode(res.bytes) === owner,
        'OSS 写入锁已变化'
      )
    }
    try {
      const current = await get(path)
      if (current.tag !== expected) busy('远端对象版本已变化，重新核对')
      await confirmOwner()
      await request('PUT', url, {}, bytes)
      const actual = await get(path)
      requireSafe(
        actual.bytes.length === bytes.length && bytes.every((b, i) => actual.bytes[i] === b),
        'OSS 写入回读不一致'
      )
    } finally {
      await confirmOwner(true)
      await request('DELETE', lock, {}, undefined, false, true)
    }
  }
  async function put(path: string, bytes: Uint8Array, tag?: string) {
    if (oss) return putOss(path, bytes, tag)
    await request(
      'PUT',
      objectUrl(path),
      tag ? { 'If-Match': tag } : { 'If-None-Match': '*' },
      bytes
    )
  }
  return {
    view,
    get,
    put,
    verifyConditions,
    commit: (manifest: SyncManifest, tag: string) =>
      put(manifestPath, new TextEncoder().encode(JSON.stringify(manifest)), tag)
  }
}
