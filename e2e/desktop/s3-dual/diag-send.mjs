#!/usr/bin/env node
/** 诊断：发送后消息为何没有落库（真实界面）。 */
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const text = process.argv[2] || '同步验证 0824P1，请只回复收到'

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(PERSISTENT_ROOT, 'instance-a')
})
const { window } = instance
await window.waitForTimeout(8000)
await window.bringToFront().catch(() => {})

async function dump(tag) {
  const info = await window.evaluate(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const editors = [...document.querySelectorAll('[contenteditable="true"]')].map((el, i) => ({
      i,
      visible: visible(el),
      role: el.getAttribute('role'),
      text: (el.innerText || '').slice(0, 80),
      cls: el.className?.toString?.().slice(0, 60)
    }))
    const areas = [...document.querySelectorAll('textarea')].map((el, i) => ({
      i,
      visible: visible(el),
      ph: el.getAttribute('placeholder'),
      value: (el.value || '').slice(0, 60)
    }))
    const buttons = [...document.querySelectorAll('button')].map((b) => ({
      label: b.getAttribute('aria-label') || b.getAttribute('title') || (b.innerText || '').trim(),
      disabled: b.disabled,
      visible: visible(b)
    })).filter((b) => /发送|停止/.test(b.label || ''))
    return { editors, areas, buttons, bodyTail: (document.body.innerText || '').slice(-400) }
  })
  console.log(`\n--- ${tag} ---`)
  console.log(JSON.stringify(info, null, 1))
}

await dismissOverlays(window)
await navigateTo(window, '伙伴')
await window.waitForTimeout(1500)
await dump('伙伴页初始')

const newChat = window.getByRole('button', { name: /新建对话|新对话/ }).first()
if (await newChat.isVisible().catch(() => false)) {
  await newChat.click()
  await window.waitForTimeout(2000)
}
await dump('新建对话后')

const editor = window.locator('[role="textbox"][contenteditable="true"]:visible').last()
const count = await editor.count()
console.log('role=textbox 编辑器数量:', count)
await editor.click()
await window.keyboard.type(text, { delay: 20 })
await window.waitForTimeout(800)
await dump('输入后')

await window.getByRole('button', { name: '发送', exact: true }).click().catch((e) => console.log('点击发送失败:', e.message))
await window.waitForTimeout(6000)
await dump('发送后')
await window.screenshot({ path: join(PERSISTENT_ROOT, 'test-reports', 'diag-send.png') })
await instance.close()
