import { join } from 'node:path'
import { setSwitchState } from '../helpers/switch.mjs'
import { navigateTo } from '../helpers/navigation.mjs'
import { dismissOverlays } from '../helpers/overlay.mjs'
import {
  findDownloadLog,
  findUploadLog,
  openConflictDrawer,
  openSyncOverview,
  openSyncSettings,
  readDrawerText,
  readJournal,
  readOverviewText,
  readPending,
  sleep,
  waitFor,
  writeJournal
} from '../helpers/scenario-kit.mjs'
import { runManualSync } from '../helpers/s3-config.mjs'

/**
 * 场景 R24：第 24 次包的定向复测。
 *
 * 覆盖：
 * 1. 右上角同步详情浮层：鼠标逐步下移/斜移进入浮层后仍可点「处理冲突」「同步历史」；
 *    待处理角标常驻，历史入口直达「同步概况」。
 * 2. 冲突去重与保护范围：3 条冲突多次轮询仍是 3 条；只暂停冲突对象，
 *    第 4 篇普通日记照常跨端同步。
 * 3. 处理冲突期间云端再次更新：过期提交被拒绝、本机内容不被覆盖、重新比较显示第三版。
 * 4. 日记历史版本来源标识：本机编辑 / S3 同步 / 手动合并。
 * 5. 裁决后的后续同步确认框：挂起冲突不承诺覆盖，也不计入「本次将变更」。
 *
 * 全部使用合成文件与唯一短标记，不调用任何在线模型。
 */

const CONFLICT_DATES = ['2021-07-01', '2021-07-02', '2021-07-03']
const NORMAL_DATE = '2021-07-04'
const ALL_DATES = [...CONFLICT_DATES, NORMAL_DATE]

/** 从「同步概况」的历史明细里打开某一天的日记。 */
async function openDiaryFromOverview(window, date, { maxRows = 8 } = {}) {
  // 后续同步的完成弹窗可能晚于上一步出现，导航前再清一次挡路的浮层。
  await dismissOverlays(window)
  await openSyncOverview(window)
  const entry = window.locator(`li:has(span[title$="${date}.md"])`).last()
  // 历史行是 li 下的按钮；筛选区的下拉触发器也有 aria-expanded，必须排除。
  const rows = window.locator('li > button[aria-expanded]')
  const count = await rows.count()
  for (let i = 0; i < Math.min(count, maxRows); i += 1) {
    if ((await entry.count()) > 0) {
      const open = entry.getByRole('button', { name: '打开日记' }).first()
      if (await open.isVisible().catch(() => false)) {
        await open.click({ timeout: 15000 })
        await window.waitForTimeout(2500)
        return true
      }
    }
    const row = rows.nth(i)
    if ((await row.getAttribute('aria-expanded')) !== 'true') {
      await row.click({ timeout: 10000 }).catch(() => {})
      await window.waitForTimeout(700)
    }
  }
  if ((await entry.count()) > 0) {
    const open = entry.getByRole('button', { name: '打开日记' }).first()
    if (await open.isVisible().catch(() => false)) {
      await open.click({ timeout: 15000 })
      await window.waitForTimeout(2500)
      return true
    }
  }
  return false
}

/** 打开日记编辑页的「历史版本」并读取弹窗文本。 */
async function readDiaryHistoryText(window, { shotDir = null, shotName = null } = {}) {
  const button = window.getByRole('button', { name: '历史版本' }).first()
  if (!(await button.isVisible().catch(() => false))) return ''
  await button.click({ timeout: 15000 })
  await window.waitForTimeout(2500)
  const text = await window.evaluate(() => (document.body.innerText || '').replace(/\u00a0/g, ' '))
  await shoot(window, shotDir, shotName)
  // 历史弹窗的关闭键只有图标、没有文字，只能按 aria-label 找；不关掉会挡住后续的真实点击。
  const closers = window.locator('.baishou-app-content-overlay button[aria-label="关闭"]')
  const total = await closers.count()
  for (let i = 0; i < total; i += 1) {
    const closer = closers.nth(i)
    if (await closer.isVisible().catch(() => false)) {
      await closer.click({ timeout: 5000 }).catch(() => {})
      await window.waitForTimeout(600)
      break
    }
  }
  return text
}

function countOf(text, needle) {
  return (text.split(needle).length - 1)
}

/** 取证截图：只记录合成界面状态，失败不影响断言。 */
async function shoot(window, shotDir, name) {
  if (!shotDir || !name) return null
  const path = join(shotDir, `${name}.png`)
  await window.screenshot({ path }).catch(() => {})
  return path
}

export async function run(ctx) {
  const { report, b, shotDir, runId } = ctx
  const a = ctx.a

  /* ── 0) 两端关闭自动同步，控制上传顺序 ── */
  for (const [label, instance] of [['a', a], ['b', b]]) {
    report.begin(`关闭 ${label} 端自动同步`)
    await openSyncSettings(instance.window)
    const off = await setSwitchState(instance.window, '此设备自动同步 S3', false)
    report.step(`关闭自动同步：actual=${off.actual} desired=${off.desired} reason=${off.reason}`, off)
    if (!off.matched) {
      report.blocked(`R24 前置条件-${label}`, '自动同步为关闭（actual === desired）', `reason=${off.reason}`, off)
      return
    }
    report.pass(`R24 自动同步已关闭-${label}`, '自动同步读数为关闭', `actual=${off.actual}`, off)
    report.end(`关闭 ${label} 端自动同步`)
  }

  /* ── 1) 四篇共同祖先 ── */
  report.begin('建立四篇共同祖先')
  const baseMark = Date.now()
  for (const date of ALL_DATES) writeJournal(a.userDataDir, date, `共同内容 ${date} ${runId}`)
  const aBase = await runManualSync(a.window, { shotDir, tag: 'r24-upload-base' })
  if (!aBase.completed) {
    report.blocked('R24 共同祖先', 'A 端手动同步完成', '手动同步未完成', aBase.diagnostics)
    return
  }
  for (const date of ALL_DATES) {
    await waitFor(() => findUploadLog(a.userDataDir, `${date}.md`, baseMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `A 上传 ${date}`
    })
  }
  await openSyncSettings(b.window)
  const bBase = await runManualSync(b.window, { shotDir, tag: 'r24-download-base' })
  if (!bBase.completed) {
    report.blocked('R24 共同祖先', 'B 端手动同步完成', '手动同步未完成', bBase.diagnostics)
    return
  }
  for (const date of ALL_DATES) {
    await waitFor(() => findDownloadLog(b.userDataDir, `${date}.md`, baseMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `B 下载 ${date}`
    })
  }
  const baseReady = ALL_DATES.every(
    (date) => readJournal(b.userDataDir, date) === readJournal(a.userDataDir, date)
  )
  report.assert('R24 共同祖先就绪', '四篇日记在两端一致', baseReady, baseReady ? '四篇一致' : '两端内容不一致')
  report.end('四篇共同祖先就绪')

  /* ── 2) 制造三个冲突 ── */
  report.begin('制造三个冲突')
  const editMark = Date.now()
  for (const date of CONFLICT_DATES) {
    writeJournal(a.userDataDir, date, `共同内容 ${date} ${runId}\n末段 MARKA ${runId}`)
    writeJournal(b.userDataDir, date, `共同内容 ${date} ${runId}\n末段 MARKB ${runId}`)
  }
  const bEdit = await runManualSync(b.window, { shotDir, tag: 'r24-b-upload-edit' })
  if (!bEdit.completed) {
    report.blocked('R24 制造冲突', 'B 端手动同步完成', '手动同步未完成', bEdit.diagnostics)
    return
  }
  for (const date of CONFLICT_DATES) {
    await waitFor(() => findUploadLog(b.userDataDir, `${date}.md`, editMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `B 上传 ${date}`
    })
  }
  await openSyncSettings(a.window)
  const aEdit = await runManualSync(a.window, { shotDir, tag: 'r24-a-conflict' })
  if (!aEdit.completed) {
    report.blocked('R24 制造冲突', 'A 端手动同步完成', '手动同步未完成', aEdit.diagnostics)
    return
  }
  await sleep(3000)
  const pendingFirst = readPending(a.userDataDir)
  const hits = CONFLICT_DATES.filter((date) =>
    pendingFirst.some((item) => String(item.path || '').endsWith(`${date}.md`))
  )
  report.assert('R24 三个冲突同时挂起', '同时产生 3 个待裁决冲突', hits.length === 3, `命中 ${hits.length} / 3（${hits.join(',')}）`)
  report.end('三个冲突已挂起')

  /* ── 3) 去重：多轮轮询仍是 3 条，事件标识与首次发现时间不变 ── */
  report.begin('重复轮询去重')
  const firstSnapshot = pendingFirst.map((item) => ({
    path: item.path,
    eventId: item.eventId,
    firstDetectedAt: item.firstDetectedAt
  }))
  for (let round = 0; round < 2; round += 1) {
    await openSyncSettings(a.window)
    const again = await runManualSync(a.window, { shotDir, tag: `r24-a-repoll-${round}` })
    if (!again.completed) {
      report.blocked('R24 重复轮询', 'A 端手动同步完成', '手动同步未完成', again.diagnostics)
      return
    }
    await sleep(2000)
  }
  await openSyncOverview(a.window)
  for (let i = 0; i < 2; i += 1) {
    await a.window.getByRole('button', { name: '刷新', exact: true }).first().click().catch(() => {})
    await a.window.waitForTimeout(1200)
  }
  const pendingAfterPolls = readPending(a.userDataDir)
  const stableIds =
    pendingAfterPolls.length === 3 &&
    firstSnapshot.every((prev) => {
      const current = pendingAfterPolls.find((item) => item.path === prev.path)
      return (
        Boolean(current) &&
        current.eventId === prev.eventId &&
        current.firstDetectedAt === prev.firstDetectedAt
      )
    })
  report.assert(
    'R24 重复轮询不新增待办',
    '多轮同步与刷新后仍是 3 条，事件标识与首次发现时间不变',
    stableIds,
    `轮询后 ${pendingAfterPolls.length} 条，标识稳定=${stableIds}`
  )
  const overviewAfterPolls = await readOverviewText(a.window)
  report.assert(
    'R24 概况仍显示 3 条',
    '同步概况仍显示待处理冲突（3）',
    /待处理冲突（\s*3\s*）/.test(overviewAfterPolls) && /待处理对象（\s*3\s*）/.test(overviewAfterPolls),
    /待处理冲突（\s*3\s*）/.test(overviewAfterPolls) ? '显示 3 条' : '未显示 3 条'
  )
  await shoot(a.window, shotDir, 'r24-01-overview-pending-3')
  report.end('重复轮询去重')

  /* ── 4) 保护范围：只暂停冲突对象，第 4 篇普通日记照常同步 ── */
  report.begin('冲突期间其余日记照常同步')
  const normalMark = Date.now()
  writeJournal(b.userDataDir, NORMAL_DATE, `共同内容 ${NORMAL_DATE} ${runId}\nB 端新增 ${runId}`)
  await openSyncSettings(b.window)
  const bNormal = await runManualSync(b.window, { shotDir, tag: 'r24-b-upload-normal' })
  if (!bNormal.completed) {
    report.blocked('R24 其余日记同步', 'B 端手动同步完成', '手动同步未完成', bNormal.diagnostics)
    return
  }
  await waitFor(() => findUploadLog(b.userDataDir, `${NORMAL_DATE}.md`, normalMark - 3000), {
    timeout: 120000,
    interval: 500,
    label: `B 上传 ${NORMAL_DATE}`
  })
  await openSyncSettings(a.window)
  const aNormal = await runManualSync(a.window, { shotDir, tag: 'r24-a-download-normal' })
  if (!aNormal.completed) {
    report.blocked('R24 其余日记同步', 'A 端手动同步完成', '手动同步未完成', aNormal.diagnostics)
    return
  }
  await waitFor(() => findDownloadLog(a.userDataDir, `${NORMAL_DATE}.md`, normalMark - 3000), {
    timeout: 120000,
    interval: 500,
    label: `A 下载 ${NORMAL_DATE}`
  })
  const normalSynced = readJournal(a.userDataDir, NORMAL_DATE) === readJournal(b.userDataDir, NORMAL_DATE)
  report.assert(
    'R24 普通日记跨端同步',
    '冲突期间第 4 篇普通日记仍能跨端同步',
    normalSynced,
    normalSynced ? '两端内容一致' : '两端内容不一致'
  )
  const conflictsUntouched = CONFLICT_DATES.every((date) =>
    readJournal(a.userDataDir, date).includes('MARKA')
  )
  const conflictUploaded = CONFLICT_DATES.some((date) =>
    Boolean(findUploadLog(a.userDataDir, `${date}.md`, normalMark - 3000))
  )
  const pendingHeld = readPending(a.userDataDir)
  report.assert(
    'R24 冲突对象未被覆盖',
    '三篇冲突日记本机内容未被覆盖、未被上传，仍在待处理',
    conflictsUntouched && !conflictUploaded && pendingHeld.length === 3,
    `本机保留=${conflictsUntouched}，被上传=${conflictUploaded}，待处理=${pendingHeld.length}`
  )
  report.end('冲突期间其余日记照常同步')

  /* ── 5) 右上角同步详情浮层 ── */
  report.begin('右上角同步详情浮层')
  await navigateTo(a.window, '日记')
  await a.window.waitForTimeout(1500)
  await a.window.mouse.move(4, 4)
  await a.window.waitForTimeout(500)

  const syncButton = a.window.getByRole('button', { name: '同步', exact: true }).first()
  const wrap = syncButton.locator('xpath=..')
  const badge = wrap.getByRole('button', { name: '处理冲突', exact: true })
  const popoverConflict = wrap.getByRole('button', { name: /处理冲突\s*·/ })
  const popoverHistory = wrap.getByRole('button', { name: '同步历史' })

  const badgeVisible = await badge.isVisible().catch(() => false)
  const badgeText = badgeVisible ? ((await badge.textContent()) || '').trim() : ''
  report.assert(
    'R24 常驻角标',
    '不需要悬停就能看到待处理数量角标',
    badgeVisible && badgeText === '3',
    badgeVisible ? `角标可见（${badgeText}）` : '角标不可见'
  )

  const buttonBox = await syncButton.boundingBox()
  const moveIntoPopover = async () => {
    const target = await popoverHistory.boundingBox()
    if (!buttonBox || !target) return false
    const fromX = buttonBox.x + buttonBox.width / 2
    const fromY = buttonBox.y + buttonBox.height / 2
    const toX = target.x + target.width / 2
    const toY = target.y + target.height / 2
    const steps = 12
    for (let i = 1; i <= steps; i += 1) {
      await a.window.mouse.move(fromX + ((toX - fromX) * i) / steps, fromY + ((toY - fromY) * i) / steps)
      await a.window.waitForTimeout(120)
    }
    return true
  }

  await a.window.mouse.move(
    (buttonBox?.x ?? 0) + (buttonBox?.width ?? 0) / 2,
    (buttonBox?.y ?? 0) + (buttonBox?.height ?? 0) / 2
  )
  await a.window.waitForTimeout(600)
  const openedOnHover = await popoverHistory.isVisible().catch(() => false)
  const moved = await moveIntoPopover()
  const stillOpen = await popoverHistory.isVisible().catch(() => false)
  report.assert(
    'R24 浮层移入不消失',
    '鼠标逐步下移/斜移进入浮层后浮层仍在',
    openedOnHover && moved && stillOpen,
    `悬停打开=${openedOnHover}，移入路径=${moved}，移入后可见=${stillOpen}`
  )
  await shoot(a.window, shotDir, 'r24-02-popover-after-mouse-in')

  if (stillOpen) {
    await popoverConflict.click({ timeout: 10000 }).catch(() => {})
    await a.window.waitForTimeout(1500)
    const drawerText = await readDrawerText(a.window)
    const drawerOpened = /待处理冲突/.test(drawerText)
    report.assert(
      'R24 浮层处理冲突入口',
      '浮层内「处理冲突」能打开裁决抽屉',
      drawerOpened,
      drawerOpened ? '抽屉已打开' : '抽屉未打开'
    )
    await a.window.getByRole('button', { name: '稍后处理' }).first().click().catch(() => {})
    await a.window.waitForTimeout(1000)
  } else {
    report.skip('R24 浮层处理冲突入口', '浮层未能保持打开，跳过入口点击')
  }

  await a.window.mouse.move(4, 4)
  await a.window.waitForTimeout(500)
  await syncButton.hover().catch(() => {})
  await a.window.waitForTimeout(600)
  const movedAgain = await moveIntoPopover()
  const openAgain = await popoverHistory.isVisible().catch(() => false)
  if (openAgain) {
    await popoverHistory.click({ timeout: 10000 }).catch(() => {})
    await a.window.waitForTimeout(2000)
  }
  const historyReached = await a.window
    .getByRole('heading', { name: /同步历史/ })
    .first()
    .isVisible()
    .catch(() => false)
  report.assert(
    'R24 历史直达',
    '浮层内「同步历史」直达同步概况的历史区',
    movedAgain && openAgain && historyReached,
    `再次移入=${movedAgain}，浮层可见=${openAgain}，到达历史区=${historyReached}`
  )
  report.end('右上角同步详情浮层')

  /* ── 6) 处理冲突期间云端再次更新 ── */
  report.begin('处理冲突期间云端再次更新')
  const staleDate = CONFLICT_DATES[0]
  const openedDrawer = await openConflictDrawer(a.window)
  if (!openedDrawer) {
    report.blocked('R24 云端再次更新', '顶栏「处理冲突」能打开抽屉', '抽屉未能打开')
    return
  }
  await a.window.mouse.move(4, 4).catch(() => {})
  await a.window.waitForTimeout(500)
  await a.window
    .locator('[role="dialog"] li button', { hasText: staleDate })
    .first()
    .click({ timeout: 15000 })
  await a.window.waitForTimeout(1500)

  const localBefore = readJournal(a.userDataDir, staleDate)
  const draft = a.window.locator('[role="dialog"] textarea').first()
  await draft.waitFor({ state: 'visible', timeout: 20000 })
  await draft.fill(`${localBefore}\n用户手写 ${runId}`)
  await a.window.waitForTimeout(500)

  const thirdMark = Date.now()
  writeJournal(
    b.userDataDir,
    staleDate,
    `共同内容 ${staleDate} ${runId}\n末段 MARKB ${runId}\n第三版 MARKC ${runId}`
  )
  await openSyncSettings(b.window)
  const bThird = await runManualSync(b.window, { shotDir, tag: 'r24-b-third-version' })
  if (!bThird.completed) {
    report.blocked('R24 云端再次更新', 'B 端手动同步完成', '手动同步未完成', bThird.diagnostics)
    return
  }
  await waitFor(() => findUploadLog(b.userDataDir, `${staleDate}.md`, thirdMark - 3000), {
    timeout: 120000,
    interval: 500,
    label: `B 上传第三版 ${staleDate}`
  })

  await a.window.getByRole('button', { name: '保存并同步' }).first().click()
  await a.window.waitForTimeout(3500)
  const drawerAfterReject = await readDrawerText(a.window)
  const rejected = /云端版本已更新/.test(drawerAfterReject)
  const recompareVisible = await a.window
    .getByRole('button', { name: '重新比较' })
    .first()
    .isVisible()
    .catch(() => false)
  report.assert(
    'R24 过期提交被拒绝',
    '云端再次更新后提交被拒绝并提示重新比较',
    rejected && recompareVisible,
    `拒绝提示=${rejected}，重新比较入口=${recompareVisible}`
  )
  const localAfterReject = readJournal(a.userDataDir, staleDate)
  const pendingAfterReject = readPending(a.userDataDir)
  report.assert(
    'R24 被拒绝提交不改本机',
    '被拒绝的提交不覆盖本机文件，冲突仍在待处理',
    localAfterReject === localBefore &&
      pendingAfterReject.some((item) => String(item.path || '').endsWith(`${staleDate}.md`)),
    `本机未变=${localAfterReject === localBefore}，待处理 ${pendingAfterReject.length} 条`
  )
  const draftAfterReject = await draft.inputValue().catch(() => '')
  report.assert(
    'R24 被拒绝提交保留输入',
    '被拒绝后用户已写内容原样保留',
    draftAfterReject.includes(`用户手写 ${runId}`),
    draftAfterReject.includes(`用户手写 ${runId}`) ? '草稿保留' : '草稿丢失'
  )
  await shoot(a.window, shotDir, 'r24-03-stale-submit-rejected')

  if (recompareVisible) {
    await a.window.getByRole('button', { name: '重新比较' }).first().click()
    await a.window.waitForTimeout(2500)
    const drawerRecompared = await readDrawerText(a.window)
    const showsThird = drawerRecompared.includes('MARKC')
    report.assert(
      'R24 重新比较显示第三版',
      '重新比较后云端列显示最新第三版',
      showsThird,
      showsThird ? '云端列含第三版标记' : '云端列未见第三版'
    )
    const draftAfterRecompare = await a.window
      .locator('[role="dialog"] textarea')
      .first()
      .inputValue()
      .catch(() => '')
    report.assert(
      'R24 重新比较保留输入',
      '重新比较不清空用户已写内容',
      draftAfterRecompare.includes(`用户手写 ${runId}`),
      draftAfterRecompare.includes(`用户手写 ${runId}`) ? '草稿保留' : '草稿被重置'
    )
    await shoot(a.window, shotDir, 'r24-04-recompare-third-version')
  } else {
    report.skip('R24 重新比较显示第三版', '没有出现「重新比较」入口')
  }
  await a.window.getByRole('button', { name: '稍后处理' }).first().click().catch(() => {})
  await a.window.waitForTimeout(1000)
  report.end('处理冲突期间云端再次更新')

  /* ── 7) 裁决中间一条，其余两条仍在 ── */
  report.begin('裁决中间一条')
  const resolveDate = CONFLICT_DATES[1]
  const reopened = await openConflictDrawer(a.window)
  if (!reopened) {
    report.blocked('R24 逐条处理', '顶栏「处理冲突」能打开抽屉', '抽屉未能打开')
    return
  }
  await a.window.mouse.move(4, 4).catch(() => {})
  await a.window.waitForTimeout(500)
  await a.window
    .locator('[role="dialog"] li button', { hasText: resolveDate })
    .first()
    .click({ timeout: 15000 })
  await a.window.waitForTimeout(1500)
  // 「用本地」内容不变、不会新增手动合并快照（去重后沿用原有「本机编辑」记录），D2 已覆盖该路径；
  // 这里用「保留两段」产生新正文，才能验证历史里出现「手动合并」来源标识。
  const keepBoth = a.window.getByRole('button', { name: '保留两段' }).first()
  await keepBoth.waitFor({ state: 'visible', timeout: 20000 })
  await keepBoth.click()
  await a.window.waitForTimeout(600)
  await a.window.getByRole('button', { name: '保存并同步' }).first().click()
  await a.window.waitForTimeout(5000)
  const pendingFinal = readPending(a.userDataDir)
  const remain = CONFLICT_DATES.filter((date) =>
    pendingFinal.some((item) => String(item.path || '').endsWith(`${date}.md`))
  )
  report.assert(
    'R24 裁决后余两条',
    '裁决中间一条后其余 2 条仍在待处理',
    remain.length === 2 && !remain.includes(resolveDate),
    `剩余 ${remain.length} 条（${remain.join(',')}）`
  )
  report.end('裁决中间一条')

  /* ── 7b) 后续同步的确认框对挂起冲突的说明 ── */
  report.begin('后续同步确认框')
  // 裁决成功会触发一次后续同步：仍有剩余冲突时它会弹出「确认同步」计划确认框（共享 Modal，
  // 全窗口挡路）。先核对它对挂起冲突的说明，再按「取消」不额外跑一轮同步，最后清掉剩余浮层。
  const planDialog = a.window
    .locator('.baishou-app-content-overlay')
    .filter({ hasText: '确认同步' })
    .last()
  let planText = ''
  let planDialogVisible = false
  try {
    await planDialog.waitFor({ state: 'visible', timeout: 30000 })
    planDialogVisible = true
    planText = ((await planDialog.innerText()) || '').replace(/\u00a0/g, ' ')
  } catch (error) {
    report.step(`未等到后续同步确认框：${String(error).slice(0, 200)}`)
  }
  const heldHintShown = planDialogVisible && /不会覆盖本机/.test(planText) && /不会上传云端/.test(planText)
  const noOverwriteCopy = planDialogVisible && !/按照最新修改时间覆盖/.test(planText)
  const changeLine = (planText.match(/本次将变更\s*(\d+)\s*个文件/) || [])[1]
  await shoot(a.window, shotDir, 'r24-05-plan-dialog-held-conflicts')
  report.assert(
    'R24 确认框不再承诺覆盖挂起冲突',
    '后续同步的确认框说明挂起冲突本轮不覆盖不上传，且不再出现「按照最新修改时间覆盖」',
    heldHintShown && noOverwriteCopy,
    `确认框可见=${planDialogVisible}，挂起说明=${heldHintShown}，无覆盖文案=${noOverwriteCopy}，变更文件数=${changeLine ?? '未知'}`
  )
  report.assert(
    'R24 确认框不把挂起冲突算作变更',
    '挂起等人工裁决的冲突不计入「本次将变更」的文件数',
    planDialogVisible && changeLine === '0',
    `变更文件数=${changeLine ?? '未知'}`
  )
  let cancelClicked = false
  if (planDialogVisible) {
    try {
      await planDialog.getByRole('button', { name: '取消', exact: true }).first().click({ timeout: 10000 })
      cancelClicked = true
    } catch (error) {
      report.step(`点「取消」失败：${String(error).slice(0, 200)}`)
    }
    await a.window.waitForTimeout(1500)
  }
  const planDialogClosed = !(await planDialog.isVisible().catch(() => false))
  report.assert(
    'R24 确认框按钮可点',
    '冲突抽屉仍开着时确认框的按钮仍可点击（不被抽屉遮罩挡住）',
    cancelClicked && planDialogClosed,
    `点击成功=${cancelClicked}，确认框已关闭=${planDialogClosed}`
  )

  const cleared = await dismissOverlays(a.window, { timeoutMs: 8000 })
  report.step(
    `裁决后清理浮层：reason=${cleared.reason}，处理 ${cleared.dismissed.length} 个，剩余 ${cleared.remaining.filter((o) => o.blocking).length} 个`,
    cleared
  )
  report.end('后续同步确认框')

  /* ── 8) 日记历史版本来源标识 ── */
  report.begin('日记历史版本来源标识')
  const normalOpened = await openDiaryFromOverview(a.window, NORMAL_DATE)
  const normalHistory = normalOpened
    ? await readDiaryHistoryText(a.window, { shotDir, shotName: 'r24-06-history-normal-download' })
    : ''
  const localEditCount = countOf(normalHistory, '本机编辑')
  const s3SyncCount = countOf(normalHistory, 'S3 同步')
  report.assert(
    'R24 云端下载与下载前快照',
    '下载过云端正文的日记：历史里同时有「本机编辑」与「S3 同步」，且云端来源只有一条',
    normalOpened && localEditCount >= 1 && s3SyncCount === 1,
    `打开=${normalOpened}，本机编辑 ${localEditCount} 处，S3 同步 ${s3SyncCount} 处`
  )

  const resolvedOpened = await openDiaryFromOverview(a.window, resolveDate)
  const resolvedHistory = resolvedOpened
    ? await readDiaryHistoryText(a.window, { shotDir, shotName: 'r24-07-history-manual-merge' })
    : ''
  report.assert(
    'R24 合并版本标识',
    '人工裁决后的日记：历史里出现「手动合并」',
    resolvedOpened && resolvedHistory.includes('手动合并'),
    `打开=${resolvedOpened}，手动合并 ${countOf(resolvedHistory, '手动合并')} 处`
  )
  report.end('日记历史版本来源标识')
}
