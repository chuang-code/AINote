#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop 脚本（.mjs） */
/**
 * 双实例测试端统一启动入口（阶段 0 持久化环境）。
 *
 * 设计约束（见《AINote-Qoder-同步开发与验收需求.md》2.1）：
 * - 只启动已确认的测试包，绝不回退到正式版或其它目录；
 * - 支持只开 A / 只开 B / 同时启动；
 * - 同一实例目录已有运行中的进程时不再重复启动，避免两个进程写同一资料目录；
 * - A/B 各自独立 --user-data-dir，除 userData 外不共享任何目录。
 *
 * 用法：
 *   node scripts/launch-dual-sync-instances.mjs                     # 同时启动 A、B
 *   node scripts/launch-dual-sync-instances.mjs --only a
 *   node scripts/launch-dual-sync-instances.mjs --only b
 *   node scripts/launch-dual-sync-instances.mjs --root E:\\bs-dual --exe D:\\path\\AINote-S3-Test.exe
 */
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_ROOT = resolve(process.env.AINOTE_DUAL_ROOT || join(desktopRoot, '.sandbox-dual'))

const TEST_EXE_NAMES = ['AINote-S3-Test.exe']

function parseArgs(argv) {
  const args = { only: 'both', root: DEFAULT_ROOT, exe: '', buildTag: '' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--only') args.only = (argv[++i] || 'both').toLowerCase()
    else if (arg.startsWith('--only=')) args.only = arg.slice('--only='.length).toLowerCase()
    else if (arg === '--root') args.root = resolve(argv[++i] || '')
    else if (arg.startsWith('--root=')) args.root = resolve(arg.slice('--root='.length))
    else if (arg === '--exe') args.exe = argv[++i] || ''
    else if (arg.startsWith('--exe=')) args.exe = arg.slice('--exe='.length)
    else if (arg === '--build-tag') args.buildTag = argv[++i] || ''
    else if (arg.startsWith('--build-tag=')) args.buildTag = arg.slice('--build-tag='.length)
  }
  return args
}

function fail(message, details = []) {
  const lines = [`[launch-dual-sync-instances] ${message}`, ...details.map((line) => `  - ${line}`)]
  throw new Error(lines.join('\n'))
}

/** 解析测试包路径；只接受测试构建，缺失时明确报错而不是静默换目录/换版本。 */
function resolveTestExecutable(explicit) {
  if (explicit) {
    const full = resolve(explicit)
    if (!existsSync(full))
      fail(`指定的测试程序不存在：${full}`, ['请用 --exe 指向 AINote-S3-Test.exe'])
    if (!isTestExecutable(full)) {
      fail(`指定程序不是测试构建，已拒绝启动：${full}`, [
        '测试端只允许运行沙箱测试包（文件名应包含 AINote-S3-Test）',
        '正式版路径请勿用于双实例测试'
      ])
    }
    return full
  }
  const candidates = [
    process.env.AINOTE_SANDBOX_EXE || '',
    join(desktopRoot, 'dist-sandbox', 'win-unpacked', 'AINote-S3-Test.exe'),
    'E:/MyCode/AINoteBuild/desktop-sandbox/win-unpacked/AINote-S3-Test.exe'
  ].filter(Boolean)
  for (const candidate of candidates) {
    const full = resolve(candidate)
    if (existsSync(full) && isTestExecutable(full)) return full
  }
  fail('未找到可用的测试包，已停止（不会退回正式版）', [
    ...candidates.map(
      (c) => `候选：${resolve(c)}${existsSync(resolve(c)) ? '（存在但非测试构建）' : '（不存在）'}`
    ),
    '请先构建沙箱包：node scripts/build-sandbox-pack.mjs'
  ])
}

function isTestExecutable(fullPath) {
  const base = fullPath.split(/[\\/]/).pop() || ''
  return TEST_EXE_NAMES.some((name) => base.toLowerCase() === name.toLowerCase())
}

/** 读取包旁边的构建信息（打包脚本写入），用于窗口标识与运行记录。 */
function readBuildInfo(exePath) {
  const infoPath = join(dirname(exePath), 'build-info.json')
  try {
    if (existsSync(infoPath)) return JSON.parse(readFileSync(infoPath, 'utf8'))
  } catch {
    /* 构建信息损坏不阻塞启动 */
  }
  return null
}

/** Electron 的 userData/lockfile 存在即表示该实例正在运行。 */
function isInstanceRunning(userDataDir) {
  return existsSync(join(userDataDir, 'lockfile'))
}

/** 把已运行实例的窗口切到前台，避免重复启动第二个进程写同一资料目录。 */
function activateRunningInstance(userDataDir) {
  if (process.platform !== 'win32') return false
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class BsActivate {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
"@
$marker = '${userDataDir.replace(/\\/g, '\\\\').replace(/'/g, "''")}'
$procs = Get-CimInstance Win32_Process -Filter "Name='AINote-S3-Test.exe'" | Where-Object { $_.CommandLine -like "*$marker*" }
foreach ($p in $procs) {
  $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if ($gp -and $gp.MainWindowHandle -ne [IntPtr]::Zero) {
    [BsActivate]::ShowWindow($gp.MainWindowHandle, 9) | Out-Null
    [BsActivate]::SetForegroundWindow($gp.MainWindowHandle) | Out-Null
    Write-Output "ACTIVATED"
    break
  }
}
`.trim()
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 8000
    })
    return String(out).includes('ACTIVATED')
  } catch {
    return false
  }
}

function launch(label, exe, userDataDir, buildTag) {
  mkdirSync(userDataDir, { recursive: true })
  const env = { ...process.env }
  env.AINOTE_INSTANCE_LABEL = label
  if (buildTag) env.AINOTE_BUILD_TAG = buildTag
  // 必须以安装目录为工作目录：打包后的主进程按 cwd 解析数据库迁移目录。
  const child = spawn(exe, [`--user-data-dir=${userDataDir}`], {
    detached: true,
    stdio: 'ignore',
    cwd: dirname(exe),
    env
  })
  child.unref()
  writeFileSync(
    join(userDataDir, 'launcher-instance.json'),
    JSON.stringify(
      {
        label,
        exe,
        userDataDir,
        buildTag: buildTag || null,
        launchedAt: new Date().toISOString(),
        pid: child.pid
      },
      null,
      2
    ),
    'utf8'
  )
  console.log(`[${label}] 已启动：${exe}`)
  console.log(`[${label}] 独立数据目录：${userDataDir}`)
  console.log(`[${label}] 窗口标识：白守 [测试端 ${label}]${buildTag ? ` #${buildTag}` : ''}`)
  return child
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!['a', 'b', 'both'].includes(args.only)) {
    fail(`--only 取值非法：${args.only}`, ['可选：a / b / both'])
  }
  const exe = resolveTestExecutable(args.exe)
  const buildInfo = readBuildInfo(exe)
  const buildTag = args.buildTag || buildInfo?.buildTag || process.env.AINOTE_BUILD_TAG || ''

  const root = resolve(args.root)
  mkdirSync(root, { recursive: true })
  console.log(`[launcher] 数据根目录：${root}`)
  console.log(`[launcher] 测试包：${exe}`)
  console.log(`[launcher] 构建号：${buildTag || '（无）'}`)

  const targets = args.only === 'both' ? ['A', 'B'] : [args.only.toUpperCase()]
  const started = []
  const skipped = []

  for (const label of targets) {
    const userDataDir = join(root, `instance-${label.toLowerCase()}`)
    if (isInstanceRunning(userDataDir)) {
      skipped.push(label)
      const activated = activateRunningInstance(userDataDir)
      console.log(`[${label}] 跳过：该实例目录已有运行中的实例（${userDataDir}）`)
      console.log(
        activated
          ? `[${label}] 已把原窗口切到前台，请直接使用该窗口。`
          : `[${label}] 未找到可激活的原窗口，请手动切换到已打开的窗口；如需重启请先在应用内正常退出。`
      )
      continue
    }
    launch(label, exe, userDataDir, buildTag)
    started.push(label)
  }

  console.log('')
  console.log(
    `启动结果：已启动 ${started.join('、') || '无'}${skipped.length ? `，跳过 ${skipped.join('、')}` : ''}`
  )
  console.log('后续自测步骤：')
  console.log(
    '1) 两端分别进入「设置 → 同步 → 自建 S3」，填入同一套 Endpoint / Bucket / 前缀 / Access Key / Secret Key。'
  )
  console.log('2) 先在 A 手动点一次「同步」完成首次对齐（首次对齐完成前自动同步会保持暂停）。')
  console.log('3) 在 B 手动点一次「同步」，确认两端数据一致。')
  console.log('4) 打开「自动同步」开关，等防抖窗口过去，观察 A/B 是否互相拉取到变更。')
  console.log('5) 聊天验证：两端在同一个会话各发一条消息，观察两端是否都保留了两条消息。')
  console.log(`6) 实例数据都在 ${root}，测完可直接删除该目录。`)
}

try {
  main()
} catch (error) {
  console.error(
    '[launch-dual-sync-instances] 启动失败：',
    error instanceof Error ? error.message : error
  )
  process.exit(1)
}
