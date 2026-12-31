#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop build script（.mjs） */
/**
 * 沙箱测试包打包：以独立的 appId / 产品名 / 输出目录打包一份与正式版完全隔离的 Windows 测试包。
 *
 * 不改动 electron-builder.yml（正式发布配置保持原样，便于后续合并官方更新），
 * 而是在运行时读取基线配置并覆盖沙箱专属字段，写入临时 JSON 配置传给 electron-builder。
 *
 * 前置：需以 AINOTE_SANDBOX=1 构建，使主进程内联 sandbox 开关（见 electron.vite.config.ts）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 短构建号：git 短 SHA + UTC 时间戳，随产物落盘并内联进主进程。 */
function resolveBuildTag() {
  if (process.env.AINOTE_BUILD_TAG) return process.env.AINOTE_BUILD_TAG
  let sha = 'nogit'
  try {
    const out = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: resolve(desktopRoot, '..', '..'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (out.status === 0 && out.stdout) sha = out.stdout.trim()
  } catch {
    /* 非 git 环境保留 nogit */
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
  return `${sha}-${stamp}`
}

const cloudLab = process.env.AINOTE_CLOUD_LAB === '1'
const SANDBOX = cloudLab
  ? {
      appId: 'com.ainote.cloudlab',
      productName: '白守 云同步测试版',
      executableName: 'BaiShou-Cloud-Test',
      outputDir: process.env.AINOTE_PACK_OUT || 'dist-cloud-lab'
    }
  : {
      appId: 'com.ainote.s3test',
      productName: 'AINote S3 Test',
      executableName: 'AINote-S3-Test',
      outputDir: process.env.AINOTE_PACK_OUT || 'dist-sandbox'
    }

const basePath = join(desktopRoot, 'electron-builder.yml')
const base = require('js-yaml').load(readFileSync(basePath, 'utf8'))

const config = {
  ...base,
  appId: SANDBOX.appId,
  productName: SANDBOX.productName,
  // 本机无签名证书且无符号链接权限，signtool 工具链不可用；测试包不做签名与 exe 资源改写。
  win: { ...base.win, executableName: SANDBOX.executableName, signAndEditExecutable: false },
  nsis: {
    ...base.nsis,
    artifactName: `${SANDBOX.executableName}-${base.version ?? 'setup'}.exe`,
    shortcutName: SANDBOX.productName,
    uninstallDisplayName: SANDBOX.productName
  },
  directories: { ...base.directories, output: SANDBOX.outputDir }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'ainote-sandbox-pack-'))
const configPath = join(tmpDir, 'electron-builder.sandbox.json')
writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')

// 构建号必须在打包前确定：electron-vite 的 define 会把它内联进主进程与 preload
const buildTag = resolveBuildTag()
process.env.AINOTE_BUILD_TAG = buildTag

const builder = spawnSync(
  process.execPath,
  [
    join(desktopRoot, 'scripts', 'electron-builder.mjs'),
    '--dir',
    '--config',
    configPath,
    '--publish',
    'never'
  ],
  { cwd: desktopRoot, stdio: 'inherit' }
)
if (builder.status !== 0) process.exit(builder.status ?? 1)

const verify = spawnSync(
  process.execPath,
  [join(desktopRoot, 'scripts', 'verify-desktop-pack.mjs'), '--dist', SANDBOX.outputDir],
  { cwd: desktopRoot, stdio: 'inherit' }
)
if (verify.status !== 0) process.exit(verify.status ?? 1)

/**
 * signAndEditExecutable=false 时 exe 会保留 Electron 默认图标与版本信息，
 * 这里用本地 rcedit 补齐图标与产品名，避免测试包与正式版在系统里混淆。
 */
function applyExeMetadata() {
  const rceditDir = process.env.ELECTRON_BUILDER_RCEDIT_PATH
  const rcedit = rceditDir ? join(rceditDir, 'rcedit-x64.exe') : ''
  if (!rcedit || !existsSync(rcedit)) {
    console.warn('[build-sandbox-pack] 未找到 rcedit，跳过 exe 图标与版本信息写入')
    return
  }
  const exe = join(SANDBOX.outputDir, 'win-unpacked', `${SANDBOX.executableName}.exe`)
  const iconPng = join(desktopRoot, 'resources', 'icon.png')
  const iconIco = join(tmpDir, 'icon.ico')
  if (existsSync(iconPng)) {
    const png = readFileSync(iconPng)
    const header = Buffer.alloc(6)
    header.writeUInt16LE(1, 2)
    header.writeUInt16LE(1, 4)
    const entry = Buffer.alloc(16)
    const width = png.readUInt32BE(16)
    const height = png.readUInt32BE(20)
    entry[0] = width >= 256 ? 0 : width
    entry[1] = height >= 256 ? 0 : height
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(22, 12)
    writeFileSync(iconIco, Buffer.concat([header, entry, png]))
  }
  const args = [
    exe,
    '--set-version-string',
    'ProductName',
    SANDBOX.productName,
    '--set-version-string',
    'FileDescription',
    SANDBOX.productName,
    '--set-version-string',
    'InternalName',
    SANDBOX.executableName,
    '--set-file-version',
    cloudLab ? '2.2.0.0' : '2.0.20.0',
    '--set-product-version',
    cloudLab ? '2.2.0.0' : '2.0.20.0'
  ]
  if (existsSync(iconIco)) args.push('--set-icon', iconIco)
  const result = spawnSync(rcedit, args, { stdio: 'inherit' })
  if (result.status !== 0)
    console.warn('[build-sandbox-pack] rcedit 写入 exe 元数据失败（不影响运行）')
}

applyExeMetadata()

/**
 * 写入构建信息：启动器据此显示短构建号，阶段 0 更新流程据此核对「换包后构建号已变」。
 */
const buildInfo = {
  buildTag,
  builtAt: new Date().toISOString(),
  appId: SANDBOX.appId,
  productName: SANDBOX.productName,
  outputDir: SANDBOX.outputDir,
  gitSha: buildTag.split('-')[0]
}
writeFileSync(
  join(SANDBOX.outputDir, 'win-unpacked', 'build-info.json'),
  JSON.stringify(buildInfo, null, 2),
  'utf8'
)
console.log(`[build-sandbox-pack] 构建号：${buildTag}`)

process.exit(0)
