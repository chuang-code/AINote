#!/usr/bin/env node
/** 临时探针：确认如何打开「增量同步」设置页，并导出该页结构。 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

const runId = `probe-${Date.now()}`
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(reports)

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(PERSISTENT_ROOT, 'instance-a')
})
const { window } = instance
await window.waitForTimeout(4000)

const clickText = async (text) =>
  window.evaluate((target) => {
    const nodes = [...document.querySelectorAll('span,div,button,a,li')].filter(
      (n) => (n.textContent || '').trim() === target
    )
    for (const node of nodes) {
      let el = node
      for (let d = 0; d < 4 && el; d += 1, el = el.parentElement) {
        const style = window.getComputedStyle(el)
        if (el.tagName === 'BUTTON' || el.tagName === 'A' || style.cursor === 'pointer') {
          el.click()
          return { ok: true, tag: el.tagName, text: (el.textContent || '').trim().slice(0, 30) }
        }
      }
    }
    return { ok: false, candidates: nodes.length }
  }, text)

console.log('click 设置 →', JSON.stringify(await clickText('设置')))
await window.waitForTimeout(2000)
console.log('click 增量同步 →', JSON.stringify(await clickText('增量同步')))
await window.waitForTimeout(2500)

const info = await window.evaluate(() => {
  const h3 = [...document.querySelectorAll('h3')].map((h) => (h.textContent || '').trim())
  const historyBtn = [...document.querySelectorAll('button')].filter((b) =>
    (b.textContent || '').includes('同步历史')
  ).map((b) => ({
    text: (b.textContent || '').trim().slice(0, 40),
    expanded: b.getAttribute('aria-expanded'),
    hasAttr: b.hasAttribute('aria-expanded')
  }))
  const labels = [...document.querySelectorAll('label')].map((l) => (l.textContent || '').trim())
  return {
    h3,
    historyBtn,
    labels: labels.slice(0, 40),
    bodyHead: (document.body.innerText || '').replace(/\s+/g, ' ').slice(0, 600)
  }
})
console.log(JSON.stringify(info, null, 2))
writeFileSync(join(reports, 'probe.json'), JSON.stringify(info, null, 2), 'utf8')
await window.screenshot({ path: join(reports, 'probe.png') })
await instance.close()
