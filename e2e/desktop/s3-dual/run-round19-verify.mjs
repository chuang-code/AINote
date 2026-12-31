#!/usr/bin/env node
/**
 * 第 19 次包复审验证（全量入口）。
 *
 * 复审要求「停止重复全量测试、增加独立场景入口」之后，本文件不再自己实现用例，
 * 只保留一个全量入口：把 S1 / S2 / D1 / D2 / H1 交给场景执行器按顺序跑一遍。
 *
 * 用法：
 *   node e2e/desktop/s3-dual/run-round19-verify.mjs            # 全量
 *   node e2e/desktop/s3-dual/run-scenarios.mjs --scenes D1     # 定向
 *
 * 说明：
 * - 开关判定一律按 actual === desired（见 helpers/switch.mjs），关闭开关不再被判成失败；
 * - 每个场景使用独立环境与独立对象前缀，绝不复用长期 A/B；
 * - 前置条件不满足记 BLOCKED，只停依赖链，不影响其它场景。
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const forwarded = args.filter((item) => item.startsWith('--run-id') || item.startsWith('--baseline'))
const scenes = args.includes('--scenes')
  ? args[args.indexOf('--scenes') + 1]
  : 'S1,S2,D1,D2,H1'

const result = spawnSync(
  process.execPath,
  [join(here, 'run-scenarios.mjs'), '--scenes', scenes, '--measure-s1', ...forwarded],
  { stdio: 'inherit', cwd: here }
)
process.exit(result.status ?? 1)
