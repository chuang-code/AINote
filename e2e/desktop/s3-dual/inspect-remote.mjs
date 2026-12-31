#!/usr/bin/env node
/**
 * 只读诊断：对比 S3 远端对象列表与同步清单，找出「对象大小/存在性与清单不一致」的条目。
 * 自动同步在遇到任一不一致时会整批阻断（review），本脚本用于定位具体对象。
 *
 * 用法：node e2e/desktop/s3-dual/inspect-remote.mjs [--config <.baishou-s3.json 路径>]
 */
import { createHmac, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PERSISTENT_ROOT } from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const i = args.indexOf(name)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

const configPath =
  argValue('--config') ||
  join(PERSISTENT_ROOT, 'instance-a', 'Vaults', '.baishou-s3.json')
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const endpoint = String(config.endpoint || 'http://127.0.0.1:9000').replace(/\/$/, '')
const bucket = config.bucket
const region = config.region || 'us-east-1'
const accessKey = config.accessKey || config.s3AccessKey
const secretKey = config.secretKey || config.s3SecretKey
const base = String(config.path || '').replace(/^\/+|\/+$/g, '')
const prefix = base ? `${base}/` : ''

const enc = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data, 'utf8').digest()

async function sign(method, url) {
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
    .map((k) => k.toLowerCase())
    .sort()
    .join(';')
  const canonicalUri = parsed.pathname
    .split('/')
    .map((seg) => (seg ? enc(decodeURIComponent(seg)) : ''))
    .join('/')
  const canonicalQuery = [...parsed.searchParams.entries()]
    .map(([k, v]) => [enc(k), enc(v)])
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const canonicalHeaders = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim()])
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k}:${v}`)
    .join('\n') + '\n'
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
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
  const kDate = hmac(`AWS4${secretKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex')
  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
}

async function request(url) {
  const headers = await sign('GET', url)
  delete headers.host
  const res = await fetch(url, { headers })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res
}

async function listObjects() {
  const objects = new Map()
  let token = ''
  do {
    const url = new URL(`${endpoint}/${bucket}`)
    url.searchParams.set('list-type', '2')
    url.searchParams.set('prefix', prefix)
    if (token) url.searchParams.set('continuation-token', token)
    const xml = await (await request(url.toString())).text()
    const contents = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []
    for (const block of contents) {
      const key = decodeXml(block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1] ?? '')
      const size = Number(block.match(/<Size>(\d+)<\/Size>/)?.[1] ?? '0')
      objects.set(key.slice(prefix.length), size)
    }
    const truncated = xml.includes('<IsTruncated>true</IsTruncated>')
    token = truncated ? decodeXml(xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/)?.[1] ?? '') : ''
  } while (token)
  return objects
}

function decodeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

const objects = await listObjects()
const manifestKey = '.baishou/manifest.json'
const manifestUrl = `${endpoint}/${bucket}/${prefix}${manifestKey}`.replace(/([^:])\/{2,}/g, '$1/')
const manifest = JSON.parse(await (await request(manifestUrl)).text())

const manifestFiles = manifest.files ?? {}
const missing = []
const sizeMismatch = []
for (const [key, entry] of Object.entries(manifestFiles)) {
  if (!objects.has(key)) {
    missing.push({ key, manifestSize: entry.size, localModified: entry.lastModified })
    continue
  }
  const actual = objects.get(key)
  if (actual !== entry.size) {
    sizeMismatch.push({ key, manifestSize: entry.size, remoteSize: actual })
  }
}
const extra = [...objects.keys()].filter((key) => key !== manifestKey && !(key in manifestFiles))

console.log(
  JSON.stringify(
    {
      endpoint,
      bucket,
      prefix,
      manifestHead: manifest.headRevision ?? null,
      manifestFileCount: Object.keys(manifestFiles).length,
      remoteObjectCount: objects.size,
      missingInRemote: missing,
      sizeMismatch,
      notInManifest: extra
    },
    null,
    2
  )
)
