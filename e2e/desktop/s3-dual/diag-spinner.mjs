#!/usr/bin/env node
/**
 * 诊断：标题栏同步图标是否永久处于 spinning 状态（渲染进程 100% CPU 的疑似来源）。
 */
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const { a, b, closeAll } = await launchDualInstances({
  instanceA: join(PERSISTENT_ROOT, 'instance-a'),
  instanceB: join(PERSISTENT_ROOT, 'instance-b')
})

async function probe(label, instance) {
  for (const round of [1, 2, 3]) {
    const info = await instance.window
      .evaluate(() => {
        const icon = document.querySelector('[class*="syncIcon"]')
        const button = document.querySelector('[class*="syncButton"]')
        return {
          iconClass: icon ? icon.className : null,
          buttonClass: button ? button.className : null,
          text: (document.body.innerText || '').slice(0, 120)
        }
      })
      .catch((error) => ({ error: String(error) }))
    console.log(`[${label}] round=${round}`, JSON.stringify(info))
    await instance.window.waitForTimeout(5000)
  }
}

try {
  await a.window.waitForTimeout(8000)
  await probe('A', a)
  await probe('B', b)
} finally {
  await closeAll()
}
