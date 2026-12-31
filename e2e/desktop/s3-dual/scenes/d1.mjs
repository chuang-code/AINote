import { fetchRemoteObjectAt } from '../helpers/remote-object.mjs'
import { setSwitchState } from '../helpers/switch.mjs'
import {
  closeConflictDrawer,
  findDownloadLog,
  findUploadLog,
  listConflictBackups,
  openConflictDrawer,
  openSyncSettings,
  readConflictItems,
  readDrawerText,
  readJournal,
  readPending,
  sleep,
  waitFor,
  writeJournal
} from '../helpers/scenario-kit.mjs'
import { runManualSync } from '../helpers/s3-config.mjs'

/**
 * 场景 D1：同段冲突的防覆盖。
 *
 * 与第 19 次包相比的改动：
 * - 开关判定改为 actual === desired，关闭开关不再被判成失败；
 * - 每一步都带耗时与退出原因，前置条件不满足记 BLOCKED 并停止依赖链；
 * - 只保留一次真实的人工确认（裁决），其余靠接口读数判定。
 */
export async function run(ctx) {
  const { report, a, b, shotDir, runId } = ctx

  const date = '2021-05-01'
  const base = `共同内容 ${runId}`
  const localVersion = `共同内容 ${runId}\n末段 MARKA ${runId}`
  const remoteVersion = `共同内容 ${runId}\n末段 MARKB ${runId}`

  // 0) 两端关闭自动同步：冲突复现要求「谁先上传」可控
  for (const [label, instance] of [['a', a], ['b', b]]) {
    report.begin(`关闭 ${label} 端自动同步`)
    await openSyncSettings(instance.window)
    const off = await setSwitchState(instance.window, '此设备自动同步 S3', false)
    report.step(`关闭自动同步：actual=${off.actual} desired=${off.desired} reason=${off.reason}`, off)
    if (!off.matched) {
      report.blocked(`D1 前置条件-${label}`, '自动同步为关闭（actual === desired）', `reason=${off.reason}`, off)
      return
    }
    report.pass(`D1 自动同步已关闭-${label}`, '自动同步读数为关闭', `actual=${off.actual}`, off)
    report.end(`关闭 ${label} 端自动同步`)
  }

  // 1) 建立共同祖先：A 上传，B 下载
  report.begin('建立共同祖先')
  const baseWritten = writeJournal(a.userDataDir, date, base)
  const firstSync = await runManualSync(a.window, { shotDir, tag: 'd1-upload-base' })
  if (!firstSync.completed) {
    report.blocked('D1 共同祖先', 'A 端首次手动同步完成', '手动同步未完成', firstSync.diagnostics)
    return
  }
  await waitFor(() => findUploadLog(a.userDataDir, `${date}.md`, baseWritten.at - 3000), {
    timeout: 120000,
    interval: 500,
    label: 'A 上传共同祖先'
  })
  const secondSync = await runManualSync(b.window, { shotDir, tag: 'd1-download-base' })
  if (!secondSync.completed) {
    report.blocked('D1 共同祖先', 'B 端手动同步完成', '手动同步未完成', secondSync.diagnostics)
    return
  }
  await waitFor(() => findDownloadLog(b.userDataDir, `${date}.md`, baseWritten.at - 3000), {
    timeout: 120000,
    interval: 500,
    label: 'B 下载共同祖先'
  })
  const bBase = readJournal(b.userDataDir, date)
  report.assert('D1 共同祖先', 'A 的版本已上传并被 B 收到', bBase === base, bBase === base ? '两端一致' : `B 端内容=${bBase.slice(0, 40)}`)
  report.end('共同祖先就绪')

  // 2) 两端在共同祖先上改写同一段；B 先上传
  report.begin('制造同段冲突')
  writeJournal(a.userDataDir, date, localVersion)
  const bWritten = writeJournal(b.userDataDir, date, remoteVersion)
  const bSync = await runManualSync(b.window, { shotDir, tag: 'd1-upload-remote' })
  if (!bSync.completed) {
    report.blocked('D1 制造冲突', 'B 端手动同步完成', '手动同步未完成', bSync.diagnostics)
    return
  }
  await waitFor(() => findUploadLog(b.userDataDir, `${date}.md`, bWritten.at - 3000), {
    timeout: 120000,
    interval: 500,
    label: 'B 上传改写版本'
  })
  const remoteAfterB = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/05/${date}.md`)
  report.assert(
    'D1 云端先收到 B 的版本',
    '云端对象为 B 的改写版本',
    remoteAfterB.ok && remoteAfterB.text.includes('MARKB'),
    remoteAfterB.ok ? (remoteAfterB.text.includes('MARKB') ? '云端含 MARKB' : `云端=${remoteAfterB.text.slice(0, 40)}`) : '云端读取失败'
  )
  report.end('冲突已制造')

  // 3) A 端做「确认同步」：不得覆盖本地，也不得覆盖云端
  report.begin('A 端确认同步')
  const manual = await runManualSync(a.window, { shotDir, tag: 'd1-confirm-sync' })
  report.assert('D1 手动同步完成', '手动同步执行完成', manual.completed, manual.completed ? '完成' : '未完成', manual.diagnostics)
  if (!manual.completed) {
    report.blocked('D1 后续步骤', 'A 端手动同步完成', '手动同步未完成，后续断言不可执行')
    return
  }

  const aLocal = readJournal(a.userDataDir, date)
  report.assert(
    'D1 确认同步不覆盖本地',
    'A 端本地仍保留自己的版本',
    aLocal.includes('MARKA') && !aLocal.includes('MARKB'),
    aLocal.includes('MARKA') && !aLocal.includes('MARKB') ? '本地仍是 MARKA' : `本地已被改写：${aLocal.slice(0, 40)}`
  )

  const remote = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/05/${date}.md`)
  report.assert(
    'D1 确认同步不覆盖云端',
    '云端对象未被本地版本静默覆盖',
    remote.ok && remote.text.includes('MARKB') && !remote.text.includes('MARKA'),
    remote.ok ? (remote.text.includes('MARKB') && !remote.text.includes('MARKA') ? '云端仍是 MARKB' : `云端内容：${remote.text.slice(0, 40)}`) : '云端读取失败'
  )

  const pending = readPending(a.userDataDir)
  const pendingHit = pending.some((item) => String(item.path || '').endsWith(`${date}.md`))
  report.assert('D1 未裁决版本被挂起', '冲突进入待人工裁决列表', pendingHit, pendingHit ? `待处理 ${pending.length} 项` : `待处理 ${pending.length} 项（未含目标文件）`)

  const backups = listConflictBackups(a.userDataDir)
  report.assert(
    'D1 两版都可找回',
    '云端那一版在本地留有可读副本',
    backups.some((name) => name.includes(`${date}.md`)),
    backups.some((name) => name.includes(`${date}.md`)) ? `冲突副本 ${backups.length} 份` : '未找到冲突副本'
  )
  report.end('A 端确认同步结束')

  // 4) 抽屉里两版都在
  report.begin('查看冲突抽屉')
  const opened = await openConflictDrawer(a.window)
  if (!opened) {
    report.blocked('D1 抽屉', '顶栏出现「处理冲突」入口', '未能打开抽屉')
    return
  }
  const items = await readConflictItems(a.window)
  const drawerText = await readDrawerText(a.window)
  report.assert('D1 抽屉列出冲突', '待处理冲突抽屉列出该条目', items.some((text) => text.includes(date)), items.length ? `列出 ${items.length} 条` : '抽屉未列出条目')
  report.assert('D1 两版可读', '抽屉同时展示本地版与云端版', /MARKA/.test(drawerText) && /MARKB/.test(drawerText), /MARKA/.test(drawerText) && /MARKB/.test(drawerText) ? '两版都在' : '未同时展示两版')
  report.end('抽屉检查结束')

  // 5) 再次手动同步不得清除未裁决冲突
  report.begin('再次手动同步')
  await a.window.getByRole('button', { name: '稍后处理' }).first().click().catch(() => {})
  await a.window.waitForTimeout(800)
  await runManualSync(a.window, { shotDir, tag: 'd1-second-sync' })
  const pendingAfter = readPending(a.userDataDir)
  report.assert(
    'D1 再次手动同步不消解冲突',
    '再次手动同步后冲突仍在待处理列表',
    pendingAfter.some((item) => String(item.path || '').endsWith(`${date}.md`)),
    pendingAfter.some((item) => String(item.path || '').endsWith(`${date}.md`)) ? '仍在' : '消失了'
  )
  report.end('再次手动同步结束')

  // 6) 显式裁决：保留两段 → 保存并同步
  report.begin('显式裁决')
  await openConflictDrawer(a.window)
  await a.window.getByRole('button', { name: '保留两段' }).first().click()
  await a.window.waitForTimeout(1000)
  await a.window.getByRole('button', { name: '保存并同步' }).first().click()
  await a.window.waitForTimeout(3000)
  // 裁决后的上传走的是 resolveSyncConflict 里的直接 PUT，不会产生同步日志里的 upload 记录，
  // 因此这里以远端对象内容为准，而不是 sync-log。
  const mergedRemoteEarly = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/05/${date}.md`)
  let resolveUploaded = null
  try {
    resolveUploaded = await waitFor(
      async () => {
        const obj = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/05/${date}.md`)
        return obj.ok && obj.text.includes('MARKA') && obj.text.includes('MARKB') ? obj : null
      },
      { timeout: 60000, interval: 1000, label: '裁决结果上传（远端对象）' }
    )
  } catch {
    resolveUploaded = null
  }
  report.assert(
    'D1 裁决结果已上传',
    '远端对象同时含两版内容',
    !!resolveUploaded,
    resolveUploaded
      ? '远端已含两版'
      : mergedRemoteEarly.ok
        ? `远端内容=${mergedRemoteEarly.text.slice(0, 60)}`
        : `远端读取失败 status=${mergedRemoteEarly.status}`
  )
  const mergedA = readJournal(a.userDataDir, date)
  report.assert('D1 裁决后本地含两版', '保留两段后本地同时含两版', mergedA.includes('MARKA') && mergedA.includes('MARKB'), mergedA.includes('MARKA') && mergedA.includes('MARKB') ? '两版都在' : mergedA.slice(0, 60))
  const mergedRemote = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/05/${date}.md`)
  report.assert(
    'D1 裁决后云端一致',
    '云端对象同样含两版',
    mergedRemote.ok && mergedRemote.text.includes('MARKA') && mergedRemote.text.includes('MARKB'),
    mergedRemote.ok && mergedRemote.text.includes('MARKA') && mergedRemote.text.includes('MARKB') ? '一致' : '不一致'
  )
  const pendingFinal = readPending(a.userDataDir)
  report.assert(
    'D1 裁决后冲突消除',
    '待处理列表不再含该文件',
    !pendingFinal.some((item) => String(item.path || '').endsWith(`${date}.md`)),
    pendingFinal.some((item) => String(item.path || '').endsWith(`${date}.md`)) ? '仍在' : '已消除'
  )
  report.end('裁决结束')

  // 抽屉裁决完后仍然开着，会挡住后续同步按钮；这里显式关掉。
  const drawerClosed = await closeConflictDrawer(a.window)
  report.assert('D1 裁决后抽屉关闭', '裁决完成后冲突抽屉已关闭', drawerClosed, drawerClosed ? '已关闭' : '仍处于打开状态')

  // 7) B 端同步后与 A 一致
  report.begin('B 端同步')
  await runManualSync(b.window, { shotDir, tag: 'd1-b-sync' })
  const bMerged = readJournal(b.userDataDir, date)
  report.assert('D1 裁决后两端一致', 'B 端同步后同样含两版', bMerged.includes('MARKA') && bMerged.includes('MARKB'), bMerged.includes('MARKA') && bMerged.includes('MARKB') ? '两版都在' : bMerged.slice(0, 60))
  report.end('B 端同步结束')

  // 8) 纯追加：共同内容只出现一次
  // 本场景开头已关闭两端自动同步，这里不会自动上传；必须显式手动同步，否则等不到上传日志。
  report.begin('纯追加合并')
  const appendText = `${bMerged.trim()}\n\n末段 MARKC ${runId}`
  writeJournal(b.userDataDir, date, appendText)
  const appended = Date.now()
  const bAppendSync = await runManualSync(b.window, { shotDir, tag: 'd1-b-append-sync' })
  report.assert('D1 追加上传完成', 'B 端手动同步上传了追加版本', bAppendSync.completed, bAppendSync.completed ? '完成' : '未完成', bAppendSync.diagnostics)
  if (!bAppendSync.completed) {
    report.blocked('D1 纯追加合并', 'B 端追加版本已上传', 'B 端手动同步未完成', bAppendSync.diagnostics)
    return
  }
  let bUploaded = true
  try {
    await waitFor(() => findUploadLog(b.userDataDir, `${date}.md`, appended - 3000), {
      timeout: 30000,
      interval: 500,
      label: 'B 上传追加版本'
    })
  } catch {
    bUploaded = false
  }
  report.assert('D1 追加已上传到云端', '同步日志里有该文件的上传记录', bUploaded, bUploaded ? '有上传记录' : '同步日志无上传记录')
  if (!bUploaded) {
    report.blocked('D1 纯追加合并', 'B 端追加版本已上传', '同步日志无上传记录')
    return
  }
  await runManualSync(a.window, { shotDir, tag: 'd1-append-sync' })
  await sleep(1500)
  const afterAppend = readJournal(a.userDataDir, date)
  const countA = (afterAppend.match(/MARKA/g) || []).length
  const countC = (afterAppend.match(/MARKC/g) || []).length
  report.assert('D1 纯追加合并一次', '追加内容合并后共同内容只出现一次', countA === 1 && countC === 1, `MARKA 出现 ${countA} 次，MARKC 出现 ${countC} 次`)
  report.end('纯追加合并结束')
}
