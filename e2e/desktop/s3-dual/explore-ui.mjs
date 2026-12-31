import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { PERSISTENT_ROOT, ensureDir } from './paths.mjs'

/**
 * UI 探索脚本：驱动打包版实例走完引导，然后导出主界面可交互元素清单。
 * 目的：为 Playwright 用例提供稳定的可访问名称/测试标识清单，避免盲写选择器。
 */
const runId = `explore-${Date.now()}`
const root = join(PERSISTENT_ROOT, 'e2e-runs', runId)
const reports = join(PERSISTENT_ROOT, 'test-reports', runId)
ensureDir(root)
ensureDir(reports)

const vaultDir = join(root, 'vault')
ensureDir(vaultDir)

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(root, 'instance-a')
})

const { app, window } = instance

// 系统目录对话框无法被 Playwright 直接操作，用主进程 mock 返回受控目录
await app.evaluate(async ({ dialog }, targetDir) => {
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetDir] })
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: targetDir })
}, vaultDir)

async function dumpInteractive(tag) {
  const items = await window.evaluate(() => {
    const out = []
    const nodes = document.querySelectorAll(
      'button, a, input, textarea, select, [role="button"], [role="textbox"], [data-testid]'
    )
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      const visible = rect.width > 0 && rect.height > 0
      out.push({
        tag: node.tagName.toLowerCase(),
        testid: node.getAttribute('data-testid') || null,
        role: node.getAttribute('role') || null,
        aria: node.getAttribute('aria-label') || null,
        placeholder: node.getAttribute('placeholder') || null,
        type: node.getAttribute('type') || null,
        text: (node.textContent || '').trim().slice(0, 40),
        visible
      })
    }
    return out
  })
  writeFileSync(join(reports, `${tag}.json`), JSON.stringify(items, null, 2), 'utf8')
  console.log(`[explore] ${tag}: ${items.length} 个元素，已写入 ${join(reports, `${tag}.json`)}`)
  return items
}

try {
  await window.waitForLoadState('domcontentloaded')
  console.log(`[explore] 初始地址：${window.url()}`)
  await dumpInteractive('01-onboarding')

  await window.screenshot({ path: join(reports, '01-onboarding.png') })

  await window.waitForSelector('button', { timeout: 30000 })

  // 逐步推进引导页：优先选定存储路径，再逐步下一步
  let idle = 0
  for (let step = 0; step < 20; step++) {
    const url = window.url()
    if (!url.includes('/welcome')) break
    const action = await window.evaluate(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      const buttons = [...document.querySelectorAll('button')].filter(visible)
      const byText = (re) => buttons.find((b) => re.test(b.textContent || ''))

      // 昵称是受控输入，必须走原生 setter 才能触发 React 状态更新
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
      const finish = byText(/开启白守之旅|完成|开始使用|进入/i)
      if (finish) {
        finish.click()
        return 'finish'
      }
      const changePath = byText(/更改存储路径|存储路径|选择目录|选择位置/)
      if (changePath) {
        changePath.click()
        return 'change-path'
      }
      return 'none'
    })
    console.log(`[explore] 引导第 ${step + 1} 步：${action}`)
    await window.waitForTimeout(700)
    if (action === 'none') {
      idle += 1
      if (idle >= 4) break
      continue
    }
    idle = 0
  }

  console.log(`[explore] 引导后地址：${window.url()}`)
  await dumpInteractive('02-after-onboarding')
  await window.screenshot({ path: join(reports, '02-after-onboarding.png') })
} finally {
  await instance.close()
}
