#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop build script（.mjs） */
/**
 * 自用版（2.1.0）打包：以独立的 appId / 程序名 / 输出目录打包一份与正式版、测试端都隔离的 Windows 免安装包。
 *
 * 不改动 electron-builder.yml（正式发布配置保持原样，便于后续合并官方更新），
 * 而是在运行时读取基线配置并覆盖自用版专属字段，写入临时 JSON 配置传给 electron-builder。
 *
 * 前置：需以 AINOTE_PERSONAL=1 构建（见 build-personal.mjs），使主进程与渲染层内联自用版开关。
 * 版本号来自 apps/desktop/src/version.json，EXE 的 FileVersion / ProductVersion 同一来源。
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const PERSONAL =
  process.env.AINOTE_STABLE === '1'
    ? {
        appId: 'com.ainote.stable',
        productName: 'AINote',
        executableName: 'AINote',
        outputDir: process.env.AINOTE_PACK_OUT || 'dist-stable'
      }
    : {
        appId:
          process.env.AINOTE_ISOLATED_TEST === '1'
            ? 'com.ainote.cleanup.test'
            : 'com.ainote.personal',
        productName:
          process.env.AINOTE_ISOLATED_TEST === '1' ? 'AINote 官方信息清理测试版' : '白守',
        executableName:
          process.env.AINOTE_ISOLATED_TEST === '1' ? 'AINote-Cleanup-Test' : 'BaiShou-Personal',
        outputDir: process.env.AINOTE_PACK_OUT || 'dist-personal'
      }

/** 短构建号：git 短 SHA + UTC 时间戳，随产物落盘。 */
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

/** 唯一版本源：apps/desktop/src/version.json（与 sync-app-version.mjs 一致） */
function readAppVersion() {
  const manifestPath = join(desktopRoot, 'src', 'version.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const version = String(manifest.version ?? '').trim()
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`${manifestPath} 版本号无效：${version}`)
  }
  return version
}

const appVersion = readAppVersion()
const exeVersion = `${appVersion}.0`

const basePath = join(desktopRoot, 'electron-builder.yml')
const base = require('js-yaml').load(readFileSync(basePath, 'utf8'))

const config = {
  ...base,
  appId: PERSONAL.appId,
  productName: PERSONAL.productName,
  // 本机无签名证书且无符号链接权限，signtool 工具链不可用；自用包不做签名，图标与版本信息用 rcedit 补齐。
  win: { ...base.win, executableName: PERSONAL.executableName, signAndEditExecutable: false },
  nsis: {
    ...base.nsis,
    shortcutName: PERSONAL.productName,
    uninstallDisplayName: PERSONAL.productName
  },
  directories: { ...base.directories, output: PERSONAL.outputDir }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'ainote-personal-pack-'))
const configPath = join(tmpDir, 'electron-builder.personal.json')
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
  [join(desktopRoot, 'scripts', 'verify-desktop-pack.mjs'), '--dist', PERSONAL.outputDir],
  { cwd: desktopRoot, stdio: 'inherit' }
)
if (verify.status !== 0) process.exit(verify.status ?? 1)

/** rcedit 路径：环境变量优先，否则在 electron-builder 缓存里取最新一份 */
function resolveRceditPath() {
  const fromEnv = process.env.ELECTRON_BUILDER_RCEDIT_PATH
  if (fromEnv) {
    const candidate = join(fromEnv, 'rcedit-x64.exe')
    if (existsSync(candidate)) return candidate
  }
  const localAppData = process.env.LOCALAPPDATA
  if (!localAppData) return null
  const cacheRoot = join(localAppData, 'electron-builder', 'Cache', 'winCodeSign')
  if (!existsSync(cacheRoot)) return null
  const candidates = []
  for (const entry of readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(cacheRoot, entry.name, 'rcedit-x64.exe')
    if (existsSync(candidate))
      candidates.push({ path: candidate, mtime: statSync(candidate).mtimeMs })
  }
  candidates.sort((a, b) => b.mtime - a.mtime)
  return candidates[0]?.path ?? null
}

/** 面积平均缩小（预乘 alpha），避免任务栏小尺寸出现锯齿 */
function resizePng(src, size) {
  const { PNG } = require('pngjs')
  const out = new PNG({ width: size, height: size })
  const scale = src.width / size
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * scale)
      const x1 = Math.min(src.width, Math.ceil((x + 1) * scale))
      const y0 = Math.floor(y * scale)
      const y1 = Math.min(src.height, Math.ceil((y + 1) * scale))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let weight = 0
      let count = 0
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const i = (src.width * sy + sx) << 2
          const alpha = src.data[i + 3] / 255
          r += src.data[i] * alpha
          g += src.data[i + 1] * alpha
          b += src.data[i + 2] * alpha
          a += src.data[i + 3]
          weight += alpha
          count++
        }
      }
      const o = (size * y + x) << 2
      if (weight > 0) {
        out.data[o] = Math.round(r / weight)
        out.data[o + 1] = Math.round(g / weight)
        out.data[o + 2] = Math.round(b / weight)
      }
      out.data[o + 3] = count > 0 ? Math.round(a / count) : 0
    }
  }
  return out
}

/** 32 位 BGRA DIB（自下而上）+ AND 掩码，用于 256 以下的尺寸 */
function pngToDib(png) {
  const { width, height, data } = png
  const header = Buffer.alloc(40)
  header.writeUInt32LE(40, 0)
  header.writeInt32LE(width, 4)
  header.writeInt32LE(height * 2, 8)
  header.writeUInt16LE(1, 12)
  header.writeUInt16LE(32, 14)
  header.writeUInt32LE(0, 16)

  const xor = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const srcRow = height - 1 - y
    for (let x = 0; x < width; x++) {
      const si = (width * srcRow + x) << 2
      const di = (width * y + x) << 2
      xor[di] = data[si + 2]
      xor[di + 1] = data[si + 1]
      xor[di + 2] = data[si]
      xor[di + 3] = data[si + 3]
    }
  }

  const maskRowBytes = Math.ceil(width / 32) * 4
  const mask = Buffer.alloc(maskRowBytes * height)
  for (let y = 0; y < height; y++) {
    const srcRow = height - 1 - y
    for (let x = 0; x < width; x++) {
      const alpha = data[((width * srcRow + x) << 2) | 3]
      if (alpha < 128) {
        const byteIndex = y * maskRowBytes + (x >> 3)
        mask[byteIndex] |= 0x80 >> (x & 7)
      }
    }
  }

  return Buffer.concat([header, xor, mask])
}

/**
 * 多尺寸 ICO：256 用 PNG，其余用 DIB。
 * 不含 128：rcedit 写 EXE 资源时会把图标大小截断成 16 位（128px 的 DIB 约 66 KB），
 * 导致该尺寸在部分加载器下失效；需要 128 时系统会取 256 的 PNG 条目。
 */
function buildIconFile(sourcePngPath, iconPath) {
  const { PNG } = require('pngjs')
  const src = PNG.sync.read(readFileSync(sourcePngPath))
  const sizes = [16, 24, 32, 48, 64, 256]
  const images = sizes.map((size) => {
    const png = size === src.width ? src : resizePng(src, size)
    return {
      size,
      data: size === 256 ? PNG.sync.write(png) : pngToDib(png)
    }
  })

  const header = Buffer.alloc(6)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(images.length, 4)

  const entries = Buffer.alloc(images.length * 16)
  let offset = header.length + entries.length
  images.forEach((image, index) => {
    const at = index * 16
    entries[at] = image.size >= 256 ? 0 : image.size
    entries[at + 1] = image.size >= 256 ? 0 : image.size
    entries[at + 2] = 0
    entries[at + 3] = 0
    entries.writeUInt16LE(1, at + 4)
    entries.writeUInt16LE(32, at + 6)
    entries.writeUInt32LE(image.data.length, at + 8)
    entries.writeUInt32LE(offset, at + 12)
    offset += image.data.length
  })

  writeFileSync(iconPath, Buffer.concat([header, entries, ...images.map((image) => image.data)]))
}

/** 上游作者与版权声明原样保留（AGPL 要求），不沿用 Electron 默认的 GitHub, Inc. */
function readUpstreamIdentity() {
  const pkg = JSON.parse(readFileSync(join(desktopRoot, 'package.json'), 'utf8'))
  const author = String(pkg.author ?? '')
    .replace(/\s*<[^>]*>\s*$/, '')
    .trim()
  const licenseText = readFileSync(join(desktopRoot, '..', '..', 'LICENSE'), 'utf8')
  const copyright = (licenseText.match(/^Copyright \(C\)[^\n]*/m) ?? [''])[0].trim()
  return { author, copyright }
}

/**
 * signAndEditExecutable=false 时 exe 会保留 Electron 默认图标与版本信息，
 * 这里用本地 rcedit 写入自用版图标、产品名与 2.1.0.0 版本。
 */
function applyExeMetadata() {
  const rcedit = resolveRceditPath()
  if (!rcedit) {
    console.error('[build-personal-pack] 未找到 rcedit，无法写入 exe 图标与版本信息')
    process.exit(1)
  }
  const exe = join(PERSONAL.outputDir, 'win-unpacked', `${PERSONAL.executableName}.exe`)
  const iconPng = join(desktopRoot, 'resources', 'icon-personal.png')
  if (!existsSync(exe)) {
    console.error(`[build-personal-pack] 未找到 ${exe}`)
    process.exit(1)
  }
  if (!existsSync(iconPng)) {
    console.error(
      `[build-personal-pack] 未找到 ${iconPng}，请先执行 node scripts/build-personal-icons.mjs`
    )
    process.exit(1)
  }
  const iconIco = join(tmpDir, 'icon-personal.ico')
  buildIconFile(iconPng, iconIco)

  const upstream = readUpstreamIdentity()
  const args = [
    exe,
    '--set-version-string',
    'ProductName',
    PERSONAL.productName,
    '--set-version-string',
    'FileDescription',
    PERSONAL.productName,
    '--set-version-string',
    'InternalName',
    PERSONAL.executableName,
    '--set-version-string',
    'OriginalFilename',
    `${PERSONAL.executableName}.exe`,
    '--set-version-string',
    'CompanyName',
    upstream.author,
    '--set-version-string',
    'LegalCopyright',
    upstream.copyright,
    '--set-file-version',
    exeVersion,
    '--set-product-version',
    exeVersion,
    '--set-icon',
    iconIco
  ]
  const result = spawnSync(rcedit, args, { stdio: 'inherit' })
  if (result.status !== 0) {
    console.error('[build-personal-pack] rcedit 写入 exe 元数据失败')
    process.exit(result.status ?? 1)
  }
  console.log(`[build-personal-pack] exe 元数据已写入：${exeVersion}`)
}

applyExeMetadata()

const buildInfo = {
  buildTag,
  builtAt: new Date().toISOString(),
  appId: PERSONAL.appId,
  productName: PERSONAL.productName,
  executableName: PERSONAL.executableName,
  version: appVersion,
  exeVersion,
  outputDir: PERSONAL.outputDir,
  gitSha: buildTag.split('-')[0]
}
writeFileSync(
  join(PERSONAL.outputDir, 'win-unpacked', 'build-info.json'),
  JSON.stringify(buildInfo, null, 2),
  'utf8'
)
console.log(`[build-personal-pack] 构建号：${buildTag}，版本：${appVersion}`)

process.exit(0)
