import { beforeEach, it, expect, vi } from 'vitest'
import { s3DeviceState } from '@baishou/shared'
import { registerS3Editor, flushS3Editors } from '../mobile-s3-events'

const mocks = vi.hoisted(() => ({
  values: new Map<string, string>(),
  registered: vi.fn(async () => false),
  register: vi.fn(),
  unregister: vi.fn(),
  define: vi.fn()
}))
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }))
vi.mock('expo-task-manager', () => ({
  defineTask: mocks.define,
  isTaskRegisteredAsync: mocks.registered
}))
vi.mock('expo-background-task', () => ({
  registerTaskAsync: mocks.register,
  unregisterTaskAsync: mocks.unregister
}))
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (key: string) => mocks.values.get(key),
    setItem: async (key: string, value: string) => mocks.values.set(key, value)
  }
}))
import {
  mobileDeviceKey,
  pendingKey,
  backgroundS3Check,
  scheduleS3Background,
  setLiveS3Check
} from '../mobile-s3-background'
beforeEach(() => {
  mocks.values.clear()
  setLiveS3Check()
  vi.clearAllMocks()
})
it('设备未对齐或用户关闭后台任务时不注册', async () => {
  const state = s3DeviceState('trial')
  state.preferences.enabled = true
  state.preferences.background = true
  await scheduleS3Background(state)
  expect(mocks.register).not.toHaveBeenCalled()
  state.aligned = true
  await scheduleS3Background(state)
  expect(mocks.register).toHaveBeenCalledWith(expect.any(String), { minimumInterval: 30 })
  mocks.registered.mockResolvedValueOnce(true)
  state.preferences.enabled = false
  await scheduleS3Background(state)
  expect(mocks.unregister).toHaveBeenCalledOnce()
})
it('后台唤醒先写待办，复用热启动任务，暂停后不触发', async () => {
  const state = s3DeviceState('trial')
  state.preferences.enabled = true
  state.preferences.background = true
  state.aligned = true
  state.phase = 'idle'
  const check = vi.fn(async () => {
    expect(mocks.values.get(pendingKey)).toBe('trial')
  })
  setLiveS3Check(check)
  mocks.values.set(mobileDeviceKey, JSON.stringify(state))
  await backgroundS3Check()
  state.phase = 'review'
  mocks.values.set(mobileDeviceKey, JSON.stringify(state))
  await backgroundS3Check()
  expect(check).toHaveBeenCalledOnce()
})
it('活跃编辑器未能落盘时禁止继续，卸载后释放', async () => {
  const unregister = registerS3Editor(async () => false)
  expect(await flushS3Editors()).toBe(false)
  unregister()
  expect(await flushS3Editors()).toBe(true)
})
