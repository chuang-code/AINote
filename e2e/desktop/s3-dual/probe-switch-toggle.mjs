#!/usr/bin/env node
/**
 * 开关定位/点击的快速探针：在既有隔离实例目录上验证「此设备自动同步 S3」与
 * 「前台定时检查」能真正被点击切换，且读到的状态与主进程收到的一致。
 *
 * 用法：node e2e/desktop/s3-dual/probe-switch-toggle.mjs --run-id <已有 runId>
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { selectS3Target } from './helpers/s3-config.mjs'
import { resolveRunPaths } from './paths.mjs'

const args = process.argv.slice(2)
const runId = (args.find((item) => item.startsWith('--run-id=')) || '').split('=')[1] || ''
const paths = resolveRunPaths(runId)

/** 与主流程一致的开关定位：每次重新查询 DOM，并只点外层 label 的文字区域。 */
function locateSwitch(window, keyword) {
  return window.evaluate((kw) => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    const hasBox = (label) => !!label.querySelector('input[type="checkbox"]')
    const candidates = [...document.querySelectorAll('label')].filter(
      (label) => visible(label) && hasBox(label)
    )
    const pick = (label) => {
      label.scrollIntoView({ block: 'center', behavior: 'instant' })
      const input = label.querySelector('input[type="checkbox"]')
      const rect = label.getBoundingClientRect()
      const point = (() => {
        const candidates2 = [
          { x: rect.x + 6, y: rect.y + Math.min(10, rect.height / 2) },
          { x: rect.x + 3, y: rect.y + 3 }
        ]
        for (const candidate of candidates2) {
          const hit = document.elementFromPoint(candidate.x, candidate.y)
          if (hit && label.contains(hit) && !hit.closest('input')) return candidate
        }
        return { x: rect.x + 3, y: rect.y + 3 }
      })()
      return { checked: !!input.checked, disabled: !!input.disabled, point }
    }
    for (const label of candidates) {
      if ((label.textContent || '').trim() === kw) return pick(label)
    }
    for (const label of candidates) {
      if (((label.parentElement?.textContent) || '').trim() === kw) return pick(label)
    }
    return null
  }, keyword)
}

async function setSwitchState(window, labelText, desired) {
  await dismissOverlays(window)
  let info = await locateSwitch(window, labelText)
  if (!info) throw new Error(`未找到「${labelText}」的开关控件`)
  if (info.checked === desired) return { state: info.checked, clicked: false }
  await window.mouse.click(info.point.x, info.point.y)
  await window.waitForTimeout(900)
  info = await locateSwitch(window, labelText)
  if (info?.checked !== desired) {
    await window.mouse.click(info.point.x, info.point.y)
    await window.waitForTimeout(900)
    info = await locateSwitch(window, labelText)
  }
  return { state: !!info?.checked, clicked: true }
}

function lastPrefs(userDataDir) {
  const file = join(userDataDir, 'baishou_logs', 'baishou_diagnostic.log')
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.includes('prefs applied'))
  if (!lines.length) return null
  const hit = /prefs applied (\{.*\})/.exec(lines[lines.length - 1])
  return hit ? JSON.parse(hit[1]) : null
}

const { a, closeAll } = await launchDualInstances({
  instanceA: paths.instanceA,
  instanceB: paths.instanceB
})
try {
  await a.window.waitForTimeout(3000)
  await navigateTo(a.window, '增量同步')
  await selectS3Target(a.window)
  await dismissOverlays(a.window)
  await a.window.waitForTimeout(800)

  const master = await setSwitchState(a.window, '此设备自动同步 S3', true)
  console.log(`[probe] 主开关置为开启：${JSON.stringify(master)}`)
  console.log(`[probe] 主进程收到：${JSON.stringify(lastPrefs(a.userDataDir))}`)

  const poll = await setSwitchState(a.window, '前台定时检查', false)
  console.log(`[probe] 定时检查置为关闭：${JSON.stringify(poll)}`)
  console.log(`[probe] 主进程收到：${JSON.stringify(lastPrefs(a.userDataDir))}`)

  const pollBack = await setSwitchState(a.window, '前台定时检查', true)
  console.log(`[probe] 定时检查置为开启：${JSON.stringify(pollBack)}`)
  console.log(`[probe] 主进程收到：${JSON.stringify(lastPrefs(a.userDataDir))}`)

  const masterOff = await setSwitchState(a.window, '此设备自动同步 S3', false)
  console.log(`[probe] 主开关置为关闭：${JSON.stringify(masterOff)}`)
  console.log(`[probe] 主进程收到：${JSON.stringify(lastPrefs(a.userDataDir))}`)

  const masterBack = await setSwitchState(a.window, '此设备自动同步 S3', true)
  console.log(`[probe] 主开关置为开启：${JSON.stringify(masterBack)}`)
  console.log(`[probe] 主进程收到：${JSON.stringify(lastPrefs(a.userDataDir))}`)
} catch (error) {
  console.log(`[probe] 失败：${error instanceof Error ? error.message : String(error)}`)
} finally {
  await closeAll()
}
