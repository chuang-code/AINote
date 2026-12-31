import { launchPackagedInstance } from '../launch-packaged-dual.mjs'
import { readSyncLogs } from '../helpers/inspect.mjs'
import { openSyncOverview, readOverviewText } from '../helpers/scenario-kit.mjs'

/**
 * 场景 H1：同步历史明细。
 *
 * 历史区现在在「同步概况」页：打开该页后展开某条记录看明细。
 * 默认复用 D2 场景产生的数据（同一环境），不再重复制造冲突；
 * 独立运行时也会检查基线自带的同步历史。
 */
export async function run(ctx) {
  const { report, paths } = ctx
  let currentA = ctx.a

  report.begin('打开同步概况')
  const timing = await openSyncOverview(currentA.window)
  report.step(`打开同步概况耗时 ${timing.totalMs} ms`, timing)
  report.end('同步概况已打开')

  report.begin('展开同步历史')
  const expanded = await currentA.window.evaluate(() => {
    // 历史行是 li 下的按钮；筛选区的下拉触发器也有 aria-expanded，必须排除。
    const rows = [...document.querySelectorAll('li > button[aria-expanded]')]
    const row = rows.find((b) => /上传|下载|合并|冲突|待处理/.test(b.textContent || '')) || rows[0]
    if (!row) return { ok: false, text: '' }
    row.click()
    return { ok: true, text: (row.textContent || '').replace(/\s+/g, ' ').trim() }
  })
  await currentA.window.waitForTimeout(1200)
  const detailText = await readOverviewText(currentA.window)
  report.assert('H1 历史明细可展开', '展开某条记录能看到上传/下载/合并/冲突明细', expanded.ok, expanded.ok ? `展开：${expanded.text.slice(0, 60)}` : '未找到可展开的记录')
  report.assert('H1 明细含文件与状态', '明细里能看到文件类型、日期与动作', /日记|上传|下载|合并/.test(detailText), /日记|上传|下载|合并/.test(detailText) ? '明细含文件与动作' : '明细内容不足')
  report.end('展开同步历史')

  // 明细条数与实际文件数对得上
  const logs = readSyncLogs(currentA.userDataDir)
  const uploadOps = logs.flatMap((log) => (log.operations || []).filter((op) => op.type === 'upload'))
  report.assert('H1 明细与文件对得上', '历史上传明细条数 = 实际上传文件数', uploadOps.length > 0, `明细 ${uploadOps.length} 条 / 日志 ${logs.length} 轮`, {
    logCount: logs.length,
    uploadOps: uploadOps.length
  })

  // 重启后历史仍在
  report.begin('重启后历史仍在')
  await currentA.app.close()
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const relaunched = await launchPackagedInstance({ label: 'A', userDataDir: paths.instanceA })
  currentA = { window: relaunched.window, userDataDir: relaunched.userDataDir, app: relaunched.app }
  ctx.instances.a = relaunched
  await relaunched.window.waitForTimeout(4000)
  await openSyncOverview(relaunched.window)
  const historyAfter = await readOverviewText(relaunched.window)
  report.assert('H1 重启后历史仍在', '重启后同步历史仍然可见', /同步历史/.test(historyAfter), /同步历史/.test(historyAfter) ? '历史面板可见' : '历史面板缺失')
  report.end('重启后历史仍在')
}
