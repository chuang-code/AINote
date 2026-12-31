/**
 * 首次引导的 UI 自动化（走可见控件与真实点击）。
 *
 * 说明：系统目录对话框属于 OS 交互，Playwright 无法直接操作，
 * 由主进程 mock 返回受控目录；除此之外全部通过可见控件完成。
 */

export const ONBOARDING_NICKNAME_PLACEHOLDER = '怎么称呼你？'

async function visibleButtons(window) {
  return window.evaluate(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    return [...document.querySelectorAll('button')].filter(visible).map((b) => ({
      text: (b.textContent || '').trim(),
      el: b
    }))
  })
}

/**
 * 等待应用进入可用状态。
 *
 * 打包版启动后 URL 会先经过 about:blank 再落到 /welcome 或主界面，
 * 直接判断「URL 不含 /welcome」会在页面还没跳转时误判成已完成引导。
 */
export async function waitForAppReady(window, { timeout = 60000 } = {}) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const url = window.url()
    if (url.includes('/welcome')) return 'welcome'
    const ready = await window
      .evaluate(() => !!document.body && document.body.children.length > 0)
      .catch(() => false)
    if (ready && !url.startsWith('about:')) return 'app'
    await window.waitForTimeout(400)
  }
  throw new Error('应用未在超时时间内进入可用状态')
}

/** 完成首次引导：语言 → 昵称 → 下一步 → 开启白守之旅。 */
export async function completeOnboarding(window, { timeout = 60000 } = {}) {
  await waitForAppReady(window, { timeout })
  const deadline = Date.now() + timeout
  let idle = 0
  while (Date.now() < deadline) {
    if (!window.url().includes('/welcome')) return true
    const action = await window.evaluate(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      const buttons = [...document.querySelectorAll('button')].filter(visible)
      const byText = (re) => buttons.find((b) => re.test(b.textContent || ''))

      const nickname = document.querySelector('input[placeholder="怎么称呼你？"]')
      if (nickname && !nickname.value) {
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          'value'
        ).set
        setter.call(nickname, '测试伙伴')
        nickname.dispatchEvent(new Event('input', { bubbles: true }))
        nickname.dispatchEvent(new Event('change', { bubbles: true }))
        return 'fill-nickname'
      }
      const language = byText(/^简体中文/)
      if (language && !/✓/.test(language.textContent || '')) {
        language.click()
        return 'pick-language'
      }
      const next = byText(/^下一步$|继续/)
      if (next) {
        next.click()
        return 'next'
      }
      const finish = byText(/开启白守之旅|完成|开始使用/i)
      if (finish) {
        finish.click()
        return 'finish'
      }
      return 'none'
    })
    await window.waitForTimeout(600)
    if (action === 'none') {
      idle += 1
      if (idle >= 5) break
      continue
    }
    idle = 0
  }
  return !window.url().includes('/welcome')
}

/** 让主进程的系统对话框返回受控目录（目录选择的 OS 交互补偿）。 */
export async function mockNativeDialogs(app, targetDir) {
  await app.evaluate(async ({ dialog }, dir) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: dir })
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false })
  }, targetDir)
}
