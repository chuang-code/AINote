import { spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { _electron as electron } from 'playwright-core'
import { SANDBOX_EXE, assertTestTargets, ensureDir } from './paths.mjs'

/**
 * 用 Playwright 驱动打包版测试包。
 *
 * 约束（阶段 1）：
 * - 只启动打包 EXE，不混用开发壳；
 * - 每个实例独立 --user-data-dir，工作目录固定为安装目录（主进程按 cwd 解析迁移目录）；
 * - 通过可见控件与真实点击完成业务动作，禁止直接 IPC 或直接调用合并函数。
 */
export async function launchPackagedInstance({ label, userDataDir, extraEnv = {} }) {
  assertTestTargets()
  ensureDir(userDataDir)

  // 打包后的主进程按 cwd 解析数据库迁移目录，必须以安装目录为工作目录
  const previousCwd = process.cwd()
  process.chdir(dirname(SANDBOX_EXE))
  try {
    const app = await electron.launch({
      executablePath: SANDBOX_EXE,
      args: [`--user-data-dir=${userDataDir}`],
      env: {
        ...process.env,
        AINOTE_INSTANCE_LABEL: label,
        ...extraEnv
      },
      timeout: 60000
    })
    const window = await app.firstWindow({ timeout: 60000 })
    await window.waitForLoadState('domcontentloaded')
    return {
      app,
      window,
      label,
      userDataDir,
      async close() {
        try {
          await app.close()
        } catch {
          /* 已退出 */
        }
        process.chdir(previousCwd)
      }
    }
  } catch (error) {
    process.chdir(previousCwd)
    throw error
  }
}

/** 启动 A/B 两个自动化实例（每次运行使用独立 runId 目录）。 */
export async function launchDualInstances({ instanceA, instanceB, env = {} }) {
  const a = await launchPackagedInstance({
    label: 'A',
    userDataDir: instanceA,
    extraEnv: env
  })
  const b = await launchPackagedInstance({
    label: 'B',
    userDataDir: instanceB,
    extraEnv: env
  })
  return {
    a,
    b,
    async closeAll() {
      await a.close()
      await b.close()
    }
  }
}

/** 等待可观察条件（不用固定长睡眠掩盖问题）。 */
export async function waitForCondition(
  fn,
  { timeout = 20000, interval = 300, label = '条件' } = {}
) {
  const deadline = Date.now() + timeout
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw new Error(
    `等待超时（${timeout}ms）：${label}${lastError ? `（最后错误：${lastError.message}）` : ''}`
  )
}

export { spawn }
