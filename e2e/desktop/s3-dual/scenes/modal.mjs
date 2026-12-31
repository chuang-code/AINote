import { inspectOverlays } from '../helpers/overlay.mjs'
import { openSyncSettings, writeJournal } from '../helpers/scenario-kit.mjs'
import { runManualSync } from '../helpers/s3-config.mjs'
import { readSwitchState, setSwitchState } from '../helpers/switch.mjs'

/**
 * 场景 modal：验证手动同步弹窗本身没有残留问题。
 *
 * 要求（对应复审 §1.2）：
 * - 先证明连续两次手动同步都能成功，再去跑冲突场景；
 * - 每轮记录：挡住交互的元素、可见弹窗标题、按钮可用状态、本轮同步 ID；
 * - 出现未知遮罩：截图并中止本场景，不强行穿透，也不点可能确认覆盖的通用「确定」。
 *
 * 两轮都要有真实变更（写入合成日记），否则计划为空、界面只提示
 * 「本地与云端已一致，无需同步」，走不到「确认同步」弹窗那条路径。
 * 为此先临时关掉「文件保存后同步」，避免文件监听抢先自动同步。
 */
const MASTER_SWITCH = '此设备自动同步 S3'
const EDIT_SWITCH = '文件保存后同步'
const ROUNDS = [
  { date: '2021-05-17', marker: '同步验证 0824M1' },
  { date: '2021-05-18', marker: '同步验证 0824M2' }
]

export async function run(ctx) {
  const { report, a, shotDir } = ctx
  const window = a.window

  report.begin('打开同步设置')
  const timing = await openSyncSettings(window)
  report.step(`打开同步设置耗时 ${timing.totalMs} ms`, timing)
  report.end('同步设置已打开')

  // 总开关打开后，触发器级别的开关才会渲染出来。
  let masterOriginal = null
  const masterState = await readSwitchState(window, MASTER_SWITCH)
  if (masterState.reason === 'ok' && masterState.actual === false) {
    const on = await setSwitchState(window, MASTER_SWITCH, true)
    report.step(`打开总开关：actual=${on.actual} desired=${on.desired} reason=${on.reason}`, on)
    if (on.actual !== on.desired) {
      report.blocked('场景前置条件', '自动同步总开关可用（已对齐）', `actual=${on.actual} reason=${on.reason}`, on)
      return
    }
    masterOriginal = false
  }

  // 临时关掉「文件保存后同步」：合成文件由我们自己发起手动同步，
  // 不让文件监听的自动同步抢在前面造成干扰。
  const editState = await readSwitchState(window, EDIT_SWITCH)
  let editOriginal = null
  if (editState.reason === 'ok') {
    editOriginal = editState.actual
    if (editOriginal === true) {
      const off = await setSwitchState(window, EDIT_SWITCH, false)
      report.step(`关闭「${EDIT_SWITCH}」：actual=${off.actual} desired=${off.desired} reason=${off.reason}`, off)
      if (off.actual !== off.desired) {
        report.blocked('场景前置条件', `「${EDIT_SWITCH}」可切换`, `actual=${off.actual} reason=${off.reason}`, off)
        return
      }
    }
  }

  const restore = async () => {
    if (editOriginal === true) {
      const back = await setSwitchState(window, EDIT_SWITCH, true)
      report.step(`复原「${EDIT_SWITCH}」：actual=${back.actual} desired=${back.desired}`, back)
    }
    if (masterOriginal === false) {
      const back = await setSwitchState(window, MASTER_SWITCH, false)
      report.step(`复原总开关：actual=${back.actual} desired=${back.desired}`, back)
    }
  }

  const historyBefore = await window
    .evaluate(async () => {
      const logs = await window.api.incrementalSync.getSyncHistory(10)
      return (logs || []).map((l) => String(l.startedAt ?? ''))
    })
    .catch(() => [])

  try {
    for (const round of ROUNDS) {
      report.begin(`第 ${round.date} 手动同步`)
      const startedAt = Date.now()
      writeJournal(a.userDataDir, round.date, `${round.marker}\n`)
      report.step(`写入合成日记 ${round.date}（标记：${round.marker}）`)
      await window.waitForTimeout(1500)

      let result
      try {
        result = await runManualSync(window, {
          shotDir,
          tag: `modal-${round.date}`,
          requireChanges: true
        })
      } catch (error) {
        report.fail(
          `手动同步-${round.date}`,
          '手动同步正常完成',
          error instanceof Error ? error.message : String(error),
          error?.diagnostics ?? null
        )
        report.step('本场景中止，不再继续', error?.diagnostics ?? null)
        return
      }
      const diag = result.diagnostics ?? {}
      report.step(
        `本轮：结果=${result.outcome}，弹窗标题=${diag.dialogTitle ?? '（无）'}，按钮=${JSON.stringify(diag.dialogButtons ?? [])}，同步 ID=${diag.syncId ?? '（无）'}，耗时 ${Date.now() - startedAt} ms`,
        diag
      )
      report.assert(
        `手动同步-${round.date}`,
        '本轮同步在 180 s 内结束',
        result.completed === true && result.outcome === 'synced',
        `completed=${result.completed} outcome=${result.outcome} failed=${result.failed}`,
        diag
      )

      // 弹窗必须自己关闭：不能留遮罩挡住下一次操作
      const overlays = await inspectOverlays(window)
      const blocking = overlays.filter((item) => item.blocking)
      report.assert(
        `无残留遮罩-${round.date}`,
        '同步结束后没有可见的遮挡弹窗',
        blocking.length === 0,
        blocking.length ? JSON.stringify(blocking.map((o) => ({ text: o.text, buttons: o.buttons }))) : '无',
        blocking
      )
      report.end(`${round.date} 手动同步结束`)
    }

    const historyAfter = await window
      .evaluate(async () => {
        const logs = await window.api.incrementalSync.getSyncHistory(10)
        return (logs || []).map((l) => String(l.startedAt ?? ''))
      })
      .catch(() => [])
    const fresh = historyAfter.filter((stamp) => !historyBefore.includes(stamp)).length
    report.assert(
      '连续两次同步都入历史',
      '同步历史里新增 2 轮记录',
      fresh >= 2,
      `新增 ${fresh} 轮`,
      { historyBefore: historyBefore.length, historyAfter: historyAfter.length }
    )
  } finally {
    await restore()
  }
}
