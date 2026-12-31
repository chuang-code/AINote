import { readSwitchState, setSwitchState } from '../helpers/switch.mjs'
import {
  countRemoteChecks,
  lastAppliedPrefs,
  openSyncSettings,
  readDiagnosticLog,
  readPrefs,
  setSelectValue,
  sleep
} from '../helpers/scenario-kit.mjs'

/**
 * 场景 S2：常规定时检查。
 *
 * 复审要求：
 * - 「关闭后不再轮询」必须跨过下一次预定触发点再判定，
 *   并且断言的是「没有发出检查请求」（诊断日志里的 remote check 行），而不只是没有完整同步日志；
 * - 用 1 分钟周期做实测，避免等满 3 分钟；
 * - 三分钟周期的实测值（第 6 轮：179 s）属于既有证据，不重复等待。
 */

const POLL_CHECK_LINE = '[S3Auto] remote check trigger=poll'

/** 取诊断日志里最后一条 poll 检查请求的时刻（毫秒）。 */
function lastPollCheckAt(userDataDir) {
  const lines = readDiagnosticLog(userDataDir).filter((line) => line.includes(POLL_CHECK_LINE))
  if (!lines.length) return null
  const stamp = lines[lines.length - 1].slice(0, 24)
  const at = Date.parse(stamp)
  return Number.isNaN(at) ? null : at
}

export async function run(ctx) {
  const { report, a } = ctx
  const window = a.window

  report.begin('打开同步设置')
  const timing = await openSyncSettings(window)
  report.step(`打开同步设置耗时 ${timing.totalMs} ms`, timing)
  report.end('同步设置已打开')

  // 总开关打开后，触发器级别的开关才会渲染出来（基线里总开关是关的）。
  let masterOriginal = null
  const masterState = await readSwitchState(window, '此设备自动同步 S3')
  if (masterState.reason === 'ok' && masterState.actual === false) {
    const on = await setSwitchState(window, '此设备自动同步 S3', true)
    report.step(`打开总开关：actual=${on.actual} desired=${on.desired} reason=${on.reason}`, on)
    if (on.actual !== on.desired) {
      report.blocked('场景前置条件', '自动同步总开关可用（已对齐）', `actual=${on.actual} reason=${on.reason}`, on)
      return
    }
    masterOriginal = false
  }

  const prefsBefore = await readPrefs(window)
  const originalMinutes = Number(prefsBefore.pollMinutes ?? 3)
  report.step(`当前轮询间隔偏好=${originalMinutes} 分钟`)

  // 1) 切到 1 分钟周期，为的是尽快跨过下一次触发点
  const select = await setSelectValue(window, '常规定时检查间隔', '1 分钟')
  report.assert('轮询间隔回显', '下拉框显示「1 分钟」', select.echo === '1 分钟', select.echo, select)

  const prefs = await readPrefs(window)
  report.assert('轮询间隔持久化', 'localStorage 保留 pollMinutes=1', prefs.pollMinutes === 1, `pollMinutes=${prefs.pollMinutes}`)

  const applied = await (async () => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const value = lastAppliedPrefs(a.userDataDir)
      if (value && value.pollMinutes === 1) return value
      await sleep(400)
    }
    return lastAppliedPrefs(a.userDataDir)
  })()
  report.assert(
    '主进程生效间隔',
    '主进程 prefs.pollMinutes=1',
    applied?.pollMinutes === 1,
    `主进程 prefs=${JSON.stringify(applied)}`
  )

  // 2) 确认定时检查开关是开着的，并等一次真实的检查请求
  const pollOn = await setSwitchState(window, '前台定时检查', true)
  if (!pollOn.matched) {
    report.blocked('定时检查开关', '「前台定时检查」为开启', `reason=${pollOn.reason}`, pollOn)
    return
  }
  report.pass('定时检查开关', '「前台定时检查」为开启', '已开启', pollOn)

  report.begin('等待一次 poll 检查请求')
  const firstDeadline = Date.now() + 90000
  let firstAt = null
  while (Date.now() < firstDeadline) {
    firstAt = lastPollCheckAt(a.userDataDir)
    if (firstAt) break
    await sleep(1000)
  }
  if (!firstAt) {
    report.blocked('poll 检查请求', '90 秒内出现一次 poll 检查请求', '未观察到检查请求')
    return
  }
  report.step(`第一次 poll 检查请求时刻：${new Date(firstAt).toISOString()}`)

  const beforeCount = countRemoteChecks(a.userDataDir, 'poll')

  // 3) 关掉定时检查：按 actual === desired 判定
  report.begin('关闭定时检查')
  const off = await setSwitchState(window, '前台定时检查', false)
  report.step(
    `关闭定时检查：actual=${off.actual} desired=${off.desired} reason=${off.reason} 耗时 ${off.elapsedMs} ms`,
    off
  )
  if (off.reason === 'missing' || off.reason === 'disabled') {
    report.blocked('关闭定时检查', '「前台定时检查」读数为关闭', `控件${off.reason}`, off)
    return
  }
  report.assert('关闭定时检查', '界面读数为关闭（actual === desired）', off.actual === off.desired, `actual=${off.actual}`, off)

  // 4) 跨过下一次预定触发点：断言没有发出任何检查请求
  const nextExpected = firstAt + 60 * 1000
  const waitUntil = nextExpected + 15000
  const remain = waitUntil - Date.now()
  report.step(`等待跨过下一次预定触发点（预计 ${new Date(waitUntil).toISOString()}，还需 ${Math.round(remain / 1000)} s）`)
  if (remain > 0) await sleep(remain)

  const afterCount = countRemoteChecks(a.userDataDir, 'poll')
  report.assert(
    '关闭后不再发出检查请求',
    `跨过下一次触发点后 poll 检查请求数不变（${beforeCount} → ${afterCount}）`,
    afterCount === beforeCount,
    `poll 检查请求 ${beforeCount} → ${afterCount}`,
    { beforeCount, afterCount, nextExpected: new Date(nextExpected).toISOString() }
  )

  // 5) 复原：重新打开定时检查并还原原间隔
  const on = await setSwitchState(window, '前台定时检查', true)
  report.assert('复原定时检查', '界面读数为开启', on.actual === on.desired, `actual=${on.actual} reason=${on.reason}`, on)
  if (originalMinutes !== 1) {
    const restore = await setSelectValue(window, '常规定时检查间隔', `${originalMinutes} 分钟`)
    report.assert('复原轮询间隔', `下拉框显示「${originalMinutes} 分钟」`, restore.echo === `${originalMinutes} 分钟`, restore.echo, restore)
  }

  // 6) 前台切换：关掉「回到前台时检查」后切换窗口焦点，不得产生 foreground 触发
  report.begin('前台切换不额外触发')
  const fgOff = await setSwitchState(window, '回到前台时检查', false)
  report.step(
    `关闭前台检查：actual=${fgOff.actual} desired=${fgOff.desired} reason=${fgOff.reason} 耗时 ${fgOff.elapsedMs} ms`,
    fgOff
  )
  if (fgOff.reason === 'missing' || fgOff.reason === 'disabled') {
    report.blocked('前台检查开关', '「回到前台时检查」读数为关闭', `控件${fgOff.reason}`, fgOff)
    return
  }
  report.assert('前台检查开关', '界面读数为关闭（actual === desired）', fgOff.actual === fgOff.desired, `actual=${fgOff.actual}`, fgOff)

  const foregroundRunsBefore = readDiagnosticLog(a.userDataDir).filter((line) => line.includes('trigger=foreground')).length
  await window.bringToFront().catch(() => {})
  await sleep(3000)
  await window.evaluate(() => window.dispatchEvent(new Event('focus'))).catch(() => {})
  await sleep(3000)
  const foregroundRunsAfter = readDiagnosticLog(a.userDataDir).filter((line) => line.includes('trigger=foreground')).length
  report.assert(
    '前台切换不产生 foreground 触发',
    '切换窗口焦点后没有新的 foreground 触发',
    foregroundRunsAfter === foregroundRunsBefore,
    `foreground 触发 ${foregroundRunsBefore} → ${foregroundRunsAfter}`,
    { foregroundRunsBefore, foregroundRunsAfter }
  )

  const fgOn = await setSwitchState(window, '回到前台时检查', true)
  report.assert('复原前台检查', '界面读数为开启', fgOn.actual === fgOn.desired, `actual=${fgOn.actual} reason=${fgOn.reason}`, fgOn)

  if (masterOriginal === false) {
    const back = await setSwitchState(window, '此设备自动同步 S3', false)
    report.assert('复原总开关', '界面读数为关闭', back.actual === back.desired, `actual=${back.actual} reason=${back.reason}`, back)
  }
  report.end('前台切换检查结束')
}
