import * as fs from 'fs'
import * as path from 'path'
import {
  ThreeWaySyncService,
  SyncOrchestrator,
  OperationLogService,
  sanitizeVaultDirectoryName,
  type IIncrementalSyncService,
  type SyncContentWrittenHook,
  type SyncLocalFileBackupHook
} from '@baishou/core-desktop'
import {
  DEFAULT_INCREMENTAL_SYNC_CLOUD_PATH,
  deriveLegacyVaultId,
  logger,
  normalizeBaiShouCloudApiBaseUrl,
  parseCloudDiaryRelPath,
  PERSONAL_CLOUD_ADDRESS_MISMATCH_MESSAGE,
  PERSONAL_CLOUD_DEK_SCOPE_MISMATCH_MESSAGE,
  PERSONAL_CLOUD_ENDPOINT_REQUIRED_MESSAGE,
  PERSONAL_CLOUD_USER_SCOPE_MISMATCH_MESSAGE,
  resolveSyncDeviceId,
  migrateLegacyIncrementalSyncConfig,
  shouldRevokeBaiShouCloudAuth,
  type S3SyncConfig,
  type SyncSessionLog
} from '@baishou/shared'
import { IncrementalS3Client } from '../services/incremental-s3.client'
import { IncrementalWebDavClient } from '../services/incremental-webdav.client'
import { IncrementalBaiShouCloudClient } from '../services/incremental-baishou-cloud.client'
import { baishouCloudSessionStore } from '../services/baishou-cloud-session.store'
import { pathService } from './vault.ipc'
import { getGitService } from './git-sync.ipc'
import { notifySyncHistoryUpdated } from './sync-history-notify'

/** 日志写完后通知页面刷新同步历史，手动、自动、冲突处理与失败日志都走同一个写入入口。 */
class NotifyingOperationLogService extends OperationLogService {
  override async writeLog(log: SyncSessionLog): Promise<void> {
    await super.writeLog(log)
    notifySyncHistoryUpdated(log.sessionId)
  }
}

let syncService: IIncrementalSyncService | null = null
let orchestrator: SyncOrchestrator | null = null
let logService: OperationLogService | null = null
let volatileCloudCredentials: {
  cloudAccessToken?: string
  cloudRefreshToken?: string
  cloudDekHex?: string
} = {}

baishouCloudSessionStore.onAuthCleared(() => {
  volatileCloudCredentials = {}
})

export function peekVolatileCloudCredentialsForTesting(): {
  cloudAccessToken?: string
  cloudRefreshToken?: string
  cloudDekHex?: string
} {
  return { ...volatileCloudCredentials }
}

export function getDefaultSyncConfig(): S3SyncConfig {
  return {
    ...(process.env.AINOTE_CLOUD_LAB === '1'
      ? {
          target: 'baishou-cloud' as const,
          cloudApiBaseUrl: baishouCloudSessionStore.getApiBaseUrl()
        }
      : {}),
    enabled: false,
    endpoint: '',
    region: '',
    bucket: '',
    path: DEFAULT_INCREMENTAL_SYNC_CLOUD_PATH,
    accessKey: '',
    secretKey: '',
    fileConcurrency: 5,
    chunkConcurrency: 5,
    maxDivergencePercent: 100
  }
}

async function resolveSyncConfigFile(): Promise<string | null> {
  const root = await pathService.getRootDirectory()
  const vaultPath = await pathService.getActiveVaultPath()
  const configPath = await migrateLegacyIncrementalSyncConfig(root, vaultPath, {
    exists: (p) => fs.existsSync(p),
    read: (p) => fs.promises.readFile(p, 'utf8'),
    write: (p, content) => fs.promises.writeFile(p, content, 'utf8'),
    unlink: (p) => fs.promises.unlink(p)
  })
  return fs.existsSync(configPath) ? configPath : null
}

/** 读取磁盘上未经水合的同步配置，用于在拒绝初始化时仍能向界面回显用户已保存的设置。 */
export async function readPersistedSyncConfigFromDisk(): Promise<Partial<S3SyncConfig> | null> {
  try {
    const configPath = await resolveSyncConfigFile()
    if (!configPath) return null
    return JSON.parse(await fs.promises.readFile(configPath, 'utf8')) as Partial<S3SyncConfig>
  } catch {
    return null
  }
}

export async function ensureSyncServicesInitialized(): Promise<void> {
  if (syncService) return

  const configPath = await resolveSyncConfigFile()
  if (!configPath) return

  try {
    const raw = await fs.promises.readFile(configPath, 'utf8')
    const saved = JSON.parse(raw) as Partial<S3SyncConfig>
    const service = await createSyncService(saved as S3SyncConfig)
    await service.getConfig()
  } catch {
    // 配置损坏时保持未初始化，由 updateConfig 或 UI 重新保存
  }
}

export function peekSyncService(): IIncrementalSyncService | null {
  return syncService
}

/** 同步操作日志服务（自动同步也会写入，供同步历史列表使用） */
export function getSyncLogService(): OperationLogService | null {
  return logService
}

export async function getSyncService(): Promise<IIncrementalSyncService> {
  await ensureSyncServicesInitialized()
  if (!syncService) {
    throw new Error('Incremental sync service not initialized. Please update config first.')
  }
  return syncService
}

export async function getOrchestrator(): Promise<SyncOrchestrator> {
  await ensureSyncServicesInitialized()
  if (!orchestrator) {
    throw new Error('Sync orchestrator not initialized. Please update config first.')
  }
  return orchestrator
}

async function resolveDesktopDeviceId(syncMetaDir: string): Promise<string> {
  return resolveSyncDeviceId('desktop', syncMetaDir, {
    exists: (p) => fs.existsSync(p),
    read: (p) => fs.promises.readFile(p, 'utf8'),
    write: (p, content) => fs.promises.writeFile(p, content, 'utf8'),
    mkdir: async (p) => {
      await fs.promises.mkdir(p, { recursive: true })
    }
  })
}

function createConfiguredSyncClient(
  config: S3SyncConfig
): IncrementalS3Client | IncrementalWebDavClient | IncrementalBaiShouCloudClient {
  if (config.target === 'baishou-cloud') {
    const sessionData = baishouCloudSessionStore.getData()
    const store = baishouCloudSessionStore as unknown as {
      isPersonalBuild?: () => boolean
      isPersonalEndpointBlocked?: () => boolean
    }
    const personal = store.isPersonalBuild?.() === true
    if (personal && store.isPersonalEndpointBlocked?.() === true) {
      throw new Error(PERSONAL_CLOUD_ENDPOINT_REQUIRED_MESSAGE)
    }
    if (personal) {
      // 自用版：本地基线与存储标识按磁盘配置里的地址解析，残留的旧地址与当前会话不一致时必须拒绝，
      // 否则会把旧目标的基线套用到当前自建服务器上
      const diskUrl = (config.cloudApiBaseUrl || config.endpoint || '').trim()
      const sessionUrl = (sessionData.apiBaseUrl || '').trim()
      if (
        diskUrl &&
        (!sessionUrl ||
          normalizeBaiShouCloudApiBaseUrl(diskUrl) !== normalizeBaiShouCloudApiBaseUrl(sessionUrl))
      ) {
        throw new Error(PERSONAL_CLOUD_ADDRESS_MISMATCH_MESSAGE)
      }
    }
    // 自用版：仅使用会话中用户显式保存的地址，忽略配置里残留的默认上游
    const baseUrl = personal
      ? sessionData.apiBaseUrl
      : config.cloudApiBaseUrl || config.endpoint || sessionData.apiBaseUrl || ''
    const hasSessionAuth = Boolean(
      sessionData.user || sessionData.accessToken || sessionData.refreshToken
    )
    const accessToken = hasSessionAuth ? sessionData.accessToken : ''
    let dekHex = ''
    if (personal) {
      // 自用版：密钥与账号归属只能来自当前会话，绝不采用配置或易失凭据里的旧作用域密钥
      const sessionDek = hasSessionAuth ? baishouCloudSessionStore.getDekHex() : ''
      const foreignDek =
        config.cloudDekHex || volatileCloudCredentials.cloudDekHex || config.secretKey || ''
      if (!/^[0-9a-f]{64}$/i.test(sessionDek) && foreignDek.trim()) {
        throw new Error(PERSONAL_CLOUD_DEK_SCOPE_MISMATCH_MESSAGE)
      }
      const sessionUserId = (sessionData.user?.id ?? '').trim()
      const configUserId = (config.cloudUserId ?? '').trim()
      if (sessionUserId && configUserId && configUserId !== sessionUserId) {
        throw new Error(PERSONAL_CLOUD_USER_SCOPE_MISMATCH_MESSAGE)
      }
      dekHex = sessionDek
    } else {
      dekHex = hasSessionAuth
        ? baishouCloudSessionStore.getDekHex() ||
          config.cloudDekHex ||
          volatileCloudCredentials.cloudDekHex ||
          config.secretKey ||
          ''
        : ''
    }
    const deviceMeta = baishouCloudSessionStore.getDeviceMetadata()

    // 官方云在服务端按 userId 强隔离，强制 basePath = ''；若 sessionStore 已无登录态，严禁回退残留 fallbackAccessToken
    return new IncrementalBaiShouCloudClient(baseUrl, accessToken, dekHex, '', undefined, {
      getAccessToken: async () => {
        const latest = baishouCloudSessionStore.getData()
        if (!latest.user && !latest.accessToken && !latest.refreshToken) {
          return ''
        }
        return await baishouCloudSessionStore.ensureFreshAccessToken(baseUrl)
      },
      onTokenRefresh: (failedToken) =>
        baishouCloudSessionStore.refreshAccessTokenViaServer(baseUrl, failedToken),
      onAuthRevoked: (reason) => {
        if (!shouldRevokeBaiShouCloudAuth(401, reason.code)) return
        volatileCloudCredentials = {}
        baishouCloudSessionStore.broadcastAuthRevoked(reason)
      },
      clientPlatform: deviceMeta.platform,
      clientVersion: deviceMeta.appVersion
    })
  }
  if (config.target === 'webdav') {
    return new IncrementalWebDavClient(
      config.webdavUrl || '',
      config.accessKey || '',
      config.secretKey || '',
      config.path || '',
      config.chunkConcurrency
    )
  }
  return new IncrementalS3Client(
    config.endpoint || '',
    config.region || '',
    config.bucket || '',
    config.accessKey || '',
    config.secretKey || '',
    config.path || '',
    config.chunkConcurrency
  )
}

const captureDesktopDiaryBeforeSyncOverwrite: SyncLocalFileBackupHook = async ({
  relPath,
  fullPath,
  reason
}) => {
  const parsed = parseCloudDiaryRelPath(relPath)
  if (!parsed?.dateKey) return
  try {
    const [rawMarkdown, stat] = await Promise.all([
      fs.promises.readFile(fullPath, 'utf8'),
      fs.promises.stat(fullPath)
    ])
    if (!/\S/.test(rawMarkdown)) return
    const [{ diaryLocalHistoryService }, { vaultService }] = await Promise.all([
      import('../services/diary-local-history.service'),
      import('./vault.ipc')
    ])
    const matchedVault = vaultService
      .getAllVaults()
      .find(
        (v) =>
          v.name === parsed.vaultDirName ||
          sanitizeVaultDirectoryName(v.name) === parsed.vaultDirName
      )
    const vaultId = matchedVault?.id || deriveLegacyVaultId(parsed.vaultDirName)
    await diaryLocalHistoryService.captureRawMarkdownSnapshot({
      vaultId,
      dateStr: parsed.dateKey,
      rawMarkdown,
      fileMtimeMs: stat.mtimeMs,
      reason:
        reason === 'delete-local'
          ? 'before-delete'
          : reason === 'conflict'
            ? 'sync-conflict'
            : 'cloud-sync',
      // 覆盖前拍到的是即将被替换掉的旧本地稿：它永远只能标成本机编辑，不能标成云端正文。
      contentSource: 'local-edit'
    })
  } catch (err) {
    logger.warn('[IncrementalSync] Failed to capture desktop local diary history snapshot', {
      relPath,
      reason,
      error: err instanceof Error ? err.message : String(err)
    })
  }
}

/**
 * 同步把云端正文或合并结果写进本机之后留档。
 *
 * 只有自建 S3 的正文能标成「S3 同步 / 自动合并 / 手动合并」；
 * 其他目标没有可核验的来源，一律按「来源未知」记录，不能借用 S3 的标识。
 */
const createDesktopDiaryAfterSyncWriteHook = (
  target: S3SyncConfig['target']
): SyncContentWrittenHook => {
  return async ({ relPath, fullPath, source }) => {
    const parsed = parseCloudDiaryRelPath(relPath)
    if (!parsed?.dateKey) return
    try {
      const rawMarkdown = await fs.promises.readFile(fullPath, 'utf8')
      if (!/\S/.test(rawMarkdown)) return
      const [{ diaryLocalHistoryService }, { vaultService }] = await Promise.all([
        import('../services/diary-local-history.service'),
        import('./vault.ipc')
      ])
      const matchedVault = vaultService
        .getAllVaults()
        .find(
          (v) =>
            v.name === parsed.vaultDirName ||
            sanitizeVaultDirectoryName(v.name) === parsed.vaultDirName
        )
      const vaultId = matchedVault?.id || deriveLegacyVaultId(parsed.vaultDirName)
      await diaryLocalHistoryService.captureRawMarkdownSnapshot({
        vaultId,
        dateStr: parsed.dateKey,
        rawMarkdown,
        reason: source === 'manual-merge' ? 'sync-conflict' : 'cloud-sync',
        contentSource: target === 's3' ? source : undefined
      })
    } catch (err) {
      logger.warn('[IncrementalSync] Failed to capture synced diary content source', {
        relPath,
        source,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
}

export async function createSyncService(config: S3SyncConfig): Promise<IIncrementalSyncService> {
  if (process.env.AINOTE_CLOUD_LAB === '1' && config.target !== 'baishou-cloud')
    throw new Error('此测试版仅支持官方云同步')
  const personalBuild =
    (
      baishouCloudSessionStore as unknown as { isPersonalBuild?: () => boolean }
    ).isPersonalBuild?.() === true
  if (!personalBuild) {
    // 自用版：凭据与密钥只能来自当前会话，不把渲染层/配置里的值注入易失凭据（核心会优先采用它们做密钥投影）
    if (config.cloudAccessToken !== undefined) {
      volatileCloudCredentials.cloudAccessToken = config.cloudAccessToken
    }
    if (config.cloudRefreshToken !== undefined) {
      volatileCloudCredentials.cloudRefreshToken = config.cloudRefreshToken
    }
    if (config.cloudDekHex !== undefined) {
      volatileCloudCredentials.cloudDekHex = config.cloudDekHex
    }
  }

  const syncRoot = await pathService.getRootDirectory()
  const syncMetaDir = path.join(syncRoot, '.baishou')
  const deviceId = await resolveDesktopDeviceId(syncMetaDir)

  const client = createConfiguredSyncClient(config)
  client.setVaultPath(syncRoot)

  const { getVersionManager, getRawDataSourceManager } =
    await import('../services/raw-data-source.runtime')
  syncService = new ThreeWaySyncService(
    pathService,
    client,
    deviceId,
    getVersionManager(),
    () => getRawDataSourceManager(),
    captureDesktopDiaryBeforeSyncOverwrite,
    createDesktopDiaryAfterSyncWriteHook(config.target)
  )

  const logDir = path.join(syncMetaDir, 'sync-log')
  logService = new NotifyingOperationLogService(logDir)

  const gitService = getGitService()

  orchestrator = new SyncOrchestrator(syncService, logService, gitService, deviceId)

  return syncService
}

export async function refreshActiveBaiShouCloudSyncServiceIfNeeded(): Promise<void> {
  if (!syncService) return
  try {
    const cfg = await syncService.getConfig()
    if (cfg.target === 'baishou-cloud') {
      const refreshed = await createSyncService({
        ...cfg,
        cloudApiBaseUrl: cfg.cloudApiBaseUrl || baishouCloudSessionStore.getApiBaseUrl()
      })
      await refreshed.getConfig()
    }
  } catch {
    // ignore when vault/syncRoot is not yet initialized
  }
}

export function resetSyncService() {
  syncService = null
  orchestrator = null
  logService = null
  volatileCloudCredentials = {}
}
