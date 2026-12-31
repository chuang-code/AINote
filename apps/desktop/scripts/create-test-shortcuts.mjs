#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop 脚本（.mjs） */
/**
 * 创建/更新桌面上的三个双实例测试入口（阶段 0）：
 *   白守测试端 A / 白守测试端 B / 白守双端测试
 *
 * 快捷方式统一指向本目录生成的启动包装脚本，由包装脚本调用统一启动器，
 * 从而保证：只开测试包、实例标签正确、重复启动只激活原窗口。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const launcherPath = join(desktopRoot, 'scripts', 'launch-dual-sync-instances.mjs')

const DUAL_ROOT = resolve(process.env.AINOTE_DUAL_ROOT || 'E:/MyCode/AINoteBuild/dual-test')
const TEST_EXE = resolve(
  process.env.AINOTE_SANDBOX_EXE ||
    'E:/MyCode/AINoteBuild/desktop-sandbox/win-unpacked/AINote-S3-Test.exe'
)

function resolveDesktopDir() {
  if (process.env.AINOTE_DESKTOP_DIR) return resolve(process.env.AINOTE_DESKTOP_DIR)
  const ps = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$dir = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Folders').Desktop
if (-not $dir) { $dir = [Environment]::GetFolderPath('Desktop') }
Write-Output $dir
`.trim()
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 8000
  })
  const dir = String(out)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .pop()
  if (!dir) throw new Error('无法解析桌面目录')
  return resolve(dir)
}

function resolveNodeBin() {
  if (process.env.AINOTE_NODE_BIN) return resolve(process.env.AINOTE_NODE_BIN)
  try {
    const out = execFileSync('where', ['node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const first = String(out)
      .split(/\r?\n/)
      .find((line) => line.trim())
    if (first) return resolve(first.trim())
  } catch {
    /* 落到默认路径 */
  }
  throw new Error('未找到 node 可执行文件，请设置 AINOTE_NODE_BIN')
}

function writeLauncherCmd(targetPath, only) {
  const body = [
    '@echo off',
    'chcp 65001 >nul',
    `"${resolveNodeBin()}" "${launcherPath}" --only ${only} --root "${DUAL_ROOT}" --exe "${TEST_EXE}"`,
    'pause',
    ''
  ].join('\r\n')
  writeFileSync(targetPath, body, 'utf8')
  return targetPath
}

function createShortcut(shortcutPath, targetPath, description) {
  const ps = `
$sh = New-Object -ComObject WScript.Shell
$sc = $sh.CreateShortcut('${shortcutPath.replace(/'/g, "''")}')
$sc.TargetPath = '${targetPath.replace(/'/g, "''")}'
$sc.WorkingDirectory = '${dirname(targetPath).replace(/'/g, "''")}'
$sc.Description = '${description.replace(/'/g, "''")}'
$sc.IconLocation = '${TEST_EXE.replace(/'/g, "''")},0'
$sc.Save()
Write-Output "OK"
`.trim()
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 8000
  })
  return String(out).includes('OK')
}

function main() {
  if (!existsSync(TEST_EXE)) {
    throw new Error(
      `测试包不存在：${TEST_EXE}\n请先构建沙箱包，或设置 AINOTE_SANDBOX_EXE 指向正确的测试程序。`
    )
  }
  const desktopDir = resolveDesktopDir()
  mkdirSync(join(DUAL_ROOT, 'launchers'), { recursive: true })

  const entries = [
    { only: 'a', name: '白守测试端 A', description: '白守双实例测试端 A（独立数据目录）' },
    { only: 'b', name: '白守测试端 B', description: '白守双实例测试端 B（独立数据目录）' },
    { only: 'both', name: '白守双端测试', description: '同时启动白守双实例测试端 A 与 B' }
  ]

  console.log(`桌面目录：${desktopDir}`)
  console.log(`测试包：${TEST_EXE}`)
  console.log(`数据根目录：${DUAL_ROOT}`)
  for (const entry of entries) {
    const cmdPath = join(DUAL_ROOT, 'launchers', `launch-${entry.only}.cmd`)
    writeLauncherCmd(cmdPath, entry.only)
    const shortcutPath = join(desktopDir, `${entry.name}.lnk`)
    createShortcut(shortcutPath, cmdPath, entry.description)
    console.log(`已创建：${shortcutPath} -> ${cmdPath}`)
  }
}

try {
  main()
} catch (error) {
  console.error('[create-test-shortcuts] 失败：', error instanceof Error ? error.message : error)
  process.exit(1)
}
