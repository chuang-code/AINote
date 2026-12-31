import type { IFileSystem } from '@baishou/core-mobile'
import { isExternalStoragePath } from './android-external-fs'
import { cacheDirectory } from './mobile-sandbox-fs'
import { readJsonState, writeJsonAtomic } from './mobile-s3-local-store'
import { desensitizedErrorCode } from './mobile-s3-store-diagnostics'

/**
 * 真实文件系统自检：用应用自己的临时目录 + 同一套真实 IFileSystem，
 * 验证「同一份元数据连续写两次」在当前设备上到底能不能成功。
 *
 * 只写带唯一名字的探针文件并在结束时清理，绝不触碰真实清单、留痕、历史与基线。
 * 内存文件系统测不出 Android 沙盒 rename 不覆盖已有目标这类差异，因此真机必须单独验证。
 */
export interface MobileS3SelfCheckProbe {
  label: 'app-cache' | 'sync-meta'
  /** 脱敏位置：只留末两级目录名 */
  location: string
  /** 实际走的 rename 实现：外部存储走原生（会覆盖），其余走 Expo File.move */
  renameImpl: 'native-external' | 'expo-move'
  /** 直接 rename 到已存在目标是否被允许 */
  renameOverwrites: boolean | null
  renameErrorCode?: string
  firstWrite: 'ok' | 'failed'
  secondWrite: 'ok' | 'failed'
  readBack: 'v1' | 'v2' | 'missing' | 'unreadable'
  errorCode?: string
}

export interface MobileS3SelfCheckResult {
  ranAt: number
  probes: MobileS3SelfCheckProbe[]
  passed: boolean
}

function describeLocation(dir: string): string {
  const parts = dir.replace(/\/+$/, '').split('/')
  return parts.slice(-2).join('/')
}

async function probe(
  fs: IFileSystem,
  dir: string,
  label: MobileS3SelfCheckProbe['label']
): Promise<MobileS3SelfCheckProbe> {
  const result: MobileS3SelfCheckProbe = {
    label,
    location: describeLocation(dir),
    renameImpl: isExternalStoragePath(dir) ? 'native-external' : 'expo-move',
    renameOverwrites: null,
    firstWrite: 'failed',
    secondWrite: 'failed',
    readBack: 'missing'
  }
  const file = `${dir}/probe.json`
  const staged = `${dir}/probe-rename.tmp`
  try {
    await fs.mkdir(dir, { recursive: true })

    // 1) 裸 rename 覆盖语义：目标已存在时到底允许不允许。
    await fs.writeFile(staged, 'v-new')
    await fs.writeFile(file, 'v-old')
    try {
      await fs.rename(staged, file)
      result.renameOverwrites = true
    } catch (error) {
      result.renameOverwrites = false
      result.renameErrorCode = desensitizedErrorCode(error)
      await fs.unlink(staged).catch(() => {})
    }

    // 2) 正式写入路径：同一文件连续更新两次，第二次必须成功且回读为新值。
    try {
      await writeJsonAtomic(fs, file, { v: 1 }, 'selfcheck')
      result.firstWrite = 'ok'
    } catch (error) {
      result.errorCode = desensitizedErrorCode(error)
      return result
    }
    try {
      await writeJsonAtomic(fs, file, { v: 2 }, 'selfcheck')
      result.secondWrite = 'ok'
    } catch (error) {
      result.errorCode = desensitizedErrorCode(error)
    }

    const readBack = await readJsonState<{ v?: number }>(fs, file)
    if (readBack.state === 'missing') result.readBack = 'missing'
    else if (readBack.state !== 'ok') result.readBack = 'unreadable'
    else
      result.readBack =
        readBack.value?.v === 2 ? 'v2' : readBack.value?.v === 1 ? 'v1' : 'unreadable'
    return result
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * 跑一次真实文件系统自检。
 *
 * - `app-cache`：应用沙盒缓存目录。
 * - `sync-meta`：真实元数据所在目录（`<同步根>/.baishou/`）下的独立子目录，
 *   用来确认真实清单走的是哪一条实现，而不是靠推断。
 */
export async function runMobileS3StorageSelfCheck(
  fs: IFileSystem,
  root: string
): Promise<MobileS3SelfCheckResult> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const probes: MobileS3SelfCheckProbe[] = []
  const cacheDir = `${cacheDirectory.replace(/^file:\/\//, '').replace(/\/+$/, '')}/.selfcheck-${suffix}`
  probes.push(await probe(fs, cacheDir, 'app-cache'))
  const metaDir = `${root.replace(/\/+$/, '')}/.baishou/.selfcheck-${suffix}`
  probes.push(await probe(fs, metaDir, 'sync-meta'))
  return {
    ranAt: Date.now(),
    probes,
    passed: probes.every((item) => item.secondWrite === 'ok' && item.readBack === 'v2')
  }
}
