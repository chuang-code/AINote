import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHmac, createHash } from 'node:crypto'
import { PERSISTENT_ROOT } from '../paths.mjs'

/**
 * 以 AWS SigV4 读取远端对象（与 packages/shared/src/utils/aws-v4-sign.ts 一致）。
 * 之前脚本自签名的 canonical request 结构有误，远端返回 403 SignatureDoesNotMatch。
 */
const enc = (v) =>
  encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (keyData, data) => createHmac('sha256', keyData).update(data, 'utf8').digest()

export function readS3Config(instance = 'instance-a') {
  return JSON.parse(
    readFileSync(join(PERSISTENT_ROOT, instance, 'Vaults', '.baishou-s3.json'), 'utf8')
  )
}

export async function fetchRemoteObject(relPath, instance = 'instance-a') {
  return fetchWithConfig(readS3Config(instance), relPath)
}

/** 隔离运行目录：读取该实例自己的 S3 配置（自动化 A/B 与长期 A/B 各用各的前缀）。 */
export function readS3ConfigAt(instanceDir) {
  return JSON.parse(readFileSync(join(instanceDir, 'Vaults', '.baishou-s3.json'), 'utf8'))
}

/** 隔离运行目录：按实例目录读取远端对象。 */
export async function fetchRemoteObjectAt(instanceDir, relPath) {
  try {
    return await fetchWithConfig(readS3ConfigAt(instanceDir), relPath)
  } catch (error) {
    return { ok: false, status: 0, text: '', error: String(error) }
  }
}

async function fetchWithConfig(config, relPath) {
  try {
    const endpoint = String(config.endpoint || 'http://127.0.0.1:9000').replace(/\/$/, '')
    const bucket = config.bucket
    const region = config.region || 'us-east-1'
    const accessKey = config.accessKey || config.s3AccessKey
    const secretKey = config.secretKey || config.s3SecretKey
    const base = String(config.path || '').replace(/^\/+|\/+$/g, '')
    const key = base ? `${base}/${relPath}` : relPath
    // 与 s3-url.ts 一致：按路径段逐段编码，保留分隔符
    const url = `${endpoint}/${bucket}/${key.split('/').map(enc).join('/')}`
    const parsed = new URL(url)
    const amzDate = new Date().toISOString().replace(/[:\-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const payloadHash = 'UNSIGNED-PAYLOAD'
    const headers = {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      host: parsed.host
    }
    const signedHeaders = Object.keys(headers)
      .map((h) => h.toLowerCase())
      .sort()
      .join(';')
    const canonicalHeaders =
      Object.entries(headers)
        .map(([k, v]) => [k.toLowerCase(), v.trim()])
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join('\n') + '\n'
    const canonicalRequest = [
      'GET',
      parsed.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join('\n')
    const scope = `${dateStamp}/${region}/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256(canonicalRequest)
    ].join('\n')
    let signingKey = hmac(`AWS4${secretKey}`, dateStamp)
    signingKey = hmac(signingKey, region)
    signingKey = hmac(signingKey, 's3')
    signingKey = hmac(signingKey, 'aws4_request')
    const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
    const res = await fetch(url, {
      headers: {
        ...headers,
        Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
      }
    })
    if (!res.ok) return { ok: false, status: res.status, text: '' }
    return { ok: true, status: res.status, text: await res.text() }
  } catch (error) {
    return { ok: false, status: 0, text: '', error: String(error) }
  }
}

/** 只取对象元信息（不读正文），用于判断「对象是否在某个时间点之后被再次写入」。 */
export async function fetchRemoteObjectMeta(relPath, instance = 'instance-a') {
  try {
    const config = readS3Config(instance)
    const endpoint = String(config.endpoint || 'http://127.0.0.1:9000').replace(/\/$/, '')
    const bucket = config.bucket
    const region = config.region || 'us-east-1'
    const accessKey = config.accessKey || config.s3AccessKey
    const secretKey = config.secretKey || config.s3SecretKey
    const base = String(config.path || '').replace(/^\/+|\/+$/g, '')
    const key = base ? `${base}/${relPath}` : relPath
    const url = `${endpoint}/${bucket}/${key.split('/').map(enc).join('/')}`
    const parsed = new URL(url)
    const amzDate = new Date().toISOString().replace(/[:\-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const payloadHash = 'UNSIGNED-PAYLOAD'
    const headers = {
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      host: parsed.host
    }
    const signedHeaders = Object.keys(headers)
      .map((h) => h.toLowerCase())
      .sort()
      .join(';')
    const canonicalHeaders =
      Object.entries(headers)
        .map(([k, v]) => [k.toLowerCase(), v.trim()])
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join('\n') + '\n'
    const canonicalRequest = [
      'GET',
      parsed.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join('\n')
    const scope = `${dateStamp}/${region}/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256(canonicalRequest)
    ].join('\n')
    let signingKey = hmac(`AWS4${secretKey}`, dateStamp)
    signingKey = hmac(signingKey, region)
    signingKey = hmac(signingKey, 's3')
    signingKey = hmac(signingKey, 'aws4_request')
    const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
    const res = await fetch(url, {
      headers: {
        ...headers,
        Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
      }
    })
    const lastModified = res.headers.get('last-modified')
    return {
      ok: res.ok,
      status: res.status,
      lastModified: lastModified ?? null,
      lastModifiedAt: lastModified ? new Date(lastModified).getTime() : null,
      etag: res.headers.get('etag'),
      length: Number(res.headers.get('content-length') ?? 0)
    }
  } catch (error) {
    return { ok: false, status: 0, lastModified: null, lastModifiedAt: null, error: String(error) }
  }
}
