#!/usr/bin/env node
/**
 * 统一入口：pnpm test:e2e:s3
 *
 * 用法：
 *   node e2e/desktop/s3-dual/run-s3-e2e.mjs [--case baseline|diary] [--run-id <id>]
 *                                   [--keep] [--headful]
 *
 * 约束：
 * - 自动化 A/B 与长期 A/B 严格分离：每次运行创建独立 runId 目录与专属对象前缀；
 * - 使用真实打包 EXE、真实本地 S3（RustFS），不连生产桶；
 * - 业务动作全部通过可见控件与真实点击完成；
 * - 证据（截图、结果清单、脱敏日志）写入 test-reports/<runId>/。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances } from './launch-packaged-dual.mjs'
import { completeOnboarding } from './helpers/onboarding.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { createDiary, waitForDiaryVisible } from './helpers/diary.mjs'
import { localVaultContains, readS3StatusText, readSyncLogs } from './helpers/inspect.mjs'
import {
  enableFileSyncSwitch,
  enableSwitch,
  fillS3Config,
  runManualSync,
  saveS3Config,
  selectS3Target,
  testS3Connection
} from './helpers/s3-config.mjs'
import {
  PERSISTENT_ROOT,
  S3_PREFIX,
  ensureDir,
  readPackBuildInfo,
  resolveRunPaths
} from './paths.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  const inline = args.find((item) => item.startsWith(`${name}=`))
  return inline ? inline.slice(name.length + 1) : fallback
}

const caseName = argValue('--case', 'baseline')
const runId = argValue(
  '--run-id',
  `s3-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`
)
const paths = resolveRunPaths(runId)
ensureDir(paths.root)
ensureDir(paths.reports)

// 每次运行使用专属前缀，避免污染长期 A/B 的对象范围
const prefix = `${S3_PREFIX}e2e/${runId}/`

const results = []
function record(id, expected, actual, status, evidence = null) {
  results.push({ id, expected, actual, status, evidence })
  console.log(`[${status}] ${id}｜预期：${expected}｜实际：${actual}`)
}

console.log(`[run] runId=${runId}`)
console.log(`[run] 用例=${caseName}`)
console.log(`[run] 对象前缀=${prefix}`)
console.log(`[run] 报告目录=${paths.reports}`)
console.log(`[run] 打包构建信息=${JSON.stringify(readPackBuildInfo())}`)

const { a, b, closeAll } = await launchDualInstances({
  instanceA: paths.instanceA,
  instanceB: paths.instanceB
})

const evidence = []
async function shoot(instance, name) {
  const file = join(paths.reports, `${name}.png`)
  await instance.window.screenshot({ path: file })
  evidence.push(file)
  return file
}

try {
  for (const instance of [a, b]) {
    await completeOnboarding(instance.window)
    record(
      `引导-${instance.label}`,
      '完成首次引导并进入主界面',
      instance.window.url().split('#').pop() || instance.window.url(),
      instance.window.url().includes('/welcome') ? 'FAIL' : 'PASS'
    )
  }

  for (const instance of [a, b]) {
    await navigateTo(instance.window, '增量同步')
    await selectS3Target(instance.window)
    const switchOn = await enableFileSyncSwitch(instance.window)
    record(
      `文件同步开关-${instance.label}`,
      '「文件同步」总开关处于开启状态',
      switchOn ? '已开启' : '未开启',
      switchOn ? 'PASS' : 'FAIL'
    )
    await fillS3Config(instance.window, { path: prefix })
    await saveS3Config(instance.window)
    await shoot(instance, `${instance.label}-s3-config`)
  }

  for (const instance of [a, b]) {
    const text = await testS3Connection(instance.window)
    const ok = /成功/.test(text) && !/失败/.test(text)
    record(
      `测试连接-${instance.label}`,
      '连接成功',
      ok ? '成功' : '未看到成功提示',
      ok ? 'PASS' : 'FAIL'
    )
    await shoot(instance, `${instance.label}-s3-test`)
  }

  for (const instance of [a, b]) {
    const result = await runManualSync(instance.window)
    record(
      `首次手动同步-${instance.label}`,
      '完成首次对齐且无冲突提示',
      result.completed ? '完成' : `未完成（failed=${result.failed}）`,
      result.completed ? 'PASS' : 'FAIL'
    )
    await shoot(instance, `${instance.label}-first-sync`)
  }

  if (caseName === 'diary') {
    // 自动同步开关：允许设备在本地变更后自动与 S3 对齐
    for (const instance of [a, b]) {
      await navigateTo(instance.window, '增量同步')
      await selectS3Target(instance.window)
      const autoOn = await enableSwitch(instance.window, '此设备自动同步 S3')
      record(
        `自动同步开关-${instance.label}`,
        '「此设备自动同步 S3」处于开启状态',
        autoOn ? '已开启' : '未开启',
        autoOn ? 'PASS' : 'FAIL'
      )
      await shoot(instance, `${instance.label}-auto-sync-switch`)
    }

    // A → B：A 新建日记，观察 B 是否在无需切页/刷新的情况下自动看到
    const titleA = `E2E同步验证-${runId}`
    const bodyA = `来自 A 的内容 ${runId}`
    await createDiary(a.window, { title: titleA, body: bodyA })
    await shoot(a, 'A-diary-created')
    record('A 新建日记', 'A 端保存成功', titleA, 'PASS')

    const seenBodyByB = await waitForDiaryVisible(b.window, bodyA, 90000)
    await shoot(b, 'B-auto-observed')
    const dataLayerB = localVaultContains(paths.instanceB, bodyA)
    record(
      'E01a 内容 A→B 自动显示',
      'B 端无需切页/刷新即可看到 A 的日记正文',
      seenBodyByB ? '界面自动可见' : '界面未自动可见',
      seenBodyByB ? 'PASS' : 'FAIL'
    )
    record(
      'E01a 数据层 A→B',
      'B 端本地资料目录已包含 A 的日记正文',
      dataLayerB.found ? '数据已落地' : '数据未落地',
      dataLayerB.found ? 'PASS' : 'FAIL'
    )

    let reopenedOnly = false
    if (!seenBodyByB) {
      await navigateTo(b.window, 'AI 记忆')
      await navigateTo(b.window, '日记')
      reopenedOnly = await waitForDiaryVisible(b.window, bodyA, 20000)
      await shoot(b, 'B-after-reopen')
      record(
        'E01a 重开后才出现',
        '区分「重开/切页后才出现」与真正自动出现',
        reopenedOnly ? '切页后才出现' : '切页后仍未出现',
        reopenedOnly ? 'FAIL' : 'FAIL'
      )
    }

    const titleKeptByB = await waitForDiaryVisible(b.window, titleA, 5000)
    record(
      'E01b 标题 A→B 保留',
      'B 端可见的日记标题与 A 端一致',
      titleKeptByB ? '标题保留' : '标题被覆盖',
      titleKeptByB ? 'PASS' : 'FAIL'
    )

    // B → A：反向验证
    const titleB = `E2E同步验证-B-${runId}`
    const bodyB = `来自 B 的内容 ${runId}`
    await createDiary(b.window, { title: titleB, body: bodyB })
    await shoot(b, 'B-diary-created')
    const seenBodyByA = await waitForDiaryVisible(a.window, bodyB, 90000)
    await shoot(a, 'A-auto-observed')
    const dataLayerA = localVaultContains(paths.instanceA, bodyB)
    record(
      'E01c 内容 B→A 自动显示',
      'A 端无需切页/刷新即可看到 B 的日记正文',
      seenBodyByA ? '界面自动可见' : '界面未自动可见',
      seenBodyByA ? 'PASS' : 'FAIL'
    )
    record(
      'E01c 数据层 B→A',
      'A 端本地资料目录已包含 B 的日记正文',
      dataLayerA.found ? '数据已落地' : '数据未落地',
      dataLayerA.found ? 'PASS' : 'FAIL'
    )

    // 诊断：读取两端自动同步状态（状态行在「增量同步」页）
    for (const instance of [a, b]) {
      await navigateTo(instance.window, '增量同步')
      await selectS3Target(instance.window)
      await instance.window.waitForTimeout(500)
      record(
        `诊断 S3 状态-${instance.label}`,
        '记录自动同步状态文本（阶段/阻塞原因）',
        (await readS3StatusText(instance.window)) || '（无状态文本）',
        'PASS'
      )
      await shoot(instance, `${instance.label}-s3-status`)
    }
  }

  // 同步滚动日志摘要（用于诊断 A/B 是否真的发生过冲突裁决）
  for (const [instance, dir] of [
    [a, paths.instanceA],
    [b, paths.instanceB]
  ]) {
    const logs = readSyncLogs(dir)
    const totalConflicts = logs.reduce((sum, log) => sum + (log.summary?.conflicts ?? 0), 0)
    const totalUploaded = logs.reduce((sum, log) => sum + (log.summary?.uploaded ?? 0), 0)
    const totalDownloaded = logs.reduce((sum, log) => sum + (log.summary?.downloaded ?? 0), 0)
    record(
      `同步日志-${instance.label}`,
      '记录本侧同步轮次与冲突计数',
      `轮次=${logs.length} 上传=${totalUploaded} 下载=${totalDownloaded} 冲突=${totalConflicts}`,
      'PASS',
      logs.map((log) => ({
        startedAt: log.startedAt,
        direction: log.direction,
        success: log.success,
        summary: log.summary,
        deviceId: log.deviceId
      }))
    )
  }

  record(
    '用例范围',
    '自动化 A/B 与长期 A/B 目录分离',
    `自动化：${paths.root}；长期：${PERSISTENT_ROOT}`,
    'PASS'
  )
} catch (error) {
  record('运行', '用例正常结束', error instanceof Error ? error.message : String(error), 'FAIL')
  await shoot(a, 'error-a').catch(() => {})
  await shoot(b, 'error-b').catch(() => {})
} finally {
  await closeAll()
  const resultPath = join(paths.reports, 'results.json')
  writeFileSync(
    resultPath,
    JSON.stringify({ runId, caseName, prefix, at: new Date().toISOString(), results }, null, 2),
    'utf8'
  )
  console.log(`[run] 结果：${resultPath}`)
  const failed = results.filter((r) => r.status !== 'PASS')
  console.log(`[run] 统计：${results.length - failed.length} 通过 / ${failed.length} 失败`)
  process.exit(failed.length ? 1 : 0)
}
