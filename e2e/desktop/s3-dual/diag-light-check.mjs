#!/usr/bin/env node
/**
 * 诊断：渲染端 4 秒轻量远端版本检查是否真的返回 changed=true。
 * 只读调用 IPC，不改配置。
 */
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const { b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

try {
  await navigateTo(b.window, '伙伴')
  await b.window.waitForTimeout(1500)
  const scope = await b.window.evaluate(() => window.api.incrementalSync.s3Scope())
  console.log('scope=', scope)
  for (let i = 0; i < 5; i += 1) {
    const result = await b.window.evaluate(async () => {
      const scope = await window.api.incrementalSync.s3Scope()
      const started = Date.now()
      const res = await window.api.incrementalSync.s3Check(scope)
      return { res, ms: Date.now() - started, path: window.location.pathname, hidden: document.visibilityState }
    })
    console.log(`#${i}`, JSON.stringify(result))
    await b.window.waitForTimeout(3000)
  }
} catch (error) {
  console.log('诊断失败：', error instanceof Error ? error.message : String(error))
} finally {
  await closeAll()
}
