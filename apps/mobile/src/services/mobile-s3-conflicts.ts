/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 报错与保留原因直接作为 Error 抛出、由界面原样展示 */
import type { IFileSystem } from '@baishou/core-mobile'
import {
  buildSyncConflictEventId,
  md5HexCrossPlatform,
  normalizeSyncObjectPath,
  type ManifestEntry,
  type SyncManifest
} from '@baishou/shared'
import {
  appendMobileS3ResolvedConflictEvent,
  createMobileS3Baseline,
  readMobileS3PendingConflicts,
  removeMobileS3PendingConflict
} from './mobile-s3-local-store'
import {
  assertConflictResolutionFresh,
  type ConflictResolutionExpectation
} from './mobile-s3-sync.util'

/** 冲突裁决用到的最小远端能力（生产环境由 guardedS3Transport 提供）。 */
export interface MobileS3ConflictTransport {
  get(path: string): Promise<{ tag?: string; bytes: Uint8Array }>
  put(path: string, bytes: Uint8Array, tag?: string): Promise<void>
  view(): Promise<{ manifest: SyncManifest; tag: string }>
  commit(manifest: SyncManifest, tag: string): Promise<void>
}

export interface MobileS3ConflictDeps {
  fs: IFileSystem
  root: string
  /** 同步目标与作用域：冲突事件标识按「目标 + 桶/前缀 + 工作区」隔离 */
  target: string
  scope: string
  resolveFullPath: (relPath: string) => Promise<string>
  readLocalManifest: () => Promise<SyncManifest>
  saveLocalManifest: (manifest: SyncManifest) => Promise<void>
  readAncestor: () => Promise<SyncManifest>
  saveAncestor: (manifest: SyncManifest) => Promise<void>
  backupLocal?: (relPath: string) => Promise<void>
  transport: MobileS3ConflictTransport
}

export interface MobileS3ConflictContents {
  local: string
  remote: string
  localHash: string
  remoteHash: string
  remoteTag?: string
}

export type MobileS3ConflictStep =
  | 'read-local'
  | 'read-remote'
  | 'freshness'
  | 'upload'
  | 'verify-upload'
  | 'local-guard'
  | 'local-write'
  | 'verify-local'
  | 'remote-manifest'
  | 'read-manifest'
  | 'verify-manifest'
  | 'local-manifest'
  | 'ancestor'
  | 'baseline'
  | 'resolved-event'
  | 'pending'

const STEP_LABEL: Record<MobileS3ConflictStep, string> = {
  'read-local': '读取本机文件',
  'read-remote': '读取云端对象',
  freshness: '复核版本',
  upload: '上传裁决结果',
  'verify-upload': '核实云端对象',
  'local-guard': '检查本机是否有新编辑',
  'local-write': '写回本机文件',
  'verify-local': '核实本机文件',
  'remote-manifest': '提交云端清单',
  'read-manifest': '读取云端清单',
  'verify-manifest': '复核云端清单',
  'local-manifest': '更新本机清单',
  ancestor: '更新共同祖先',
  baseline: '保存共同祖先正文',
  'resolved-event': '记录已处理留痕',
  pending: '清除待处理条目'
}

/** 明确指出哪一步没完成：条目继续保留，用户可以原样重试。 */
export class MobileS3ConflictStepError extends Error {
  constructor(
    readonly step: MobileS3ConflictStep,
    detail: string
  ) {
    super(`${STEP_LABEL[step]}未完成：${detail}`)
    this.name = 'MobileS3ConflictStepError'
  }
}

async function step<T>(name: MobileS3ConflictStep, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof MobileS3ConflictStepError) throw error
    const report = (error as { report?: { detail?: string } } | null)?.report
    throw new MobileS3ConflictStepError(
      name,
      report?.detail || (error instanceof Error ? error.message : String(error))
    )
  }
}

function hashOf(bytes: Uint8Array): string {
  return md5HexCrossPlatform(bytes)
}

async function readLocalBytes(
  deps: MobileS3ConflictDeps,
  filePath: string,
  stepName: MobileS3ConflictStep = 'read-local'
): Promise<Uint8Array> {
  const fullPath = await deps.resolveFullPath(filePath)
  return step(stepName, () =>
    deps.fs.readFile(fullPath).then((text) => new TextEncoder().encode(text))
  )
}

/** 读取同一对象在手机与云端的两版内容，供界面并排查看。 */
export async function getMobileS3ConflictContents(
  deps: MobileS3ConflictDeps,
  filePath: string
): Promise<MobileS3ConflictContents> {
  const local = await readLocalBytes(deps, filePath)
  const object = await step('read-remote', () => deps.transport.get(filePath))
  return {
    local: new TextDecoder().decode(local),
    remote: new TextDecoder().decode(object.bytes),
    localHash: hashOf(local),
    remoteHash: hashOf(object.bytes),
    remoteTag: object.tag
  }
}

/**
 * 采用人工裁决结果：按云端当前版本条件上传，写回本地文件，并让两端清单指向裁决后的版本。
 *
 * 每一步都失败即报错并保留待处理条目；已完成的步骤在重试时会被核实并跳过，
 * 因此重试不会二次覆盖云端，也不会把裁决期间的新编辑冲掉。
 */
export async function resolveMobileS3Conflict(
  deps: MobileS3ConflictDeps,
  filePath: string,
  content: string,
  expected?: ConflictResolutionExpectation
): Promise<void> {
  const fullPath = await deps.resolveFullPath(filePath)
  const bytes = new TextEncoder().encode(content)
  const contentHash = hashOf(bytes)

  const allPending = await readMobileS3PendingConflicts(deps.fs, deps.root, {
    target: deps.target,
    scope: deps.scope
  })
  const resolvedItem = allPending.find(
    (item) => normalizeSyncObjectPath(item.path) === normalizeSyncObjectPath(filePath)
  )
  // 归属不明的首包遗留条目不能直接裁决：相同路径与内容不能证明它属于当前桶/前缀/工作区。
  if (resolvedItem?.identityUnknown) {
    throw new MobileS3ConflictStepError(
      'pending',
      '该条目归属尚未确认（首包遗留），请先在同步概况里确认它属于当前同步目标'
    )
  }

  const existing = await readLocalBytes(deps, filePath)
  const existingHash = hashOf(existing)
  const object = await step('read-remote', () => deps.transport.get(filePath))
  const remoteHash = hashOf(object.bytes)

  // 云端已经是这份内容时说明上一次尝试已上传成功；本机也已是这份内容时才是纯粹的收尾重试。
  const alreadyUploaded = remoteHash === contentHash
  const alreadyLocal = existingHash === contentHash
  // 界面展示的那一版必须仍与当前一致：弹窗打开后本机被改过，就不能用旧结果覆盖新编辑。
  // 只有「云端与本机都已是裁决内容」的安全重试才跳过复核。
  if (!(alreadyUploaded && alreadyLocal)) {
    await step('freshness', async () =>
      assertConflictResolutionFresh(expected, {
        remoteTag: object.tag,
        remoteHash,
        localHash: existingHash
      })
    )
  }
  if (!alreadyUploaded) {
    await step('upload', () => deps.transport.put(filePath, bytes, object.tag))
  }

  const uploaded = await step('verify-upload', () => deps.transport.get(filePath))
  if (hashOf(uploaded.bytes) !== contentHash) {
    throw new MobileS3ConflictStepError('verify-upload', '云端对象与裁决内容不一致')
  }

  // 裁决期间本机又被编辑：保留新编辑，不能用旧结果覆盖。
  const latestLocal = await readLocalBytes(deps, filePath, 'local-guard')
  if (hashOf(latestLocal) !== existingHash) {
    throw new MobileS3ConflictStepError(
      'local-guard',
      '本机文件在裁决期间被编辑，已保留新内容，请重新核对后再保存'
    )
  }

  if (existingHash !== contentHash) {
    await step('local-write', async () => {
      await deps.backupLocal?.(filePath)
      await deps.fs.mkdir(fullPath.slice(0, fullPath.lastIndexOf('/')), { recursive: true })
      await deps.fs.writeFile(fullPath, content)
    })
    const readBack = await readLocalBytes(deps, filePath, 'verify-local')
    if (hashOf(readBack) !== contentHash) {
      throw new MobileS3ConflictStepError('verify-local', '本机文件与裁决内容不一致')
    }
  }

  const entry: ManifestEntry = {
    hash: contentHash,
    size: bytes.byteLength,
    lastModified: Date.now()
  }
  await publishResolvedManifest(deps, filePath, entry)
  // 裁决后的内容就是两端新的共同祖先。
  await step('baseline', () => createMobileS3Baseline(deps.fs, deps.root).save(filePath, bytes))

  if (resolvedItem) {
    await step('resolved-event', () =>
      appendMobileS3ResolvedConflictEvent(deps.fs, deps.root, {
        eventId:
          resolvedItem.eventId ??
          buildSyncConflictEventId({
            target: deps.target,
            scope: deps.scope,
            path: resolvedItem.path
          }),
        path: resolvedItem.path,
        firstDetectedAt: resolvedItem.firstDetectedAt,
        resolvedAt: Date.now(),
        versions: resolvedItem.versions
      })
    )
  }
  await step('pending', () =>
    removeMobileS3PendingConflict(
      deps.fs,
      deps.root,
      {
        target: deps.target,
        scope: deps.scope
      },
      filePath
    ).then(() => undefined)
  )
}

/**
 * 裁决结果要立刻对其他设备可见。
 *
 * 裁决走的是直接上传，不产生同步轮次；云端清单里仍是旧版本时，
 * 另一端按清单判断会认为「没有变化」，因而永远看不到这次裁决。
 */
async function publishResolvedManifest(
  deps: MobileS3ConflictDeps,
  filePath: string,
  entry: ManifestEntry
): Promise<void> {
  await alignResolvedManifests(deps, filePath, entry)
}

/** 让云端清单、本机清单与共同祖先都指向同一份已确认内容。 */
export async function alignResolvedManifests(
  deps: MobileS3ConflictDeps,
  filePath: string,
  entry: ManifestEntry
): Promise<void> {
  const { manifest, tag } = await step('read-manifest', () => deps.transport.view())
  const previous = manifest.files?.[filePath]
  if (previous?.hash === entry.hash && previous.size === entry.size) {
    entry = previous
  } else {
    await step('remote-manifest', async () => {
      const current = await deps.transport.get(filePath)
      if (hashOf(current.bytes) !== entry.hash) throw new Error('云端内容已更新，请重新核对')
      await deps.transport.commit(
        { ...manifest, files: { ...(manifest.files ?? {}), [filePath]: entry } },
        tag
      )
    })
  }
  await step('verify-manifest', async () => {
    const verify = await deps.transport.view()
    const confirmed = verify.manifest.files?.[filePath]
    if (
      confirmed?.hash !== entry.hash ||
      confirmed.size !== entry.size ||
      hashOf((await deps.transport.get(filePath)).bytes) !== entry.hash
    ) {
      throw new Error('云端清单未指向裁决后的版本')
    }
  })
  await step('local-manifest', async () => {
    const localManifest = await deps.readLocalManifest()
    await deps.saveLocalManifest({
      ...localManifest,
      files: { ...(localManifest.files ?? {}), [filePath]: entry }
    })
    const verify = await deps.readLocalManifest()
    if (verify.files?.[filePath]?.hash !== entry.hash) {
      throw new Error('本机清单未指向裁决后的版本')
    }
  })
  await step('ancestor', async () => {
    const ancestor = await deps.readAncestor()
    await deps.saveAncestor({
      ...ancestor,
      files: { ...(ancestor.files ?? {}), [filePath]: entry }
    })
    const verify = await deps.readAncestor()
    if (verify.files?.[filePath]?.hash !== entry.hash) {
      throw new Error('共同祖先未指向裁决后的版本')
    }
  })
}
