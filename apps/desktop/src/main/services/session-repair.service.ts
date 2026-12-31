import {
  listDiskVaultFolderNames,
  loadSessionSyncMtimes,
  saveSessionSyncMtimes
} from '@baishou/core-desktop'
import { connectionManager, createSqlExecutorFromDrizzleDb } from '@baishou/database-desktop'
import { logger } from '@baishou/shared'

import { pathService, vaultService } from '../ipc/vault.ipc'
import { createNodeFileSystem } from '@baishou/core-desktop'
import { getAgentManagers } from '../ipc/agent-helpers'

/**
 * 会话存量修复：把「磁盘会话文件已更新、SQLite 里仍是旧内容」的会话重新入库。
 *
 * 背景：同步在本地合并两端会话文件时（例如两端并发发言后自动合并），
 * 合并结果只落盘并回传远端，没有走「文件 → 库」的入库路径，
 * 于是文件里已有对方的消息、库里却仍是合并前的内容，界面只显示本端这一轮。
 * 合并后的两端文件内容相同，后续同步判定为「无变化」，永远不会触发补齐。
 *
 * 这里按本机水位（mtime + size）找出「文件变过但没入库」的会话并重新入库，
 * 只读变化过的会话，不做全库扫描；入库按消息 id 增量比对，缺哪条补哪条。
 */
export async function repairSessionsAfterSync(reason: string): Promise<{
  checked: number
  repaired: string[]
  failed: Array<{ sessionId: string; error: string }>
}> {
  const empty = {
    checked: 0,
    repaired: [] as string[],
    failed: [] as Array<{ sessionId: string; error: string }>
  }
  try {
    const { sessionManager } = getAgentManagers()
    if (typeof sessionManager.repairChangedSessions !== 'function') return empty

    // 先把尚未落盘的会话写回磁盘，避免用旧文件覆盖库里的新消息。
    await sessionManager.flushPendingDiskWrites?.()

    const sqlExecutor = createSqlExecutorFromDrizzleDb(connectionManager.getDb())
    const knownSessionSyncMtimes = await loadSessionSyncMtimes(sqlExecutor)
    const activeVault = vaultService.getActiveVault()
    const syncRoot = await pathService.getRootDirectory()
    const diskVaultNames = await listDiskVaultFolderNames(createNodeFileSystem(), syncRoot)

    const result = await sessionManager.repairChangedSessions({
      ...(activeVault ? { activeVaultName: activeVault.name, activeVaultId: activeVault.id } : {}),
      diskVaultNames,
      knownSessionSyncMtimes,
      onSessionSyncMtimesUpdated: (next) => saveSessionSyncMtimes(sqlExecutor, next)
    })

    if (result.repaired.length > 0 || result.failed.length > 0) {
      logger.warn('[SessionRepair] done', {
        reason,
        checked: result.checked,
        repaired: result.repaired.length,
        failed: result.failed.length
      })
    }
    return result
  } catch (e) {
    logger.warn('[SessionRepair] failed:', e as Error)
    return empty
  }
}

/**
 * 打开会话时的定点修复：文件比上次入库更新才读盘重灌。
 * 用于「文件已同步、聊天记录待更新」的场景：界面读的是库，
 * 库里缺消息时打开会话就能补齐，不必等重启或手动同步。
 */
export async function repairSessionOnOpen(sessionId: string): Promise<boolean> {
  try {
    const { sessionManager } = getAgentManagers()
    if (typeof sessionManager.repairSessionIfChanged !== 'function') return false
    const sqlExecutor = createSqlExecutorFromDrizzleDb(connectionManager.getDb())
    const knownSessionSyncMtimes = await loadSessionSyncMtimes(sqlExecutor)
    const activeVault = vaultService.getActiveVault()
    const result = await sessionManager.repairSessionIfChanged(
      sessionId,
      activeVault?.name ?? null,
      {
        knownSessionSyncMtimes,
        onSessionSyncMtimesUpdated: (next) => saveSessionSyncMtimes(sqlExecutor, next)
      }
    )
    if (result.repaired) {
      logger.warn('[SessionRepair] session repaired on open', { sessionId })
    } else if (result.error) {
      logger.warn('[SessionRepair] session repair failed on open', {
        sessionId,
        error: result.error
      })
    }
    return result.repaired
  } catch (e) {
    logger.warn('[SessionRepair] repairSessionOnOpen failed:', e as Error)
    return false
  }
}
