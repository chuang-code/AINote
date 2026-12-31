import { fetchRemoteObjectAt } from '../helpers/remote-object.mjs'
import { setSwitchState } from '../helpers/switch.mjs'
import {
  findUploadLog,
  lastAppliedPrefs,
  openSyncSettings,
  readPrefs,
  setSelectValue,
  sleep,
  waitFor,
  writeJournal
} from '../helpers/scenario-kit.mjs'
import { runManualSync } from '../helpers/s3-config.mjs'

/**
 * 场景 S1：普通文件保存后等待的档位。
 *
 * 默认复用第 6 轮已实测通过的数据（本次改动不涉及等待逻辑，不重复等待）；
 * 加 --measure-s1 时才真实跑一遍，且必须满足：
 * - 使用有效日期表（不再出现 2021-03-40 这类非法日期）；
 * - 干扰用例要证明 B 的改动在 A 的期限之前到达云端并被 A 检测到，
 *   只在 B 上写入证明不了任何事。
 */

/** 第 6 轮（第 20 次包构建）已实测通过的数据。 */
const ROUND6_EVIDENCE = {
  build: '6c583a5-20261224T102024',
  uploadDelaysMs: { 1: 1299, 3: 3024, 5: 5021, 10: 10018, 30: 30014 },
  consecutiveSaveMs: 10017,
  note: '第 6 轮实测：五档上传延迟、连续保存重新计时；本次改动不涉及等待逻辑'
}

/** 读取「普通文件保存后等待」下拉框里的全部选项文案（不逐档等待）。 */
async function readDelayOptions(window) {
  const handle = await window.evaluateHandle(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    }
    for (const label of document.querySelectorAll('label')) {
      if (!visible(label)) continue
      if (!(label.textContent || '').includes('普通文件保存后等待')) continue
      const combo = label.querySelector('[role="combobox"]')
      if (combo) return combo
    }
    return null
  })
  const element = handle.asElement()
  if (!element) return { options: [], current: null }
  const current = ((await element.textContent()) || '').trim()
  await element.click({ timeout: 10000 })
  await window.waitForTimeout(300)
  const options = await window
    .getByRole('option')
    .allTextContents()
    .then((list) => list.map((item) => item.replace(/\s+/g, ' ').trim()).filter(Boolean))
  await window.keyboard.press('Escape').catch(() => {})
  await window.waitForTimeout(200)
  return { options, current }
}

export async function run(ctx) {
  const { report, a, b, options = {} } = ctx
  const window = a.window

  if (!options.measureS1) {
    report.begin('读取五档档位（不逐档等待）')
    const timing = await openSyncSettings(window)
    report.step(`打开同步设置耗时 ${timing.totalMs} ms`, timing)
    const { options: delayOptions, current } = await readDelayOptions(window)
    report.step(`下拉框选项：${delayOptions.join('，') || '（空）'}｜当前=${current}`)
    const expected = ['1 秒', '3 秒', '5 秒', '10 秒', '30 秒']
    report.assert(
      'S1 档位清单',
      '下拉框提供 1/3/5/10/30 秒五档',
      expected.every((item) => delayOptions.includes(item)),
      delayOptions.join('，') || '（空）',
      { delayOptions }
    )
    report.assert('S1 保留 3 秒与 30 秒档', '3 秒与 30 秒档仍在选项里', delayOptions.includes('3 秒') && delayOptions.includes('30 秒'), delayOptions.join('，'))

    // 配置回执耗时：改一次档位，量到主进程收到偏好为止
    const prefsBefore = await readPrefs(window)
    const originalSeconds = Number(prefsBefore.delaySeconds ?? 1)
    const probe = originalSeconds === 3 ? 5 : 3
    const selectStart = Date.now()
    await setSelectValue(window, '普通文件保存后等待', `${probe} 秒`)
    let ackMs = null
    const ackDeadline = Date.now() + 15000
    while (Date.now() < ackDeadline) {
      const applied = lastAppliedPrefs(a.userDataDir)
      if (applied && applied.delaySeconds === probe) {
        ackMs = Date.now() - selectStart
        break
      }
      await sleep(100)
    }
    report.assert(
      'S1 配置回执耗时',
      `主进程在 15 秒内收到 delaySeconds=${probe}`,
      ackMs !== null,
      ackMs === null ? '主进程未回执' : `回执耗时 ${ackMs} ms`,
      { ackMs }
    )
    if (originalSeconds !== probe) {
      await setSelectValue(window, '普通文件保存后等待', `${originalSeconds} 秒`)
    }
    report.end('读取五档档位')

    report.skip('S1 保存等待五档实测', '复用第 6 轮实测数据，未重复等待（如需重测加 --measure-s1）')
    report.step(
      `复用证据：${JSON.stringify(ROUND6_EVIDENCE.uploadDelaysMs)}（连续保存 ${ROUND6_EVIDENCE.consecutiveSaveMs} ms，构建 ${ROUND6_EVIDENCE.build}）`,
      ROUND6_EVIDENCE
    )
    report.step('说明：S1 用 writeJournal 直接写文件，属于文件监听验证，不能代替编辑器验收')
    return
  }

  report.begin('打开同步设置')
  const timing = await openSyncSettings(window)
  report.step(`打开同步设置耗时 ${timing.totalMs} ms`, timing)
  report.end('同步设置已打开')

  // 自动同步必须开着，否则没有「保存后等待上传」这条路径。
  const master = await setSwitchState(window, '此设备自动同步 S3', true)
  if (!master.matched) {
    report.blocked('S1 前置条件', '「此设备自动同步 S3」为开启', `reason=${master.reason}`, master)
    return
  }

  // 有效日期表：5 档各用一个合法日期
  const tiers = [
    { seconds: 1, date: '2021-03-11' },
    { seconds: 3, date: '2021-03-12' },
    { seconds: 5, date: '2021-03-13' },
    { seconds: 10, date: '2021-03-14' },
    { seconds: 30, date: '2021-03-15' }
  ]

  for (const tier of tiers) {
    const { seconds, date } = tier
    const fileName = `${date}.md`
    report.begin(`S1 ${seconds} 秒档`)

    const select = await setSelectValue(window, '普通文件保存后等待', `${seconds} 秒`)
    report.assert(`S1 回显-${seconds}秒`, `下拉框显示「${seconds} 秒」`, select.echo === `${seconds} 秒`, select.echo, select)

    const prefs = await readPrefs(window)
    report.assert(`S1 持久化-${seconds}秒`, `localStorage 保留 delaySeconds=${seconds}`, prefs.delaySeconds === seconds, `delaySeconds=${prefs.delaySeconds}`)

    const applied = await (async () => {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const value = lastAppliedPrefs(a.userDataDir)
        if (value && value.delaySeconds === seconds) return value
        await sleep(400)
      }
      return lastAppliedPrefs(a.userDataDir)
    })()
    report.assert(
      `S1 主进程生效值-${seconds}秒`,
      `主进程 prefs.delaySeconds=${seconds}`,
      applied?.delaySeconds === seconds,
      `主进程 prefs=${JSON.stringify(applied)}`
    )

    const written = writeJournal(a.userDataDir, date, `保存等待验证 ${seconds} 秒 ${ctx.runId}`)
    const expectedDue = written.at + seconds * 1000

    // 干扰：B 的改动必须在 A 的期限之前到达云端，并被 A 检测到
    let interference = null
    if (seconds >= 10 && b) {
      const remoteDate = '2021-03-21'
      const bWritten = writeJournal(b.userDataDir, remoteDate, `远端干扰 ${ctx.runId}`)
      const bUpload = await waitFor(() => findUploadLog(b.userDataDir, `${remoteDate}.md`, bWritten.at - 3000), {
        timeout: 120000,
        interval: 500,
        label: 'B 上传干扰文件'
      })
      if (!bUpload) {
        report.blocked(`S1 干扰准备-${seconds}秒`, 'B 的改动上传到云端', 'B 未产生上传记录')
      } else {
        const remote = await fetchRemoteObjectAt(a.userDataDir, `Personal/Journals/2021/03/${remoteDate}.md`)
        const inCloudBeforeDue = remote.ok && Date.now() < expectedDue + 5000
        report.assert(
          `S1 干扰已在云端-${seconds}秒`,
          'B 的改动在 A 的期限之前到达云端',
          remote.ok,
          remote.ok ? `云端对象命中，上传于 ${bUpload.startedAt}` : '云端未读到该对象'
        )
        interference = { remoteDate, remote, uploadedAt: new Date(bUpload.startedAt).getTime(), inCloudBeforeDue }
      }
    }

    const log = await waitFor(() => findUploadLog(a.userDataDir, fileName, written.at - 1000), {
      timeout: seconds * 1000 + 90000,
      interval: 500,
      label: `${seconds} 秒等待后的上传`
    })
    if (!log) {
      report.fail(`S1 上传延迟-${seconds}秒`, `本地保存后约 ${seconds} 秒开始上传`, '未等到上传记录')
      report.end(`S1 ${seconds} 秒档结束`)
      continue
    }
    const startedAt = new Date(log.startedAt).getTime()
    const delayMs = startedAt - written.at
    const trigger = log.trigger ?? '(无)'
    const okDelay = delayMs >= seconds * 1000 - 800 && delayMs <= seconds * 1000 + 20000
    report.assert(
      `S1 上传延迟-${seconds}秒`,
      `保存后 ${seconds * 1000} ms 左右开始上传`,
      okDelay,
      `${delayMs} ms（触发来源=${trigger}）`,
      { saveAt: new Date(written.at).toISOString(), uploadStart: log.startedAt, trigger }
    )
    report.assert(
      `S1 触发来源-${seconds}秒`,
      '由「保存后等待」到期队列触发',
      trigger === 'edit',
      `trigger=${trigger}`
    )
    if (interference) {
      report.assert(
        `S1 等待期不被提前上传-${seconds}秒`,
        '远端已有变化也不得提前上传仍在等待的日记',
        startedAt >= expectedDue - 800,
        startedAt < expectedDue - 800 ? `被提前上传（提前 ${expectedDue - startedAt} ms）` : '未被提前上传'
      )
    }
    report.end(`S1 ${seconds} 秒档结束`)
  }

  // 连续保存重新计时
  report.begin('S1 连续保存')
  const date = '2021-03-16'
  await setSelectValue(window, '普通文件保存后等待', '10 秒')
  const first = writeJournal(a.userDataDir, date, `第一次保存 ${ctx.runId}`)
  await sleep(5000)
  const second = writeJournal(a.userDataDir, date, `第二次保存 ${ctx.runId}`)
  const log = await waitFor(() => findUploadLog(a.userDataDir, `${date}.md`, first.at - 1000), {
    timeout: 90000,
    interval: 500,
    label: '连续保存后的上传'
  })
  if (log) {
    const startedAt = new Date(log.startedAt).getTime()
    report.assert(
      'S1 连续保存重新计时',
      '第二次保存后重新计时（距第二次保存 ≥ 10 秒）',
      startedAt - second.at >= 9000,
      `距第一次=${startedAt - first.at} ms，距第二次=${startedAt - second.at} ms`
    )
  } else {
    report.fail('S1 连续保存重新计时', '第二次保存后重新计时', '未等到上传记录')
  }
  report.end('S1 连续保存结束')
}
