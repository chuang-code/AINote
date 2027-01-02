#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop 脚本（.mjs） */
/**
 * 自用版（2.1.0）统一构建入口：
 *   1) 计算短构建号（git 短 SHA + 时间戳）并内联进主进程、preload 与渲染层；
 *   2) 以 AINOTE_PERSONAL=1 构建 renderer/main/preload（不设置 AINOTE_SANDBOX）；
 *   3) 打包为独立的免安装程序并执行产物校验（依赖与隐私审计）。
 *
 * 输出目录可用 AINOTE_PACK_OUT 指定。
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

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

if (process.env.AINOTE_STABLE === '1' && process.env.AINOTE_ISOLATED_TEST === '1') {
  throw new Error('正式版和清理测试版不能同时启用')
}
const buildTag = resolveBuildTag()
process.env.AINOTE_PERSONAL = '1'
delete process.env.AINOTE_SANDBOX
delete process.env.AINOTE_CLOUD_LAB
process.env.AINOTE_BUILD_TAG = buildTag
if (!process.env.AINOTE_PACK_OUT) {
  process.env.AINOTE_PACK_OUT = resolve(
    desktopRoot,
    process.env.AINOTE_STABLE === '1' ? 'dist-stable' : 'dist-personal'
  )
}

console.log(`[build-personal] 构建号：${buildTag}`)
console.log(`[build-personal] 输出目录：${process.env.AINOTE_PACK_OUT}`)

const bundle = spawnSync(
  process.execPath,
  [
    resolve(desktopRoot, '..', '..', 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'),
    'build'
  ],
  { cwd: desktopRoot, stdio: 'inherit', env: process.env }
)
if (bundle.status !== 0) {
  console.error('[build-personal] electron-vite build 失败')
  process.exit(bundle.status ?? 1)
}

const pack = spawnSync(
  process.execPath,
  [resolve(desktopRoot, 'scripts', 'build-personal-pack.mjs')],
  { cwd: desktopRoot, stdio: 'inherit', env: process.env }
)
process.exit(pack.status ?? 0)
