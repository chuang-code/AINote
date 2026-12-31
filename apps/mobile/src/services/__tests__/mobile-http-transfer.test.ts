import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('i18next', () => {
  const i18n = {
    t: (_key: string, fallback?: string) => fallback ?? _key,
    use() {
      return this
    },
    init() {
      return this
    },
    changeLanguage: async () => {}
  }
  return { default: i18n }
})

vi.mock('expo-baishou-server', () => ({
  isExternalStorageNativeAvailable: () => false,
  isLocalFsNativeAvailable: () => false
}))

const downloadAsyncMock = vi.fn().mockResolvedValue({ status: 200 })

vi.mock('expo-file-system/legacy', () => ({
  FileSystemUploadType: { BINARY_CONTENT: 0 },
  uploadAsync: vi.fn(),
  downloadAsync: (...args: unknown[]) => downloadAsyncMock(...args)
}))

import { downloadAsync } from '../mobile-http-transfer'

describe('mobile-http-transfer downloadAsync', () => {
  beforeEach(() => {
    downloadAsyncMock.mockClear()
  })

  it('把无 scheme 的磁盘路径补齐为 file:// URI', async () => {
    await downloadAsync('https://example.com/a.md', '/data/user/0/com.ainote.s3test/files/a.md')
    expect(downloadAsyncMock).toHaveBeenCalledWith(
      'https://example.com/a.md',
      'file:///data/user/0/com.ainote.s3test/files/a.md',
      undefined
    )
  })

  it('已是 file:// URI 时不重复拼接', async () => {
    await downloadAsync('https://example.com/a.md', 'file:///data/user/0/pkg/files/a.md')
    expect(downloadAsyncMock).toHaveBeenCalledWith(
      'https://example.com/a.md',
      'file:///data/user/0/pkg/files/a.md',
      undefined
    )
  })
})
