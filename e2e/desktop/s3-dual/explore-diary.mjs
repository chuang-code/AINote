import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'
import { completeOnboarding } from './helpers/onboarding.mjs'
import { navigateTo } from './helpers/navigation.mjs'

/** 探索日记编辑器 DOM：点击「写日记」后导出可见输入/按钮结构。 */
const runId = `explore-${Date.now()}`
const root = join(PERSISTENT_ROOT, 'e2e-runs', runId)
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(root)
ensureDir(reports)

const instance = await launchPackagedInstance({ label: 'A', userDataDir: join(root, 'instance-a') })
const { window } = instance

await completeOnboarding(window)
await navigateTo(window, '日记')
await window.getByRole('button', { name: '写日记', exact: true }).click()
await window.waitForTimeout(2000)

const items = await window.evaluate(() => {
  const out = []
  for (const node of document.querySelectorAll(
    'input,textarea,button,[role="button"],[contenteditable="true"]'
  )) {
    const rect = node.getBoundingClientRect()
    out.push({
      tag: node.tagName.toLowerCase(),
      type: node.getAttribute('type'),
      aria: node.getAttribute('aria-label'),
      placeholder: node.getAttribute('placeholder'),
      text: (node.textContent || '').trim().slice(0, 30),
      visible: rect.width > 0 && rect.height > 0
    })
  }
  return out
})
console.log(JSON.stringify(items, null, 1))
await window.screenshot({ path: join(reports, 'diary-editor.png') })
console.log(`[explore] 截图：${join(reports, 'diary-editor.png')}`)
await instance.close()
