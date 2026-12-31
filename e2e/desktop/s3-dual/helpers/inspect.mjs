import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 只读核查：本地资料目录中是否已包含指定内容（数据层是否已同步）。 */
export function localVaultContains(userDataDir, needle) {
  const vaultRoot = join(userDataDir, 'Vaults')
  const stack = [vaultRoot]
  while (stack.length) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!/\.(md|json|txt)$/i.test(entry.name)) continue
      try {
        const text = readFileSync(full, 'utf8')
        if (text.includes(needle)) return { found: true, file: full }
      } catch {
        /* 读取失败不视为命中 */
      }
    }
  }
  return { found: false, file: null }
}

/** 读取界面上 S3 自动同步状态文本（状态行是 role="status" 元素）。 */
export async function readS3StatusText(window) {
  return window.evaluate(() => {
    const nodes = [...document.querySelectorAll('[role="status"]')]
    return nodes
      .map((el) => (el.textContent || '').replace(/\s+/g, ' ').trim())
      .filter((text) => text.length > 0)
      .join(' | ')
      .slice(0, 400)
  })
}

/** 只读核查：读取该实例的同步滚动日志（已脱敏字段，deviceId 为随机匿名 ID）。 */
export function readSyncLogs(userDataDir) {
  const logDir = join(userDataDir, 'Vaults', '.baishou', 'sync-log')
  let names = []
  try {
    names = readdirSync(logDir)
  } catch {
    return []
  }
  const logs = []
  for (const name of names) {
    const file = join(logDir, name)
    try {
      logs.push({
        file: name,
        mtime: statSync(file).mtime.toISOString(),
        ...JSON.parse(readFileSync(file, 'utf8'))
      })
    } catch {
      /* 忽略损坏的日志文件 */
    }
  }
  return logs.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
}
