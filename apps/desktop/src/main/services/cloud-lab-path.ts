import { app } from 'electron'
import { existsSync, realpathSync } from 'fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'

/** Never adopt a production workspace from copied settings or a directory picker. */
export function checkCloudLabRoot(path: string): string {
  if (process.env.AINOTE_CLOUD_LAB !== '1' && process.env.AINOTE_ISOLATED_TEST !== '1') return path
  if (!path) return path
  const home = app.getPath('userData')
  const allowed = (base: string, target: string): boolean => {
    const rel = relative(base, target)
    return !!rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
  }
  const target = resolve(path)
  const error = '测试版仅允许在独立测试数据目录内创建工作区'
  if (!allowed(home, target)) throw new Error(error)
  let existing = target
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  if (existing !== home && !allowed(realpathSync(home), realpathSync(existing)))
    throw new Error(error)
  return target
}
