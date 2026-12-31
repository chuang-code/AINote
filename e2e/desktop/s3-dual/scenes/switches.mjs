import { readSwitchState, setSwitchState } from '../helpers/switch.mjs'
import { lastAppliedPrefs, openSyncSettings, readPrefs } from '../helpers/scenario-kit.mjs'

/**
 * 场景 switches：验证同步设置页上的开关能被真实点击切换，
 * 界面读数与主进程收到的偏好一致，且「关闭」与「开启」两个方向都成立。
 *
 * 判定规则（对应复审要求）：
 * - 一律按 actual === desired 判定，不允许把 false 当失败；
 * - 控件缺失 / 不可用 → BLOCKED（前置条件不满足），不算产品缺陷；
 * - 点击后主进程回执超时 → FAIL。
 */

/** 主进程诊断日志里会记录的偏好字段（[S3Auto] prefs applied）。 */
const MAIN_PROCESS_KEYS = new Set(['enabled', 'edit', 'delaySeconds', 'pollMinutes', 'chatFast', 'poll', 'foreground'])

/** 开关文案 → 偏好字段。 */
const SWITCH_PREF = {
  '文件保存后同步': 'edit',
  '前台定时检查': 'poll',
  '回到前台时检查': 'foreground',
  '退出前尝试同步': 'exit',
  '启动时检查': 'startup',
  '网络恢复时检查': 'online',
  '伙伴聊天快速同步': 'chatFast',
  '此设备自动同步 S3': 'enabled'
}

/** 列出页面上所有带复选框的开关及其当前状态。 */
async function listSwitches(window) {
  return window.evaluate(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    return [...document.querySelectorAll('label')]
      .filter((label) => visible(label) && label.querySelector('input[type="checkbox"]'))
      .map((label) => {
        const input = label.querySelector('input[type="checkbox"]')
        const own = (label.textContent || '').replace(/\s+/g, ' ').trim()
        const parent = (label.parentElement?.textContent || '').replace(/\s+/g, ' ').trim()
        return { own, parent, checked: !!input.checked, disabled: !!input.disabled }
      })
  })
}

export async function run(ctx) {
  const { report, a } = ctx
  const window = a.window

  report.begin('打开同步设置')
  const timing = await openSyncSettings(window)
  report.step(`打开同步设置耗时 ${timing.totalMs} ms（导航 ${timing.navMs} / 选择 S3 ${timing.selectMs} / 遮罩 ${timing.overlayMs} ms）`, timing)
  report.end('同步设置已打开')

  // 总开关打开后，触发器级别的开关才会出现在页面上；先把它打开再清点。
  const masterLabel = '此设备自动同步 S3'
  let masterOriginal = null
  const masterState = await readSwitchState(window, masterLabel)
  if (masterState.reason === 'ok') {
    masterOriginal = masterState.actual
    if (!masterOriginal) {
      report.begin('打开自动同步总开关')
      const on = await setSwitchState(window, masterLabel, true)
      report.step(`打开总开关：actual=${on.actual} desired=${on.desired} reason=${on.reason}`, on)
      if (on.reason === 'disabled') {
        report.blocked('开关清单', '自动同步总开关可用（已对齐）', '控件不可用', on)
        return
      }
      report.assert('总开关已打开', '界面读数为开启', on.actual === on.desired, `actual=${on.actual} reason=${on.reason}`, on)
      report.end('打开自动同步总开关')
      await window.waitForTimeout(800)
    }
  }

  const switches = await listSwitches(window)
  report.step(`页面上可见开关：${switches.map((s) => `${s.own || s.parent}=${s.checked}`).join('，') || '（无）'}`)

  const present = new Set(switches.flatMap((s) => [s.own, s.parent]).filter(Boolean))
  const targets = Object.keys(SWITCH_PREF).filter((label) => present.has(label))

  if (!targets.length) {
    report.blocked('开关清单', '找到可切换的同步开关', `页面上未找到任何已知开关：${[...present].join('，')}`)
    return
  }
  report.pass('开关清单', '找到可切换的同步开关', targets.join('、'))

  for (const label of targets) {
    const prefKey = SWITCH_PREF[label]
    const initial = await readSwitchState(window, label)
    if (initial.reason === 'missing') {
      report.blocked(`开关可读-${label}`, `读到「${label}」的当前状态`, '控件缺失', initial)
      continue
    }
    report.pass(`开关可读-${label}`, `读到「${label}」的当前状态`, String(initial.actual))

    // 方向一：切到相反状态（on→off 或 off→on 都覆盖到）
    const target = !initial.actual
    report.begin(`切换「${label}」→ ${target ? '开启' : '关闭'}`)
    const forward = await setSwitchState(window, label, target)
    report.step(
      `「${label}」切到 ${target ? '开启' : '关闭'}：actual=${forward.actual} desired=${forward.desired} reason=${forward.reason} 耗时 ${forward.elapsedMs} ms`,
      forward
    )
    if (forward.reason === 'missing' || forward.reason === 'disabled') {
      report.blocked(`开关切换-${label}`, `「${label}」${target ? '开启' : '关闭'}`, `控件${forward.reason}`, forward)
      continue
    }
    report.assert(
      `开关切换-${label}`,
      `界面读数为 ${target}（目标 ${target}）`,
      forward.actual === forward.desired,
      `actual=${forward.actual} desired=${forward.desired} reason=${forward.reason}`,
      forward
    )
    if (forward.reason === 'timeout') {
      report.fail(`开关回执-${label}`, `主进程在 ${forward.elapsedMs} ms 内回执`, `reason=timeout`)
      continue
    }

    // 主进程收到的偏好必须与界面一致（只对主进程会记录的字段断言；
    // 其余字段主进程没有落日志，改为核对渲染进程持久化值）
    const persisted = await readPrefs(window)
    if (MAIN_PROCESS_KEYS.has(prefKey)) {
      const prefs = lastAppliedPrefs(a.userDataDir)
      const prefValue = prefs ? prefs[prefKey] : undefined
      report.assert(
        `开关主进程一致-${label}`,
        `主进程 prefs.${prefKey}=${target}`,
        prefValue === target,
        `主进程 prefs=${JSON.stringify(prefs)}`,
        { prefKey, prefValue }
      )
    } else {
      report.assert(
        `开关持久化一致-${label}`,
        `本地偏好 ${prefKey}=${target}`,
        persisted[prefKey] === target,
        `本地偏好 ${prefKey}=${persisted[prefKey]}`,
        { prefKey, prefValue: persisted[prefKey] }
      )
    }

    // 方向二：切回原状态
    const back = await setSwitchState(window, label, initial.actual)
    report.assert(
      `开关回切-${label}`,
      `界面读数回到 ${initial.actual}`,
      back.actual === back.desired,
      `actual=${back.actual} desired=${back.desired} reason=${back.reason}`,
      back
    )
    const persistedBack = await readPrefs(window)
    if (MAIN_PROCESS_KEYS.has(prefKey)) {
      const prefsBack = lastAppliedPrefs(a.userDataDir)
      report.assert(
        `开关回切主进程一致-${label}`,
        `主进程 prefs.${prefKey}=${initial.actual}`,
        prefsBack ? prefsBack[prefKey] === initial.actual : false,
        `主进程 prefs=${JSON.stringify(prefsBack)}`
      )
    } else {
      report.assert(
        `开关回切持久化一致-${label}`,
        `本地偏好 ${prefKey}=${initial.actual}`,
        persistedBack[prefKey] === initial.actual,
        `本地偏好 ${prefKey}=${persistedBack[prefKey]}`
      )
    }
    report.end(`「${label}」双向切换完成`)
  }

  // 复原总开关到进入场景时的状态。
  if (masterOriginal === false) {
    report.begin('复原自动同步总开关')
    const restore = await setSwitchState(window, masterLabel, false)
    report.assert('总开关已复原', '界面读数回到关闭', restore.actual === restore.desired, `actual=${restore.actual} reason=${restore.reason}`, restore)
    report.end('复原自动同步总开关')
  }
}
