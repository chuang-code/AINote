import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'
import { completeOnboarding } from './helpers/onboarding.mjs'
import { navigateTo } from './helpers/navigation.mjs'

/**
 * 页面元素清单导出：用于为 Playwright 用例确定稳定的可访问名称与测试标识。
 * 用法：node dump-page.mjs <导航文字> [输出名]
 */
const navText = process.argv[2] || '增量同步'
const outName = process.argv[3] || 'page'

const runId = `dump-${Date.now()}`
const root = join(PERSISTENT_ROOT, 'e2e-runs', runId)
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(root)
ensureDir(reports)

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(root, 'instance-a')
})
const { window } = instance

await completeOnboarding(window)

const navigated = await navigateTo(window, navText)
console.log(`[dump] 导航到「${navText}」：${navigated}`)
await window.waitForTimeout(1500)
console.log(`[dump] 当前地址：${window.url()}`)

const items = await window.evaluate(() => {
  const out = []
  for (const node of document.querySelectorAll(
    'input,textarea,button,select,[data-testid],[role="tab"],[role="switch"],[role="checkbox"]'
  )) {
    const rect = node.getBoundingClientRect()
    const visible = rect.width > 0 && rect.height > 0
    out.push({
      tag: node.tagName.toLowerCase(),
      testid: node.getAttribute('data-testid') || null,
      type: node.getAttribute('type') || null,
      name: node.getAttribute('name') || null,
      aria: node.getAttribute('aria-label') || null,
      placeholder: node.getAttribute('placeholder') || null,
      text: (node.textContent || '').trim().slice(0, 40),
      visible
    })
  }
  return out
})
writeFileSync(join(reports, `${outName}.json`), JSON.stringify(items, null, 2), 'utf8')
await window.screenshot({ path: join(reports, `${outName}.png`) })
console.log(`[dump] 元素 ${items.length} 个 → ${join(reports, `${outName}.json`)}`)

await instance.close()
