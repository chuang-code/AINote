/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 损坏与读取失败的说明直接作为 Error 抛出、由界面原样展示 */
import type { IFileSystem } from '@baishou/core-mobile'
import type { S3Report } from '@baishou/shared'
import {
  historyFile,
  MobileS3LocalStoreError,
  readJsonState,
  withMobileS3FileLock,
  writeJsonAtomic
} from './mobile-s3-local-store'
import {
  desensitizedErrorCode,
  notifyMobileS3StoreChanged,
  recordMobileS3WriteFailure
} from './mobile-s3-store-diagnostics'

/**
 * 手机同步历史：只保存在本机 `.baishou/` 下，不参与同步。
 *
 * 记录触发原因、时间与实际传输明细，供用户在手机上查明每一轮发生了什么。
 * 不写日记正文、密钥、完整签名请求或绝对路径。
 */
const MAX_RECORDS = 120
const MAX_PATHS_PER_RECORD = 20

export type MobileSyncHistoryKind = 'auto' | 'manual' | 'conflict' | 'reconcile'
export type MobileSyncHistoryOutcome =
  | 'transferred'
  | 'no-change'
  | 'pending'
  | 'skipped-conflict'
  | 'waiting'
  | 'failed'
  | 'partial'
  | 'handled'

export interface MobileSyncHistoryRecord {
  id: string
  kind: MobileSyncHistoryKind
  /** 触发原因：edit / startup / foreground / poll / online / background / manual / conflict / reconcile */
  trigger: string
  /** 「目标 + 桶/前缀 + 工作区」标识；老记录没有该字段，界面不做跨记录聚合。 */
  scope?: string
  startedAt: number
  finishedAt?: number
  outcome: MobileSyncHistoryOutcome
  uploaded: number
  downloaded: number
  merged: number
  skipped: number
  pending: number
  failed: number
  uploadedPaths?: string[]
  downloadedPaths?: string[]
  mergedPaths?: string[]
  skippedPaths?: string[]
  pendingPaths?: string[]
  /** 脱敏后的说明或失败原因 */
  detail?: string
  /** 脱敏错误码，例如 `S3 403` */
  errorCode?: string
}

/** 去掉绝对路径与可疑长串，只留可读的脱敏说明。 */
export function sanitizeSyncHistoryDetail(text: string | undefined): string | undefined {
  if (!text) return undefined
  const cleaned = text
    .replace(/[A-Za-z]:[\\/][^\s,;)]*/g, '<path>')
    .replace(/(?:^|\s)\/[^\s,;)]{4,}/g, ' <path>')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '<hash>')
    .replace(/\b(?:AKIA|SECRET|token|signature)[^\s,;)]*/gi, '<redacted>')
    .trim()
  return cleaned ? cleaned.slice(0, 240) : undefined
}

/** 提取可展示的脱敏错误码（S3 403 / 404 等）。 */
export function extractSyncErrorCode(text: string | undefined): string | undefined {
  if (!text) return undefined
  const status = /\b(4\d\d|5\d\d)\b/.exec(text)
  return status ? `S3 ${status[1]}` : undefined
}

/**
 * 自动同步一轮在历史里的归类：失败优先，其次待处理，再按是否真的改动了什么。
 *
 * 只有合并、没有传输的一轮同样改写了本机文件，必须显示为「有变化」而不是「无变化」。
 */
export function resolveAutoSyncHistoryOutcome(
  report: S3Report,
  transferred: number,
  merged = 0
): MobileSyncHistoryOutcome {
  if (report.outcome !== 'ok') return 'failed'
  const changed = transferred + merged > 0
  if (report.pending?.length) return changed ? 'partial' : 'pending'
  return changed ? 'transferred' : 'no-change'
}

/** 读取本机历史；损坏或读不出来必须抛出，不能当成「没有记录」把现场覆盖掉。 */
export async function readMobileSyncHistory(
  fs: IFileSystem,
  root: string
): Promise<MobileSyncHistoryRecord[]> {
  const file = historyFile(root)
  const parsed = await readJsonState<{ records?: MobileSyncHistoryRecord[] }>(fs, file)
  if (parsed.state === 'missing') return []
  if (parsed.state !== 'ok' || !Array.isArray(parsed.value?.records)) {
    throw new MobileS3LocalStoreError(
      parsed.state === 'ok' ? 'corrupt' : parsed.state,
      file,
      parsed.state === 'corrupt'
        ? '同步历史已损坏，无法确认内容；请在同步概况里另存损坏文件后重试'
        : '同步历史读取失败，请稍后重试'
    )
  }
  return parsed.value!.records
}

export async function appendMobileSyncHistory(
  fs: IFileSystem,
  root: string,
  record: MobileSyncHistoryRecord
): Promise<void> {
  const file = historyFile(root)
  await withMobileS3FileLock(file, async () => {
    let existing: MobileSyncHistoryRecord[]
    try {
      existing = await readMobileSyncHistory(fs, root)
    } catch (error) {
      recordMobileS3WriteFailure({
        store: 'history',
        stage: 'read',
        code: desensitizedErrorCode(error)
      })
      notifyMobileS3StoreChanged()
      throw error
    }
    const next = [record, ...existing.filter((item) => item.id !== record.id)].slice(0, MAX_RECORDS)
    await writeJsonAtomic(fs, file, { records: next }, 'history')
  })
}

export function buildMobileSyncHistoryRecord(input: {
  kind: MobileSyncHistoryKind
  trigger: string
  scope?: string
  startedAt: number
  finishedAt?: number
  outcome: MobileSyncHistoryOutcome
  uploaded?: number
  downloaded?: number
  merged?: number
  skipped?: number
  pending?: number
  failed?: number
  uploadedPaths?: readonly string[]
  downloadedPaths?: readonly string[]
  mergedPaths?: readonly string[]
  skippedPaths?: readonly string[]
  pendingPaths?: readonly string[]
  detail?: string
}): MobileSyncHistoryRecord {
  const cap = (paths?: readonly string[]): string[] | undefined =>
    paths && paths.length ? paths.slice(0, MAX_PATHS_PER_RECORD) : undefined
  return {
    id: `${input.kind}-${input.startedAt}-${Math.random().toString(36).slice(2, 8)}`,
    kind: input.kind,
    trigger: input.trigger,
    ...(input.scope ? { scope: input.scope } : {}),
    startedAt: input.startedAt,
    ...(input.finishedAt ? { finishedAt: input.finishedAt } : {}),
    outcome: input.outcome,
    uploaded: input.uploaded ?? 0,
    downloaded: input.downloaded ?? 0,
    merged: input.merged ?? 0,
    skipped: input.skipped ?? 0,
    pending: input.pending ?? 0,
    failed: input.failed ?? 0,
    ...(cap(input.uploadedPaths) ? { uploadedPaths: cap(input.uploadedPaths) } : {}),
    ...(cap(input.downloadedPaths) ? { downloadedPaths: cap(input.downloadedPaths) } : {}),
    ...(cap(input.mergedPaths) ? { mergedPaths: cap(input.mergedPaths) } : {}),
    ...(cap(input.skippedPaths) ? { skippedPaths: cap(input.skippedPaths) } : {}),
    ...(cap(input.pendingPaths) ? { pendingPaths: cap(input.pendingPaths) } : {}),
    ...(sanitizeSyncHistoryDetail(input.detail)
      ? { detail: sanitizeSyncHistoryDetail(input.detail) }
      : {}),
    ...(extractSyncErrorCode(input.detail) ? { errorCode: extractSyncErrorCode(input.detail) } : {})
  }
}
