import { launchPackagedInstance } from '../launch-packaged-dual.mjs'
import { setSwitchState } from '../helpers/switch.mjs'
import { navigateTo } from '../helpers/navigation.mjs'
import {
  findDownloadLog,
  findUploadLog,
  openConflictDrawer,
  openSyncOverview,
  openSyncSettings,
  readConflictItems,
  readJournal,
  readOverviewText,
  readPending,
  sleep,
  waitFor,
  writeJournal
} from '../helpers/scenario-kit.mjs'
import { runManualSync } from '../helpers/s3-config.mjs'

/**
 * 场景 D2：三个冲突同时存在 → 关闭提示并重启 → 历史与日记页都能找到 → 先裁决第 2 条，其余仍在。
 *
 * 与第 19 次包相比：开关判定按 actual === desired；重启后仍用当前实例的窗口；
 * H1 复用本场景产生的数据，不再重复制造冲突。
 */
export async function run(ctx) {
  const { report, b, shotDir, runId, paths } = ctx
  let currentA = ctx.a

  const dates = ['2021-06-01', '2021-06-02', '2021-06-03']

  // 两端关闭自动同步，控制上传顺序
  for (const [label, instance] of [['a', currentA], ['b', b]]) {
    report.begin(`关闭 ${label} 端自动同步`)
    await openSyncSettings(instance.window)
    const off = await setSwitchState(instance.window, '此设备自动同步 S3', false)
    report.step(`关闭自动同步：actual=${off.actual} desired=${off.desired} reason=${off.reason}`, off)
    if (!off.matched) {
      report.blocked(`D2 前置条件-${label}`, '自动同步为关闭（actual === desired）', `reason=${off.reason}`, off)
      return
    }
    report.pass(`D2 自动同步已关闭-${label}`, '自动同步读数为关闭', `actual=${off.actual}`, off)
    report.end(`关闭 ${label} 端自动同步`)
  }

  // 1) 三篇共同祖先
  report.begin('建立三篇共同祖先')
  const baseMark = Date.now()
  for (const date of dates) writeJournal(currentA.userDataDir, date, `共同内容 ${date} ${runId}`)
  const aSync = await runManualSync(currentA.window, { shotDir, tag: 'd2-upload-base' })
  if (!aSync.completed) {
    report.blocked('D2 共同祖先', 'A 端手动同步完成', '手动同步未完成', aSync.diagnostics)
    return
  }
  for (const date of dates) {
    await waitFor(() => findUploadLog(currentA.userDataDir, `${date}.md`, baseMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `A 上传 ${date}`
    })
  }
  const bSync = await runManualSync(b.window, { shotDir, tag: 'd2-download-base' })
  if (!bSync.completed) {
    report.blocked('D2 共同祖先', 'B 端手动同步完成', '手动同步未完成', bSync.diagnostics)
    return
  }
  for (const date of dates) {
    await waitFor(() => findDownloadLog(b.userDataDir, `${date}.md`, baseMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `B 下载 ${date}`
    })
  }
  const baseReady = dates.every((date) => readJournal(b.userDataDir, date) === readJournal(currentA.userDataDir, date))
  report.assert('D2 共同祖先就绪', '三篇日记在两端一致', baseReady, baseReady ? '三篇一致' : '两端内容不一致')
  report.end('三篇共同祖先就绪')

  // 2) 两端各自改写同一段
  report.begin('制造三个冲突')
  const editMark = Date.now()
  for (const date of dates) {
    writeJournal(currentA.userDataDir, date, `共同内容 ${date} ${runId}\n末段 MARKA ${runId}`)
    writeJournal(b.userDataDir, date, `共同内容 ${date} ${runId}\n末段 MARKB ${runId}`)
  }
  const bEditSync = await runManualSync(b.window, { shotDir, tag: 'd2-upload-edit' })
  if (!bEditSync.completed) {
    report.blocked('D2 制造冲突', 'B 端手动同步完成', '手动同步未完成', bEditSync.diagnostics)
    return
  }
  for (const date of dates) {
    await waitFor(() => findUploadLog(b.userDataDir, `${date}.md`, editMark - 3000), {
      timeout: 120000,
      interval: 500,
      label: `B 上传 ${date}`
    })
  }
  report.end('冲突已制造')

  // 3) A 手动同步 → 三个冲突同时挂起
  report.begin('A 端同步产生三个冲突')
  const aEditSync = await runManualSync(currentA.window, { shotDir, tag: 'd2-confirm-sync' })
  report.assert('D2 A 端同步完成', '手动同步执行完成', aEditSync.completed, aEditSync.completed ? '完成' : '未完成', aEditSync.diagnostics)
  if (!aEditSync.completed) {
    report.blocked('D2 后续步骤', 'A 端手动同步完成', '手动同步未完成')
    return
  }
  await sleep(3000)
  const pending = readPending(currentA.userDataDir)
  const hits = dates.filter((date) => pending.some((item) => String(item.path || '').endsWith(`${date}.md`)))
  report.assert('D2 三个冲突同时挂起', '同时产生 3 个待裁决冲突', hits.length === 3, `命中 ${hits.length} / 3（${hits.join(',')}）`)
  report.end('三个冲突同时挂起')

  // 4) 关闭提示
  report.begin('关闭冲突提示')
  const opened = await openConflictDrawer(currentA.window)
  if (opened) {
    await currentA.window.getByRole('button', { name: '稍后处理' }).first().click().catch(() => {})
    await currentA.window.waitForTimeout(800)
  }
  report.assert('D2 关闭提示', '冲突抽屉可关闭且不裁决', opened, opened ? '已关闭' : '未能打开抽屉')
  report.end('关闭冲突提示')

  // 5) 重启 A：冲突必须仍在
  report.begin('重启 A 端')
  await currentA.app.close()
  await sleep(2500)
  const restarted = await launchPackagedInstance({ label: 'A', userDataDir: paths.instanceA })
  currentA = { window: restarted.window, userDataDir: restarted.userDataDir, app: restarted.app }
  ctx.instances.a = restarted
  await restarted.window.waitForTimeout(4000)
  const pendingAfterRestart = readPending(currentA.userDataDir)
  report.assert('D2 重启后冲突仍在', '重启后未裁决冲突仍可找到', pendingAfterRestart.length >= 3, `待处理 ${pendingAfterRestart.length} 项`)
  report.end('重启 A 端')

  // 6) 同步概况常驻待处理冲突，同步历史里能定位到冲突
  report.begin('同步概况与日记页入口')
  await openSyncOverview(currentA.window)
  const overviewText = await waitFor(
    async () => {
      const text = await readOverviewText(currentA.window)
      return /待处理冲突（\s*3\s*）/.test(text) && /待处理对象（\s*3\s*）/.test(text) ? text : null
    },
    { timeout: 30000, interval: 500, label: '同步概况显示 3 条待处理冲突' }
  ).catch(() => null)
  report.assert(
    'D2 概况常驻待处理冲突',
    '同步概况常驻显示待处理冲突（3）',
    Boolean(overviewText),
    overviewText ? '显示「待处理冲突（3）」与「待处理对象（3）」' : '概况页未显示 3 条待处理冲突'
  )
  const historyText = overviewText ?? (await readOverviewText(currentA.window))
  // 冲突轮次在同步日志里留下 pending=3：无传输的重复轮次会折叠成「仍有 3 项待处理」
  const pendingShown = /待处理\s*3\s*项|仍有\s*3\s*项待处理/.test(historyText)
  report.assert(
    'D2 历史可定位冲突',
    '同步历史里能定位到冲突记录（待处理 3 项）',
    pendingShown,
    pendingShown ? '历史含 3 项待处理记录' : '历史未见冲突字样'
  )

  await navigateTo(currentA.window, '日记')
  await currentA.window.waitForTimeout(1500)
  // 日记页的冲突入口在「筛选 → 仅看冲突」里，先打开筛选面板
  await currentA.window.getByRole('button', { name: '筛选' }).first().click().catch(() => {})
  await currentA.window.waitForTimeout(800)
  const conflictFilter = currentA.window.getByRole('button', { name: /仅看冲突/ }).first()
  const filterVisible = await conflictFilter.isVisible().catch(() => false)
  let diaryBadge = false
  if (filterVisible) {
    await conflictFilter.click().catch(() => {})
    await currentA.window.waitForTimeout(1500)
    const diaryText = await currentA.window.evaluate(() => document.body.innerText || '')
    // 冲突日记在 2021-06，卡片上显示的是「2021 · 06」这类跨月标签
    diaryBadge = /有同步冲突/.test(diaryText) && /2021/.test(diaryText)
  }
  report.assert(
    'D2 日记页冲突入口',
    '日记页通过「仅看冲突」能定位到冲突日记',
    filterVisible && diaryBadge,
    filterVisible
      ? diaryBadge
        ? '出现冲突徽标且列出 2021 年的冲突日记'
        : '已显示冲突筛选但未见徽标'
      : '筛选面板里没有「仅看冲突」选项'
  )
  report.end('同步历史与日记页入口')

  // 7) 先裁决第 2 条，其余仍在
  report.begin('逐条裁决')
  await openConflictDrawer(currentA.window)
  // 鼠标先移开，避免悬停态的同步状态浮层挡住抽屉里的条目
  await currentA.window.mouse.move(4, 4).catch(() => {})
  await currentA.window.waitForTimeout(500)
  const items = await readConflictItems(currentA.window)
  const second = items.find((text) => text.includes('2021-06-02'))
  if (!second) {
    report.blocked('D2 逐条处理', '抽屉里能找到第 2 条冲突', `抽屉条目：${items.join(' | ') || '（空）'}`)
    return
  }
  await currentA.window
    .locator('[role="dialog"] li button', { hasText: '2021-06-02' })
    .first()
    .click({ timeout: 15000 })
  await currentA.window.waitForTimeout(1200)
  await currentA.window.getByRole('button', { name: '用本地' }).first().click()
  await currentA.window.waitForTimeout(600)
  await currentA.window.getByRole('button', { name: '保存并同步' }).first().click()
  await currentA.window.waitForTimeout(4000)
  const pendingFinal = readPending(currentA.userDataDir)
  const remain = dates.filter((date) => pendingFinal.some((item) => String(item.path || '').endsWith(`${date}.md`)))
  report.assert('D2 逐条处理', '裁决第 2 条后其余 2 条仍在待处理', remain.length === 2, `剩余 ${remain.length} 条（${remain.join(',')}）`)
  report.end('逐条裁决结束')
}
