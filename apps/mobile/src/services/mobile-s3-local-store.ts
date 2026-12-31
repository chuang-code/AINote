/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 报错与保留原因直接作为 Error 抛出、由界面原样展示 */
import type { IFileSystem } from '@baishou/core-mobile'
import {
  buildSyncConflictEventId,
  md5HexCrossPlatform,
  mergePendingConflictItems,
  normalizeSyncObjectPath,
  type S3PendingItem,
  type SyncConflictResolvedEvent
} from '@baishou/shared'

import {
  clearMobileS3WriteFailure,
  desensitizedErrorCode,
  notifyMobileS3StoreChanged,
  recordMobileS3WriteFailure,
  type MobileS3StoreName,
  type MobileS3WriteStage
} from './mobile-s3-store-diagnostics'

/**
 * 设备本地存储：共同祖先正文、待处理冲突清单与已解决留痕。
 *
 * 全部落在 `<同步根>/.baishou/` 下，这棵子树（除 `.baishou/settings/`）不参与同步，
 * 因此不会把本机绝对路径或派生索引带到对端。
 *
 * 读写约定：
 * - 缺失、损坏、读取失败是三种不同状态，损坏或读取失败绝不能当成空清单。
 * - 写入不吞异常：调用方要么看到明确失败并保留可恢复记录，要么拿到已回读核实的成功。
 * - 同一文件的写入在进程内串行，写完回读核对。
 * - 替换正式文件不依赖「rename 覆盖已有目标」：Android 沙盒的 Expo File.move 走 Kotlin moveTo，
 *   目标已存在会抛 FileAlreadyExistsException，因此先移走旧文件再放入新文件，失败回滚。
 */
const MAX_BASELINE_CANDIDATES = 5
const MAX_RESOLVED_EVENTS = 200

const localDir = (root: string): string => `${root.replace(/\/+$/, '')}/.baishou`
const pendingFile = (root: string): string => `${localDir(root)}/sync-pending.json`
const resolvedFile = (root: string): string => `${localDir(root)}/sync-conflict-resolved.json`
export const historyFile = (root: string): string => `${localDir(root)}/sync-history.json`
const baselineDir = (root: string): string => `${localDir(root)}/baseline`
const baselineFile = (root: string, key: string): string =>
  `${baselineDir(root)}/${encodeURIComponent(key)}.hist.json`

export type MobileS3StoreState = 'missing' | 'ok' | 'corrupt' | 'unreadable'

/** 本地清单损坏或读不出来：调用方必须提示并暂停，不能当作「没有待处理」。 */
export class MobileS3LocalStoreError extends Error {
  constructor(
    readonly state: Exclude<MobileS3StoreState, 'missing' | 'ok'>,
    readonly file: string,
    message: string
  ) {
    super(message)
    this.name = 'MobileS3LocalStoreError'
  }
}

export interface MobileS3PendingIdentity {
  target: string
  scope: string
}

interface PendingBucket extends MobileS3PendingIdentity {
  updatedAt: number
  pending: S3PendingItem[]
}

interface PendingFile {
  version: 2
  stores: PendingBucket[]
}

/** 进程内串行：同一文件的读写不交叉，避免裁决与新一轮检查互相覆盖。 */
const fileLocks = new Map<string, Promise<unknown>>()
function withFileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
  const previous = fileLocks.get(file) ?? Promise.resolve()
  const next = previous.then(run, run)
  fileLocks.set(
    file,
    next.then(
      () => undefined,
      () => undefined
    )
  )
  return next
}

/** 供历史等同样需要「读—改—写」串行的调用方复用同一把锁。 */
export function withMobileS3FileLock<T>(file: string, run: () => Promise<T>): Promise<T> {
  return withFileLock(file, run)
}

function storeOf(file: string): MobileS3StoreName {
  const base = file.slice(file.lastIndexOf('/') + 1)
  if (base.startsWith('sync-pending.json')) return 'pending'
  if (base.startsWith('sync-conflict-resolved.json')) return 'resolved'
  if (base.startsWith('sync-history.json')) return 'history'
  if (base.startsWith('probe.json')) return 'selfcheck'
  return 'baseline'
}

/**
 * 替换中途进程被杀时，正式文件已移走、只剩同目录 `<文件>.<唯一串>.tmp.previous`：
 * 读之前先把最新一份备份放回原位，绝不把「缺失」当成空清单。
 */
async function restoreInterruptedReplace(fs: IFileSystem, file: string): Promise<void> {
  const dir = file.slice(0, file.lastIndexOf('/'))
  const base = file.slice(file.lastIndexOf('/') + 1)
  let entries: string[]
  try {
    entries = await fs.readdir(dir)
  } catch {
    return
  }
  const backups = entries
    .filter((entry) => entry.startsWith(`${base}.`) && entry.endsWith('.tmp.previous'))
    .sort()
  if (!backups.length) return
  await fs.rename(`${dir}/${backups[backups.length - 1]}`, file).catch(() => {})
}

export async function readJsonState<T>(
  fs: IFileSystem,
  file: string
): Promise<{ state: MobileS3StoreState; value?: T }> {
  let raw: string
  try {
    if (!(await fs.exists(file))) {
      await restoreInterruptedReplace(fs, file)
      if (!(await fs.exists(file))) return { state: 'missing' }
    }
    raw = await fs.readFile(file)
  } catch {
    return { state: 'unreadable' }
  }
  try {
    return { state: 'ok', value: JSON.parse(raw) as T }
  } catch {
    return { state: 'corrupt' }
  }
}

function assertUsable<T>(
  result: { state: MobileS3StoreState; value?: T },
  file: string,
  label: string
): T | undefined {
  if (result.state === 'missing') return undefined
  if (result.state === 'ok') return result.value
  throw new MobileS3LocalStoreError(
    result.state,
    file,
    result.state === 'corrupt'
      ? `${label}已损坏，无法确认内容；请在同步概况里另存损坏清单后人工核对`
      : `${label}读取失败，无法确认内容；请稍后重试`
  )
}

/**
 * 原子替换一份 JSON 元数据。
 *
 * 目标已存在时不能直接 `rename(tmp, file)`：Android 沙盒的 Expo File.move 走 Kotlin `moveTo`，
 * 目标存在会抛 FileAlreadyExistsException（本轮真机第二次写入全部失败就是这个原因）。
 * 这里先把旧文件移到同目录唯一备份（目标必然不存在），再把新文件移到位，
 * 失败或回读不一致一律回滚旧副本，成功后才删备份。
 */
export async function writeJsonAtomic(
  fs: IFileSystem,
  file: string,
  value: unknown,
  store: MobileS3StoreName = storeOf(file)
): Promise<void> {
  const dir = file.slice(0, file.lastIndexOf('/'))
  await fs.mkdir(dir, { recursive: true })
  const tmp = `${file}.${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`
  const backup = `${tmp}.previous`
  const serialized = JSON.stringify(value, null, 2)
  let stage: MobileS3WriteStage = 'stage'
  let hasBackup = false
  let replaced = false
  try {
    await fs.writeFile(tmp, serialized)
    if (await fs.exists(file)) {
      stage = 'backup'
      await fs.rename(file, backup)
      hasBackup = true
    }
    stage = 'replace'
    await fs.rename(tmp, file)
    replaced = true
    stage = 'verify'
    const readBack = await readJsonState<unknown>(fs, file)
    if (readBack.state !== 'ok' || JSON.stringify(readBack.value) !== JSON.stringify(value)) {
      throw new Error('写入后回读不一致')
    }
    if (hasBackup) await fs.unlink(backup).catch(() => {})
    clearMobileS3WriteFailure(store)
    notifyMobileS3StoreChanged()
  } catch (error) {
    // 旧副本必须回到原位：正式文件缺失会被读成「空清单」，等于悄悄解除保护。
    if (hasBackup) {
      if (replaced) await fs.unlink(file).catch(() => {})
      await fs.rename(backup, file).catch(() => {})
    } else if (replaced) {
      await fs.unlink(file).catch(() => {})
    }
    await fs.unlink(tmp).catch(() => {})
    recordMobileS3WriteFailure({ store, stage, code: desensitizedErrorCode(error) })
    notifyMobileS3StoreChanged()
    throw error
  }
}

function normalizeBuckets(parsed: unknown): PendingBucket[] {
  if (!parsed || typeof parsed !== 'object') return []
  const stores = (parsed as PendingFile).stores
  if (Array.isArray(stores)) {
    return stores
      .filter((bucket) => bucket && typeof bucket === 'object')
      .map((bucket) => ({
        target: String(bucket.target ?? ''),
        scope: String(bucket.scope ?? ''),
        updatedAt: Number(bucket.updatedAt ?? 0),
        pending: Array.isArray(bucket.pending) ? bucket.pending.filter((item) => !!item?.path) : []
      }))
  }
  // 首包遗留：整份清单只有「目标」，没有桶 / 前缀 / 工作区标识，归属不明。
  const legacy = parsed as { target?: string; pending?: S3PendingItem[] }
  const pending = Array.isArray(legacy.pending) ? legacy.pending.filter((item) => !!item?.path) : []
  if (!pending.length) return []
  return [
    {
      target: String(legacy.target ?? ''),
      scope: '',
      updatedAt: 0,
      pending: pending.map((item) => ({ ...item, identityUnknown: true }))
    }
  ]
}

async function readBuckets(fs: IFileSystem, root: string): Promise<PendingBucket[]> {
  const file = pendingFile(root)
  const parsed = assertUsable(await readJsonState<unknown>(fs, file), file, '待处理清单')
  return normalizeBuckets(parsed)
}

async function writeBuckets(
  fs: IFileSystem,
  root: string,
  buckets: readonly PendingBucket[]
): Promise<void> {
  const payload: PendingFile = { version: 2, stores: [...buckets] }
  await writeJsonAtomic(fs, pendingFile(root), payload)
}

function bucketOf(
  buckets: readonly PendingBucket[],
  identity: MobileS3PendingIdentity
): PendingBucket | undefined {
  return buckets.find(
    (bucket) => bucket.target === identity.target && bucket.scope === identity.scope
  )
}

/**
 * 读取当前「目标 + 桶/前缀 + 工作区」下的待处理条目。
 *
 * 归属不明的首包遗留条目（scope 为空）一并返回并标 identityUnknown：
 * 它们继续受保护，但只能靠重新核对或人工裁决解除。
 */
export async function readMobileS3PendingConflicts(
  fs: IFileSystem,
  root: string,
  identity: MobileS3PendingIdentity
): Promise<S3PendingItem[]> {
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    const own = bucketOf(buckets, identity)?.pending ?? []
    const legacy = buckets
      .filter(
        (bucket) =>
          bucket.scope === '' &&
          (bucket.target === '' || identity.target === '' || bucket.target === identity.target)
      )
      .flatMap((bucket) => bucket.pending.map((item) => ({ ...item, identityUnknown: true })))
    return [...own, ...legacy]
  })
}

/** 覆盖写入某一「目标 + 工作区」的待处理条目；写入失败必须抛出。 */
export async function writeMobileS3PendingConflicts(
  fs: IFileSystem,
  root: string,
  identity: MobileS3PendingIdentity,
  items: readonly S3PendingItem[]
): Promise<void> {
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    const next = buckets.filter(
      (bucket) => !(bucket.target === identity.target && bucket.scope === identity.scope)
    )
    next.push({
      target: identity.target,
      scope: identity.scope,
      updatedAt: Date.now(),
      pending: [...items]
    })
    await writeBuckets(fs, root, next)
  })
}

/**
 * 移除某一条目（只解除这一次处理的那一项，其余原样保留）。
 *
 * 默认只动「目标 + 桶/前缀 + 工作区」完全一致的那一桶。首包遗留的归属不明条目（scope 为空）
 * 必须由调用方证明归属或由用户明确关联后才允许一并移除：相同路径与相同内容都不能证明属于同一个桶。
 */
export async function removeMobileS3PendingConflict(
  fs: IFileSystem,
  root: string,
  identity: MobileS3PendingIdentity,
  filePath: string,
  options?: { includeUnknownIdentity?: boolean }
): Promise<{ removed: S3PendingItem[] }> {
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    const key = normalizeSyncObjectPath(filePath)
    const removed: S3PendingItem[] = []
    const next = buckets.map((bucket) => {
      const exact = bucket.target === identity.target && bucket.scope === identity.scope
      const unknown =
        options?.includeUnknownIdentity === true &&
        bucket.scope === '' &&
        (bucket.target === '' || identity.target === '' || bucket.target === identity.target)
      if (!exact && !unknown) return bucket
      const kept = bucket.pending.filter((item) => {
        if (normalizeSyncObjectPath(item.path) !== key) return true
        removed.push(item)
        return false
      })
      return { ...bucket, updatedAt: Date.now(), pending: kept }
    })
    if (removed.length > 0) await writeBuckets(fs, root, next)
    return { removed }
  })
}

/**
 * 用户明确确认后，把归属不明的首包遗留条目并入当前「目标 + 桶/前缀 + 工作区」。
 *
 * 只改归属标记与所在桶，不删除任何条目；同路径已存在于当前桶时保留当前桶那一份。
 */
export async function adoptMobileS3UnknownIdentityPending(
  fs: IFileSystem,
  root: string,
  identity: MobileS3PendingIdentity
): Promise<number> {
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    const isLegacy = (bucket: PendingBucket): boolean =>
      bucket.scope === '' &&
      (bucket.target === '' || identity.target === '' || bucket.target === identity.target)
    const legacy = buckets.filter(isLegacy)
    if (!legacy.length) return 0

    const byPath = new Map<string, S3PendingItem>()
    for (const item of bucketOf(buckets, identity)?.pending ?? []) {
      byPath.set(normalizeSyncObjectPath(item.path), item)
    }
    let adopted = 0
    for (const bucket of legacy) {
      for (const item of bucket.pending) {
        const key = normalizeSyncObjectPath(item.path)
        if (byPath.has(key)) continue
        byPath.set(key, {
          ...item,
          scope: identity.scope,
          identityUnknown: false,
          needsReview: false,
          reviewReason: undefined
        })
        adopted += 1
      }
    }
    if (adopted === 0) return 0

    const next = buckets.filter(
      (bucket) =>
        !isLegacy(bucket) && !(bucket.target === identity.target && bucket.scope === identity.scope)
    )
    next.push({
      target: identity.target,
      scope: identity.scope,
      updatedAt: Date.now(),
      pending: [...byPath.values()]
    })
    await writeBuckets(fs, root, next)
    return adopted
  })
}

/**
 * 合并写入本轮发现的待处理对象。
 *
 * - 上一轮有、本轮没提到的条目原样保留：冲突只能由用户裁决后消失。
 * - `roundStartedAt` 之前就已开始的旧检查，其结果若与本轮之后的裁决重叠，一律丢弃，
 *   避免「裁决完成 → 旧检查晚返回 → 条目复活」。
 */
export async function saveMobileS3PendingConflicts(
  fs: IFileSystem,
  root: string,
  params: {
    target: string
    scope: string
    incoming: readonly S3PendingItem[]
    completedPaths?: readonly string[]
    roundStartedAt?: number
  }
): Promise<S3PendingItem[]> {
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    const identity = { target: params.target, scope: params.scope }
    const previous = bucketOf(buckets, identity)?.pending ?? []
    const resolved = await readMobileS3ResolvedConflictEvents(fs, root)
    const fenced = fenceStaleIncoming({
      incoming: params.incoming,
      resolved,
      identity,
      roundStartedAt: params.roundStartedAt
    })
    const completed = new Set(params.completedPaths)
    const remaining = previous.filter(
      (item) =>
        !completed.has(item.path) ||
        (item.category !== 'batch' && item.category !== 'divergence') ||
        (item.lastVersionChangeAt ?? 0) > (params.roundStartedAt ?? Infinity)
    )
    const merged = mergePendingConflictItems({
      previous: remaining,
      incoming: fenced,
      now: Date.now(),
      target: params.target,
      scope: params.scope,
      avoidEventIds: resolved.map((event) => event.eventId)
    })
    const items = merged.items.map((item) => ({ ...item, scope: params.scope }))
    if (merged.changed || remaining.length !== previous.length) {
      const next = buckets.filter(
        (bucket) => !(bucket.target === identity.target && bucket.scope === identity.scope)
      )
      next.push({ ...identity, updatedAt: Date.now(), pending: items })
      await writeBuckets(fs, root, next)
    }
    return items
  })
}

function fenceStaleIncoming(params: {
  incoming: readonly S3PendingItem[]
  resolved: readonly SyncConflictResolvedEvent[]
  identity: MobileS3PendingIdentity
  roundStartedAt?: number
}): S3PendingItem[] {
  const { incoming, resolved, identity, roundStartedAt } = params
  if (!roundStartedAt) return [...incoming]
  const stalePaths = new Set<string>()
  for (const event of resolved) {
    if (event.resolvedAt < roundStartedAt) continue
    const base = buildSyncConflictEventId({
      target: identity.target,
      scope: identity.scope,
      path: event.path
    })
    if (event.eventId === base || event.eventId.startsWith(`${base}#`)) {
      stalePaths.add(normalizeSyncObjectPath(event.path))
    }
  }
  if (!stalePaths.size) return [...incoming]
  return incoming.filter((item) => !stalePaths.has(normalizeSyncObjectPath(item.path)))
}

/** 给仍需人工处理的条目补上原因，供界面展示「重新核对 / 人工处理」入口。 */
export async function annotateMobileS3PendingConflicts(
  fs: IFileSystem,
  root: string,
  identity: MobileS3PendingIdentity,
  notes: ReadonlyMap<string, string>
): Promise<void> {
  if (!notes.size) return
  return withFileLock(pendingFile(root), async () => {
    const buckets = await readBuckets(fs, root)
    let changed = false
    const next = buckets.map((bucket) => {
      const matches =
        (bucket.target === identity.target && bucket.scope === identity.scope) ||
        (bucket.scope === '' && (bucket.target === '' || bucket.target === identity.target))
      if (!matches) return bucket
      const pending = bucket.pending.map((item) => {
        const reason = notes.get(normalizeSyncObjectPath(item.path))
        if (!reason || item.reviewReason === reason) return item
        changed = true
        return { ...item, needsReview: true, reviewReason: reason }
      })
      return { ...bucket, pending }
    })
    if (changed) await writeBuckets(fs, root, next)
  })
}

export async function readMobileS3ResolvedConflictEvents(
  fs: IFileSystem,
  root: string
): Promise<SyncConflictResolvedEvent[]> {
  const file = resolvedFile(root)
  const parsed = assertUsable(
    await readJsonState<{ events?: SyncConflictResolvedEvent[] }>(fs, file),
    file,
    '冲突留痕'
  )
  return Array.isArray(parsed?.events) ? parsed.events : []
}

/** 追加已解决留痕；写不进去必须抛出，裁决不能在没有留痕的情况下宣告成功。 */
export async function appendMobileS3ResolvedConflictEvent(
  fs: IFileSystem,
  root: string,
  event: SyncConflictResolvedEvent
): Promise<void> {
  return withFileLock(resolvedFile(root), async () => {
    const events = await readMobileS3ResolvedConflictEvents(fs, root)
    const next = [event, ...events.filter((item) => item.eventId !== event.eventId)].slice(
      0,
      MAX_RESOLVED_EVENTS
    )
    await writeJsonAtomic(fs, resolvedFile(root), { events: next })
  })
}

export type MobileS3QuarantineTarget = 'pending' | 'resolved' | 'history'

/**
 * 人工确认后把**已确认损坏**的本机清单另存，保留现场并让后续读写恢复正常。
 *
 * 只移动调用方点名的那几份：待处理、已处理留痕与历史互不牵连，
 * 绝不能因为历史损坏就把仍然有效的冲突保护一起挪走。
 */
export async function quarantineMobileS3LocalStore(
  fs: IFileSystem,
  root: string,
  targets: readonly MobileS3QuarantineTarget[] = ['pending', 'resolved']
): Promise<string[]> {
  const fileOf: Record<MobileS3QuarantineTarget, string> = {
    pending: pendingFile(root),
    resolved: resolvedFile(root),
    history: historyFile(root)
  }
  const moved: string[] = []
  for (const name of targets) {
    const file = fileOf[name]
    if (!(await fs.exists(file).catch(() => false))) continue
    // 目标名唯一：Android 沙盒 rename 不覆盖已有目标，重名会直接抛错。
    const target = `${file}.corrupt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    await fs.rename(file, target)
    moved.push(target)
  }
  if (moved.length) notifyMobileS3StoreChanged()
  return moved
}

export interface MobileS3BaselineCandidate {
  hash: string
  text: string
}

/**
 * 共同祖先正文存储。
 *
 * 日记三方合并需要「上一次同步后的内容」才能判断两端各自改了哪一段；
 * 保留最近若干份候选，两端并发写入把祖先冲掉时仍能挑出真正落在两端正文里的那一份。
 */
export function createMobileS3Baseline(fs: IFileSystem, root: string) {
  const readAll = async (key: string): Promise<MobileS3BaselineCandidate[]> => {
    const file = baselineFile(root, key)
    // 祖先正文只是合并提示：读不出来时按「没有候选」处理，合并会退化为挂起而不是错判。
    const parsed = await readJsonState<{ entries?: { hash?: string; text?: string }[] }>(fs, file)
    const entries =
      parsed.state === 'ok' && Array.isArray(parsed.value?.entries) ? parsed.value!.entries : []
    return entries
      .filter((item) => typeof item.hash === 'string' && typeof item.text === 'string')
      .map((item) => ({ hash: item.hash as string, text: item.text as string }))
  }
  return {
    readAll,
    read: async (key: string): Promise<Uint8Array | undefined> => {
      const latest = (await readAll(key))[0]
      return latest ? new TextEncoder().encode(latest.text) : undefined
    },
    save: async (key: string, bytes: Uint8Array): Promise<void> => {
      const text = new TextDecoder().decode(bytes)
      const hash = md5HexCrossPlatform(bytes)
      const entries = await readAll(key)
      const next = [{ hash, text }, ...entries.filter((item) => item.hash !== hash)].slice(
        0,
        MAX_BASELINE_CANDIDATES
      )
      await writeJsonAtomic(fs, baselineFile(root, key), { entries: next })
    }
  }
}
