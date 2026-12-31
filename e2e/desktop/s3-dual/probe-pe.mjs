import { launchDualInstances } from './launch-packaged-dual.mjs'
import { resolveRunPaths } from './paths.mjs'
const paths = resolveRunPaths('r19v5-20261224T1055')
const { a, closeAll } = await launchDualInstances({
  instanceA: paths.instanceA,
  instanceB: paths.instanceB
})
try {
  await a.window.waitForTimeout(4000)
  const info = await a.window.evaluate(() => {
    const host = document.querySelector('.baishou-app-content-overlay')
    const style = host ? getComputedStyle(host) : null
    const buttons = [...document.querySelectorAll('button')]
      .filter((b) => (b.textContent || '').trim() === '同步')
      .map((b) => {
        const r = b.getBoundingClientRect()
        return {
          title: b.getAttribute('title'),
          cls: (b.className || '').slice(0, 40),
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height)
        }
      })
    return {
      pe: style?.pointerEvents,
      pos: style?.position,
      z: style?.zIndex,
      childPE: host ? [...host.children].map((c) => getComputedStyle(c).pointerEvents) : [],
      buttons
    }
  })
  console.log(JSON.stringify(info, null, 2))
} finally {
  await closeAll()
}
