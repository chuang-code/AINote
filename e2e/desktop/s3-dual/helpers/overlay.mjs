/**
 * 全局浮层处理。
 *
 * 约定：
 * - 只处理「真正挡住内容」的可见遮罩：有可见文案或可见按钮的才算；
 *   顶栏冲突 portal 宿主（.baishou-app-content-overlay，pointer-events:none、始终存在）
 *   不算遮罩，不能因为它存在就每次都白等一轮；
 * - 返回结构化结果，说明处理了哪些、剩下哪些、为什么退出，调用方据此决定是否中止场景。
 */
/**
 * 默认只点「明确是关闭语义」的按钮。
 * 不点通用的「确定」：确认覆盖类弹窗的确定键会真的执行覆盖动作。
 * 只有文案明确是「完成/成功」这类提示语的弹窗，才允许点它的「确定」。
 */
const DEFAULT_ALLOW = ['关闭', '知道了', '稍后处理', '稍后']

/** 可以点「确定」的提示类弹窗文案。 */
const BENIGN_TEXT = /(完成|成功|已保存|已生效|提示)/

/** 冲突抽屉是预期内的弹窗：它的关闭按钮只有图标，没有可访问名称，只能按结构定位。 */
const CONFLICT_DRAWER_TEXT = /待处理冲突/

/** 列出页面上所有可见遮罩及其按钮。 */
export async function inspectOverlays(window) {
  return window.evaluate(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const style = getComputedStyle(el)
      return style.visibility !== 'hidden' && style.display !== 'none'
    }
    return [...document.querySelectorAll('.baishou-app-content-overlay')].map((el) => {
      const rect = el.getBoundingClientRect()
      const buttons = [...el.querySelectorAll('button')]
        .filter(visible)
        .map((b) => ({
          label: (b.textContent || '').trim() || b.getAttribute('aria-label') || '',
          disabled: !!b.disabled
        }))
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim()
      return {
        cls: (el.className || '').toString(),
        text: text.slice(0, 200),
        buttons,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        /** 没有文案也没有按钮的宿主容器不算遮罩。 */
        blocking: text.length > 0 || buttons.length > 0
      }
    })
  })
}

/**
 * 关闭挡路的浮层。
 * @returns {{dismissed:Array, remaining:Array, reason:string, elapsedMs:number}}
 */
export async function dismissOverlays(
  window,
  { allow = DEFAULT_ALLOW, timeoutMs = 5000, intervalMs = 400 } = {}
) {
  const startedAt = Date.now()
  const dismissed = []
  const deadline = startedAt + timeoutMs
  while (Date.now() < deadline) {
    const overlays = await inspectOverlays(window)
    const blocking = overlays.filter((item) => item.blocking)
    if (blocking.length === 0) {
      return {
        dismissed,
        remaining: overlays,
        reason: 'clear',
        elapsedMs: Date.now() - startedAt
      }
    }
    let acted = false
    for (const overlay of blocking) {
      // 冲突抽屉：预期内的弹窗，按结构点它头部的关闭按钮
      if (CONFLICT_DRAWER_TEXT.test(overlay.text)) {
        const closeButton = window
          .locator('.baishou-app-content-overlay [role="dialog"] header button')
          .first()
        if (await closeButton.isVisible().catch(() => false)) {
          await closeButton.click({ timeout: 5000 }).catch(() => {})
          dismissed.push({
            label: '冲突抽屉关闭',
            kind: 'close',
            from: overlay.cls.slice(0, 60),
            text: overlay.text.slice(0, 80)
          })
          acted = true
          continue
        }
      }
      let target = overlay.buttons.find((b) => allow.some((label) => b.label.includes(label)))
      let kind = 'close'
      if (!target) {
        const ok = overlay.buttons.find((b) => /^确定$|^OK$/i.test(b.label))
        if (ok && BENIGN_TEXT.test(overlay.text)) {
          target = ok
          kind = 'benign-ok'
        }
      }
      if (!target || target.disabled) continue
      const button = window
        .locator('.baishou-app-content-overlay button')
        .filter({ hasText: target.label })
        .first()
      if (await button.isVisible().catch(() => false)) {
        await button.click({ timeout: 5000 }).catch(() => {})
        dismissed.push({ label: target.label, kind, from: overlay.cls.slice(0, 60), text: overlay.text.slice(0, 80) })
        acted = true
      }
    }
    if (!acted) {
      return {
        dismissed,
        remaining: blocking,
        reason: 'unknown-overlay',
        elapsedMs: Date.now() - startedAt
      }
    }
    await window.waitForTimeout(intervalMs)
  }
  return {
    dismissed,
    remaining: await inspectOverlays(window),
    reason: 'timeout',
    elapsedMs: Date.now() - startedAt
  }
}
