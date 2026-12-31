#!/usr/bin/env node
/** 核对远端 vault_registry.json 是历史遗留还是仍在被传输（看 Last-Modified 与内容）。 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHmac, createHash } from 'node:crypto'
import { PERSISTENT_ROOT } from './paths.mjs'

const enc = (v) =>
  encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (keyData, data) => createHmac('sha256', keyData).update(data, 'utf8').digest()

const config = JSON.parse(
  readFileSync(join(PERSISTENT_ROOT, 'instance-a', 'Vaults', '.baishou-s3.json'), 'utf8')
)
const endpoint = String(config.endpoint || 'http://127.0.0.1:9000').replace(/\/$/, '')
const base = String(config.path || '').replace(/^\/+|\/+$/g, '')
const key = base ? `${base}/vault_registry.json` : 'vault_registry.json'
const url = `${endpoint}/${config.bucket}/${key.split('/').map(enc).join('/')}`
const parsed = new URL(url)
const amzDate = new Date().toISOString().replace(/[:\-]|\.\d{3}/g, '')
const dateStamp = amzDate.slice(0, 8)
const payloadHash = 'UNSIGNED-PAYLOAD'
const headers = { 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, host: parsed.host }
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
const canonicalRequest = ['GET', parsed.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
const scope = `${dateStamp}/${config.region || 'us-east-1'}/s3/aws4_request`
const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n')
let key1 = hmac(`AWS4${config.secretKey || config.s3SecretKey}`, dateStamp)
key1 = hmac(key1, config.region || 'us-east-1')
key1 = hmac(key1, 's3')
key1 = hmac(key1, 'aws4_request')
const signature = createHmac('sha256', key1).update(stringToSign, 'utf8').digest('hex')
const res = await fetch(url, {
  headers: {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKey || config.s3AccessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  }
})
console.log('status:', res.status)
console.log('last-modified:', res.headers.get('last-modified'))
console.log('etag:', res.headers.get('etag'))
console.log('content-length:', res.headers.get('content-length'))
const text = await res.text()
console.log('body:', text.slice(0, 800))
