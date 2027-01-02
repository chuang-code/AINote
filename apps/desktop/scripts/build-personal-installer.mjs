#!/usr/bin/env node
// Package the verified isolated Windows directory without rebuilding or changing the ZIP.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, Platform, Arch } from 'electron-builder'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = resolve(
  root,
  process.argv[2] ||
    process.env.AINOTE_PACK_OUT ||
    (process.env.AINOTE_STABLE === '1' ? 'dist-stable' : 'dist-personal')
)
const source = join(dist, 'win-unpacked')
const read = (path) => JSON.parse(readFileSync(path, 'utf8'))
const { version } = read(join(root, 'src/version.json'))
const info = read(join(source, 'build-info.json'))
const stable = info.appId === 'com.ainote.stable'
const exe = stable ? 'AINote' : 'AINote-Cleanup-Test'
if (
  process.platform !== 'win32' ||
  process.arch !== 'x64' ||
  (!stable && info.appId !== 'com.ainote.cleanup.test') ||
  info.executableName !== exe ||
  info.version !== version ||
  read(join(root, 'package.json')).version !== version ||
  !existsSync(join(source, exe + '.exe'))
) {
  throw new Error('请选择与当前版本一致的 Windows x64 AINote输出目录')
}
const check = spawnSync(
  process.execPath,
  [join(root, 'scripts/verify-desktop-pack.mjs'), '--dist', dist],
  { cwd: root, stdio: 'inherit' }
)
if (check.status !== 0) throw new Error('安装包源文件校验失败')
const name = stable ? 'AINote' : 'AINote 隔离版'
const artifactName = 'AINote-' + version + '-Windows-x64-Setup.exe'
const output = join(dist, 'installer')
if (existsSync(join(output, artifactName))) throw new Error('目标安装包已存在，请使用新的构建目录')
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
await build({
  projectDir: root,
  prepackaged: source,
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  publish: 'never',
  config: {
    extends: null,
    appId: info.appId,
    productName: name,
    directories: { output },
    extraMetadata: {
      name: stable ? 'ainote-stable' : 'ainote-cleanup-test',
      description: name + ' Windows 安装程序',
      homepage: 'https://github.com/chuang-code/AINote'
    },
    publish: null,
    win: { executableName: exe, icon: 'resources/icon-personal.png', signAndEditExecutable: false },
    nsis: {
      artifactName,
      include: 'scripts/personal-installer.nsh',
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      packElevateHelper: false,
      allowToChangeInstallationDirectory: false,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: name,
      uninstallDisplayName: name,
      deleteAppDataOnUninstall: false,
      differentialPackage: false,
      installerLanguages: ['zh_CN', 'en_US']
    }
  }
})
if (!existsSync(join(output, artifactName))) throw new Error('未生成安装程序')
console.log(join(output, artifactName))
