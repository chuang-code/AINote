#!/usr/bin/env node
/** 探针：在 B 端打开指定会话（校验「消息气泡里出现标记」而不是地址栏）。 */
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const needle = process.argv[2] || '0824R1'
const label = process.argv[3] || 'B'

const instance = await launchPackagedInstance({
  label: label.toUpperCase(),
  userDataDir: join(PERSISTENT_ROOT, `instance-${label.toLowerCase()}`)
})
const { window } = instance
await window.waitForTimeout(9000)
await window.bringToFront().catch(() => {})
await dismissOverlays(window)
await navigateTo(window, '伙伴')
await window.waitForTimeout(2500)

const listTitles = async () =>
  window.evaluate(() => {
    const out = []
    for (const el of document.querySelectorAll('div,span,button,a')) {
      const own = (el.textContent || '').trim()
      if (!own || own.length > 40) continue
      const cls = el.className?.toString?.() || ''
      if (/session|会话|item|标题|title/i.test(cls)) out.push({ cls: cls.slice(0, 40), text: own })
    }
    return out.slice(0, 40)
  })

console.log('--- 列表候选 ---')
console.log(JSON.stringify(await listTitles(), null, 1))

const clicked = await window.evaluate((text) => {
  const nodes = [...document.querySelectorAll('span,div,p,a,button')].filter((n) => {
    const own = (n.textContent || '').trim()
    return own.includes(text) && own.length <= 60
  })
  if (!nodes.length) return { ok: false, reason: 'no-node' }
  nodes.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)
  const target = nodes[0]
  const info = {
    ok: true,
    tag: target.tagName,
    cls: (target.className?.toString?.() || '').slice(0, 60),
    text: (target.textContent || '').trim(),
    parentTag: target.parentElement?.tagName,
    parentCls: (target.parentElement?.className?.toString?.() || '').slice(0, 60),
    grandCls: (target.parentElement?.parentElement?.className?.toString?.() || '').slice(0, 60)
  }
  target.click()
  return info
}, needle)
console.log('--- 点击 ---')
console.log(JSON.stringify(clicked, null, 1))

await window.waitForTimeout(3000)
const after = await window.evaluate((text) => {
  const body = document.body.innerText || ''
  return {
    href: location.href,
    bodyHasMarker: body.includes(text),
    bodyTail: body.slice(-600)
  }
}, needle)
console.log('--- 点击后 ---')
console.log(JSON.stringify(after, null, 1))
await window.screenshot({ path: join(PERSISTENT_ROOT, 'test-reports', 'probe-open-session.png') })

await instance.close()
