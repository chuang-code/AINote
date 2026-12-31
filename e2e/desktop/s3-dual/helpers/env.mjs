import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { S3_PREFIX } from '../paths.mjs'

/**
 * 场景环境管理：一份「已引导 + 已配置 + 已对齐」的隔离基线，
 * 每个场景从基线复制一份干净环境，用独立的对象前缀，互不影响。
 *
 * 约束：
 * - 绝不复用长期 A/B 目录（用户试用环境）做破坏性测试；
 * - 每个场景的云端前缀独立，设备身份（A/B）保持分离。
 */

export const BASELINE_ROOT = resolve(
  process.env.AINOTE_E2E_ROOT || 'E:/MyCode/AINoteBuild/e2e-runs',
  '_baseline'
)

export function baselinePaths(id = process.env.AINOTE_E2E_BASELINE || 'baseline-v1') {
  const root = join(BASELINE_ROOT, id)
  return {
    id,
    root,
    instanceA: join(root, 'instance-a'),
    instanceB: join(root, 'instance-b'),
    marker: join(root, 'baseline.json'),
    prefix: `${S3_PREFIX}e2e/_baseline/${id}/`
  }
}

export function isBaselineReady(paths) {
  if (!existsSync(paths.marker)) return false
  if (!existsSync(paths.instanceA) || !existsSync(paths.instanceB)) return false
  try {
    const info = JSON.parse(readFileSync(paths.marker, 'utf8'))
    return info.ready === true
  } catch {
    return false
  }
}

export function writeBaselineMarker(paths, extra = {}) {
  writeFileSync(
    paths.marker,
    JSON.stringify({ ready: true, prefix: paths.prefix, at: new Date().toISOString(), ...extra }, null, 2),
    'utf8'
  )
}

/** 把一个实例目录复制成场景专属目录。 */
export function cloneInstance(source, target) {
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  cpSync(source, target, { recursive: true, force: true, dereference: false })
  rewriteInstancePaths(target)
  return target
}

/**
 * 复制完成后，把实例里指向旧目录的绝对路径改成本实例。
 *
 * 必须做这一步：设置里记的是工作区绝对路径（custom_storage_root），
 * 注册表里记的也是绝对路径。克隆后如果不改，场景实例打开的仍是基线的工作区，
 * 场景之间会共用同一份本地资料（云端前缀虽然独立，本地内容并不独立）。
 */
function rewriteInstancePaths(target) {
  const vaultsDir = join(target, 'Vaults')

  const settingsFile = join(target, 'baishou_settings.json')
  if (existsSync(settingsFile)) {
    try {
      const settings = JSON.parse(readFileSync(settingsFile, 'utf8'))
      if (settings.custom_storage_root) settings.custom_storage_root = vaultsDir
      writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf8')
    } catch {
      /* 读不出来就保持原样，下次启动会自行修正 */
    }
  }

  const registryFile = join(vaultsDir, 'vault_registry.json')
  if (existsSync(registryFile)) {
    try {
      const registry = JSON.parse(readFileSync(registryFile, 'utf8'))
      const list = Array.isArray(registry) ? registry : registry?.vaults ?? []
      for (const entry of list) {
        if (!entry?.name) continue
        entry.path = join(vaultsDir, entry.name)
      }
      writeFileSync(registryFile, JSON.stringify(registry, null, 2), 'utf8')
    } catch {
      /* 同上 */
    }
  }
}

/** 场景专属目录：<运行根（已含 runId）>/<scene>/instance-{a,b}。 */
export function scenarioPaths(runRoot, scene) {
  const root = join(runRoot, scene)
  return {
    root,
    instanceA: join(root, 'instance-a'),
    instanceB: join(root, 'instance-b'),
    prefix: `${S3_PREFIX}e2e/${runRoot.split(/[\\/]/).pop()}/${scene}/`
  }
}
