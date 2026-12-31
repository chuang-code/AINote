import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  isFileTooLargeForPlanError,
  isSyncRevisionConflictError,
  isSessionJsonSyncPath,
  mergeSessionJsonPayloads,
  type ManifestEntry
} from '@baishou/shared'
import type { ICloudSyncClient } from '../network/cloud-sync.interface'

let desktopSessionMergeSeq = 0

function nextDesktopSessionMergeSuffix(): string {
  return `${Date.now()}-${++desktopSessionMergeSeq}-${Math.random().toString(16).slice(2)}`
}

/**
 * 会话（聊天）文件的冲突合并：按消息 id 求并集后同时落盘并回传，
 * 避免两端并发发言时整文件 LWW 覆盖导致对方消息被抹掉。
 */
export async function mergeDesktopSessionJsonConflict(params: {
  relPath: string
  remoteRevision?: number
  groupChatTurns?: boolean
  resolveSyncFullPath: (relPath: string) => Promise<string>
  cloudClient: ICloudSyncClient
  uploadFile: (
    relPath: string,
    options?: { localEntry?: ManifestEntry | null; remoteEntry?: ManifestEntry | null }
  ) => Promise<boolean | void>
  backupFile: (relPath: string, hash: string) => Promise<void>
}): Promise<boolean> {
  const { relPath, remoteRevision, resolveSyncFullPath, cloudClient, uploadFile, backupFile } =
    params
  if (!isSessionJsonSyncPath(relPath)) return false
  try {
    const fullPath = await resolveSyncFullPath(relPath)
    const localText = fs.existsSync(fullPath) ? await fs.promises.readFile(fullPath, 'utf8') : ''

    const tmp = path.join(
      os.tmpdir(),
      `baishou-session-merge-${nextDesktopSessionMergeSuffix()}.json`
    )
    let remoteText = ''
    try {
      try {
        await cloudClient.downloadFile(relPath.replace(/\\/g, '/'), tmp)
      } catch (error) {
        if (params.groupChatTurns) throw error
        if (localText) {
          const uploaded = await uploadFile(relPath, {
            remoteEntry:
              remoteRevision !== undefined
                ? { hash: '', size: 0, lastModified: 0, revision: remoteRevision }
                : null
          })
          return uploaded !== false
        }
        return false
      }
      remoteText = await fs.promises.readFile(tmp, 'utf8')
    } finally {
      await fs.promises.unlink(tmp).catch(() => undefined)
    }

    const local = localText ? (JSON.parse(localText) as unknown) : null
    const remote = remoteText ? (JSON.parse(remoteText) as unknown) : null
    const result = mergeSessionJsonPayloads(local, remote, {
      groupChatTurns: params.groupChatTurns
    })
    if (!result) return false

    if (fs.existsSync(fullPath)) {
      await backupFile(relPath, '')
    }
    await fs.promises.mkdir(path.dirname(fullPath), { recursive: true })
    await fs.promises.writeFile(fullPath, JSON.stringify(result.merged), 'utf8')

    const uploaded = await uploadFile(relPath, {
      remoteEntry:
        remoteRevision !== undefined
          ? {
              hash: '',
              size: 0,
              lastModified: 0,
              ...(params.groupChatTurns ? { revision: remoteRevision } : {})
            }
          : undefined
    })
    return uploaded !== false
  } catch (e) {
    if (params.groupChatTurns || isSyncRevisionConflictError(e) || isFileTooLargeForPlanError(e)) {
      throw e
    }
    console.warn(`[ThreeWaySync] session JSON merge failed for ${relPath}:`, e)
    return false
  }
}
