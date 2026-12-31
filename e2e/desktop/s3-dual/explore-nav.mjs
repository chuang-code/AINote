import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'
import { completeOnboarding } from './helpers/onboarding.mjs'

/** 侧边栏导航元素清单：带 title / aria-label / href / 路由线索的元素。 */
const runId = `nav-${Date.now()}`
const root = join(PERSISTENT_ROOT, 'e2e-runs', runId)
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(root)
ensureDir(reports)

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(root, 'instance-a')
})
const { app, window } = instance

await app.evaluate(async ({ dialog }) => {
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] })
})
await window.waitForSelector('button', { timeout: 30000 })

async function clickByText(regexSource) {
  return window.evaluate((source) => {
    const re = new RegExp(source)
    const target = [
      ...document.querySelectorAll('button,a,[role="button"],[role="tab"],li,div')
    ].find((node) => {
      const rect = node.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return false
      const text = (
        node.getAttribute('title') ||
        node.getAttribute('aria-label') ||
        node.textContent ||
        ''
      ).trim()
      return re.test(text) && text.length < 40
    })
    if (!target) return false
    target.click()
    return (
      target.getAttribute('title') ||
      target.getAttribute('aria-label') ||
      target.textContent ||
      ''
    ).trim()
  }, regexSource)
}

await completeOnboarding(window)
console.log(`[nav] 引导后地址：${window.url()}`)

const navItems = await window.evaluate(() => {
  const out = []
  for (const node of document.querySelectorAll('*')) {
    const title = node.getAttribute?.('title')
    const aria = node.getAttribute?.('aria-label')
    const href = node.getAttribute?.('href')
    const cls = typeof node.className === 'string' ? node.className : ''
    if (!title && !aria && !href && !/nav|menu|sidebar/i.test(cls)) continue
    const rect = node.getBoundingClientRect()
    out.push({
      tag: node.tagName.toLowerCase(),
      title: title || null,
      aria: aria || null,
      href: href || null,
      cls: cls.slice(0, 60),
      text: (node.textContent || '').trim().slice(0, 30),
      visible: rect.width > 0 && rect.height > 0
    })
  }
  return out
})
writeFileSync(join(reports, 'nav-items.json'), JSON.stringify(navItems, null, 2), 'utf8')
console.log(`[nav] 导航候选 ${navItems.length} 个 → ${join(reports, 'nav-items.json')}`)

await instance.close()
