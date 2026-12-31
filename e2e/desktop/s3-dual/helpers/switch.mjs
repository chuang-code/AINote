/**
 * 开关定位与切换。
 *
 * 约定：setSwitchState 永远返回结构化结果，调用方按 actual === desired 判定，
 * 不允许用真值当成功——「目标是关闭」时读到 false 才是成功。
 *
 * reason 取值：
 * - ok        点击后界面读数已等于目标值
 * - already   一开始就等于目标值
 * - missing   页面上找不到这个开关控件
 * - disabled  控件存在但不可用
 * - timeout   点击后主进程回执超时，界面读数没变
 */
import { dismissOverlays } from './overlay.mjs'

/** 在页面里按 label 文案定位含复选框的 label，返回勾选状态与可点击坐标。 */
export function locateSwitch(window, keyword) {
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
      // 先滚到可视区再量坐标，否则鼠标点击会落到视口之外。
      label.scrollIntoView({ block: 'center', behavior: 'instant' })
      const input = label.querySelector('input[type="checkbox"]')
      const rect = label.getBoundingClientRect()
      // 只点外层 label 自身的文字区域：点到内层 Switch 的轨道会触发两层 label 的激活行为，
      // 开关被切两次等于没切。
      const point = (() => {
        const options = [
          { x: rect.x + 6, y: rect.y + Math.min(10, rect.height / 2) },
          { x: rect.x + 3, y: rect.y + 3 }
        ]
        for (const option of options) {
          const hit = document.elementFromPoint(option.x, option.y)
          if (hit && label.contains(hit) && !hit.closest('input')) return option
        }
        return { x: rect.x + 3, y: rect.y + 3 }
      })()
      return { checked: !!input.checked, disabled: !!input.disabled, point }
    }
    // 优先匹配「label 自身文案 = 关键字」：触发器开关的父级里塞着全部开关文案。
    for (const label of candidates) {
      if ((label.textContent || '').trim() === kw) return pick(label)
    }
    for (const label of candidates) {
      if (((label.parentElement?.textContent) || '').trim() === kw) return pick(label)
    }
    return null
  }, keyword)
}

/** 只读开关状态，不点击。 */
export async function readSwitchState(window, labelText) {
  const info = await locateSwitch(window, labelText)
  if (!info) return { label: labelText, actual: null, reason: 'missing' }
  return { label: labelText, actual: info.checked, reason: 'ok' }
}

/**
 * 把开关切到目标状态。
 * @returns {{label:string,desired:boolean,actual:boolean|null,matched:boolean,reason:string,elapsedMs:number}}
 */
export async function setSwitchState(window, labelText, desired, options = {}) {
  const { timeoutMs = 15000, pollMs = 500 } = options
  const startedAt = Date.now()
  const result = {
    label: labelText,
    desired,
    actual: null,
    matched: false,
    reason: 'unknown',
    elapsedMs: 0
  }
  const finish = (reason) => {
    result.reason = reason
    result.elapsedMs = Date.now() - startedAt
    result.matched = result.actual === desired
    return result
  }

  await dismissOverlays(window)
  let info = await locateSwitch(window, labelText)
  if (!info) {
    result.actual = null
    return finish('missing')
  }
  if (info.disabled) {
    result.actual = info.checked
    return finish('disabled')
  }
  if (info.checked === desired) {
    result.actual = info.checked
    return finish('already')
  }

  // 点 label 的文字区域：只有外层 label 的激活行为会触发，嵌套的 Switch label 不会被激活，
  // 因此不会出现双切换把开关又切回去。
  await window.mouse.click(info.point.x, info.point.y)
  // 界面上的勾选状态要等主进程回执后才刷新（回执慢时可能超过 1 秒），
  // 这里只等读数变化，不再补点，避免把开关切回去。
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await window.waitForTimeout(pollMs)
    info = await locateSwitch(window, labelText)
    if (!info) {
      result.actual = null
      return finish('missing')
    }
    result.actual = info.checked
    if (info.checked === desired) return finish('ok')
  }
  return finish('timeout')
}
