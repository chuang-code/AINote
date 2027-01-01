import { registerAutoS3, handleExclusiveSync } from './self-hosted-s3.ipc'
import i18n from 'i18next'
import { ipcMain } from 'electron'
import {
  INCREMENTAL_SYNC_PROGRESS_THROTTLE_MS,
  createThrottledSyncProgressPublisher,
  isSeamlessAutoSyncAllowedForTarget,
  normalizeIncrementalSyncConfigFields,
  type IncrementalSyncResult,
  type S3SyncConfig
} from '@baishou/shared'
import { IncrementalS3Client } from '../services/incremental-s3.client'
import { IncrementalWebDavClient } from '../services/incremental-webdav.client'
import { baishouCloudRealtimeService } from '../services/baishou-cloud-realtime.service'
import { baishouCloudSessionStore } from '../services/baishou-cloud-session.store'
import { pathService } from './vault.ipc'
import { registerBaiShouCloudIPC } from './baishou-cloud.ipc'
import {
  createSyncService,
  ensureSyncServicesInitialized,
  getDefaultSyncConfig,
  getOrchestrator,
  getSyncService,
  peekSyncService,
  readPersistedSyncConfigFromDisk,
  resetSyncService
} from './incremental-sync-service.factory'
import {
  afterIncrementalSync,
  flushPendingAgentSessionsBeforeSync,
  reconcileAgentAvatarsBeforeScan,
  registerIncrementalSyncPlanIPC
} from './incremental-sync-plan.ipc'

export {
  INCREMENTAL_SYNC_PROGRESS_THROTTLE_MS,
  createThrottledSyncProgressPublisher,
  resetSyncService
}

type PersonalEndpointGuardStore = {
  isPersonalBuild?: () => boolean
  isPersonalEndpointBlocked?: () => boolean
}

function readPersonalEndpointGuard(): { personal: boolean; blocked: boolean } {
  const store = baishouCloudSessionStore as unknown as PersonalEndpointGuardStore
  const personal = store.isPersonalBuild?.() === true
  return { personal, blocked: personal && store.isPersonalEndpointBlocked?.() === true }
}

export function hydrateBaiShouCloudConfigState(cfg: S3SyncConfig): S3SyncConfig {
  const sessionState = baishouCloudSessionStore.getSessionState()
  const guard = readPersonalEndpointGuard()
  if (guard.personal) {
    // 自用版：S3 / WebDAV 配置原样返回，绝不注入云端地址与就绪状态（否则保存时会被隐式改写）
    if (cfg.target !== 'baishou-cloud') return cfg
    // 自用版：同步配置只暴露用户显式保存的地址，未确认时留空，绝不回填默认上游
    const url = guard.blocked ? '' : sessionState.apiBaseUrl
    return {
      ...cfg,
      cloudApiBaseUrl: url,
      cloudReady: url ? baishouCloudSessionStore.isSyncReady(url) : false
    }
  }
  const effectiveUrl = sessionState.loggedIn
    ? sessionState.apiBaseUrl
    : cfg.cloudApiBaseUrl || sessionState.apiBaseUrl
  return {
    ...cfg,
    cloudApiBaseUrl: effectiveUrl,
    cloudReady: baishouCloudSessionStore.isSyncReady(effectiveUrl)
  }
}

export function registerIncrementalSyncIPC() {
  registerAutoS3()
  registerIncrementalSyncPlanIPC()
  registerBaiShouCloudIPC()

  ipcMain.handle('incrementalSync:getConfig', async () => {
    await ensureSyncServicesInitialized()
    const service = peekSyncService()
    if (service) {
      const cfg = await service.getConfig()
      return hydrateBaiShouCloudConfigState(cfg)
    }
    // 服务未初始化（例如自用版因地址或账号不一致而拒绝）时仍回显磁盘上已保存的设置，
    // 否则界面会回落到默认配置，用户一保存就把原有设置覆盖掉
    const raw = await readPersistedSyncConfigFromDisk()
    if (raw) {
      return hydrateBaiShouCloudConfigState(
        normalizeIncrementalSyncConfigFields({ ...getDefaultSyncConfig(), ...raw })
      )
    }
    return hydrateBaiShouCloudConfigState(getDefaultSyncConfig())
  })

  ipcMain.handle('incrementalSync:updateConfig', async (_, config: Partial<S3SyncConfig>) => {
    const merged = normalizeIncrementalSyncConfigFields({
      ...getDefaultSyncConfig(),
      ...config
    })
    if (merged.target === 'baishou-cloud') {
      const sessionState = baishouCloudSessionStore.getSessionState()
      const guard = readPersonalEndpointGuard()
      if (guard.personal) {
        // 自用版：凭据与密钥只能来自当前会话，不写入配置（核心会优先用它们做密钥投影）
        delete merged.cloudAccessToken
        delete merged.cloudRefreshToken
        delete merged.cloudDekHex
        merged.secretKey = ''
        if (guard.blocked) {
          // 自用版：地址尚未确认时保留磁盘上已保存的地址，绝不写入空值或上游默认值
          const raw = await readPersistedSyncConfigFromDisk()
          merged.cloudApiBaseUrl =
            typeof raw?.cloudApiBaseUrl === 'string' ? raw.cloudApiBaseUrl : ''
          if (typeof raw?.cloudUserId === 'string') merged.cloudUserId = raw.cloudUserId
        } else {
          // 自用版：同步配置不得回写会话地址（否则会把上游默认地址写回已保存地址）
          merged.cloudApiBaseUrl = sessionState.apiBaseUrl
        }
      } else if (sessionState.loggedIn) {
        merged.cloudApiBaseUrl = sessionState.apiBaseUrl
      } else if (merged.cloudApiBaseUrl) {
        merged.cloudApiBaseUrl = baishouCloudSessionStore.setApiBaseUrl(merged.cloudApiBaseUrl)
      }
    }
    const service = await createSyncService(merged)
    await service.updateConfig(merged)
    if (!isSeamlessAutoSyncAllowedForTarget(merged.target) || !merged.enabled) {
      baishouCloudRealtimeService.stop()
    } else {
      baishouCloudRealtimeService.notifyServerReachable()
    }
    return { success: true }
  })

  ipcMain.handle('incrementalSync:testConnection', async (_, config?: Partial<S3SyncConfig>) => {
    const syncRoot = await pathService.getRootDirectory()
    let clientToTest: IncrementalS3Client | IncrementalWebDavClient
    if (config) {
      const merged = normalizeIncrementalSyncConfigFields({
        ...getDefaultSyncConfig(),
        ...config
      })
      if (merged.target === 'baishou-cloud') {
        const guard = readPersonalEndpointGuard()
        // 自用版：忽略渲染层传入的地址与凭据覆盖，仅使用会话中用户显式保存的地址与密钥
        const cloudClient = guard.personal
          ? baishouCloudSessionStore.createIncrementalSyncClient()
          : baishouCloudSessionStore.createIncrementalSyncClient(
              merged.cloudApiBaseUrl || merged.endpoint || undefined,
              merged.cloudAccessToken || merged.accessKey || undefined,
              merged.cloudDekHex || merged.secretKey || undefined
            )
        cloudClient.setVaultPath(syncRoot)
        await cloudClient.getSyncHead()
        baishouCloudRealtimeService.notifyServerReachable?.()
        return true
      }
      if (process.env.AINOTE_CLOUD_LAB === '1') throw new Error('此测试版仅支持官方云同步')
      if (merged.target === 'webdav' && merged.webdavUrl) {
        clientToTest = new IncrementalWebDavClient(
          merged.webdavUrl,
          merged.accessKey,
          merged.secretKey,
          merged.path,
          merged.chunkConcurrency
        )
      } else {
        clientToTest = new IncrementalS3Client(
          merged.endpoint,
          merged.region,
          merged.bucket,
          merged.accessKey,
          merged.secretKey,
          merged.path
        )
      }
      clientToTest.setVaultPath(syncRoot)
    } else {
      const ok = await (await getSyncService()).testConnection()
      if (!ok) {
        throw new Error(
          i18n.t(
            'auto.apps.desktop.src.main.ipc.incremental.sync.ipc.L270',
            '连接测试失败，请检查配置信息'
          )
        )
      }
      return true
    }

    await clientToTest.listFiles()
    return true
  })

  handleExclusiveSync(
    'incrementalSync:sync',
    async (event, runOptions?: import('@baishou/shared').IncrementalSyncRunOptions) => {
      await flushPendingAgentSessionsBeforeSync('full')
      const service = await getSyncService()
      service.clearPreparedManifestCache()
      const remoteManifest = await service.getRemoteManifest()
      await reconcileAgentAvatarsBeforeScan(Object.keys(remoteManifest.removed ?? {}))
      const progressPublisher = createThrottledSyncProgressPublisher((progress) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send('incrementalSync:progress', progress)
        }
      })
      let result: Awaited<ReturnType<Awaited<ReturnType<typeof getOrchestrator>>['sync']>>
      try {
        result = await (
          await getOrchestrator()
        ).sync((progress) => {
          progressPublisher.publish(progress)
        }, runOptions)
        progressPublisher.flush()
      } catch (err) {
        progressPublisher.cancel()
        const partialResult = (err as { partialResult?: IncrementalSyncResult })?.partialResult
        if (partialResult) {
          await afterIncrementalSync(partialResult).catch(() => {})
        }
        throw err
      }
      await afterIncrementalSync(result)
      return result
    }
  )

  ipcMain.handle('incrementalSync:getLocalManifest', async () => {
    return (await getSyncService()).getLocalManifest()
  })

  ipcMain.handle('incrementalSync:getRemoteManifest', async () => {
    return (await getSyncService()).getRemoteManifest()
  })

  ipcMain.handle('incrementalSync:refreshLocalManifest', async () => {
    return (await getSyncService()).refreshLocalManifest()
  })

  ipcMain.handle('incrementalSync:getLastSyncConflicts', async () => {
    return (await getSyncService()).getLastSyncConflicts()
  })

  ipcMain.handle('incrementalSync:getSyncHistory', async (_, limit?: number) => {
    return (await getOrchestrator()).getSyncHistory(limit)
  })

  ipcMain.handle('incrementalSync:getLastSyncSummary', async () => {
    return (await getOrchestrator()).getSyncHistory(1).then((logs) => {
      if (logs.length > 0 && logs[0]!.success) {
        return logs[0]!.summary
      }
      return null
    })
  })
}
