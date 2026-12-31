import type { IncrementalSyncRunOptions, S3SyncConfig, SyncManifest } from '@baishou/shared'
import {
  applySyncDecisionRemovedSideEffects,
  assertBidirectionalSyncDivergenceAllowed,
  countUnverifiedAncestorEntries,
  finalizeIncrementalSyncManifest,
  getIncrementalSyncStorageId,
  getLegacyUserlessBaiShouCloudStorageId,
  prepareVaultRenamePassForSync,
  projectSyncManifestToBaiShouCloudKeyedHashes,
  reconcileAncestorWithRemoteTruth,
  resolvePostConflictSnapshotHeadRevision,
  resolveSyncMergeDecisions,
  SYNC_STORAGE_ID_FILENAME,
  threeWayMerge
} from '@baishou/shared'
import { MobileIncrementalCloudClient } from './mobile-incremental-cloud.client'
import { tryResolveBaiShouCloudMobileDekHex } from './mobile-incremental-cloud-baishou.ops'
import { mobileBaiShouCloudSessionStore } from './mobile-baishou-cloud-session.store'
import { joinIncrementalPath } from './mobile-incremental-engine-path.util'
import { partitionSyncDecisionsByDependencyPhase } from './mobile-incremental-sync-order.util'
import { clearIncrementalSyncSession } from './mobile-incremental-sync-session.util'
import { resolveMobileEffectiveSyncAllowedVaultDirs } from './mobile-incremental-engine-structured-json.helpers'
import { shouldHoldSyncDecision } from './mobile-s3-sync.util'
import type {
  MobileIncrementalExecutionContext,
  MobileIncrementalProgress,
  MobileIncrementalSyncOutcome
} from './mobile-incremental-engine.types'
import type { MobileIncrementalEngineWorker } from './mobile-incremental-engine.worker'

export type MobileThreeWayProgressCallback = (progress: MobileIncrementalProgress) => void
export type MobileThreeWayDecision = ReturnType<typeof resolveSyncMergeDecisions>[number]

export function resolveDecisionProgressAction(
  d: MobileThreeWayDecision
): MobileIncrementalProgress['action'] {
  if (d.type === 'upload' || (d.type === 'conflict-resolved' && d.direction === 'upload')) {
    return 'upload'
  }
  if (d.type === 'download' || (d.type === 'conflict-resolved' && d.direction === 'download')) {
    return 'download'
  }
  if (d.type === 'delete-remote' || d.type === 'delete-local') return 'delete'
  if (d.type === 'skip') return 'skip'
  return undefined
}

export async function commitMobileDecisionToWorkingManifests(params: {
  worker: MobileIncrementalEngineWorker
  syncRoot: string
  decision: MobileThreeWayDecision
  resolvedRev: number | undefined
  mergedOnDisk: boolean
  activeCloudDek: string | null
  workingLocalManifest: SyncManifest
  workingAncestorSnapshot: SyncManifest
}): Promise<{
  workingLocalManifest: SyncManifest
  workingAncestorSnapshot: SyncManifest
}> {
  const { worker, syncRoot, decision, resolvedRev, mergedOnDisk, activeCloudDek } = params
  let { workingLocalManifest, workingAncestorSnapshot } = params
  const applyOpts = mergedOnDisk ? { rehashDiskFile: true } : undefined
  const prevLocalEntry = workingLocalManifest.files[decision.filePath]
  workingLocalManifest = await worker.applyDecisionToManifest(
    workingLocalManifest,
    decision,
    syncRoot,
    resolvedRev,
    applyOpts
  )
  if (activeCloudDek) {
    workingLocalManifest = projectSyncManifestToBaiShouCloudKeyedHashes(
      workingLocalManifest,
      activeCloudDek
    )
  }
  const nextLocalEntry = workingLocalManifest.files[decision.filePath]
  if (nextLocalEntry && nextLocalEntry !== prevLocalEntry) {
    workingAncestorSnapshot = applySyncDecisionRemovedSideEffects(
      {
        ...workingAncestorSnapshot,
        updatedAt: workingLocalManifest.updatedAt,
        files: {
          ...workingAncestorSnapshot.files,
          [decision.filePath]: { ...nextLocalEntry }
        }
      },
      decision,
      worker.host.deviceId
    )
  } else {
    workingAncestorSnapshot = await worker.applyDecisionToManifest(
      workingAncestorSnapshot,
      decision,
      syncRoot,
      resolvedRev,
      applyOpts
    )
  }
  if (activeCloudDek) {
    workingAncestorSnapshot = projectSyncManifestToBaiShouCloudKeyedHashes(
      workingAncestorSnapshot,
      activeCloudDek
    )
  }
  return { workingLocalManifest, workingAncestorSnapshot }
}

export function planMobileThreeWaySyncDecisions(params: {
  localManifest: SyncManifest
  remoteManifest: SyncManifest
  ancestorSnapshot: SyncManifest
  previousLocalManifest: SyncManifest
  allowedVaultDirNames: Set<string> | null | undefined
  protectedDeleteRemotePaths: Set<string>
  heldPaths?: ReadonlySet<string>
  /** 本机专属路径：既不传输也不删除，直接从本轮决策中剔除 */
  ignoredPaths?: ReadonlySet<string>
  /** 自建 S3：日记正文两端都改过时不按时间选边，只挂起等人工裁决 */
  protectDiaryConflicts?: boolean
  runOptions?: IncrementalSyncRunOptions
}) {
  const {
    localManifest,
    remoteManifest,
    ancestorSnapshot,
    previousLocalManifest,
    allowedVaultDirNames,
    protectedDeleteRemotePaths,
    heldPaths,
    ignoredPaths,
    protectDiaryConflicts,
    runOptions
  } = params
  const ignored = ignoredPaths ?? new Set<string>()
  const rawDecisions = resolveSyncMergeDecisions(
    threeWayMerge(localManifest, remoteManifest, ancestorSnapshot, {
      allowedVaultDirNames: allowedVaultDirNames ?? undefined,
      protectDiaryConflicts
    }),
    localManifest,
    remoteManifest,
    ancestorSnapshot,
    previousLocalManifest,
    {
      deletePropagationChoice: runOptions?.deletePropagationChoice,
      ignoreDeleteRemotePaths: new Set([...protectedDeleteRemotePaths, ...ignored])
    }
  ).filter((decision) => !ignored.has(decision.filePath))
  const decisions = runOptions?.downloadOnly
    ? rawDecisions.map((d) =>
        d.type === 'upload' ||
        d.type === 'delete-remote' ||
        (d.type === 'conflict-resolved' && d.direction === 'upload')
          ? ({ ...d, type: 'skip' } as const)
          : d
      )
    : rawDecisions

  /**
   * 已被挂起、等待人工裁决的对象：普通「确认同步」只授权执行安全变更，
   * 不能替用户决定冲突保留哪一版。两版都原样保留，祖先也不推进。
   */
  const heldDecisions = heldPaths?.size
    ? decisions.map((d) =>
        shouldHoldSyncDecision(d.filePath, d.type, heldPaths)
          ? ({ ...d, type: 'skip', direction: undefined } as (typeof decisions)[number])
          : d
      )
    : decisions

  const { assetDecisions, primaryDecisions } =
    partitionSyncDecisionsByDependencyPhase(heldDecisions)
  const sortedDecisions = [...assetDecisions, ...primaryDecisions]
  const totalDecisions = sortedDecisions.length
  const actionableTotal = sortedDecisions.reduce(
    (acc, item) => acc + (item.type === 'skip' ? 0 : 1),
    0
  )
  return {
    assetDecisions,
    primaryDecisions,
    sortedDecisions,
    totalDecisions,
    actionableTotal
  }
}

export async function prepareMobileThreeWaySyncBaseline(params: {
  worker: MobileIncrementalEngineWorker
  config: S3SyncConfig
  onProgress?: MobileThreeWayProgressCallback
  runOptions?: IncrementalSyncRunOptions
  execution?: MobileIncrementalExecutionContext
}) {
  const { worker, config, onProgress, runOptions, execution } = params
  const syncRoot = await worker.syncRoot()
  worker.host.invalidateExternalSyncMounts()
  const reusedLocalManifest = worker.host.takePendingSyncLocalManifest()
  const reusedRemoteManifest = worker.host.takePendingSyncRemoteManifest()
  const metaDir = await worker.syncMetaDir()
  const activeCloudDek =
    config.target === 'baishou-cloud'
      ? await mobileBaiShouCloudSessionStore
          .ensureLoaded()
          .then(() => tryResolveBaiShouCloudMobileDekHex(config))
      : null

  if (config.target === 'baishou-cloud' && (config.cloudUserId ?? '').trim()) {
    const legacyStorageId = getLegacyUserlessBaiShouCloudStorageId(config)
    const storageIdPath = joinIncrementalPath(metaDir, SYNC_STORAGE_ID_FILENAME)
    if (legacyStorageId && (await worker.host.fileSystem.exists(storageIdPath))) {
      try {
        const savedId = (await worker.host.fileSystem.readFile(storageIdPath)).trim()
        if (savedId === legacyStorageId) {
          await worker.host.fileSystem.writeFile(storageIdPath, getIncrementalSyncStorageId(config))
        }
      } catch {
        // ignore migration read/write error
      }
    }
  }

  const client = new MobileIncrementalCloudClient(config, worker.host.fileSystem)
  client.setVaultPath(syncRoot)
  client.setAbortSignal(execution?.signal)

  onProgress?.({ phase: 'scanning', current: 0, total: 0 })
  const rawLocalManifest =
    reusedLocalManifest ??
    (await worker.buildLocalManifest((current, total, fileName) => {
      onProgress?.({ phase: 'scanning', current, total, fileName })
    }))
  const localManifest = activeCloudDek
    ? projectSyncManifestToBaiShouCloudKeyedHashes(rawLocalManifest, activeCloudDek)
    : rawLocalManifest

  onProgress?.({ phase: 'comparing', current: 0, total: 1 })
  let remoteManifest =
    reusedRemoteManifest ??
    (await worker.getRemoteManifest(client, (current, total, fileName) => {
      onProgress?.({ phase: 'comparing', current, total, fileName })
    }))
  if (activeCloudDek) {
    remoteManifest = projectSyncManifestToBaiShouCloudKeyedHashes(remoteManifest, activeCloudDek)
  }
  if (reusedRemoteManifest && config.target === 'baishou-cloud') {
    client.seedRemoteStateFromManifest?.(remoteManifest)
  }
  onProgress?.({ phase: 'comparing', current: 1, total: 1 })
  const storageHistory = await worker.getSyncStorageHistoryState(config)
  assertBidirectionalSyncDivergenceAllowed(localManifest, remoteManifest, config, {
    storageHistory,
    highDivergenceConfirmed: runOptions?.highDivergenceConfirmed
  })
  const rawAncestorSnapshot = await worker.loadRemoteSnapshot(config)
  let ancestorSnapshot = activeCloudDek
    ? projectSyncManifestToBaiShouCloudKeyedHashes(rawAncestorSnapshot, activeCloudDek)
    : rawAncestorSnapshot
  const unverifiedAncestor = countUnverifiedAncestorEntries(ancestorSnapshot, remoteManifest)
  if (unverifiedAncestor > 0) {
    console.warn(
      `[IncrementalSync] stripping ${unverifiedAncestor} unverified ancestor entr(y/ies) not present on remote`
    )
    ancestorSnapshot = reconcileAncestorWithRemoteTruth(ancestorSnapshot, remoteManifest)
  }
  const rawPreviousLocal = await worker.readLocalManifestFile().catch(() => worker.emptyManifest())
  const previousLocalManifest = activeCloudDek
    ? projectSyncManifestToBaiShouCloudKeyedHashes(rawPreviousLocal, activeCloudDek)
    : rawPreviousLocal

  const localVaults = await worker.loadLocalVaultIdToNameMap()
  const lastRemoteVaults = (await worker.loadLastRemoteVaultsSnapshot(config)).vaults
  const renamePass = await prepareVaultRenamePassForSync({
    localVaults,
    lastRemoteVaults,
    remoteManifest,
    ancestorSnapshot,
    cloudClient: client,
    preferDirectoryMove: config.target === 'webdav'
  })
  remoteManifest = renamePass.remoteManifest
  ancestorSnapshot = renamePass.ancestorSnapshot

  const allowedVaultDirNames = await resolveMobileEffectiveSyncAllowedVaultDirs(
    worker,
    client,
    syncRoot,
    localManifest,
    remoteManifest,
    lastRemoteVaults
  )

  return {
    syncRoot,
    metaDir,
    activeCloudDek,
    client,
    localManifest,
    remoteManifest,
    ancestorSnapshot,
    previousLocalManifest,
    localVaults,
    lastRemoteVaults,
    protectedDeleteRemotePaths: renamePass.protectedDeleteRemotePaths,
    allowedVaultDirNames
  }
}

export async function finalizeMobileThreeWaySyncOutcome(params: {
  worker: MobileIncrementalEngineWorker
  client: MobileIncrementalCloudClient
  config: S3SyncConfig
  metaDir: string
  activeCloudDek: string | null
  workingLocalManifest: SyncManifest
  remoteManifest: SyncManifest
  ancestorSnapshot: SyncManifest
  sortedDecisions: readonly MobileThreeWayDecision[]
  revisionConflictPaths: ReadonlySet<string>
  unexecutedDecisionPaths: ReadonlySet<string>
  heldPaths?: ReadonlySet<string>
  /** 本机专属路径：不写进最终清单，云端遗留条目原样保留 */
  ignoredPaths?: ReadonlySet<string>
  runOptions?: IncrementalSyncRunOptions
  checkpoint: ReturnType<MobileIncrementalEngineWorker['createCheckpointRuntime']>
  localVaults: Record<string, string>
  uploaded: number
  downloaded: number
  skipped: number
  deletedRemote: number
  deletedLocal: number
  conflicted: readonly string[]
  uploadedPaths: string[]
  downloadedPaths: string[]
  deletedLocalPaths: string[]
  deletedRemotePaths: string[]
  onProgress?: MobileThreeWayProgressCallback
}): Promise<MobileIncrementalSyncOutcome> {
  const {
    worker,
    client,
    config,
    metaDir,
    activeCloudDek,
    workingLocalManifest,
    remoteManifest,
    ancestorSnapshot,
    sortedDecisions,
    revisionConflictPaths,
    unexecutedDecisionPaths,
    heldPaths,
    ignoredPaths,
    runOptions,
    checkpoint,
    localVaults,
    uploaded,
    downloaded,
    skipped,
    deletedRemote,
    deletedLocal,
    conflicted,
    uploadedPaths,
    downloadedPaths,
    deletedLocalPaths,
    deletedRemotePaths,
    onProgress
  } = params

  client.setTransferProgressCallback(undefined)
  client.setTransferActivityCallback(undefined)
  worker.host.pendingSyncLocalManifest = workingLocalManifest
  let scanned: SyncManifest
  try {
    scanned = await worker.buildLocalManifest()
    if (activeCloudDek) {
      scanned = projectSyncManifestToBaiShouCloudKeyedHashes(scanned, activeCloudDek)
    }
  } finally {
    worker.host.pendingSyncLocalManifest = null
  }
  const held = heldPaths ?? new Set<string>()
  const excludedDecisionPaths = new Set<string>([
    ...revisionConflictPaths,
    ...unexecutedDecisionPaths,
    ...held
  ])
  const effectiveDecisions =
    excludedDecisionPaths.size > 0
      ? sortedDecisions.filter((d) => !excludedDecisionPaths.has(d.filePath))
      : [...sortedDecisions]
  const finalManifest = finalizeIncrementalSyncManifest({
    scanned,
    baselineRemote: remoteManifest,
    decisions: effectiveDecisions,
    deviceId: worker.host.deviceId,
    skipDecisionPaths: ignoredPaths
  })
  const syncedState = client.getLatestSyncedState()
  if (syncedState.headRevision !== undefined && revisionConflictPaths.size === 0) {
    finalManifest.headRevision = syncedState.headRevision
  }
  for (const [filePath, rev] of Object.entries(syncedState.fileRevisions)) {
    const existing = finalManifest.files[filePath]
    if (existing && !revisionConflictPaths.has(filePath)) {
      existing.revision = rev
    }
  }

  let remoteSnapshotManifest: SyncManifest = finalManifest
  // 待裁决的冲突同样要把祖先停在这一轮之前，下一轮才能继续识别出「两端都改过」。
  const rollbackPaths = new Set<string>([...revisionConflictPaths, ...held])
  if (rollbackPaths.size > 0) {
    const snapshotFiles = { ...finalManifest.files }
    let allConflictsKnownInRemote = true
    for (const conflictPath of rollbackPaths) {
      if (!remoteManifest.files[conflictPath]) {
        allConflictsKnownInRemote = false
      }
      const prevAncestorEntry = ancestorSnapshot.files[conflictPath]
      if (prevAncestorEntry) {
        snapshotFiles[conflictPath] = { ...prevAncestorEntry }
      } else {
        delete snapshotFiles[conflictPath]
      }
    }
    const rollbackHead = resolvePostConflictSnapshotHeadRevision({
      ancestorHeadRevision: ancestorSnapshot.headRevision,
      baselineRemoteHeadRevision: remoteManifest.headRevision,
      allConflictsKnownInRemote
    })
    const { headRevision: _omittedHead, ...restFinal } = finalManifest
    remoteSnapshotManifest = {
      ...restFinal,
      ...(rollbackHead !== undefined ? { headRevision: rollbackHead } : {}),
      files: snapshotFiles
    }
  }

  if (runOptions?.downloadOnly) {
    await worker.saveLocalManifest(finalManifest)
    await worker.saveRemoteSnapshot(remoteSnapshotManifest, config)
  } else {
    await checkpoint.finalize(finalManifest, undefined, remoteSnapshotManifest)
  }
  await clearIncrementalSyncSession(worker.host.fileSystem, metaDir)
  const postSyncVaults = await worker.loadLocalVaultIdToNameMap()
  await worker.saveLastRemoteVaultsSnapshot(
    config,
    Object.keys(postSyncVaults).length > 0 ? postSyncVaults : localVaults
  )
  worker.host.setLastConflicts([...conflicted])
  onProgress?.({ phase: 'finalizing', current: 1, total: 1 })

  return {
    uploaded,
    downloaded,
    conflicts: conflicted.length,
    skipped,
    deletedRemote,
    deletedLocal,
    failed: 0,
    failedPaths: [],
    uploadedPaths,
    downloadedPaths,
    deletedLocalPaths,
    deletedRemotePaths,
    conflictedPaths: [...conflicted],
    ...(revisionConflictPaths.size > 0
      ? { revisionConflicts: Array.from(revisionConflictPaths) }
      : {})
  }
}
