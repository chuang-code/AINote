import { app } from 'electron'
import { existsSync, realpathSync } from 'fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'

/** Only the legacy cloud lab harness confines its workspaces. */
export function checkCloudLabRoot(path: string): string {
  if (process.env.AINOTE_CLOUD_LAB !== '1') return path
  if (!path) return path
  const home = app.getPath('userData')
  const allowed = (base: string, target: string): boolean => {
    const rel = relative(base, target)
    return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
  }
  const target = resolve(path)
  const error = '旧版 CloudLab-Data 测试环境仅允许在独立测试数据目录内创建工作区'
  if (!allowed(home, target)) throw new Error(error)
  let existing = target
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  if (existing !== home && !allowed(realpathSync(home), realpathSync(existing)))
    throw new Error(error)
  return target
}
