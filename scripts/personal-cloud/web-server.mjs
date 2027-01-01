import { readFileSync } from 'node:fs'

// Only these fixed files are exposed; arbitrary paths never reach the filesystem.
const assets = new Map([
  ['/', ['web/index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['web/app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['web/style.css', 'text/css; charset=utf-8']]
])

export function serveManagementPage(method, path, res) {
  const asset = method === 'GET' && assets.get(path)
  if (!asset) return false
  const body = readFileSync(new URL(asset[0], import.meta.url))
  res.setHeader('Content-Type', asset[1])
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  )
  res.end(body)
  return true
}
