#!/usr/bin/env node
/** 临时探针：确认输入框的键入保真度（哪些字符会丢）。 */
import { join } from 'node:path'
import { launchPackagedInstance } from './launch-packaged-dual.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { PERSISTENT_ROOT } from './paths.mjs'

const instance = await launchPackagedInstance({
  label: 'A',
  userDataDir: join(PERSISTENT_ROOT, 'instance-a')
})
const { window } = instance
await window.waitForTimeout(6000)
await navigateTo(window, '伙伴')
await window.waitForTimeout(1500)

const candidates = [
  '同步验证 0824M1，请只回复收到',
  '同步验证 0824M2 请只回复收到',
  '甲乙丙丁 0824M3 戊己庚辛',
  '同步验证 0824M4 请只回复收到'
]
for (const text of candidates) {
  const editor = window.locator('[contenteditable="true"]:visible').last()
  await editor.click()
  await window.keyboard.type(text, { delay: 15 })
  await window.waitForTimeout(400)
  const read = await editor.innerText()
  console.log('typed:', JSON.stringify(text), '→ read:', JSON.stringify(read))
  await editor.click()
  await window.keyboard.press('Control+A')
  await window.keyboard.press('Delete')
  await window.waitForTimeout(200)
}
await instance.close()
