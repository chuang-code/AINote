import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（e2e/desktop/s3-dual/paths.mjs → ../../..） */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** 打包版沙箱测试包：真实打包 EXE，与开发壳分开报告。 */
export const SANDBOX_EXE = resolve(
  process.env.AINOTE_SANDBOX_EXE ||
    'E:/MyCode/AINoteBuild/desktop-sandbox/win-unpacked/AINote-S3-Test.exe'
)

/** 本机自建 S3 测试端点（真实存储）。 */
export const S3_ENDPOINT = process.env.AINOTE_E2E_S3_ENDPOINT || 'http://127.0.0.1:9000'
export const S3_BUCKET = process.env.AINOTE_E2E_S3_BUCKET || 'ainote-test'
export const S3_PREFIX = process.env.AINOTE_E2E_S3_PREFIX || 'baishou-sync/'
export const S3_ACCESS_KEY = process.env.AINOTE_E2E_S3_AK || 'ainotetest'
export const S3_SECRET_KEY = process.env.AINOTE_E2E_S3_SK || 'ainotetestsecret'

/** 长期 A/B（用户试用）与自动化 A/B（每次运行独立）必须分离。 */
export const PERSISTENT_ROOT = resolve(
  process.env.AINOTE_DUAL_ROOT || 'E:/MyCode/AINoteBuild/dual-test'
)

export function resolveRunPaths(runId) {
  const root = resolve(process.env.AINOTE_E2E_ROOT || 'E:/MyCode/AINoteBuild/e2e-runs', runId)
  return {
    runId,
    root,
    instanceA: join(root, 'instance-a'),
    instanceB: join(root, 'instance-b'),
    reports: resolve(
      process.env.AINOTE_E2E_REPORT_ROOT || 'E:/MyCode/AINoteBuild/test-reports',
      runId
    )
  }
}

/** 启动前白名单校验：只允许测试包与测试根目录。 */
export function assertTestTargets() {
  if (!existsSync(SANDBOX_EXE)) {
    throw new Error(`未找到打包测试程序：${SANDBOX_EXE}`)
  }
  const base = SANDBOX_EXE.split(/[\\/]/).pop() || ''
  if (!/AINote-S3-Test\.exe$/i.test(base)) {
    throw new Error(`拒绝使用非测试包：${SANDBOX_EXE}`)
  }
}

export function readPackBuildInfo() {
  const infoPath = join(dirname(SANDBOX_EXE), 'build-info.json')
  if (!existsSync(infoPath)) return null
  try {
    return JSON.parse(readFileSync(infoPath, 'utf8'))
  } catch {
    return null
  }
}

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}
