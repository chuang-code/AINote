import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'
import { navigateTo } from './helpers/navigation.mjs'

/**
 * 探索「伙伴」页 DOM：定位新建会话、输入框与发送按钮的可访问名称。
 * 默认针对长期 A/B（已配置在线模型与 S3）做只读探索。
 */
const label = process.argv[2] || 'A'
const outName = process.argv[3] || 'companion'
const root = join(PERSISTENT_ROOT, 'explore-runs', `explore-${Date.now()}`)
const reports = join(PERSISTENT_ROOT, 'test-reports', `explore-${Date.now()}`)
ensureDir(root)
ensureDir(reports)

const instance = await launchPackagedInstance({
  label,
  userDataDir: join(PERSISTENT_ROOT, `instance-${label.toLowerCase()}`)
})
const { window } = instance

await window.waitForTimeout(2000)
await navigateTo(window, '伙伴')
await window.waitForTimeout(1500)
console.log(`[explore] 地址：${window.url()}`)

const items = await window.evaluate(() => {
  const out = []
  const nodes = document.querySelectorAll(
    'input,textarea,button,[role="button"],[contenteditable="true"],[aria-label],[data-testid]'
  )
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    out.push({
      tag: node.tagName.toLowerCase(),
      type: node.getAttribute('type'),
      testid: node.getAttribute('data-testid'),
      aria: node.getAttribute('aria-label'),
      placeholder: node.getAttribute('placeholder'),
      text: (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      visible: rect.width > 0 && rect.height > 0
    })
  }
  return out
})
console.log(JSON.stringify(items, null, 1))
await window.screenshot({ path: join(reports, `${outName}.png`) })
console.log(`[explore] 截图：${join(reports, `${outName}.png`)}`)
await instance.close()
