#!/usr/bin/env node
/** 探针：会话列表项的 DOM 结构（用于稳定点击打开会话）。 */
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const needle = process.argv[2] || '0824Q1'

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(PERSISTENT_ROOT, 'instance-a')
})
const { window } = instance
await window.waitForTimeout(8000)
await window.bringToFront().catch(() => {})
await dismissOverlays(window)
await navigateTo(window, '伙伴')
await window.waitForTimeout(2000)

const dump = async (tag) => {
  const info = await window.evaluate((text) => {
    const hits = []
    for (const el of document.querySelectorAll('*')) {
      const own = (el.textContent || '').trim()
      if (!own.includes(text)) continue
      if (el.children.length > 0 && own.length > 40) continue
      hits.push({
        tag: el.tagName,
        cls: (el.className?.toString?.() || '').slice(0, 60),
        role: el.getAttribute('role'),
        text: own.slice(0, 60),
        parentTag: el.parentElement?.tagName,
        parentCls: (el.parentElement?.className?.toString?.() || '').slice(0, 60),
        parentRole: el.parentElement?.getAttribute('role'),
        grandTag: el.parentElement?.parentElement?.tagName,
        grandCls: (el.parentElement?.parentElement?.className?.toString?.() || '').slice(0, 60)
      })
      if (hits.length >= 12) break
    }
    return hits
  }, needle)
  console.log(`\n--- ${tag} ---`)
  console.log(JSON.stringify(info, null, 1))
}

await dump('侧边栏/当前页')

const history = window.getByRole('button', { name: /历史记录/ }).first()
if (await history.isVisible().catch(() => false)) {
  await history.click()
  await window.waitForTimeout(1500)
  await dump('历史记录弹层')
  const input = window.locator('input[placeholder*="搜索"]').first()
  if (await input.count()) {
    await input.fill(needle)
    await window.waitForTimeout(1500)
    await dump('搜索后')
  }
  await window.screenshot({ path: join(PERSISTENT_ROOT, 'test-reports', 'probe-session-open.png') })
} else {
  console.log('未找到历史记录按钮')
}

await instance.close()
