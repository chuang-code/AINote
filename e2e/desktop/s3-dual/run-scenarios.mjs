#!/usr/bin/env node
/**
 * 定向场景执行器：把复审要求里「大而全的一次性全量跑」拆成可单独进入的场景。
 *
 * 用法：
 *   node e2e/desktop/s3-dual/run-scenarios.mjs --scenes switches,modal
 *   node e2e/desktop/s3-dual/run-scenarios.mjs --scenes D1
 *   node e2e/desktop/s3-dual/run-scenarios.mjs --list
 *
 * 场景与前置条件：
 *   switches  只开 A 端：验证四个开关能双向切换，且与主进程偏好一致
 *   modal     只开 A 端：连续两次手动同步都能完成且不留遮罩
 *   S1        只开 A 端：保存后等待档位（默认复用既有实测数据，不重等）
 *   S2        只开 A 端：定时检查间隔与关闭后不再轮询
 *   D1        开 A+B：同段冲突的防覆盖与裁决
 *   D2        开 A+B：三个冲突同时挂起、重启后仍在、逐条裁决
 *   H1        只开 A 端：同步历史明细
 *   R24       开 A+B：第 24 次包定向复测（浮层、去重与保护范围、云端再次更新、来源标识）
 *
 * 约束：
 * - 每个场景从「已引导 + 已配置 + 已对齐」的隔离基线复制一份环境，用独立对象前缀；
 * - 绝不复用长期 A/B 目录；场景串行执行（共享配置与窗口焦点）；
 * - 每条记录立刻落盘，前置条件不满足记 BLOCKED 并只停依赖链。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchDualInstances, launchPackagedInstance } from './launch-packaged-dual.mjs'
import { completeOnboarding, waitForAppReady } from './helpers/onboarding.mjs'
import { Reporter } from './helpers/report.mjs'
import {
  baselinePaths,
  cloneInstance,
  isBaselineReady,
  scenarioPaths,
  writeBaselineMarker
} from './helpers/env.mjs'
import {
  enableFileSyncSwitch,
  fillS3Config,
  runManualSync,
  saveS3Config,
  selectS3Target,
  testS3Connection
} from './helpers/s3-config.mjs'
import { navigateTo } from './helpers/navigation.mjs'
import { dismissOverlays } from './helpers/overlay.mjs'
import { readDeviceState, readPrefs, setSelectValue } from './helpers/scenario-kit.mjs'
import { ensureDir, readPackBuildInfo, resolveRunPaths } from './paths.mjs'

import * as switchesScene from './scenes/switches.mjs'
import * as modalScene from './scenes/modal.mjs'
import * as s1Scene from './scenes/s1.mjs'
import * as s2Scene from './scenes/s2.mjs'
import * as d1Scene from './scenes/d1.mjs'
import * as d2Scene from './scenes/d2.mjs'
import * as h1Scene from './scenes/h1.mjs'
import * as r24Scene from './scenes/r24.mjs'

const args = process.argv.slice(2)
function argValue(name, fallback = '') {
  const index = args.indexOf(name)
  if (index >= 0 && args[index + 1]) return args[index + 1]
  const inline = args.find((item) => item.startsWith(`${name}=`))
  return inline ? inline.slice(name.length + 1) : fallback
}
const hasFlag = (name) => args.includes(name)

const SCENES = {
  switches: { module: switchesScene, needs: ['a'], title: '开关双向切换' },
  modal: { module: modalScene, needs: ['a'], title: '连续手动同步与残留弹窗' },
  S1: { module: s1Scene, needs: ['a', 'b'], title: '保存后等待档位' },
  S2: { module: s2Scene, needs: ['a'], title: '定时检查间隔与关闭后不再轮询' },
  D1: { module: d1Scene, needs: ['a', 'b'], title: '同段冲突防覆盖' },
  D2: { module: d2Scene, needs: ['a', 'b'], title: '三个冲突与重启后逐条裁决' },
  H1: { module: h1Scene, needs: ['a'], title: '同步历史明细', reuseFrom: 'D2', keepPrefix: true },
  R24: { module: r24Scene, needs: ['a', 'b'], title: '第 24 次包定向复测' }
}

/** 场景执行顺序：先开关与弹窗，再冲突，最后历史与本轮定向复测。 */
const ORDER = ['switches', 'modal', 'S1', 'S2', 'D1', 'D2', 'H1', 'R24']

if (hasFlag('--list')) {
  console.log('可用场景：')
  for (const name of ORDER) {
    console.log(`  ${name.padEnd(9)} ${SCENES[name].title}（需要端：${SCENES[name].needs.join('+')}）`)
  }
  process.exit(0)
}

const requested = argValue('--scenes', 'switches,modal')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const unknown = requested.filter((name) => !SCENES[name])
if (unknown.length) {
  console.error(`未知场景：${unknown.join(',')}（用 --list 查看全部）`)
  process.exit(2)
}
const sceneNames = ORDER.filter((name) => requested.includes(name))

const runId = argValue('--run-id', `r20-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}`)
const paths = resolveRunPaths(runId)
ensureDir(paths.root)
ensureDir(paths.reports)
const shotDir = join(paths.reports, 'shots')
ensureDir(shotDir)

const baseline = baselinePaths(argValue('--baseline') || 'baseline-v1')
const report = new Reporter({
  runId,
  reportsDir: paths.reports,
  prefix: sceneNames.map((scene) => `${baseline.prefix}../${runId}/${scene}/`).join(' '),
  build: readPackBuildInfo(),
  scenes: sceneNames
})

report.step(`runId=${runId}`)
report.step(`构建=${JSON.stringify(readPackBuildInfo())}`)
report.step(`场景=${sceneNames.join(',')}`)
report.step(`报告目录=${paths.reports}`)

/* ────────────────────────── 基线环境 ────────────────────────── */

/** 建一份「已引导 + 已配置 + 已对齐」的隔离基线，后续场景都从这里复制。 */
async function ensureBaseline() {
  if (isBaselineReady(baseline) && !hasFlag('--rebuild-baseline')) {
    report.step(`复用已有基线：${baseline.root}`)
    try {
      const info = JSON.parse(readFileSync(baseline.marker, 'utf8'))
      baseline.preferences = info.preferences ?? null
    } catch {
      baseline.preferences = null
    }
    report.step(`基线偏好：${JSON.stringify(baseline.preferences)}`)
    return true
  }
  report.step(`准备基线环境：${baseline.root}`)
  ensureDir(baseline.root)
  let preferences = null
  const { a, b, closeAll } = await launchDualInstances({
    instanceA: baseline.instanceA,
    instanceB: baseline.instanceB
  })
  try {
    for (const instance of [a, b]) {
      await completeOnboarding(instance.window)
      if (instance.window.url().includes('/welcome')) {
        throw new Error(`${instance.label} 端引导未完成，仍停留在引导页`)
      }
      await navigateTo(instance.window, '增量同步')
      await selectS3Target(instance.window)
      await dismissOverlays(instance.window)
      await instance.window.waitForTimeout(500)
      await enableFileSyncSwitch(instance.window)
      await fillS3Config(instance.window, { path: baseline.prefix })
      await saveS3Config(instance.window)
      const text = await testS3Connection(instance.window)
      report.step(`基线 ${instance.label} 连接测试：${/成功/.test(text) ? '成功' : text.slice(-80)}`)
    }
    for (const instance of [a, b]) {
      const result = await runManualSync(instance.window, { shotDir, tag: `baseline-${instance.label}` })
      report.step(`基线 ${instance.label} 首次对齐：${result.completed ? '完成' : '未完成'}`)
    }
    // 记录基线偏好，场景换作用域后要恢复回来。
    preferences = await readPrefs(a.window)
    report.step(`基线偏好：${JSON.stringify(preferences)}`)
  } finally {
    await closeAll()
  }
  writeBaselineMarker(baseline, { build: readPackBuildInfo(), preferences })
  report.step(`基线就绪：${baseline.root}`)
  return true
}

/* ────────────────────────── 单场景执行 ────────────────────────── */

/** 为一个场景准备独立环境：复制基线、改成场景专属对象前缀。 */
async function prepareScene(scene) {
  const meta = SCENES[scene]
  const scenePaths = scenarioPaths(paths.root, scene)
  mkdirSync(scenePaths.root, { recursive: true })
  // H1 复用 D2 场景已经产生的数据：直接用 D2 的目录，不再复制、不改前缀。
  if (meta.reuseFrom) {
    const source = scenarioPaths(paths.root, meta.reuseFrom)
    if (existsSync(source.instanceA)) {
      report.step(`复用 ${meta.reuseFrom} 场景的环境：${source.root}`)
      return { ...source, prefix: source.prefix, reused: true }
    }
    report.step(`${meta.reuseFrom} 场景目录不存在，改为从基线复制`)
  }
  cloneInstance(baseline.instanceA, scenePaths.instanceA)
  cloneInstance(baseline.instanceB, scenePaths.instanceB)
  return scenePaths
}

/** 把实例的 S3 路径前缀改成本场景专属前缀。 */
async function applyScenePrefix(instance, prefix) {
  await waitForAppReady(instance.window)
  await navigateTo(instance.window, '增量同步')
  await selectS3Target(instance.window)
  await dismissOverlays(instance.window)
  await instance.window.waitForTimeout(400)
  await fillS3Config(instance.window, { path: prefix })
  await saveS3Config(instance.window)
}

/** 恢复基线里的等待时间与轮询间隔（换作用域后偏好会回到默认值）。 */
async function restoreBaselinePrefs(window, scene, label) {
  const saved = baseline.preferences
  if (!saved) return
  const current = await readPrefs(window)
  if (saved.delaySeconds && saved.delaySeconds !== current.delaySeconds) {
    const result = await setSelectValue(window, '普通文件保存后等待', `${saved.delaySeconds} 秒`)
    report.step(`${label} 端恢复等待时间=${saved.delaySeconds} 秒（回显「${result.echo}」）`)
  }
  if (saved.pollMinutes && saved.pollMinutes !== current.pollMinutes) {
    const result = await setSelectValue(window, '常规定时检查间隔', `${saved.pollMinutes} 分钟`)
    report.step(`${label} 端恢复轮询间隔=${saved.pollMinutes} 分钟（回显「${result.echo}」）`)
  }
}

/** 执行一个场景；失败只影响本场景，其余场景照常。 */
async function runScene(scene) {
  const meta = SCENES[scene]
  report.setScene(scene)
  const scenePaths = await prepareScene(scene)
  report.step(`场景目录=${scenePaths.root}｜对象前缀=${scenePaths.prefix}`)

  let instances = null
  try {
    const need = new Set(meta.needs)
    if (need.has('a') && need.has('b')) {
      instances = await launchDualInstances({
        instanceA: scenePaths.instanceA,
        instanceB: scenePaths.instanceB
      })
    } else if (need.has('a')) {
      const a = await launchPackagedInstance({ label: 'A', userDataDir: scenePaths.instanceA })
      instances = { a, b: null, closeAll: async () => a.close() }
    } else {
      const b = await launchPackagedInstance({ label: 'B', userDataDir: scenePaths.instanceB })
      instances = { a: null, b, closeAll: async () => b.close() }
    }

    await instances.a?.window.waitForTimeout(2500)
    await instances.b?.window.waitForTimeout(2500)

    for (const instance of [instances.a, instances.b]) {
      if (!instance) continue
      if (SCENES[scene].keepPrefix) continue
      await applyScenePrefix(instance, scenePaths.prefix)
      // 换前缀会改变同步作用域：设备回到「未对齐」，偏好也会回到默认值。
      // 这里重新做一次手动同步完成对齐，并把基线偏好恢复回来。
      const align = await runManualSync(instance.window, { shotDir, tag: `align-${scene}-${instance.label}` })
      const deviceState = await readDeviceState(instance.window)
      report.step(
        `${instance.label} 端重新对齐：${align.completed ? '完成' : '未完成'}，scope=${String(deviceState.scope || '').slice(0, 8)}…，aligned=${deviceState.aligned}`
      )
      if (!align.completed || deviceState.aligned === false) {
        report.blocked(
          `场景前置条件-${scene}-${instance.label}`,
          '换前缀后重新对齐成功',
          align.completed ? `aligned=${deviceState.aligned}` : '手动同步未完成',
          align.diagnostics
        )
        throw new Error('场景前置条件不满足：重新对齐失败')
      }
      await restoreBaselinePrefs(instance.window, scene, instance.label)
    }
    report.step(SCENES[scene].keepPrefix ? '沿用既有对象前缀' : '场景对象前缀已切换并重新对齐')

    const ctx = {
      runId,
      scene,
      report,
      paths: scenePaths,
      prefix: scenePaths.prefix,
      shotDir,
      options: { measureS1: hasFlag('--measure-s1'), measureS2: hasFlag('--measure-s2') },
      a: instances.a ? { window: instances.a.window, userDataDir: instances.a.userDataDir, app: instances.a.app } : null,
      b: instances.b ? { window: instances.b.window, userDataDir: instances.b.userDataDir, app: instances.b.app } : null,
      instances
    }
    await meta.module.run(ctx)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const diagnostics = error?.diagnostics ?? null
    report.fail(`场景执行-${scene}`, '场景正常结束', message, diagnostics)
    if (diagnostics?.shot) report.step(`诊断截图：${diagnostics.shot}`)
    report.step(`场景 ${scene} 中止，后续场景继续执行`)
  } finally {
    // 场景内部可能重启过实例，这里按当前持有的句柄逐个关闭。
    for (const instance of [instances?.a, instances?.b]) {
      if (!instance?.app) continue
      await instance.app.close().catch(() => {})
    }
  }
}

/* ────────────────────────── 主流程 ────────────────────────── */

try {
  await ensureBaseline()
  for (const scene of sceneNames) {
    await runScene(scene)
  }
} catch (error) {
  report.fail('运行', '用例正常结束', error instanceof Error ? error.message : String(error))
} finally {
  report.flush()
  const summary = report.summary()
  console.log(`[run] 统计：PASS ${summary.pass} / FAIL ${summary.fail} / BLOCKED ${summary.blocked} / SKIP ${summary.skip}`)
  console.log(`[run] 结果：${join(paths.reports, 'results.json')}`)
  // 先把管道里的输出刷出去再退出，否则 tee 之类的重定向会丢日志。
  await new Promise((resolve) => process.stdout.write('', resolve))
  process.exit(summary.fail ? 1 : 0)
}
