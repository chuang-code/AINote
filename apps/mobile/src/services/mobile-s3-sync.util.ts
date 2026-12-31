/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 纯函数：报错文案直接作为 Error 抛出，调用方原样展示 */
import { isDeviceLocalSyncPath, type SyncManifest } from '@baishou/shared'
import type { MobileIncrementalSyncOutcome } from './mobile-incremental-engine.types'

/**
 * 本机专属路径（工作区注册表、Graph 派生索引）。
 *
 * 手动同步与自动同步用同一套判定：这些路径既不传输、也不删除，云端遗留条目原样保留。
 */
export function collectDeviceLocalPaths(
  ...manifests: ReadonlyArray<Pick<SyncManifest, 'files'> | undefined>
): Set<string> {
  const out = new Set<string>()
  for (const manifest of manifests) {
    for (const key of Object.keys(manifest?.files ?? {})) {
      if (isDeviceLocalSyncPath(key)) out.add(key)
    }
  }
  return out
}

/** 自动同步一轮实际改写了本机文件的路径（下载 + 自动合并），去重后供收尾入库。 */
export function collectAutoS3WrittenPaths(input: {
  downloaded: readonly string[]
  merged: readonly string[]
}): string[] {
  return [...new Set([...input.downloaded, ...input.merged])]
}

/**
 * 自动同步后的本机收尾。
 *
 * 只有合并、没有下载时本地文件同样被改写，必须走一次「文件 → 库」的入库，
 * 否则库里仍是合并前的内容，界面只显示本端这一轮。传输计数仍按实际传输计。
 */
export function buildAutoS3RefreshOutcome(input: {
  uploaded: readonly string[]
  downloaded: readonly string[]
  merged: readonly string[]
}): { shouldRefresh: boolean; outcome: MobileIncrementalSyncOutcome } {
  const written = collectAutoS3WrittenPaths(input)
  return {
    shouldRefresh: written.length > 0,
    outcome: {
      uploaded: input.uploaded.length,
      downloaded: input.downloaded.length,
      uploadedPaths: [...input.uploaded],
      downloadedPaths: [...input.downloaded],
      mergedPaths: input.merged.length ? [...input.merged] : undefined,
      conflicts: 0,
      skipped: 0,
      failed: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      failedPaths: [],
      deletedLocalPaths: [],
      deletedRemotePaths: []
    }
  }
}

/**
 * 手动计划的取舍：本机专属路径与已保护对象都不进入本次计划。
 *
 * 预览的数量与字节因此不含它们；执行阶段同样不传输、不删除。
 */
export function scopeMobilePlanDecisions<T extends { filePath: string }>(params: {
  decisions: readonly T[]
  deviceLocalPaths: ReadonlySet<string>
  heldPaths: ReadonlySet<string>
}): T[] {
  const { decisions, deviceLocalPaths, heldPaths } = params
  if (!deviceLocalPaths.size && !heldPaths.size) return [...decisions]
  return decisions.filter(
    (decision) => !deviceLocalPaths.has(decision.filePath) && !heldPaths.has(decision.filePath)
  )
}

/** 已被挂起、等待人工裁决的对象：普通同步既不上传也不下载。 */
export function shouldHoldSyncDecision(
  filePath: string,
  type: string,
  heldPaths: ReadonlySet<string>
): boolean {
  return type !== 'skip' && heldPaths.has(filePath)
}

export interface ConflictResolutionExpectation {
  remoteTag?: string
  remoteHash?: string
  localHash?: string
}

export interface ConflictResolutionCurrent {
  remoteTag?: string
  remoteHash: string
  localHash: string
}

/**
 * 裁决保存前的版本复核。
 *
 * 界面上展示的那一版任一项与当前实际值不一致就拒绝写入，
 * 让用户看到差异后重新裁决，避免后台改动被悄悄覆盖。
 */
export function assertConflictResolutionFresh(
  expected: ConflictResolutionExpectation | undefined,
  current: ConflictResolutionCurrent
): void {
  if (expected?.remoteTag && current.remoteTag && expected.remoteTag !== current.remoteTag) {
    throw new Error('云端版本已更新，请重新查看差异后再保存')
  }
  if (expected?.remoteHash && expected.remoteHash !== current.remoteHash) {
    throw new Error('云端版本已更新，请重新查看差异后再保存')
  }
  if (expected?.localHash && expected.localHash !== current.localHash) {
    throw new Error('本地文件已变化，请重新查看差异后再保存')
  }
}
