/** 通过可见导航项点击切换页面（不使用 hash 直跳，尽量贴近用户操作）。 */
export async function navigateTo(window, text, { timeout = 15000 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const clicked = await window.evaluate((target) => {
      const nodes = [...document.querySelectorAll('span,div,button,a,li')].filter(
        (node) => (node.textContent || '').trim() === target
      )
      for (const node of nodes) {
        let el = node
        for (let depth = 0; depth < 4 && el; depth += 1, el = el.parentElement) {
          const style = window.getComputedStyle(el)
          if (el.tagName === 'BUTTON' || el.tagName === 'A' || style.cursor === 'pointer') {
            el.click()
            return true
          }
        }
      }
      return false
    }, text)
    if (!clicked) {
      await window.waitForTimeout(400)
      continue
    }
    await window.waitForTimeout(900)
    const stillSame = await window.evaluate((target) => {
      const active = document.querySelector('[aria-current="page"], [aria-selected="true"]')
      return active ? (active.textContent || '').trim() === target : false
    }, text)
    if (!stillSame) return true
  }
  throw new Error(`未能导航到「${text}」`)
}

/** 读取当前页面可见文本片段，用于断言页面确实切换了。 */
export async function visibleTextSample(window, max = 400) {
  return window.evaluate((limit) => {
    const text = (document.body.innerText || '').replace(/\s+/g, ' ').trim()
    return text.slice(0, limit)
  }, max)
}
