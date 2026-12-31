/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 报错与保留原因直接作为 Error 抛出、由界面原样展示 */
import {
  buildSyncConflictEventId,
  md5HexCrossPlatform,
  normalizeSyncObjectPath,
  type ManifestEntry,
  type S3PendingItem
} from '@baishou/shared'
import { alignResolvedManifests, type MobileS3ConflictDeps } from './mobile-s3-conflicts'
import {
  appendMobileS3ResolvedConflictEvent,
  createMobileS3Baseline,
  removeMobileS3PendingConflict
} from './mobile-s3-local-store'

export interface MobileS3ReconcileKept {
  path: string
  reason: string
}

export interface MobileS3ReconcileResult {
  /** 已安全对齐并解除的路径 */
  cleared: string[]
  /** 仍需人工处理的条目与原因（脱敏） */
  kept: MobileS3ReconcileKept[]
}

const hashOf = (bytes: Uint8Array): string => md5HexCrossPlatform(bytes)

/**
 * 重新核对首包遗留或上一版留下的待处理条目。
 *
 * 只有同时满足「同一目标与工作区、本机与云端实际内容一致、版本稳定、清单可安全对齐」
 * 才修复基线并解除；内容不同、网络失败、版本不稳定或清单对齐失败一律保留两版，
 * 并给出原因供用户重新核对或人工处理。绝不按时间覆盖，也绝不凭未知状态清空清单。
 */
export async function reconcileMobileS3PendingConflicts(
  deps: MobileS3ConflictDeps,
  items: readonly S3PendingItem[]
): Promise<MobileS3ReconcileResult> {
  const cleared: string[] = []
  const kept: MobileS3ReconcileKept[] = []
  for (const item of items) {
    if (!item?.path) continue
    const reason = await reconcileOne(deps, item)
    if (reason) kept.push({ path: item.path, reason })
    else cleared.push(item.path)
  }
  return { cleared, kept }
}

async function reconcileOne(
  deps: MobileS3ConflictDeps,
  item: S3PendingItem
): Promise<string | null> {
  const fullPath = await deps.resolveFullPath(item.path)
  let localBytes: Uint8Array
  try {
    localBytes = new TextEncoder().encode(await deps.fs.readFile(fullPath))
  } catch {
    return '本机文件读取失败，需人工处理'
  }

  let first: { tag?: string; bytes: Uint8Array }
  try {
    first = await deps.transport.get(item.path)
  } catch {
    return '云端读取失败，稍后重新核对'
  }
  if (hashOf(first.bytes) !== hashOf(localBytes)) {
    return '两端内容不同，需人工裁决'
  }

  let second: { tag?: string; bytes: Uint8Array }
  try {
    second = await deps.transport.get(item.path)
  } catch {
    return '云端读取失败，稍后重新核对'
  }
  if (
    hashOf(second.bytes) !== hashOf(first.bytes) ||
    (first.tag && second.tag && first.tag !== second.tag)
  ) {
    return '云端版本仍在变化，稍后重新核对'
  }

  let latestLocal: Uint8Array
  try {
    latestLocal = new TextEncoder().encode(await deps.fs.readFile(fullPath))
  } catch {
    return '本机文件读取失败，需人工处理'
  }
  if (hashOf(latestLocal) !== hashOf(localBytes)) {
    return '本机文件正在被编辑，保留两版待人工处理'
  }

  if (!(await provesCurrentScopeOwnership(deps, item, hashOf(localBytes)))) {
    return '归属无法确认（首包遗留记录），请在同步概况里确认它属于当前同步目标后再处理'
  }

  const entry: ManifestEntry = {
    hash: hashOf(localBytes),
    size: localBytes.byteLength,
    lastModified: Date.now()
  }
  try {
    await alignResolvedManifests(deps, item.path, entry)
    await createMobileS3Baseline(deps.fs, deps.root).save(item.path, localBytes)
    await appendMobileS3ResolvedConflictEvent(deps.fs, deps.root, {
      eventId:
        item.eventId ??
        buildSyncConflictEventId({ target: deps.target, scope: deps.scope, path: item.path }),
      path: item.path,
      firstDetectedAt: item.firstDetectedAt,
      resolvedAt: Date.now(),
      versions: item.versions
    })
    await removeMobileS3PendingConflict(
      deps.fs,
      deps.root,
      { target: deps.target, scope: deps.scope },
      item.path,
      { includeUnknownIdentity: item.identityUnknown === true }
    )
  } catch (error) {
    return `清单对齐未完成（${error instanceof Error ? error.message : String(error)}），条目保留`
  }
  return null
}

/**
 * 归属不明的首包遗留条目必须先证明属于当前「目标 + 桶/前缀 + 工作区」才允许自动解除。
 *
 * 证据只有一条硬标准：条目自己记录过当前这份内容，并且当前云端清单里该路径指向的正是这份内容。
 * 相同路径、相同内容本身不能证明来自同一个桶。
 */
async function provesCurrentScopeOwnership(
  deps: MobileS3ConflictDeps,
  item: S3PendingItem,
  contentHash: string
): Promise<boolean> {
  if (!item.identityUnknown) return true
  const recorded = new Set<string>()
  for (const version of item.versions ?? []) if (version?.hash) recorded.add(version.hash)
  if (item.local?.hash) recorded.add(item.local.hash)
  if (item.remote?.hash) recorded.add(item.remote.hash)
  if (!recorded.has(contentHash)) return false
  try {
    const { manifest } = await deps.transport.view()
    const key = normalizeSyncObjectPath(item.path)
    const entry = Object.entries(manifest.files ?? {}).find(
      ([path]) => normalizeSyncObjectPath(path) === key
    )
    return entry?.[1]?.hash === contentHash
  } catch {
    return false
  }
}

/** 条目是否仍带「需要人工处理」标记（供界面展示重新核对入口）。 */
export function isPendingNeedingReview(item: S3PendingItem): boolean {
  return item.needsReview === true || item.identityUnknown === true
}

export function pendingIdentityKey(item: S3PendingItem): string {
  return normalizeSyncObjectPath(item.path)
}
