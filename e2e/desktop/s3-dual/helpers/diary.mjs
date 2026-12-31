/**
 * 日记页面的真实界面操作：新建日记、观察是否可见。
 * 全部通过可见控件与真实键盘输入完成。
 */
import { navigateTo } from './navigation.mjs'
import { dismissOverlays } from './overlay.mjs'

/** 在日记页新建一篇日记并保存。 */
export async function createDiary(window, { title, body }) {
  await dismissOverlays(window)
  await navigateTo(window, '日记')
  await window.getByRole('button', { name: '写日记', exact: true }).click()
  await window.waitForTimeout(1500)

  const titleField = window
    .locator('input[placeholder*="添加标题"], [contenteditable][placeholder*="添加标题"]')
    .first()
  await titleField.click()
  await window.keyboard.type(title, { delay: 10 })

  const editor = window.locator('[contenteditable="true"]').last()
  await editor.click()
  await window.keyboard.type(body, { delay: 10 })

  await window.getByRole('button', { name: '保存', exact: true }).click()
  await window.waitForTimeout(1500)
  return { title, body }
}

/** 观察当前页面上是否已经能看到某个标题（不做任何刷新/切页）。 */
export async function waitForDiaryVisible(window, title, timeout = 60000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const visible = await window.evaluate((text) => {
      const body = document.body.innerText || ''
      return body.includes(text)
    }, title)
    if (visible) return true
    await window.waitForTimeout(1000)
  }
  return false
}

/** 读取当前页面可见文本（用于记录观察结果，不含私密数据）。 */
export async function readPageText(window, max = 2000) {
  return window.evaluate((limit) => {
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').trim()
    return text.slice(0, limit)
  }, max)
}
