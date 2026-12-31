import {
  isFileTooLargeForPlanError,
  isSyncRevisionConflictError,
  mergeSessionJsonPayloads
} from '@baishou/shared'
import { getAppCacheDirectory } from './mobile-app-paths'
import type { MobileIncrementalCloudClient } from './mobile-incremental-cloud.client'
import type { MobileIncrementalEngineWorker } from './mobile-incremental-engine.worker'

let sessionMergeTempSeq = 0

function nextSessionMergeTempSuffix(): string {
  return `${Date.now()}-${++sessionMergeTempSeq}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 移动端会话（聊天）文件冲突合并：按消息 id 求并集后落盘并回传，
 * 避免两端并发发言时整文件 LWW 覆盖导致对方消息被抹掉。
 */
export async function mergeMobileSessionJsonConflict(
  worker: MobileIncrementalEngineWorker,
  client: MobileIncrementalCloudClient,
  syncRoot: string,
  relPath: string,
  fullPath: string,
  expectedRevision?: number,
  groupChatTurns = false
): Promise<boolean> {
  const revisionHint = expectedRevision !== undefined ? { expectedRevision } : undefined
  try {
    const hasLocal = await worker.host.fileSystem.exists(fullPath)
    const localText = hasLocal ? await worker.host.fileSystem.readFile(fullPath) : ''
    const tmp = `${getAppCacheDirectory()}baishou-session-merge-${nextSessionMergeTempSuffix()}.json`
    let remoteText = ''
    try {
      try {
        await client.downloadFile(relPath.replace(/\\/g, '/'), tmp)
      } catch (error) {
        if (groupChatTurns) throw error
        if (localText) {
          await client.uploadFile(fullPath, relPath, revisionHint)
          return true
        }
        return false
      }
      remoteText = await worker.host.fileSystem.readFile(tmp)
    } finally {
      await worker.host.fileSystem.unlink(tmp).catch(() => undefined)
    }

    const local = localText ? (JSON.parse(localText) as unknown) : null
    const remote = remoteText ? (JSON.parse(remoteText) as unknown) : null
    const result = mergeSessionJsonPayloads(local, remote, { groupChatTurns: groupChatTurns })
    if (!result) return false

    if (hasLocal) {
      await worker.backupLocalFile(syncRoot, relPath).catch(() => {})
    }
    await worker.host.fileSystem.writeFile(fullPath, JSON.stringify(result.merged))
    await client.uploadFile(fullPath, relPath, revisionHint)
    return true
  } catch (e) {
    if (groupChatTurns || isSyncRevisionConflictError(e) || isFileTooLargeForPlanError(e)) {
      throw e
    }
    console.warn(`[MobileIncremental] session JSON merge failed for ${relPath}:`, e)
    return false
  }
}
