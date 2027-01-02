import { app } from 'electron'
import { dirname, join, resolve } from 'path'
import { existsSync, mkdirSync, realpathSync } from 'fs'

export const DESKTOP_APP_ID = 'com.baishou.baishou'
export const CLOUD_LAB = process.env.AINOTE_CLOUD_LAB === '1'
export const AINOTE_SANDBOX = CLOUD_LAB || process.env.AINOTE_SANDBOX === '1'
/** 自用版（2.1.0）：独立 appId / userData / 默认工作区，不参与上游更新 */
export const AINOTE_PERSONAL = process.env.AINOTE_PERSONAL === '1' && !AINOTE_SANDBOX
export const AINOTE_STABLE = process.env.AINOTE_STABLE === '1' && AINOTE_PERSONAL
export const AINOTE_ISOLATED_TEST = process.env.AINOTE_ISOLATED_TEST === '1' && AINOTE_PERSONAL
export const DESKTOP_DEV_APP_ID = AINOTE_SANDBOX ? 'com.ainote.s3test' : 'com.baishou.baishou.dev'
export const DESKTOP_PERSONAL_APP_ID = 'com.ainote.personal'

// 应用显示名与数据目录名，非 UI 文案，不做 i18n
export const DESKTOP_APP_NAME = '白守'
export const DESKTOP_DEV_APP_NAME = AINOTE_SANDBOX ? 'AINote S3 Test' : '白守 Dev'
/** 自用版应用名：只用于 userData 目录名与开始菜单通知快捷方式，避免与正式版同名互相覆盖 */
export const DESKTOP_PERSONAL_APP_NAME = '白守 自用版'
/** 自用版默认工作区目录名（位于「文档」下，与正式版 BaiShou_Root 区分） */
export const DESKTOP_PERSONAL_STORAGE_ROOT_NAME = 'BaiShou_Root_Personal'

/** 开发模式（electron-vite dev / 未打包运行） */
export function isDesktopDevBuild(): boolean {
  return AINOTE_SANDBOX || (!AINOTE_PERSONAL && !app.isPackaged)
}

/** 当前构建使用的 AppUserModelId（正式版 / 开发端 / 自用版互不相同） */
export function desktopAppUserModelId(): string {
  if (AINOTE_STABLE) return 'com.ainote.stable'
  if (AINOTE_ISOLATED_TEST) return 'com.ainote.cleanup.test'
  if (CLOUD_LAB) return 'com.ainote.cloudlab'
  if (AINOTE_PERSONAL) return DESKTOP_PERSONAL_APP_ID
  return isDesktopDevBuild() ? DESKTOP_DEV_APP_ID : DESKTOP_APP_ID
}

/** 是否通过命令行显式指定了隔离的 --user-data-dir（如 E2E 沙盒或调试实例） */
export function hasExplicitUserDataDirSwitch(argv: readonly string[] = process.argv): boolean {
  if (
    typeof app?.commandLine?.hasSwitch === 'function' &&
    app.commandLine.hasSwitch('user-data-dir')
  ) {
    return true
  }
  return argv.some((arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='))
}

export const SHOWCASE_WINDOW_WIDTH = 1180
export const SHOWCASE_WINDOW_HEIGHT = 760

/**
 * 双实例测试标识：仅测试/开发构建生效，正式版永远为空。
 * 由启动器通过 AINOTE_INSTANCE_LABEL 注入 'A' / 'B'。
 */
export const DESKTOP_INSTANCE_LABEL: string = isDesktopDevBuild()
  ? (process.env.AINOTE_INSTANCE_LABEL ?? '').trim().toUpperCase()
  : ''

/** 短构建号：打包时由构建脚本内联进主进程产物（AINOTE_BUILD_TAG）。 */
export const DESKTOP_BUILD_TAG: string = (process.env.AINOTE_BUILD_TAG ?? '').trim()

/** 窗口标题：测试实例显示「白守 [测试端 A] #构建号」，正式版保持原样。 */
export function desktopWindowTitle(): string {
  if (AINOTE_STABLE) return 'AINote'
  if (AINOTE_ISOLATED_TEST) return 'AINote 官方信息清理测试版'
  if (CLOUD_LAB) return '白守 云同步测试版'
  if (!DESKTOP_INSTANCE_LABEL) return DESKTOP_APP_NAME
  const tag = DESKTOP_BUILD_TAG ? ` #${DESKTOP_BUILD_TAG}` : ''
  return `${DESKTOP_APP_NAME} [测试端 ${DESKTOP_INSTANCE_LABEL}]${tag}`
}

/**
 * 是否处于沙盒 E2E 前台可视化演示模式（--showcase）：
 * 仅在未打包开发构建、显式指定了隔离 --user-data-dir 且环境变量 BAISHOU_E2E_SHOWCASE=1 时激活，
 * 严禁在正式打包版或默认后台回归中触发强制置顶。
 */
export function isSandboxShowcaseMode(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv
): boolean {
  if (app?.isPackaged) return false
  if (env.BAISHOU_E2E_SHOWCASE !== '1') return false
  return hasExplicitUserDataDirSwitch(argv)
}

export interface ShowcaseControllableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  setSize(width: number, height: number): void
  center(): void
  setAlwaysOnTop(flag: boolean, level?: 'normal' | 'floating' | 'screen-saver'): void
  show(): void
  moveTop?(): void
  focus(): void
}

/** 将沙盒演示窗口居中恢复并设为系统级 AlwaysOnTop，穿透宿主机最大化 IDE 窗口遮挡 */
export function applySandboxShowcaseWindow(win: ShowcaseControllableWindow | null): boolean {
  if (!win || win.isDestroyed()) return false
  if (win.isMinimized()) {
    win.restore()
  }
  win.setSize(SHOWCASE_WINDOW_WIDTH, SHOWCASE_WINDOW_HEIGHT)
  win.center()
  win.setAlwaysOnTop(true, 'floating')
  win.show()
  win.moveTop?.()
  win.focus()
  return true
}

/**
 * 在 app.ready 之前配置应用身份，使开发端与稳定端使用独立的 userData。
 * 与移动端 com.baishou.baishou.dev 并存策略一致；若命令行显式指定 --user-data-dir 则尊重外部隔离目录。
 */
export function configureDesktopAppIdentity(): void {
  // 早启动 / 测试环境下 electron app 可能为部分 mock，缺方法时安全跳过
  if (typeof app?.setName !== 'function') return

  if (process.platform === 'win32' && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId(desktopAppUserModelId())
  }

  if (AINOTE_STABLE || AINOTE_ISOLATED_TEST) {
    app.setName(AINOTE_STABLE ? 'AINote' : 'AINote 官方信息清理测试版')
    if (hasExplicitUserDataDirSwitch()) return
    const profile = join(
      app.getPath('appData'),
      AINOTE_STABLE ? 'AINote-Stable' : 'AINote-Cleanup-Test'
    )
    // 2.3.0 stored the profile on D:. Only reuse an actual existing profile.
    const legacy = 'D:\\AINote-Cloud-Test\\TestData\\OfficialCleanup\\Windows'
    const useLegacy =
      !AINOTE_STABLE &&
      process.platform === 'win32' &&
      !existsSync(join(profile, 'baishou_settings.json')) &&
      existsSync(join(legacy, 'baishou_settings.json')) &&
      realpathSync(legacy).toLowerCase() === resolve(legacy).toLowerCase()
    const data = useLegacy ? legacy : profile
    if (!useLegacy) mkdirSync(profile, { recursive: true })
    app.setPath('userData', data)
    app.setPath('sessionData', data)
    app.setAppLogsPath(join(data, 'logs'))
    return
  }

  if (CLOUD_LAB) {
    const data = join(dirname(process.execPath), '..', 'CloudLab-Data')
    mkdirSync(data, { recursive: true })
    app.setName('白守 云同步测试版')
    app.setPath('userData', data)
    app.setPath('sessionData', data)
    app.setAppLogsPath(join(data, 'logs'))
    return
  }

  if (AINOTE_PERSONAL) {
    app.setName(DESKTOP_PERSONAL_APP_NAME)
    if (hasExplicitUserDataDirSwitch()) return
    if (typeof app.getPath === 'function' && typeof app.setPath === 'function') {
      app.setPath('userData', join(app.getPath('appData'), DESKTOP_PERSONAL_APP_NAME))
    }
    return
  }

  if (!isDesktopDevBuild()) {
    app.setName(DESKTOP_APP_NAME)
    return
  }

  app.setName(DESKTOP_DEV_APP_NAME)
  if (hasExplicitUserDataDirSwitch()) {
    return
  }
  if (typeof app.getPath === 'function' && typeof app.setPath === 'function') {
    const devUserData = join(app.getPath('appData'), DESKTOP_DEV_APP_NAME)
    app.setPath('userData', devUserData)
  }
}

configureDesktopAppIdentity()
