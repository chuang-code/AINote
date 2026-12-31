/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 拦截原因直接作为 Error 抛出、由界面原样展示 */
import {
  isMonthlyJsonlRawPath,
  type SessionManagerService,
  type VaultService
} from '@baishou/core-mobile'
import {
  base64ToBytes,
  bytesToBase64,
  runSelfHostedS3,
  selfHostedScope,
  type S3SyncConfig,
  type S3FetchLike
} from '@baishou/shared'
import { commitS3Download } from 'expo-baishou-server'
import type { MobileIncrementalEngine } from './mobile-incremental-engine'
import { buildLocalManifest } from './mobile-incremental-engine-manifest.ops'
import { MobileIncrementalEngineWorker } from './mobile-incremental-engine.worker'
import { resolveMobileSyncPlanContext } from './incremental-sync-plan-context'
import {
  clearIncrementalSyncSession,
  INTERRUPTED_SYNC_SESSION_MAX_AGE_MS,
  isInterruptedSyncSessionResumable,
  readIncrementalSyncSession
} from './mobile-incremental-sync-session.util'
import { markMobileMonthlyJsonlPending } from './mobile-incremental-engine-jsonl.helpers'
import { createMobileS3Baseline, readMobileS3PendingConflicts } from './mobile-s3-local-store'
import type { IncrementalSyncStorageHistory } from '@baishou/shared'

/**
 * 自动同步使用的 HTTP 实现：优先使用 Expo 原生网络栈。
 * RN 的 XHR + Blob/FileReader 链路在部分 Android 设备上无法正确读取响应体。
 */
export const mobileAutoFetch: S3FetchLike = (input, init) => {
  const expoFetch = (globalThis as { __expoFetch?: unknown }).__expoFetch as S3FetchLike | undefined
  if (typeof expoFetch === 'function') return expoFetch(input, init)
  return fetch(input, init as RequestInit) as unknown as ReturnType<S3FetchLike>
}

export async function mobileS3Scope(
  engine: MobileIncrementalEngine,
  vaults: VaultService | undefined,
  config: S3SyncConfig
): Promise<string> {
  const active = vaults?.getActiveVault()
  if (!active || config.target !== 's3') return ''
  return selfHostedScope(
    config,
    JSON.stringify([await engine.pathService.getRootDirectory(), active.id, active.name])
  )
}

/** 自动同步被拦下的具体原因：过去只有一个笼统的 `manual review`，用户无从判断该做什么。 */
export type MobileS3AutoBlockReason =
  | 'scope-expired'
  | 'storage-history-none'
  | 'storage-history-mismatch'
  | 'interrupted-session'

export interface MobileS3AutoBlockInfo {
  reason: MobileS3AutoBlockReason
  storageHistory: IncrementalSyncStorageHistory
  /** 残留会话的脱敏摘要（只有 interrupted-session 才有） */
  session?: {
    startedAt: number
    updatedAt: number
    total: number
    completed: number
    ageMs: number
  }
  at: number
}

const BLOCK_REASON_TEXT: Record<MobileS3AutoBlockReason, string> = {
  'scope-expired': '同步范围已变化（工作区或同步目标被切换），本轮自动同步已放弃',
  'storage-history-none': '本机还没有与当前云端目标绑定的基线快照，需要先手动同步一次',
  'storage-history-mismatch': '本机基线快照属于另一个云端目标（配置已变更），需要先手动同步确认',
  'interrupted-session': '上一次同步被中断且仍有未完成对象，需要先手动同步继续'
}

export class MobileS3AutoBlockedError extends Error {
  constructor(readonly info: MobileS3AutoBlockInfo) {
    super(`自动同步已暂停：${BLOCK_REASON_TEXT[info.reason]}`)
    this.name = 'MobileS3AutoBlockedError'
  }
}

export function describeMobileS3AutoBlock(info: MobileS3AutoBlockInfo): string {
  return BLOCK_REASON_TEXT[info.reason]
}

/**
 * 自动同步真正扫描前的保护判断，拆成三种可区分的原因。
 *
 * - 范围已变：直接放弃本轮。
 * - 存储标识不是 match：本机祖先快照可能属于别的目标，不允许自动写云端。
 * - 残留会话：只有「确实是半途中断且未过期」的会话才拦；已完成、未开始或已过期的残留
 *   按规划阶段同一套判定清理，不跳过防护也不无限期卡住自动同步。
 */
export async function preflightMobileS3Auto(
  engine: MobileIncrementalEngine,
  config: S3SyncConfig,
  isCurrent: () => Promise<boolean>
): Promise<MobileS3AutoBlockInfo | null> {
  const worker = new MobileIncrementalEngineWorker(engine)
  const fs = engine.fileSystem
  const storageHistory = await worker.getSyncStorageHistoryState(config)
  const block = (
    reason: MobileS3AutoBlockReason,
    session?: MobileS3AutoBlockInfo['session']
  ): MobileS3AutoBlockInfo => ({ reason, storageHistory, session, at: Date.now() })

  if (!(await isCurrent())) return block('scope-expired')
  if (storageHistory === 'none') return block('storage-history-none')
  if (storageHistory !== 'match') return block('storage-history-mismatch')

  const metaDir = await worker.syncMetaDir()
  const session = await readIncrementalSyncSession(fs, metaDir)
  if (!session) return null
  const ageMs = session.updatedAt > 0 ? Date.now() - session.updatedAt : Number.POSITIVE_INFINITY
  const stale = ageMs > INTERRUPTED_SYNC_SESSION_MAX_AGE_MS
  if (!isInterruptedSyncSessionResumable(session) || stale) {
    await clearIncrementalSyncSession(fs, metaDir)
    return null
  }
  return block('interrupted-session', {
    startedAt: session.startedAt,
    updatedAt: session.updatedAt,
    total: session.total,
    completed: session.completed,
    ageMs
  })
}

export async function runMobileS3(
  engine: MobileIncrementalEngine,
  vaults: VaultService,
  sessions: SessionManagerService | undefined,
  config: S3SyncConfig,
  isCurrent: () => Promise<boolean>,
  scope: string,
  options?: { shouldDeferPath?: (path: string) => boolean }
) {
  const worker = new MobileIncrementalEngineWorker(engine)
  const fs = engine.fileSystem
  const root = await engine.pathService.getRootDirectory()
  const context = () => resolveMobileSyncPlanContext(engine.pathService, fs, vaults)
  const current = async () =>
    (await isCurrent()) && (await worker.getSyncStorageHistoryState(config)) === 'match'
  const ctx = await context()
  const blocked = await preflightMobileS3Auto(engine, config, isCurrent)
  if (blocked) throw new MobileS3AutoBlockedError(blocked)
  if (sessions) {
    const flushed = await sessions.ensureSessionsFlushedToDisk({ ...ctx, mode: 'pending-only' })
    if (flushed.failedIds.length) throw new Error('session flush')
  }
  engine.endPlanSession()
  engine.invalidateExternalSyncMounts()
  // 上一轮已挂起、仍未裁决的冲突：本轮只保护这些对象，其余日记与聊天照常同步。
  // 清单按「目标 + 桶/前缀 + 工作区」隔离，别的桶或工作区的条目不会串到这里。
  // 非 s3 目标由 runSelfHostedS3 统一拒绝，这里只做类型收窄。
  const heldConflicts =
    config.target === 's3'
      ? (await readMobileS3PendingConflicts(fs, root, { target: config.target, scope })).filter(
          (item) => item.category === undefined || item.category === 'conflict'
        )
      : []
  return runSelfHostedS3({
    config,
    current,
    fetch: mobileAutoFetch,
    heldConflicts,
    ...(options?.shouldDeferPath ? { shouldDeferPath: options.shouldDeferPath } : {}),
    baseline: createMobileS3Baseline(fs, root),
    snapshot: async () => ({
      ...(await context()),
      local: await buildLocalManifest(worker, undefined, true),
      ancestor: await worker.loadRemoteSnapshot(config)
    }),
    read: async (key) =>
      base64ToBytes(await fs.readFile(await worker.resolveSyncFullPath(root, key), 'base64')),
    replace: async (key, bytes, expected) => {
      const file = await worker.resolveSyncFullPath(root, key)
      if (expected) await worker.backupLocalFile(root, key, 'cloud-sync')
      const stage = file + '.s3-' + Date.now() + '.tmp'
      await fs.mkdir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
      await fs.writeFile(stage, bytesToBase64(bytes), 'base64')
      try {
        if (!(await current())) throw new Error('scope changed')
        await commitS3Download(file, stage, expected ?? '')
      } finally {
        await fs.unlink(stage)
      }
      if (isMonthlyJsonlRawPath(key)) await markMobileMonthlyJsonlPending(worker, key, file)
    },
    checkpoint: async (manifest, ancestorManifest) => {
      await worker.saveLocalManifest(manifest)
      if (!(await current())) throw new Error('scope changed')
      await worker.saveRemoteSnapshot(ancestorManifest ?? manifest, config)
      await worker.saveLastRemoteVaultsSnapshot(config)
    }
  })
}
