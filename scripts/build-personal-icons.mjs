#!/usr/bin/env node
/**
 * 生成自用版（2.1.0）图标产物，来源为仓库内的自用图标源图。
 *
 * 与 scripts/sync-app-icon.mjs（上游品牌图标）完全独立：
 * 不改写 packages/shared/assets/images/icon.png、apps/mobile/assets/images/icon.png、
 * apps/desktop/resources/icon.png，避免影响头像回退与上游图标。
 *
 * 产物：
 *   apps/desktop/resources/icon-personal.png                桌面 EXE / 窗口 / 侧栏（256 原图）
 *   apps/mobile/assets/images/icon-personal.png              Android 普通与圆形启动图标（256 原图）
 *   apps/mobile/assets/images/android-icon-foreground-personal.png  自适应图标前景（512 画布，安全边距）
 *
 * 用法：node scripts/build-personal-icons.mjs [--check]
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PNG } from 'pngjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const sourcePath = join(root, 'packages/shared/assets/images/app-icon-personal-source.png')
const desktopIcon = join(root, 'apps/desktop/resources/icon-personal.png')
const mobileIcon = join(root, 'apps/mobile/assets/images/icon-personal.png')
const adaptiveForeground = join(
  root,
  'apps/mobile/assets/images/android-icon-foreground-personal.png'
)

/** 自适应图标前景画布边长（108dp 对应 512px）。 */
const ADAPTIVE_CANVAS = 512
/** 源图内不透明圆直径占源图边长的比例（实测 225/256）。 */
const SOURCE_CIRCLE_RATIO = 225 / 256
/** 圆在前景画布中的占比，落在 72dp 遮罩内并留出安全边距。 */
const ADAPTIVE_CIRCLE_RATIO = 0.6

const checkOnly = process.argv.includes('--check')

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function readPng(filePath) {
  return PNG.sync.read(readFileSync(filePath))
}

function writePng(png, filePath) {
  writeFileSync(filePath, PNG.sync.write(png))
}

/** 双线性采样，坐标为源图像素中心。 */
function sampleBilinear(src, fx, fy) {
  const x0 = Math.max(0, Math.min(src.width - 1, Math.floor(fx)))
  const y0 = Math.max(0, Math.min(src.height - 1, Math.floor(fy)))
  const x1 = Math.min(src.width - 1, x0 + 1)
  const y1 = Math.min(src.height - 1, y0 + 1)
  const tx = fx - x0
  const ty = fy - y0
  const out = [0, 0, 0, 0]
  for (let c = 0; c < 4; c++) {
    const at = (x, y) => src.data[((src.width * y + x) << 2) + c]
    const top = at(x0, y0) * (1 - tx) + at(x1, y0) * tx
    const bottom = at(x0, y1) * (1 - tx) + at(x1, y1) * tx
    out[c] = Math.round(top * (1 - ty) + bottom * ty)
  }
  return out
}

function buildAdaptiveForeground(src) {
  const target = Math.round((ADAPTIVE_CANVAS * ADAPTIVE_CIRCLE_RATIO) / SOURCE_CIRCLE_RATIO / 2) * 2
  const offset = Math.round((ADAPTIVE_CANVAS - target) / 2)
  const png = new PNG({ width: ADAPTIVE_CANVAS, height: ADAPTIVE_CANVAS })
  png.data.fill(0)
  const scale = src.width / target
  for (let y = 0; y < target; y++) {
    for (let x = 0; x < target; x++) {
      const [r, g, b, a] = sampleBilinear(src, (x + 0.5) * scale - 0.5, (y + 0.5) * scale - 0.5)
      const di = (ADAPTIVE_CANVAS * (y + offset) + (x + offset)) << 2
      png.data[di] = r
      png.data[di + 1] = g
      png.data[di + 2] = b
      png.data[di + 3] = a
    }
  }
  return { png, target, offset }
}

if (!existsSync(sourcePath)) {
  console.error(`[build-personal-icons] 缺少自用图标源图：${sourcePath}`)
  process.exit(1)
}

const source = readPng(sourcePath)
if (source.width !== 256 || source.height !== 256) {
  console.error(`[build-personal-icons] 源图需为 256×256，实际 ${source.width}×${source.height}`)
  process.exit(1)
}

if (checkOnly) {
  const missing = [desktopIcon, mobileIcon, adaptiveForeground].filter((p) => !existsSync(p))
  if (missing.length > 0) {
    console.error(`[build-personal-icons] 缺少产物：\n${missing.join('\n')}`)
    process.exit(1)
  }
  const sourceSha = sha256(sourcePath)
  for (const target of [desktopIcon, mobileIcon]) {
    if (sha256(target) !== sourceSha) {
      console.error(`[build-personal-icons] ${target} 与源图不一致，请重新生成`)
      process.exit(1)
    }
  }
  const foreground = readPng(adaptiveForeground)
  if (foreground.width !== ADAPTIVE_CANVAS || foreground.height !== ADAPTIVE_CANVAS) {
    console.error(`[build-personal-icons] ${adaptiveForeground} 尺寸应为 ${ADAPTIVE_CANVAS}`)
    process.exit(1)
  }
  console.log('[build-personal-icons] 自用图标产物与源图一致')
  process.exit(0)
}

const sourceBuffer = readFileSync(sourcePath)
writeFileSync(desktopIcon, sourceBuffer)
writeFileSync(mobileIcon, sourceBuffer)

const { png: foreground, target, offset } = buildAdaptiveForeground(source)
writePng(foreground, adaptiveForeground)

console.log(`[build-personal-icons] 源图 SHA-256 ${sha256(sourcePath)}`)
console.log(`[build-personal-icons] ${desktopIcon}`)
console.log(`[build-personal-icons] ${mobileIcon}`)
console.log(
  `[build-personal-icons] ${adaptiveForeground}（画布 ${ADAPTIVE_CANVAS}，图标 ${target}px，偏移 ${offset}）`
)
