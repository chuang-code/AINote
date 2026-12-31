import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Background from 'expo-background-task'
import * as TaskManager from 'expo-task-manager'
import { Platform } from 'react-native'
import {
  selfHostedScope,
  SYNC_CONFIG_FILENAME,
  type S3State,
  checkSelfHostedS3Remote
} from '@baishou/shared'

const task = 'ainote.self-hosted-s3.v1'
export const mobileDeviceKey = 'ainote.s3.device.v1'
export const pendingKey = task + '.pending'
let liveCheck: (() => Promise<void>) | undefined
export function setLiveS3Check(check?: () => Promise<void>): void {
  liveCheck = check
}
export async function readS3Device(): Promise<S3State | undefined> {
  const raw = await AsyncStorage.getItem(mobileDeviceKey)
  if (!raw) return
  try {
    return JSON.parse(raw) as S3State
  } catch {
    return
  }
}

// 冷启动的 Headless JS 没有编辑器、会话管理器和数据库，仅读取远端元数据，恢复前台后补齐。
export async function backgroundS3Check(): Promise<void> {
  const s = await readS3Device()
  if (
    !s?.aligned ||
    !s.preferences.enabled ||
    !s.preferences.background ||
    ['auth', 'review', 'failed'].includes(s.phase)
  )
    return
  await AsyncStorage.setItem(pendingKey, s.scope)
  if (liveCheck) {
    await liveCheck()
    return
  }
  const { createMobileFileSystem } = await import('./mobile-file-system')
  const { MobileStoragePathService } = await import('./path.service')
  const { normalizeVaultConfig } = await import('./mobile-incremental-sync-config.util')
  const fs = createMobileFileSystem()
  const paths = new MobileStoragePathService(fs)
  const root = await paths.getRootDirectory()
  const config = normalizeVaultConfig(
    JSON.parse(await fs.readFile(root + '/' + SYNC_CONFIG_FILENAME))
  )
  const scope = selfHostedScope(
    config,
    JSON.stringify([
      root,
      await paths.getLocalActiveVaultId(),
      await paths.getActiveVaultNameForContext()
    ])
  )
  if (scope === s.scope) await checkSelfHostedS3Remote(config)
}
if (Platform.OS === 'android') {
  TaskManager.defineTask(task, async () => {
    try {
      await backgroundS3Check()
      return Background.BackgroundTaskResult.Success
    } catch {
      return Background.BackgroundTaskResult.Failed
    }
  })
}
let queue = Promise.resolve()
export function scheduleS3Background(state: S3State): Promise<void> {
  if (Platform.OS !== 'android') return Promise.resolve()
  const { background, enabled, backgroundMinutes } = state.preferences
  queue = queue
    .catch(() => {})
    .then(async () => {
      if (await TaskManager.isTaskRegisteredAsync(task)) await Background.unregisterTaskAsync(task)
      if (state.aligned && enabled && background)
        await Background.registerTaskAsync(task, { minimumInterval: backgroundMinutes })
    })
  return queue
}
