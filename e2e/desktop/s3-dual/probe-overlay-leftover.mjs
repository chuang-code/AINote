#!/usr/bin/env node
/**
 * 探针：手动同步之后，页面上残留了什么遮罩？打印所有 overlay 的结构，
 * 用来确认「下一次点同步被拦住」的真实原因。
 *
 * 用法：node e2e/desktop/s3-dual/probe-overlay-leftover.mjs --run-id <已有 runId>
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { runManualSync } from './helpers/s3-config.mjs'
import { resolveRunPaths } from './paths.mjs'

const args = process.argv.slice(2)
const runId = (args.find((item) => item.startsWith('--run-id=')) || '').split('=')[1] || ''
const paths = resolveRunPaths(runId)

function dumpOverlays(window, tag) {
  return window
    .evaluate((label) => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      const list = [...document.querySelectorAll('div,aside,section')]
        .filter((el) => visible(el) && /overlay|drawer|panel|popup/i.test(el.className || ''))
        .slice(0, 12)
      return {
        label,
        items: list.map((el) => ({
          cls: el.className,
          z: getComputedStyle(el).zIndex,
          text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
          buttons: [...el.querySelectorAll('button')]
            .filter(visible)
            .map((b) => (b.textContent || '').trim() || b.getAttribute('aria-label') || '')
            .slice(0, 12)
        }))
      }
    }, tag)
}

const { a, closeAll } = await launchDualInstances({
  instanceA: paths.instanceA,
  instanceB: paths.instanceB
})
try {
  await a.window.waitForTimeout(3000)
  await navigateTo(a.window, '增量同步')
  await dismissOverlays(a.window)
  await a.window.waitForTimeout(800)

  console.log(JSON.stringify(await dumpOverlays(a.window, '初始'), null, 2))

  const first = await runManualSync(a.window)
  console.log(`[probe] 第一次手动同步：${JSON.stringify({ completed: first.completed })}`)
  console.log(JSON.stringify(await dumpOverlays(a.window, '第一次同步后'), null, 2))

  const second = await runManualSync(a.window)
  console.log(`[probe] 第二次手动同步：${JSON.stringify({ completed: second.completed })}`)
  console.log(JSON.stringify(await dumpOverlays(a.window, '第二次同步后'), null, 2))
} catch (error) {
  console.log(`[probe] 失败：${error instanceof Error ? error.message : String(error)}`)
  console.log(JSON.stringify(await dumpOverlays(a.window, '失败时'), null, 2))
} finally {
  await closeAll()
}
