import { join } from 'node:path'
import { S3_ACCESS_KEY, S3_BUCKET, S3_ENDPOINT, S3_PREFIX, S3_SECRET_KEY } from '../paths.mjs'
import { dismissOverlays } from './overlay.mjs'

/**
 * 自建 S3 配置与手动对齐（全部通过可见控件操作）。
 * 表单字段顺序：Endpoint / Bucket / Region / Path Prefix / Access Key / Secret Key。
 */
export async function selectS3Target(window) {
  const startedAt = Date.now()
  const overlay = await dismissOverlays(window)
  const s3Button = window.getByRole('button', { name: 'S3', exact: true })
  await s3Button.click()
  await window.waitForTimeout(400)
  return { elapsedMs: Date.now() - startedAt, overlayReason: overlay.reason }
}

/** 采集当前可见弹窗的结构（标题文案与按钮可用状态）。 */
export async function readDialogInfo(window) {
  return window.evaluate(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    return [...document.querySelectorAll('.baishou-app-content-overlay')]
      .filter(visible)
      .map((el) => ({
        cls: (el.className || '').toString().slice(0, 80),
        text: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160),
        buttons: [...el.querySelectorAll('button')]
          .filter(visible)
          .map((b) => ({ label: (b.textContent || '').trim(), disabled: !!b.disabled }))
      }))
  })
}

/** 记录真正挡在目标元素前面的节点（Playwright 命中判定失败的根因）。 */
export async function readBlockingElement(window, targetText) {
  return window.evaluate((text) => {
    const button = [...document.querySelectorAll('button')]
      .filter((b) => (b.textContent || '').trim() === text)
      .pop()
    if (!button) return null
    const rect = button.getBoundingClientRect()
    const cx = rect.x + rect.width / 2
    const cy = rect.y + rect.height / 2
    const hit = document.elementFromPoint(cx, cy)
    if (!hit) return { target: text, hit: null }
    return {
      target: text,
      hit: `${hit.tagName}.${(hit.className || '').toString().slice(0, 60)}`,
      pointerEvents: getComputedStyle(hit).pointerEvents,
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
    }
  }, targetText)
}

export async function fillS3Config(window, overrides = {}) {
  const config = {
    endpoint: S3_ENDPOINT,
    bucket: S3_BUCKET,
    region: 'us-east-1',
    path: S3_PREFIX,
    accessKey: S3_ACCESS_KEY,
    secretKey: S3_SECRET_KEY,
    ...overrides
  }
  const textInputs = window.locator('input[type="text"]:visible')
  const passwordInputs = window.locator('input[type="password"]:visible')
  const count = await textInputs.count()
  if (count < 4) throw new Error(`S3 表单输入框数量异常：text=${count}`)

  await textInputs.nth(0).fill(config.endpoint)
  await textInputs.nth(1).fill(config.bucket)
  await textInputs.nth(2).fill(config.region)
  await textInputs.nth(3).fill(config.path)
  await passwordInputs.nth(0).fill(config.accessKey)
  await passwordInputs.nth(1).fill(config.secretKey)
  return config
}

/**
 * 打开指定文本标签旁的开关（真实鼠标点击 Switch 的 label）。
 * packages/ui 的 Switch 把真实 input 隐藏（pointer-events:none），可点的只有它外层的 label。
 */
export async function enableSwitch(window, labelText) {
  const findLabel = (text) =>
    window.evaluateHandle((keyword) => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      for (const label of document.querySelectorAll('label')) {
        const input = label.querySelector(':scope > input[type="checkbox"]')
        if (!input) continue
        const owner = label.parentElement
        if (!((owner && owner.textContent) || '').includes(keyword)) continue
        if (!visible(label)) continue
        return label
      }
      return null
    }, text)

  const handle = (await findLabel(labelText)).asElement()
  if (!handle) throw new Error(`未找到「${labelText}」开关的可见控件`)

  const state = async () =>
    handle.evaluate((label) => {
      const input = label.querySelector(':scope > input[type="checkbox"]')
      return { checked: input.checked, disabled: input.disabled }
    })

  const before = await state()
  if (before.disabled) throw new Error(`「${labelText}」开关当前不可用（disabled）`)
  if (before.checked) return true

  const clickAt = async () => {
    await handle.scrollIntoViewIfNeeded()
    await handle.click({ timeout: 10000 })
    await window.waitForTimeout(500)
    const confirmButton = window.getByRole('button', { name: '确定', exact: true }).first()
    if (await confirmButton.isVisible().catch(() => false)) {
      await confirmButton.click()
      await window.waitForTimeout(800)
    }
  }

  await clickAt()
  if ((await state()).checked) return true

  // 嵌套 label 时点击开关本体可能被父级 label 反向抵消，改点文字区域
  const owner = await handle.evaluateHandle((label) => label.parentElement)
  const ownerEl = owner.asElement()
  if (ownerEl) {
    await ownerEl.click({ position: { x: 8, y: 8 }, timeout: 10000 }).catch(() => {})
    await window.waitForTimeout(500)
    if ((await state()).checked) return true
  }

  throw new Error(`点击后「${labelText}」开关仍未开启`)
}

/** 「文件同步」总开关：自建 S3/WebDAV 同步的启用入口。 */
export async function enableFileSyncSwitch(window) {
  return enableSwitch(window, '文件同步')
}

export async function saveS3Config(window) {
  await window.getByRole('button', { name: '保存配置' }).click()
  await window.waitForTimeout(800)
}

export async function testS3Connection(window) {
  await window.getByRole('button', { name: '测试连接' }).click()
  return waitForText(window, /(连接成功|测试成功|成功|失败|错误)/, 30000)
}

/**
 * 关掉残留的同步确认弹窗：同步完成后对话框仍留在页面上，
 * 它的遮罩会拦住下一次点击「同步」。
 *
 * 只点「取消/关闭/稍后处理/知道了」这类关闭语义的按钮，
 * 不点通用「确定」——那可能正好是确认覆盖的按钮。
 */
export async function closeLeftoverSyncDialogs(window) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const visibleOverlays = await window.evaluate(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      }
      return [...document.querySelectorAll('.baishou-app-content-overlay')].filter(visible).length
    })
    if (!visibleOverlays) return true
    const cancel = window
      .locator('.baishou-app-content-overlay')
      .getByRole('button', { name: /^(取消|关闭|稍后处理|知道了)$/ })
      .first()
    if (await cancel.isVisible().catch(() => false)) {
      await cancel.click({ timeout: 5000 }).catch(() => {})
    }
    await window.waitForTimeout(500)
  }
  return false
}

/** 读取渲染进程里最近一次同步记录（用于判断「这一轮同步开始了/结束了」）。 */
async function readLatestSyncEntry(window) {
  return window
    .evaluate(async () => {
      const logs = await window.api.incrementalSync.getSyncHistory(5)
      const list = Array.isArray(logs) ? logs : []
      const last = list[0]
      if (!last) return null
      return {
        stamp: String(last.startedAt ?? ''),
        completedAt: last.completedAt ?? null,
        outcome: last.outcome ?? null
      }
    })
    .catch(() => null)
}

/** 页面是否出现了「本地与云端已一致，无需同步」这类提示。 */
const UP_TO_DATE_HINT = /本地与云端已一致|无需同步/

async function readUpToDateHint(window) {
  const text = await window.evaluate(() => document.body.innerText || '')
  return UP_TO_DATE_HINT.test(text)
}

/**
 * 点击之前先把可能残留的「已一致」提示等掉，
 * 否则上一轮留下的提示会被误判成这一轮的结果。
 */
async function waitUpToDateHintGone(window, timeout = 8000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (!(await readUpToDateHint(window))) return true
    await window.waitForTimeout(500)
  }
  return false
}

/**
 * 手动同步：点击「同步配置」卡片内的「同步」按钮，
 * 若出现「确认同步」弹窗则点该弹窗里的确认按钮。
 *
 * 约定（对应复审要求）：
 * - 只点「预期弹窗」里的确认按钮，不点通用「确定」；
 * - 遇到未知遮罩：截图并中止本场景，不强行穿透；
 * - 记录挡住交互的元素、弹窗标题、按钮可用状态与本轮同步 ID，便于定位阻塞点。
 *
 * 返回 outcome：
 * - 'synced'    本轮有实际变更，同步历史里出现新一轮；
 * - 'upToDate'  本地与云端已一致，界面提示「无需同步」，没有新一轮（不是失败）；
 * - 'failed'    同步失败。
 */
export async function runManualSync(window, options = {}) {
  const { shotDir = null, tag = 'manual-sync', requireChanges = false } = options
  const startedAt = Date.now()
  const diagnostics = {
    dialogTitle: null,
    dialogButtons: [],
    syncId: null,
    blockedBy: null,
    blockingElement: null,
    elapsedMs: 0
  }

  const capture = async (name) => {
    if (!shotDir) return null
    const path = join(shotDir, `${name}.png`)
    await window.screenshot({ path }).catch(() => {})
    return path
  }

  // 1) 清场：只关掉关闭语义的弹窗；未知遮罩直接中止。
  const cleanup = await dismissOverlays(window)
  if (cleanup.reason === 'unknown-overlay') {
    diagnostics.blockedBy = cleanup.remaining
      .filter((item) => item.blocking)
      .map((item) => ({ cls: item.cls, text: item.text, buttons: item.buttons }))
    diagnostics.shot = await capture(`${tag}-unknown-overlay`)
    const error = new Error('存在未知遮罩，已截图并中止当前场景（不强行穿透）')
    error.diagnostics = diagnostics
    throw error
  }

  const before = await readLatestSyncEntry(window)
  const beforeStamp = before?.stamp ?? ''
  await waitUpToDateHintGone(window)
  const syncButton = window
    .locator('section')
    .getByRole('button', { name: '同步', exact: true })
    .last()
  const confirmDialogButton = () =>
    window
      .locator('.baishou-app-content-overlay')
      .getByRole('button', { name: /^确认同步/ })
      .first()

  let started = false
  let upToDate = false
  for (let attempt = 0; attempt < 3 && !started && !upToDate; attempt += 1) {
    // 设置页的「同步」按钮在内容卡下方，被顶栏 portal 宿主（pointer-events:none）盖住，
    // Playwright 的命中判定会一直判成被拦截；先滚到可见，再用 force 点（仍是真实鼠标事件）。
    await syncButton.scrollIntoViewIfNeeded().catch(() => {})
    try {
      await syncButton.click({ timeout: 4000 })
    } catch {
      await syncButton.click({ force: true, timeout: 6000 }).catch(() => {})
    }
    await window.waitForTimeout(1000)
    if (await confirmDialogButton().isVisible().catch(() => false)) {
      started = true
    } else {
      const now = await readLatestSyncEntry(window)
      if (now && now.stamp !== beforeStamp) {
        started = true
      } else if (await readUpToDateHint(window)) {
        // 计划没有变更：界面提示「本地与云端已一致，无需同步」，不会产生新一轮记录。
        upToDate = true
      }
    }
    if (!started && !upToDate) {
      // 点击没有生效：记录真正挡在前面的元素，供定位使用。
      diagnostics.blockingElement = await readBlockingElement(window, 'section 内的「同步」按钮')
      await closeLeftoverSyncDialogs(window)
      await window.waitForTimeout(400)
    }
  }

  if (upToDate) {
    diagnostics.elapsedMs = Date.now() - startedAt
    diagnostics.upToDateHint = true
    if (requireChanges) {
      const error = new Error('本轮同步没有变更（本地与云端已一致，无需同步）')
      error.diagnostics = diagnostics
      throw error
    }
    return { completed: true, failed: false, outcome: 'upToDate', text: '', diagnostics }
  }

  if (!started) {
    diagnostics.shot = await capture(`${tag}-sync-not-started`)
    const error = new Error('「同步」按钮点击后没有产生新的同步轮次')
    error.diagnostics = diagnostics
    throw error
  }

  // 2) 确认弹窗：只点「确认同步」，其它按钮只记录不点。
  const confirmSync = confirmDialogButton()
  if (await confirmSync.isVisible().catch(() => false)) {
    const dialogs = await readDialogInfo(window)
    const target = dialogs.find((item) => item.buttons.some((b) => /^确认同步/.test(b.label)))
    diagnostics.dialogTitle = target?.text ?? null
    diagnostics.dialogButtons = target?.buttons ?? []
    const confirmButton = target?.buttons.find((b) => /^确认同步/.test(b.label))
    if (!confirmButton) {
      diagnostics.shot = await capture(`${tag}-unexpected-dialog`)
      const error = new Error('弹窗里没有「确认同步」按钮，不做猜测性点击')
      error.diagnostics = diagnostics
      throw error
    }
    for (let i = 0; i < 60 && !(await confirmSync.isEnabled().catch(() => false)); i += 1) {
      await window.waitForTimeout(500)
    }
    if (!(await confirmSync.isEnabled().catch(() => false))) {
      diagnostics.shot = await capture(`${tag}-confirm-disabled`)
      const error = new Error('「确认同步」按钮始终不可用（可能仍有覆盖风险）')
      error.diagnostics = diagnostics
      throw error
    }
    await confirmSync.click()
  }

  // 3) 等本轮同步结束（以同步历史为准，不看页面文案）。
  const deadline = Date.now() + 180000
  let completed = false
  let failed = false
  let text = ''
  while (Date.now() < deadline) {
    const entry = await readLatestSyncEntry(window)
    if (entry && entry.stamp !== beforeStamp) {
      diagnostics.syncId = entry.stamp
      if (entry.outcome === 'failed' || entry.outcome === 'error') {
        failed = true
        break
      }
      if (entry.completedAt) {
        completed = true
        break
      }
    }
    text = await window.evaluate(() => document.body.innerText || '')
    if (/同步失败|同步出错|发生错误/.test(text)) {
      failed = true
      break
    }
    await window.waitForTimeout(1000)
  }
  // 同步完成后可能还留着「首次同步完成」这类提示弹窗：按提示语关掉，不做穿透。
  const cleanupAfter = await dismissOverlays(window)
  diagnostics.leftover = cleanupAfter.remaining?.filter((item) => item.blocking) ?? []
  diagnostics.elapsedMs = Date.now() - startedAt
  const outcome = failed ? 'failed' : completed ? 'synced' : 'unknown'
  return { completed, failed, outcome, text, diagnostics }
}

/** 等待页面上出现匹配文本（可观察条件，不用固定长睡眠）。 */
export async function waitForText(window, regex, timeout = 30000) {
  const deadline = Date.now() + timeout
  let last = ''
  while (Date.now() < deadline) {
    last = await window.evaluate(() => document.body.innerText || '')
    if (regex.test(last)) return last
    await window.waitForTimeout(500)
  }
  throw new Error(`等待文本超时（${timeout}ms）：${regex}\n页面文本尾部：${last.slice(-400)}`)
}
