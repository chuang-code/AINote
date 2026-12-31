/**
 * HTTP 上传/下载（Expo 专用，不参与 vault 目录 mkdir）。
 * uploadAsync / downloadAsync 尚无新版 File API 等价物，继续走 legacy 子路径。
 */
import * as ExpoFS from 'expo-file-system/legacy'
import { toFileUri } from './android-external-fs'

export const FileSystemUploadType = ExpoFS.FileSystemUploadType

export const uploadAsync = ExpoFS.uploadAsync

/**
 * legacy downloadAsync 只对带 scheme 的 URI 授予写权限：
 * 传入无 scheme 的绝对路径会被判为只读并抛 "Location '...' isn't writable."。
 * 目标路径在本项目内统一是磁盘绝对路径（如 /data/user/0/<pkg>/files/...），
 * 这里补齐 file:// 前缀后再交给原生层。
 */
export function downloadAsync(
  url: string,
  fileUri: string,
  options?: ExpoFS.DownloadOptions
): Promise<ExpoFS.FileSystemDownloadResult> {
  return ExpoFS.downloadAsync(url, toFileUri(fileUri), options)
}
