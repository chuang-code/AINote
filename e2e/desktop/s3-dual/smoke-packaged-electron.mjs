import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir, readPackBuildInfo } from './paths.mjs'

/**
 * 冒烟验证：Playwright 能否驱动打包版测试包，并读到窗口标识。
 * 目的：在写完整用例前，先确认「真实打包 EXE + Playwright」这条链路可用。
 */
const runId = `smoke-${Date.now()}`
const root = join(PERSISTENT_ROOT, 'e2e-runs', runId)
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(root)
ensureDir(reports)

console.log(`[smoke] runId=${runId}`)
console.log(`[smoke] 打包构建信息：${JSON.stringify(readPackBuildInfo())}`)

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(root, 'instance-a'),
  instanceB: join(root, 'instance-b')
})

try {
  for (const instance of [a, b]) {
    const title = await instance.window.title()
    const badge = await instance.window
      .locator('[data-testid="desktop-instance-badge"]')
      .first()
      .textContent()
      .catch(() => null)
    const url = instance.window.url()
    console.log(`[smoke] ${instance.label} 窗口标题：${title}`)
    console.log(`[smoke] ${instance.label} 标题栏标识：${badge}`)
    console.log(`[smoke] ${instance.label} 当前地址：${url}`)
    await instance.window.screenshot({
      path: join(reports, `smoke-${instance.label}.png`),
      fullPage: false
    })
  }
  writeFileSync(
    join(reports, 'smoke.json'),
    JSON.stringify({ runId, ok: true, at: new Date().toISOString() }, null, 2),
    'utf8'
  )
  console.log(`[smoke] 证据目录：${reports}`)
} finally {
  await closeAll()
}
