#!/usr/bin/env node
/**
 * 探针：确认顶栏冲突 portal 宿主是否真的会挡住「同步」按钮，
 * 以及用 force 点击能否正常触发同步。
 */
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { resolveRunPaths } from './paths.mjs'

const args = process.argv.slice(2)
const runId = (args.find((item) => item.startsWith('--run-id=')) || '').split('=')[1] || ''
const paths = resolveRunPaths(runId)

const { a, closeAll } = await launchDualInstances({
  instanceA: paths.instanceA,
  instanceB: paths.instanceB
})
try {
  await a.window.waitForTimeout(3000)
  await navigateTo(a.window, '增量同步')
  await dismissOverlays(a.window)
  await a.window.waitForTimeout(800)

  const info = await a.window.evaluate(() => {
    const host = document.querySelector('.baishou-app-content-overlay')
    const style = host ? getComputedStyle(host) : null
    const button = [...document.querySelectorAll('button')].find(
      (b) => (b.textContent || '').trim() === '同步' && b.getBoundingClientRect().width > 0
    )
    const rect = button?.getBoundingClientRect()
    const cx = rect ? rect.x + rect.width / 2 : 0
    const cy = rect ? rect.y + rect.height / 2 : 0
    const stack = document.elementsFromPoint(cx, cy).slice(0, 6).map((el) => ({
      tag: el.tagName,
      cls: (el.className || '').toString().slice(0, 60),
      pe: getComputedStyle(el).pointerEvents
    }))
    return {
      hostExists: !!host,
      hostPointerEvents: style?.pointerEvents ?? null,
      hostPosition: style?.position ?? null,
      hostZ: style?.zIndex ?? null,
      hostRect: host ? host.getBoundingClientRect().toJSON() : null,
      buttonRect: rect ? { x: rect.x, y: rect.y, w: rect.width, h: rect.height } : null,
      stack
    }
  })
  console.log('[probe] 遮罩与命中栈：')
  console.log(JSON.stringify(info, null, 2))

  // 用 force 点击（真实鼠标事件，只跳过 Playwright 的命中判定）
  const button = a.window.locator('section').getByRole('button', { name: '同步', exact: true }).last()
  await button.click({ force: true, timeout: 10000 }).catch((e) => console.log(`[probe] force 点击失败：${e.message}`))
  await a.window.waitForTimeout(4000)
  const after = await a.window.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    return {
      dialogText: (dialog?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
      bodyHasConfirm: /确认同步/.test(document.body.innerText || '')
    }
  })
  console.log(`[probe] force 点击后：${JSON.stringify(after)}`)
} catch (error) {
  console.log(`[probe] 失败：${error instanceof Error ? error.message : String(error)}`)
} finally {
  await closeAll()
}
