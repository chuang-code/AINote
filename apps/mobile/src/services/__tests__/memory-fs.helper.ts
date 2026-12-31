import type { IFileSystem } from '@baishou/core-mobile'

/**
 * 内存文件系统：按完整路径保存文本内容，供冲突、核对与历史测试共用。
 *
 * rename 刻意模拟 Android 沙盒的 Expo File.move（Kotlin moveTo）：
 * 目标已存在时抛 FileAlreadyExistsException，而不是像桌面那样直接覆盖。
 * 早期版本用 Map.set 静默覆盖，漏掉了真机上「第二次写入全部失败」的差异。
 */
export function memoryFs(files: Map<string, string>): IFileSystem {
  const enoent = (p: string) => Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
  const existsError = (p: string) =>
    Object.assign(new Error(`FileAlreadyExistsException ${p}`), { code: 'E_FILE_EXISTS' })
  const api = {
    exists: async (p: string) => files.has(p),
    mkdir: async () => {},
    readFile: async (p: string) => {
      const value = files.get(p)
      if (value === undefined) throw enoent(p)
      return value
    },
    writeFile: async (p: string, data: string) => {
      files.set(p, data)
    },
    unlink: async (p: string) => {
      files.delete(p)
    },
    readdir: async (dir: string) => {
      const prefix = dir.endsWith('/') ? dir : `${dir}/`
      return [...files.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
    },
    stat: async () => ({ size: 0, mtimeMs: 0 }),
    rename: async (from: string, to: string) => {
      const value = files.get(from)
      if (value === undefined) throw enoent(from)
      if (files.has(to)) throw existsError(to)
      files.set(to, value)
      files.delete(from)
    },
    rm: async (p: string) => {
      for (const key of [...files.keys()]) {
        if (key === p || key.startsWith(`${p}/`)) files.delete(key)
      }
    },
    appendFile: async () => {},
    copyFile: async () => {}
  }
  return api as unknown as IFileSystem
}
