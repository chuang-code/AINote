/**
 * 仅本机有效、不参与自建 S3 同步的路径。
 *
 * 1. `vault_registry.json` 记录的是各设备自己的绝对目录与当前选择，
 *    每台机器写出的内容都不同。参与同步会形成
 *    「下载 → 改写 → 上传 → 对方再下载」的无限循环，
 *    并把某一端的本机路径写到另一端。
 * 2. `Graph/**` 是从日记/会话抽取出来的派生索引，各设备本地重建，
 *    内容随抽取时间变化，参与同步同样会自激。
 *
 * 这些路径只在自建 S3 目标下排除，不影响官方云与 WebDAV 的既有行为。
 */
export function isDeviceLocalSyncPath(relPath: string): boolean {
  const rel = relPath.replace(/\\/g, '/')
  if (rel === 'vault_registry.json') return true
  return /(^|\/)Graph\//.test(rel)
}

/** 从同步清单中剔除仅本机有效的条目。 */
export function filterDeviceLocalSyncPaths<T>(
  entries: Record<string, T>,
  isDeviceLocal: (relPath: string) => boolean = isDeviceLocalSyncPath
): Record<string, T> {
  const result: Record<string, T> = {}
  for (const [key, value] of Object.entries(entries)) {
    if (isDeviceLocal(key)) continue
    result[key] = value
  }
  return result
}
