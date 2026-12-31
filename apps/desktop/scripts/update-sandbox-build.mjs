#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop 脚本（.mjs） */
/**
 * 测试包更新流程（阶段 0 第 5 条）：
 *   1) 构建到暂存目录，核验构建号、程序标识、产物校验值；
 *   2) 提示用户正常关闭占用中的测试窗口（不强杀），等待写入完成；
 *   3) 备份当前可运行版本，替换测试包程序文件；
 *   4) 替换前对 A/B 实例数据库做本地隔离备份；
 *   5) 不清空 A/B 数据目录、不重建数据库、不覆盖配置。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SANDBOX_ROOT = resolve(
  process.env.AINOTE_SANDBOX_ROOT || 'E:/MyCode/AINoteBuild/desktop-sandbox'
)
const DUAL_ROOT = resolve(process.env.AINOTE_DUAL_ROOT || 'E:/MyCode/AINoteBuild/dual-test')
const CURRENT_DIR = join(SANDBOX_ROOT, 'win-unpacked')
const EXE_NAME = 'AINote-S3-Test.exe'

function log(message) {
  console.log(`[update-sandbox-build] ${message}`)
}

function sha256Of(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function runningInstances() {
  try {
    const out = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${EXE_NAME}`, '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    const lines = String(out.stdout || '')
      .split(/\r?\n/)
      .filter((line) => line.includes(EXE_NAME))
    return lines.length
  } catch {
    return 0
  }
}

function backupDatabases(stamp) {
  const backupRoot = join(SANDBOX_ROOT, 'db-backups', stamp)
  const copied = []
  for (const label of ['a', 'b']) {
    const vaultDir = join(DUAL_ROOT, `instance-${label}`, 'Vaults')
    if (!existsSync(vaultDir)) continue
    const target = join(backupRoot, `instance-${label}`)
    mkdirSync(target, { recursive: true })
    for (const name of readdirSync(vaultDir)) {
      if (!/\.(db|sqlite|sqlite3)(-shm|-wal)?$/i.test(name)) continue
      const source = join(vaultDir, name)
      if (!statSync(source).isFile()) continue
      cpSync(source, join(target, name))
      copied.push(`instance-${label}/${name}`)
    }
  }
  return { backupRoot, copied }
}

function main() {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  const stagingRoot = join(SANDBOX_ROOT, 'staging', stamp)

  log('检查占用中的测试实例……')
  const running = runningInstances()
  if (running > 0) {
    log(`检测到 ${running} 个 ${EXE_NAME} 进程仍在运行。`)
    log('请在应用内正常关闭测试窗口，等待写入完成后再重跑本脚本。')
    log('本脚本不会强杀进程，也不会在占用状态下替换程序文件。')
    process.exit(2)
  }

  log(`构建到暂存目录：${stagingRoot}`)
  const build = spawnSync(process.execPath, [join(desktopRoot, 'scripts', 'build-sandbox.mjs')], {
    cwd: desktopRoot,
    stdio: 'inherit',
    env: { ...process.env, AINOTE_PACK_OUT: stagingRoot }
  })
  if (build.status !== 0) {
    log('构建失败，已中止（现有测试包未改动）')
    process.exit(build.status ?? 1)
  }

  const stagedExe = join(stagingRoot, 'win-unpacked', EXE_NAME)
  if (!existsSync(stagedExe)) {
    log(`暂存产物缺少 ${EXE_NAME}，已中止`)
    process.exit(1)
  }
  const stagedInfo = JSON.parse(
    readFileSync(join(stagingRoot, 'win-unpacked', 'build-info.json'), 'utf8')
  )
  const stagedSha = sha256Of(stagedExe)
  log(`暂存构建号：${stagedInfo.buildTag}`)
  log(`暂存 exe SHA-256：${stagedSha}`)

  let previousTag = 'unknown'
  const currentInfoPath = join(CURRENT_DIR, 'build-info.json')
  if (existsSync(currentInfoPath)) {
    try {
      previousTag = JSON.parse(readFileSync(currentInfoPath, 'utf8')).buildTag ?? 'unknown'
    } catch {
      previousTag = 'unknown'
    }
  }
  const previousDir = join(SANDBOX_ROOT, 'previous', previousTag)
  if (existsSync(CURRENT_DIR)) {
    mkdirSync(previousDir, { recursive: true })
    log(`保留当前可运行版本：${previousDir}`)
    renameSync(CURRENT_DIR, join(previousDir, 'win-unpacked'))
  }

  log('备份 A/B 实例数据库……')
  const backup = backupDatabases(stamp)
  log(`数据库备份：${backup.backupRoot}（${backup.copied.length} 个文件）`)

  mkdirSync(SANDBOX_ROOT, { recursive: true })
  cpSync(join(stagingRoot, 'win-unpacked'), CURRENT_DIR, { recursive: true })
  log(`已替换测试包程序文件：${CURRENT_DIR}`)

  const report = {
    updatedAt: new Date().toISOString(),
    previousBuildTag: previousTag,
    newBuildTag: stagedInfo.buildTag,
    exeSha256: stagedSha,
    previousPackagePath: join(previousDir, 'win-unpacked'),
    databaseBackupPath: backup.backupRoot,
    databaseBackupFiles: backup.copied,
    dualRoot: DUAL_ROOT
  }
  const reportPath = join(SANDBOX_ROOT, 'update-report.json')
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')
  log(`更新报告：${reportPath}`)
  log('A/B 数据目录未清空、数据库未重建、配置未覆盖。')
}

try {
  main()
} catch (error) {
  console.error('[update-sandbox-build] 失败：', error instanceof Error ? error.message : error)
  process.exit(1)
}
