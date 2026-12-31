/* eslint-disable max-lines -- 自建 S3 同步的一轮执行（清单、上传、下载、合并、冲突）共享同一份状态，按阶段拆开会破坏上下文 */
import type { ManifestEntry, S3SyncConfig, SyncManifest } from '../types/version-control.types'
import { md5HexCrossPlatform } from '../utils/md5-pure.util'
import {
  isPathAllowedBySyncVaultWhitelist,
  shouldIncludeIncrementalSyncFileWithWhitelist
} from '../utils/incremental-sync-scan.util'
import { isValidSyncVirtualRelPath } from './sync-rel-path.util'
import {
  buildIncrementalSyncPlanPreview,
  collectManifestVaultScopes,
  isLegacyRemoteManifest,
  isRegistryVaultOnDisk
} from './incremental-sync-plan.util'
import { buildIncrementalSyncPlanMergeResult } from './incremental-sync-plan-decisions.util'
import { computeManifestDivergencePercent } from './sync-divergence'
import { finalizeIncrementalSyncManifest } from './sync-manifest-removed.util'
import {
  guardedS3Transport,
  requireSafe,
  S3AutoStop,
  type S3FetchLike
} from './self-hosted-s3-transport'
import type {
  S3Report,
  S3PendingCategory,
  S3PendingItem,
  S3PendingVersion
} from './self-hosted-s3-scheduler'
import { partitionSyncDecisionsByDependencyPhase } from './incremental-sync-order.util'
import { detectSyncContentFork, type SyncForkInfo } from './sync-fork-detect.util'
import { isSessionJsonSyncPath, mergeSessionJsonPayloads } from './session-json-merge.util'
import { isDeviceLocalSyncPath } from './device-local-sync-path.util'
import {
  isJournalContentCompatible,
  isDiaryContentSyncPath,
  isJournalSyncPath,
  mergeJournalText,
  selectJournalMergeBase,
  splitJournalParagraphs
} from './journal-merge.util'
import type { MergeDecision } from './three-way-merge'

/** 单个自动同步批次最多处理的对象数，超出部分留到下一轮 */
const S3_AUTO_MAX_BATCH_ITEMS = 50
/** 单个自动同步对象的大小上限 */
const S3_AUTO_MAX_ITEM_SIZE = 16 * 1024 * 1024

export interface S3Workspace {
  config: S3SyncConfig
  /** 每次重新读取设备授权、当前工作区、目标和 storage history。 */
  current: () => Promise<boolean>
  /** 可选：注入各端的 HTTP 实现（移动端使用原生网络栈）。 */
  fetch?: S3FetchLike
  snapshot: () => Promise<{
    local: SyncManifest
    ancestor: SyncManifest
    registeredVaults: string[]
    diskVaultNames: string[]
    activeVaultName: string | null
  }>
  read: (path: string) => Promise<Uint8Array>
  replace: (path: string, bytes: Uint8Array, expectedHash?: string) => Promise<void>
  /**
   * 尚未到「保存后等待」时限的对象。
   *
   * 这些对象本轮既不上传也不下载：等待中的日记不能被自动轮询、其他文件的保存、
   * 远端变化或聊天快速通道提前上传，也不能被远端内容覆盖本地草稿。
   * 它们按对象推迟执行，基线保持不变，下一轮到期后照常参与比较。
   */
  deferPaths?: ReadonlySet<string>
  /**
   * 按对象判定「本轮不执行」，用于等待对象无法事先枚举的通道（如移动端聊天快速同步）。
   *
   * 语义与 deferPaths 完全一致：命中的对象本轮既不上传也不下载，基线保持不变。
   */
  shouldDeferPath?: (path: string) => boolean
  /**
   * 上一轮已挂起、仍未人工裁决的冲突。
   *
   * 这些对象本轮既不上传也不下载，祖先也不推进；其余日记、聊天照常同步。
   * 条目原样带回报告，界面才能继续列出同一批待办，而不是每轮重新「发现」一次。
   */
  heldConflicts?: readonly S3PendingItem[]
  /**
   * 同步把云端正文或合并结果写进本机之后的通知（用于标注日记历史版本的正文来源）。
   */
  onWritten?: (path: string, source: 's3-sync' | 'auto-merge') => Promise<void>
  /**
   * 落盘同步快照。
   *
   * @param manifest 本地清单（与远端清单一致）
   * @param ancestorManifest 共同祖先快照；未裁决的冲突需要停留在冲突前的内容，默认与清单一致
   */
  checkpoint: (manifest: SyncManifest, ancestorManifest?: SyncManifest) => Promise<void>
  /**
   * 共同祖先正文存储（设备本地，不参与同步）。
   * 日记三方合并需要「上一次同步后的内容」才能判断两端各自改了哪一段。
   */
  baseline?: {
    read: (path: string) => Promise<Uint8Array | undefined>
    save: (path: string, bytes: Uint8Array) => Promise<void>
    /** 历史候选（由新到旧），用于挑出真正落在两端正文里的共同祖先 */
    readAll?: (path: string) => Promise<{ hash: string; text: string }[]>
  }
}
/**
 * 未裁决的冲突要让祖先停留在冲突前的内容。
 *
 * 祖先一旦推进到远端当前版本，下一轮三方比较会把「本端改过」误判成单纯上传，
 * 从而用本端内容覆盖远端——正是要避免的静默覆盖。
 */
function ancestorManifestKeepingConflicts(
  manifest: SyncManifest,
  pending: S3PendingItem[],
  ancestorFiles: Record<string, ManifestEntry>
): SyncManifest {
  const conflictPaths = pending.filter(
    (item) =>
      item.category === 'conflict' || item.category === 'batch' || item.category === 'divergence'
  )
  if (!conflictPaths.length) return manifest
  const files = { ...manifest.files }
  let changed = false
  for (const { path, category } of conflictPaths) {
    const ancestorEntry = ancestorFiles[path]
    if (!ancestorEntry) {
      // A remote-only file deferred to the next batch is not a local deletion.
      if (files[path] && category !== 'conflict') {
        delete files[path]
        changed = true
      }
      continue
    }
    if (files[path]?.hash === ancestorEntry.hash) continue
    files[path] = ancestorEntry
    changed = true
  }
  return changed ? { ...manifest, files } : manifest
}

export async function runSelfHostedS3(work: S3Workspace) {
  const uploaded: string[] = [],
    downloaded: string[] = [],
    merged: string[] = []
  const finish = (report: S3Report) => ({
    report: {
      ...report,
      uploaded: uploaded.length,
      downloaded: downloaded.length,
      merged: merged.length
    },
    uploaded,
    downloaded,
    merged
  })
  const check = async () =>
    requireSafe(
      work.config.target === 's3' && work.config.enabled && (await work.current()),
      '目标或工作区已改变，需重新手动对齐'
    )
  const remote = guardedS3Transport(work.config, check, work.fetch)
  /** 正文来源留档失败不影响同步本身：历史里最多显示「来源未知」。 */
  const notifyWritten = async (key: string, source: 's3-sync' | 'auto-merge'): Promise<void> => {
    if (!work.onWritten) return
    try {
      await work.onWritten(key, source)
    } catch {
      // 留档失败不影响同步本身
    }
  }
  async function prepare() {
    await check()
    const { local, ancestor, ...context } = await work.snapshot()
    const { manifest, objects, tag } = await remote.view()
    const names = context.registeredVaults
    requireSafe(
      context.activeVaultName &&
        names.includes(context.activeVaultName) &&
        names.every((name) => isRegistryVaultOnDisk(name, context.diskVaultNames)) &&
        Object.keys(ancestor.files).length &&
        Object.keys(local.files).length &&
        Object.keys(manifest.files).length,
      '首次对齐未完成或目录为空'
    )
    const pending: S3PendingItem[] = []
    const heldPaths = new Set<string>()
    /** 远端对象与清单不一致、需要按实际对象重新判定的路径 */
    const verifyPaths = new Set<string>()
    const versionOf = (entry?: ManifestEntry): S3PendingVersion | undefined =>
      entry ? { hash: entry.hash, size: entry.size, lastModified: entry.lastModified } : undefined
    const dateOf = (path: string, entry?: ManifestEntry): string | undefined => {
      const journal = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(path)
      if (journal) return journal[1]
      if (entry?.lastModified) return new Date(entry.lastModified).toISOString().slice(0, 10)
      return undefined
    }
    const hold = (
      path: string,
      reason: string,
      category: S3PendingCategory,
      extra?: { local?: ManifestEntry; remote?: ManifestEntry }
    ): void => {
      if (heldPaths.has(path)) return
      heldPaths.add(path)
      const localEntry = extra?.local ?? scopedLocal[path]
      const remoteEntry = extra?.remote ?? scopedManifest[path]
      pending.push({
        path,
        reason,
        category,
        date: dateOf(path, localEntry ?? remoteEntry),
        local: versionOf(localEntry),
        remote: versionOf(remoteEntry)
      })
    }
    // 仅注册小窝范围内的条目参与自动同步；范围外对象（其他环境遗留）一律忽略而非阻断。
    const inScope = (key: string): boolean => isPathAllowedBySyncVaultWhitelist(key, false, names)
    const scopedOf = (files: Record<string, ManifestEntry>): Record<string, ManifestEntry> =>
      Object.fromEntries(
        Object.entries(files).filter(([key]) => inScope(key) && !isDeviceLocalSyncPath(key))
      )
    const omitHeld = (files: Record<string, ManifestEntry>): Record<string, ManifestEntry> =>
      Object.fromEntries(Object.entries(files).filter(([key]) => !heldPaths.has(key)))

    const scopedLocal = scopedOf(local.files)
    const scopedManifest = scopedOf(manifest.files)
    const scopedAncestor = scopedOf(ancestor.files)

    /**
     * 先保护已挂起的冲突：这些对象整轮不参与比较与传输。
     *
     * 版本按当前清单刷新，云端再次更新时条目会带上新版本，
     * 界面据此提示「云端有新版本，重新比较」，而不是悄悄替换用户正在裁决的内容。
     */
    for (const item of work.heldConflicts ?? []) {
      if (!item?.path || heldPaths.has(item.path)) continue
      heldPaths.add(item.path)
      const localEntry = scopedLocal[item.path]
      const remoteEntry = scopedManifest[item.path]
      pending.push({
        ...item,
        local: versionOf(localEntry) ?? item.local,
        remote: versionOf(remoteEntry) ?? item.remote,
        date: item.date ?? dateOf(item.path, localEntry ?? remoteEntry)
      })
    }

    for (const [key, item] of Object.entries(scopedLocal)) {
      if (
        !isValidSyncVirtualRelPath(key) ||
        key.includes(':') ||
        !shouldIncludeIncrementalSyncFileWithWhitelist(key.split('/').pop()!, key, names) ||
        !/^[a-f0-9]{32}$/i.test(item.hash ?? '')
      ) {
        hold(key, '本地条目不符合同步要求', 'integrity')
      }
    }
    for (const [key, item] of Object.entries(scopedManifest)) {
      if (
        !isValidSyncVirtualRelPath(key) ||
        key.includes(':') ||
        !shouldIncludeIncrementalSyncFileWithWhitelist(key.split('/').pop()!, key, names)
      ) {
        hold(key, '远端清单条目超出同步范围或格式异常', 'scope')
        continue
      }
      if (!/^[a-f0-9]{32}$/i.test(item.hash ?? '')) {
        hold(key, '远端清单条目缺少校验信息', 'integrity')
        continue
      }
      const actual = objects.get(key)
      if (actual === undefined) {
        hold(key, '远端对象缺失', 'integrity')
        continue
      }
      if (actual !== item.size) {
        /**
         * 远端对象与清单不一致，多半是对端已写入对象但清单尚未提交。
         * 这里不能挂起：挂起会把该文件整体排除出同步范围，
         * 两端就此各持一份内容、再也合不拢。改为交给传输阶段按实际对象重新判定方向。
         */
        verifyPaths.add(key)
      }
    }
    const scopedKeys = Object.keys(scopedManifest)
    if (new Set(scopedKeys.map((k) => k.toLowerCase())).size !== scopedKeys.length) {
      for (const key of scopedKeys) hold(key, '存在大小写重复路径', 'scope')
    }

    const usableLocal = omitHeld(scopedLocal)
    const usableManifest = omitHeld(scopedManifest)
    const usableAncestor = omitHeld(scopedAncestor)

    const { decisions, deleteBlock } = buildIncrementalSyncPlanMergeResult(
      { ...local, files: usableLocal },
      { ...manifest, files: usableManifest },
      { ...ancestor, files: usableAncestor },
      undefined,
      { allowedVaultDirNames: names }
    )
    const dirty = decisions.filter((d) => d.type !== 'skip')
    // Only relax the count heuristic for a single direction of brand new
    // canonical journals. Keep the configured percentage cap and every other guard.
    const newJournalsOnly =
      pending.length === 0 &&
      !deleteBlock &&
      !verifyPaths.size &&
      dirty.every((d) => {
        const key = d.filePath
        if (
          d.type !== dirty[0]?.type ||
          !/^[^/]+\/Journals\/(\d{4})\/(\d{2})\/\1-\2-\d{2}\.md$/.test(key) ||
          scopedAncestor[key] ||
          ancestor.removed?.[key] ||
          local.removed?.[key] ||
          manifest.removed?.[key] ||
          d.size > S3_AUTO_MAX_ITEM_SIZE
        )
          return false
        return d.type === 'upload'
          ? !!usableLocal[key] && !scopedManifest[key] && !objects.has(key)
          : d.type === 'download' && !!usableManifest[key] && !scopedLocal[key]
      })
    const plan = buildIncrementalSyncPlanPreview({
      ...context,
      decisions,
      manifestVaultScopes: collectManifestVaultScopes(local, manifest),
      requiresHighDivergenceConfirm:
        computeManifestDivergencePercent(local, manifest) >
          (work.config.maxDivergencePercent ?? 100) ||
        (!newJournalsOnly &&
          dirty.length >= 10 &&
          dirty.length > Object.keys(ancestor.files).length / 2),
      deletePropagationBlocked: !!deleteBlock,
      extraWarnings: isLegacyRemoteManifest(manifest) ? ['legacy'] : []
    })
    const lost = Object.keys(usableAncestor).filter((k) => !usableLocal[k] || !usableManifest[k])
    for (const key of lost) hold(key, '删除传播需人工确认', 'delete')

    const executable = [] as typeof decisions
    for (const d of dirty) {
      if (d.type === 'upload' || d.type === 'download') {
        if (d.size > S3_AUTO_MAX_ITEM_SIZE) {
          hold(d.filePath, '文件超过自动同步大小上限', 'size')
          continue
        }
        executable.push(d)
      } else if (
        d.type === 'conflict-resolved' &&
        (isSessionJsonSyncPath(d.filePath) || isJournalSyncPath(d.filePath))
      ) {
        // 会话与日记的分叉不直接挂起：交给传输阶段自动合并，两端各自写入的内容都能保留。
        executable.push(d)
      } else {
        hold(
          d.filePath,
          d.type === 'conflict-resolved' ? '两端内容冲突，需人工处理' : '删除操作需人工确认',
          d.type === 'conflict-resolved' ? 'conflict' : 'delete',
          { local: d.localEntry ?? undefined, remote: d.remoteEntry ?? undefined }
        )
      }
    }
    /**
     * 远端对象已经变了、清单还没跟上时，判定结果是「无变化」。
     * 但无变化的对象同样需要重新核对远端实际内容，
     * 否则两端会各自保留一份内容、再也合不拢。这里把这些路径纳入传输阶段复核。
     */
    for (const d of decisions) {
      if (d.type === 'skip' && verifyPaths.has(d.filePath)) executable.push(d)
    }
    for (const paths of Object.values(plan.boundaryIssues ?? {})) {
      for (const key of paths) hold(key, '同步边界异常，需人工确认', 'scope')
    }
    if (plan.requiresHighDivergenceConfirm) {
      for (const d of executable.splice(0))
        hold(d.filePath, '两端分歧过大，需手动同步确认', 'divergence')
    }
    if (
      plan.renamedFileCount ||
      plan.prunedRegistryVaults?.length ||
      plan.autoRegisteredVaults?.length
    ) {
      for (const d of executable.splice(0))
        hold(d.filePath, '同步范围发生变化，需手动同步确认', 'scope')
    }
    if (executable.length > S3_AUTO_MAX_BATCH_ITEMS) {
      for (const d of executable.splice(S3_AUTO_MAX_BATCH_ITEMS))
        hold(d.filePath, '超过单批处理上限，将分批同步', 'batch')
    }
    /**
     * 等待「保存后等待」时限的对象本轮不参与执行。
     *
     * 它们仍然留在清单比较里（ancestor 不推进），到期后下一轮照常判定方向；
     * 但本轮不会上传，也不会用远端内容覆盖本地草稿。
     */
    const deferPaths = work.deferPaths
    const shouldDeferPath = work.shouldDeferPath
    const executableNow =
      deferPaths?.size || shouldDeferPath
        ? executable.filter((d) => !deferPaths?.has(d.filePath) && !shouldDeferPath?.(d.filePath))
        : executable
    const scopeKey = JSON.stringify([context.activeVaultName, names.slice().sort()])
    const decisionKey = JSON.stringify(
      decisions
        .map((d) =>
          JSON.stringify([
            d.type,
            d.filePath,
            d.localEntry?.hash,
            d.remoteEntry?.hash,
            d.ancestorEntry?.hash
          ])
        )
        .sort()
    )
    const fingerprint = JSON.stringify([tag, scopeKey, decisionKey])
    return {
      local,
      manifest,
      tag,
      decisions,
      dirty,
      fingerprint,
      scopeKey,
      decisionKey,
      executable: executableNow,
      pending,
      scopedManifest,
      scopedAncestor,
      usableLocal
    }
  }
  const runAttempt = async (): Promise<S3PendingItem[]> => {
    const preview = await prepare()
    if (!preview.executable.length) {
      // 中断恰好发生于远端提交与本地快照之间时，收敛同内容的祖先，避免下次误判冲突。
      if (preview.decisions.some((d) => d.localEntry?.hash !== d.ancestorEntry?.hash)) {
        await check()
        await work.checkpoint(
          {
            ...preview.manifest,
            files: preview.scopedManifest
          },
          await ancestorManifestKeepingConflicts(
            {
              ...preview.manifest,
              files: preview.scopedManifest
            },
            preview.pending,
            preview.scopedAncestor
          )
        )
      }
      return preview.pending
    }
    const fresh = await prepare()
    // 两次快照之间状态变了就不能按旧规划执行（预览后新增的变更不得进入已批准的操作集）。
    // 这属于必须人工处理的保护条件，但要说清是哪一部分变了，否则日志里只剩一句笼统的「状态有变化」。
    const changedParts = [
      preview.tag !== fresh.tag ? '远端清单' : '',
      preview.scopeKey !== fresh.scopeKey ? '同步范围' : '',
      preview.decisionKey !== fresh.decisionKey ? '本地或远端对象' : ''
    ].filter(Boolean)
    requireSafe(
      preview.fingerprint === fresh.fingerprint,
      `规划期间状态发生变化（${changedParts.join('、') || '未知'}）`
    )
    const { assetDecisions, primaryDecisions } = partitionSyncDecisionsByDependencyPhase(
      fresh.executable
    )
    // 自动合并会话也会写远端对象，届时同样需要提交清单。
    let writing = fresh.executable.some((d) => d.type === 'upload')
    if (writing) await remote.verifyConditions()
    const files = { ...fresh.usableLocal } /**
     * 两端各自在同一会话里追加了不同消息时，按哈希覆盖会静默丢掉本端消息。
     * 这类分叉一律挂起：两端各自保留本地版本，清单继续指向远端条目，
     * 避免把本端版本写成远端基线造成「远端对象与清单不一致」。
     */
    const holdFork = (
      key: string,
      decision: MergeDecision,
      fork: SyncForkInfo,
      reason?: string
    ): void => {
      const journal = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(key)
      const entry = decision.localEntry ?? decision.remoteEntry
      fresh.pending.push({
        path: key,
        reason:
          reason ??
          `两端会话分叉（本地独有 ${fork.localOnly.length} 条、远端独有 ${fork.remoteOnly.length} 条），需人工处理`,
        category: 'conflict',
        date: journal
          ? journal[1]
          : entry?.lastModified
            ? new Date(entry.lastModified).toISOString().slice(0, 10)
            : undefined,
        local: decision.localEntry
          ? {
              hash: decision.localEntry.hash,
              size: decision.localEntry.size,
              lastModified: decision.localEntry.lastModified
            }
          : undefined,
        remote: decision.remoteEntry
          ? {
              hash: decision.remoteEntry.hash,
              size: decision.remoteEntry.size,
              lastModified: decision.remoteEntry.lastModified
            }
          : undefined
      })
      const index = fresh.executable.findIndex((item) => item.filePath === decision.filePath)
      if (index >= 0) fresh.executable[index] = { ...decision, type: 'skip' }
    }
    /** 记录共同祖先正文，供日记三方合并使用。 */
    const saveBaseline = async (key: string, bytes: Uint8Array): Promise<void> => {
      if (!work.baseline) return
      try {
        await work.baseline.save(key, bytes)
      } catch {
        // 基线写入失败不影响同步本身
      }
    }
    /**
     * 写入合并结果：先落到本地，再按远端当前版本条件上传，并把清单指向合并后的内容。
     */
    const commitMerged = async (
      key: string,
      bytes: Uint8Array,
      decision: MergeDecision,
      remoteTag?: string
    ): Promise<void> => {
      await check()
      await work.replace(key, bytes, decision.localEntry?.hash)
      await remote.put(key, bytes, remoteTag)
      const base = decision.localEntry ?? decision.remoteEntry
      const entry: ManifestEntry = {
        hash: md5HexCrossPlatform(bytes),
        size: bytes.byteLength,
        lastModified: Date.now(),
        ...(base?.revision !== undefined ? { revision: base.revision } : {})
      }
      files[key] = entry
      const mergedDecision: MergeDecision = {
        ...decision,
        type: 'conflict-resolved',
        localEntry: entry
      }
      const index = fresh.executable.findIndex((item) => item.filePath === key)
      if (index >= 0) fresh.executable[index] = mergedDecision
      merged.push(key)
      writing = true
      await saveBaseline(key, bytes)
      await notifyWritten(key, 'auto-merge')
    }
    /**
     * 会话分叉自动合并。
     *
     * 两端各自在同一会话里追加了不同消息时，整文件覆盖会静默丢掉一端的消息。
     * 这里按消息 id 求并集合并，合并结果与「谁是本地」无关，
     * 两端各自合并会得到逐字节相同的文件，之后不会再次判定成分叉。
     */
    const autoMergeSession = async (
      key: string,
      localBytes: Uint8Array,
      remoteBytes: Uint8Array,
      decision: MergeDecision,
      remoteTag?: string
    ): Promise<boolean> => {
      if (!isSessionJsonSyncPath(key)) return false
      let localJson: unknown
      let remoteJson: unknown
      try {
        localJson = JSON.parse(new TextDecoder().decode(localBytes))
        remoteJson = JSON.parse(new TextDecoder().decode(remoteBytes))
      } catch {
        return false
      }
      const result = mergeSessionJsonPayloads(localJson, remoteJson)
      if (!result) return false
      await commitMerged(
        key,
        new TextEncoder().encode(JSON.stringify(result.merged)),
        decision,
        remoteTag
      )
      return true
    }
    /**
     * 同日日记三方合并。
     *
     * 以「上一次同步后的共同祖先」为基准做段落级合并：
     * 只有一端改动的段落直接采用，两端改动互不重叠时各自保留，
     * 改到同一段时两版都保留并计为冲突，交由界面人工取舍。
     */
    const autoMergeJournal = async (
      key: string,
      localBytes: Uint8Array,
      remoteBytes: Uint8Array,
      decision: MergeDecision,
      remoteTag?: string
    ): Promise<'merged' | 'conflict' | 'divergent'> => {
      if (!isJournalSyncPath(key)) return 'divergent'
      const decoder = new TextDecoder()
      const localText = decoder.decode(localBytes)
      const remoteText = decoder.decode(remoteBytes)
      /**
       * 共同祖先要选「两端都在它之上继续写」的那一份：
       * 祖先候选按时间从新到旧，取同时出现在本地与远端正文里、段落最多的那份。
       */
      const candidates = work.baseline?.readAll
        ? await work.baseline.readAll(key).catch(() => [])
        : []
      let baseText = ''
      if (candidates.length) {
        const picked = selectJournalMergeBase(
          candidates,
          localText,
          remoteText,
          decision.ancestorEntry?.hash
        )
        // 有候选却挑不出真正落在两端正文里的祖先：宁可交给人工，也不要拿猜的基准硬合。
        if (!picked) return 'divergent'
        baseText = picked.text
      } else {
        const baseBytes = work.baseline
          ? await work.baseline.read(key).catch(() => undefined)
          : undefined
        // 有共同祖先却没有基线正文时，无法判断各自改了哪一段，宁可留给人工处理。
        if (!baseBytes && decision.ancestorEntry) return 'divergent'
        baseText = baseBytes ? decoder.decode(baseBytes) : ''
      }
      const result = mergeJournalText(baseText, localText, remoteText)
      if (result.conflicts > 0) {
        // 同一段被两端改写：两版都保留，但取舍与顺序交人工裁决。
        return 'conflict'
      }
      await commitMerged(key, new TextEncoder().encode(result.text), decision, remoteTag)
      return 'merged'
    }
    /**
     * 没有共同祖先时的兜底：内容兼容（一端只是另一端的推进）就采用指定的一端，
     * 否则两端各改各的，无法判断谁对，交人工处理，绝不静默覆盖。
     */
    const resolveJournalWithoutBase = async (
      key: string,
      localBytes: Uint8Array,
      remoteBytes: Uint8Array,
      decision: MergeDecision,
      prefer: 'auto' | 'local' | 'remote',
      remoteTag?: string
    ): Promise<'merged' | 'divergent'> => {
      const decoder = new TextDecoder()
      const localText = decoder.decode(localBytes)
      const remoteText = decoder.decode(remoteBytes)
      if (!isJournalContentCompatible(localText, remoteText)) return 'divergent'
      let bytes = localBytes
      if (prefer === 'remote') bytes = remoteBytes
      else if (prefer === 'auto') {
        // 采用段落更多的一端：段落少的一端只是另一端的旧版本。
        const localCount = splitJournalParagraphs(localText).length
        const remoteCount = splitJournalParagraphs(remoteText).length
        if (remoteCount > localCount) bytes = remoteBytes
      }
      await commitMerged(key, bytes, decision, remoteTag)
      return 'merged'
    }
    for (const decision of [...assetDecisions, ...primaryDecisions]) {
      const key = decision.filePath
      await check()
      // ETag 并不一定是内容 MD5。读取本次要覆盖的版本，校验明文后仅允许替换该 ETag。
      const old = decision.remoteEntry ? await remote.get(key) : undefined
      let d = decision
      if (
        old &&
        decision.remoteEntry &&
        md5HexCrossPlatform(old.bytes) !== decision.remoteEntry.hash
      ) {
        /**
         * 远端对象已更新而清单仍是旧值（对象写入成功、清单提交失败或被对端覆盖）。
         * 此处以对象内容为准重建远端条目并按三方规则重新判定方向，
         * 否则每一轮都会以「远端文件在规划后变化」卡死在人工复核。
         */
        const actualHash = md5HexCrossPlatform(old.bytes)
        const actualEntry: ManifestEntry = {
          ...decision.remoteEntry,
          hash: actualHash,
          size: old.bytes.byteLength
        }
        const localBytes = await work.read(key).catch(() => undefined)
        const localHash = localBytes ? md5HexCrossPlatform(localBytes) : undefined
        const ancestorHash = decision.ancestorEntry?.hash
        // 清单与远端对象不一致，清单必须按实际对象修正，否则两端会一直各持一份内容。
        writing = true
        let next: MergeDecision
        let mergedInHeal = false
        if (!localHash) {
          // 本地没有这份文件：以远端实际内容为准。
          next = { ...decision, type: 'download', remoteEntry: actualEntry }
        } else if (localHash === actualHash) {
          next = { ...decision, type: 'skip', remoteEntry: actualEntry }
        } else if (ancestorHash === actualHash) {
          next = { ...decision, type: 'upload', remoteEntry: actualEntry }
        } else if (ancestorHash === localHash) {
          next = { ...decision, type: 'download', remoteEntry: actualEntry }
        } else {
          const mergedSession = localBytes
            ? await autoMergeSession(
                key,
                localBytes,
                old.bytes,
                { ...decision, remoteEntry: actualEntry },
                old?.tag
              )
            : false
          const journalOutcome = mergedSession
            ? 'merged'
            : localBytes
              ? await autoMergeJournal(
                  key,
                  localBytes,
                  old.bytes,
                  { ...decision, remoteEntry: actualEntry },
                  old?.tag
                )
              : 'divergent'
          const mergedOk = journalOutcome === 'merged'
          if (mergedOk) {
            mergedInHeal = true
            next = {
              ...decision,
              type: 'conflict-resolved',
              remoteEntry: actualEntry,
              localEntry: files[key] ?? null
            }
          } else {
            const journal = /(?:^|\/)(\d{4}-\d{2}-\d{2})\.md$/i.exec(key)
            const entry = decision.localEntry ?? actualEntry
            fresh.pending.push({
              path: key,
              reason: '远端对象与清单不一致且两端均有改动，需人工处理',
              category: 'conflict',
              date: journal
                ? journal[1]
                : entry?.lastModified
                  ? new Date(entry.lastModified).toISOString().slice(0, 10)
                  : undefined,
              local: decision.localEntry
                ? {
                    hash: decision.localEntry.hash,
                    size: decision.localEntry.size,
                    lastModified: decision.localEntry.lastModified
                  }
                : undefined,
              remote: {
                hash: actualEntry.hash,
                size: actualEntry.size,
                lastModified: actualEntry.lastModified
              }
            })
            next = { ...decision, type: 'skip', remoteEntry: actualEntry }
          }
        }
        d = next
        const index = fresh.executable.findIndex((item) => item.filePath === key)
        if (index >= 0) fresh.executable[index] = next
        // 复核阶段已经完成合并并写回，不再重复合并一次。
        if (mergedInHeal) continue
      }
      if (d.type === 'conflict-resolved') {
        // 两端各自改动了同一个会话或日记：先尝试自动合并，失败才交人工处理。
        const localBytes = await work.read(key).catch(() => undefined)
        if (old && localBytes) {
          if (await autoMergeSession(key, localBytes, old.bytes, d, old.tag)) continue
          const outcome = await autoMergeJournal(key, localBytes, old.bytes, d, old.tag)
          if (outcome === 'merged') continue
          if (outcome === 'conflict') {
            holdFork(
              key,
              d,
              { localOnly: [], remoteOnly: [] },
              '两端改写了同一段内容，需人工裁决保留哪一版'
            )
            continue
          }
          // 没有共同祖先时，内容兼容就采用更完整的一端，否则交人工处理。
          const fallback = await resolveJournalWithoutBase(
            key,
            localBytes,
            old.bytes,
            d,
            'auto',
            old.tag
          )
          if (fallback === 'merged') continue
        }
        holdFork(
          key,
          d,
          { localOnly: [], remoteOnly: [] },
          '两端内容冲突且无法自动合并，需人工处理'
        )
        continue
      }
      if (d.type === 'upload') {
        const bytes = await work.read(key)
        // 规划后本机又保存了一次：按规划时的哈希上传会漏掉这次改动，停下等下一轮重新规划。
        requireSafe(md5HexCrossPlatform(bytes) === d.localEntry?.hash, '本地文件在上传前已变化')
        if (old) {
          const fork = detectSyncContentFork(bytes, old.bytes)
          if (fork) {
            if (await autoMergeSession(key, bytes, old.bytes, d, old.tag)) continue
            holdFork(key, d, fork)
            continue
          }
          /**
           * 日记上传前先确认远端不是另一端改过的版本：
           * 远端自上次同步后也变过时直接覆盖会静默丢掉对端内容。
           */
          if (
            isJournalSyncPath(key) &&
            md5HexCrossPlatform(bytes) !== md5HexCrossPlatform(old.bytes)
          ) {
            const outcome = await autoMergeJournal(key, bytes, old.bytes, d, old.tag)
            if (outcome === 'merged') continue
            const fallback = await resolveJournalWithoutBase(
              key,
              bytes,
              old.bytes,
              d,
              'local',
              old.tag
            )
            if (fallback === 'merged') continue
            holdFork(
              key,
              d,
              { localOnly: [], remoteOnly: [] },
              outcome === 'conflict'
                ? '两端改写了同一段内容，需人工裁决保留哪一版'
                : '两端日记内容分叉，需人工处理'
            )
            continue
          }
        }
        await remote.put(key, bytes, old?.tag)
        uploaded.push(key)
        if (isDiaryContentSyncPath(key)) await saveBaseline(key, bytes)
      } else if (d.type === 'download') {
        // 下载方向拿不到可靠的远端版本就不动手：这是规划内部不一致，必须人工复核。
        requireSafe(old && d.remoteEntry, '下载缺少可靠的远端版本')
        const localBytes = await work.read(key).catch(() => undefined)
        const fork = localBytes ? detectSyncContentFork(localBytes, old.bytes) : null
        if (fork) {
          if (localBytes && (await autoMergeSession(key, localBytes, old.bytes, d, old?.tag)))
            continue
          holdFork(key, d, fork)
          continue
        }
        /**
         * 日记内容不同就先用共同祖先合并，避免远端版本缺了本端刚写的内容时直接覆盖。
         * 合并不了（没有可用祖先）时仍按常规下载处理：此时本地与祖先一致，下载不会丢内容。
         */
        if (
          localBytes &&
          isJournalSyncPath(key) &&
          md5HexCrossPlatform(localBytes) !== md5HexCrossPlatform(old.bytes)
        ) {
          const outcome = await autoMergeJournal(key, localBytes, old.bytes, d, old?.tag)
          if (outcome === 'merged') continue
          if (outcome === 'conflict') {
            holdFork(
              key,
              d,
              { localOnly: [], remoteOnly: [] },
              '两端改写了同一段内容，需人工裁决保留哪一版'
            )
            continue
          }
          const fallback = await resolveJournalWithoutBase(
            key,
            localBytes,
            old.bytes,
            d,
            'remote',
            old?.tag
          )
          if (fallback === 'merged') continue
        }
        await check()
        await work.replace(key, old.bytes, d.localEntry?.hash)
        downloaded.push(key)
        files[key] = d.remoteEntry
        if (isDiaryContentSyncPath(key)) await saveBaseline(key, old.bytes)
        await notifyWritten(key, 's3-sync')
      }
    }
    /**
     * 为两端已经一致的日记补齐共同祖先正文。
     *
     * 没有共同祖先就无法判断两端各自改了哪一段，下次同时改同一篇日记只能挂起人工处理。
     * 这里把「本地内容与清单一致」的正文记进祖先库：两端此时持有同一份内容，它就是新的共同祖先。
     */
    if (work.baseline) {
      for (const [key, entry] of Object.entries(files)) {
        if (!isDiaryContentSyncPath(key)) continue
        const bytes = await work.read(key).catch(() => undefined)
        if (!bytes || md5HexCrossPlatform(bytes) !== entry.hash) continue
        const current = await work.baseline.read(key).catch(() => undefined)
        if (current && md5HexCrossPlatform(current) === entry.hash) continue
        await saveBaseline(key, bytes)
      }
    }
    await check()
    const baselineRemote = { ...fresh.manifest, files: fresh.scopedManifest }
    const final = writing
      ? finalizeIncrementalSyncManifest({
          scanned: { ...fresh.local, files },
          baselineRemote,
          deviceId: fresh.local.deviceId,
          decisions: fresh.executable
        })
      : baselineRemote
    if (writing) await remote.commit(final, fresh.tag)
    await check()
    await work.checkpoint(
      final,
      ancestorManifestKeepingConflicts(final, fresh.pending, fresh.scopedAncestor)
    )
    return fresh.pending
  }

  for (let round = 0; round < 3; round += 1) {
    uploaded.length = 0
    downloaded.length = 0
    merged.length = 0
    try {
      const pending = await runAttempt()
      return finish({ outcome: 'ok', pending })
    } catch (e) {
      const report =
        e instanceof S3AutoStop
          ? e.report
          : { outcome: 'review' as const, detail: '无法安全完成检查，请核对工作区及存储配置' }
      // 只有显式标了「可重试」的并发变化（条件写冲突）才重读远端后重跑；
      // 范围改变、规划期间状态变化、存储端不支持条件写、清单异常等保护条件一律停下等人工处理。
      // 若不重试，远端对象已写而清单未提交的不一致会让每轮都卡在人工复核。
      const transient = report.outcome === 'review' && report.retryable === true
      if (transient && round < 2) {
        await new Promise((resolve) => setTimeout(resolve, 800))
        continue
      }
      return finish(report)
    }
  }
  return finish({ outcome: 'review', detail: '无法安全完成检查，请核对工作区及存储配置' })
}
