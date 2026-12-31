/**
 * helpers/switch.mjs 的单元测试（虚拟时钟：等待用真实定时器但时间很短）。
 *
 * 覆盖复审要求的五种情形：
 * - on → off
 * - off → on
 * - 已在目标态
 * - 控件消失
 * - 点击无效（主进程不回执）
 */
import assert from 'node:assert/strict'
import { readSwitchState, setSwitchState } from './switch.mjs'

/** 造一个最小可用的 window 桩：只实现 helper 用到的三个能力。 */
function makeWindow(state) {
  return {
    state,
    async evaluate(fn) {
      const src = fn.toString()
      if (src.includes('baishou-app-content-overlay')) return []
      if (src.includes('checkbox')) {
        if (!state.present) return null
        return { checked: state.checked, disabled: state.disabled, point: { x: 10, y: 10 } }
      }
      return null
    },
    mouse: {
      async click() {
        state.clicks += 1
        if (state.onClick) state.onClick(state)
      }
    },
    async waitForTimeout(ms) {
      await new Promise((resolve) => setTimeout(resolve, ms))
    }
  }
}

const cases = []

cases.push({
  name: 'on → off：目标为关闭时读到 false 属于成功',
  async run() {
    const state = { present: true, checked: true, disabled: false, clicks: 0, onClick: (s) => { s.checked = false } }
    const result = await setSwitchState(makeWindow(state), '前台定时检查', false, { timeoutMs: 2000, pollMs: 20 })
    assert.equal(result.actual, false)
    assert.equal(result.desired, false)
    assert.equal(result.matched, true)
    assert.equal(result.reason, 'ok')
    assert.equal(state.clicks, 1)
  }
})

cases.push({
  name: 'off → on：目标为开启时读到 true 属于成功',
  async run() {
    const state = { present: true, checked: false, disabled: false, clicks: 0, onClick: (s) => { s.checked = true } }
    const result = await setSwitchState(makeWindow(state), '此设备自动同步 S3', true, { timeoutMs: 2000, pollMs: 20 })
    assert.equal(result.actual, true)
    assert.equal(result.matched, true)
    assert.equal(result.reason, 'ok')
    assert.equal(state.clicks, 1)
  }
})

cases.push({
  name: '已在目标态：不点击，直接判定为命中',
  async run() {
    const state = { present: true, checked: true, disabled: false, clicks: 0, onClick: null }
    const result = await setSwitchState(makeWindow(state), '前台定时检查', true, { timeoutMs: 2000, pollMs: 20 })
    assert.equal(result.reason, 'already')
    assert.equal(result.matched, true)
    assert.equal(state.clicks, 0)
  }
})

cases.push({
  name: '控件消失：单独报告 missing，不当成 false',
  async run() {
    const state = { present: false, checked: false, disabled: false, clicks: 0, onClick: null }
    const result = await setSwitchState(makeWindow(state), '前台定时检查', false, { timeoutMs: 2000, pollMs: 20 })
    assert.equal(result.reason, 'missing')
    assert.equal(result.actual, null)
    assert.equal(result.matched, false)
  }
})

cases.push({
  name: '控件不可用：单独报告 disabled',
  async run() {
    const state = { present: true, checked: true, disabled: true, clicks: 0, onClick: null }
    const result = await setSwitchState(makeWindow(state), '前台定时检查', false, { timeoutMs: 2000, pollMs: 20 })
    assert.equal(result.reason, 'disabled')
    assert.equal(result.matched, false)
    assert.equal(state.clicks, 0)
  }
})

cases.push({
  name: '点击无效：报告 timeout，且不再补点',
  async run() {
    const state = { present: true, checked: true, disabled: false, clicks: 0, onClick: null }
    const result = await setSwitchState(makeWindow(state), '前台定时检查', false, { timeoutMs: 300, pollMs: 20 })
    assert.equal(result.reason, 'timeout')
    assert.equal(result.actual, true)
    assert.equal(result.matched, false)
    assert.equal(state.clicks, 1)
  }
})

cases.push({
  name: '只读状态：missing 与 ok 分别返回',
  async run() {
    const missing = await readSwitchState(makeWindow({ present: false, checked: false, disabled: false }), '前台定时检查')
    assert.deepEqual(missing, { label: '前台定时检查', actual: null, reason: 'missing' })
    const ok = await readSwitchState(makeWindow({ present: true, checked: true, disabled: false }), '前台定时检查')
    assert.deepEqual(ok, { label: '前台定时检查', actual: true, reason: 'ok' })
  }
})

let failed = 0
for (const testCase of cases) {
  try {
    await testCase.run()
    console.log(`[PASS] ${testCase.name}`)
  } catch (error) {
    failed += 1
    console.log(`[FAIL] ${testCase.name}：${error instanceof Error ? error.message : String(error)}`)
  }
}
console.log(`[unit] ${cases.length - failed} 通过 / ${failed} 失败`)
process.exit(failed ? 1 : 0)
