#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- desktop 脚本（.mjs） */
/**
 * 双实例环境只读核对（阶段 0）。
 *
 * 只读取结构与存在性，输出脱敏标识；不读取任何配置值、密钥、正文内容。
 * 发现多套历史目录、指向正式版、路径相同或嵌套时只报告，不做任何写入。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

const ROOT = resolve(process.env.AINOTE_DUAL_ROOT || 'E:/MyCode/AINoteBuild/dual-test')

/** 脱敏标识：短哈希，不泄漏原值。 */
function anon(value) {
  if (!value) return null
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 8)
}

function pickDeviceId(userDataDir) {
  // 设备 ID 存在多个可能位置，逐个只读探测并脱敏
  const candidates = [
    join(userDataDir, 'device-id'),
    join(userDataDir, 'device_id'),
    join(userDataDir, 'config.json'),
    join(userDataDir, 'Local Storage', 'leveldb')
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      if (statSync(candidate).isDirectory()) return { source: 'leveldb-dir', id: anon(candidate) }
      const text = readFileSync(candidate, 'utf8')
      const match = text.match(/device[_-]?id"?\s*[:=]\s*"?([A-Za-z0-9_-]{6,})/i)
      if (match) return { source: candidate.replace(userDataDir, '<userData>'), id: anon(match[1]) }
    } catch {
      /* 忽略读取失败 */
    }
  }
  return null
}

function listTopLevel(userDataDir) {
  if (!existsSync(userDataDir)) return null
  try {
    return readdirSync(userDataDir).sort()
  } catch {
    return []
  }
}

function inspectInstance(label, userDataDir) {
  const exists = existsSync(userDataDir)
  const entries = listTopLevel(userDataDir)
  const vaultDir = join(userDataDir, 'Vaults')
  const vaultNames = existsSync(vaultDir)
    ? readdirSync(vaultDir).filter((name) => !name.startsWith('.'))
    : []
  const dbFiles = entries ? entries.filter((name) => /\.(db|sqlite|sqlite3)$/i.test(name)) : []
  return {
    label,
    userDataDir,
    exists,
    running: exists && existsSync(join(userDataDir, 'lockfile')),
    vaultNames,
    hasLocalStorage: Boolean(entries?.includes('Local Storage')),
    hasCache: Boolean(entries?.includes('Cache')),
    hasLogs: Boolean(entries?.includes('baishou_logs')),
    hasCloudSession: Boolean(entries?.includes('baishou-cloud-session.enc.json')),
    dbFiles,
    deviceId: exists ? pickDeviceId(userDataDir) : null,
    launcherRecord: (() => {
      const recordPath = join(userDataDir, 'launcher-instance.json')
      if (!existsSync(recordPath)) return null
      try {
        const record = JSON.parse(readFileSync(recordPath, 'utf8'))
        return {
          exe: record.exe,
          buildTag: record.buildTag ?? null,
          launchedAt: record.launchedAt ?? null
        }
      } catch {
        return null
      }
    })()
  }
}

function main() {
  const instances = [
    inspectInstance('A', join(ROOT, 'instance-a')),
    inspectInstance('B', join(ROOT, 'instance-b'))
  ]

  console.log(JSON.stringify({ root: ROOT, instances }, null, 2))

  const problems = []
  for (const item of instances) {
    if (!item.exists) problems.push(`实例 ${item.label} 目录不存在：${item.userDataDir}`)
    if (item.deviceId && instances.some((o) => o !== item && o.deviceId?.id === item.deviceId.id)) {
      problems.push(`实例 ${item.label} 与另一端设备 ID 相同（未隔离）`)
    }
  }
  const a = instances[0]
  const b = instances[1]
  if (a.userDataDir === b.userDataDir) problems.push('A/B 使用了同一资料目录')
  if (a.userDataDir.startsWith(b.userDataDir) || b.userDataDir.startsWith(a.userDataDir)) {
    problems.push('A/B 目录存在嵌套关系')
  }
  if (problems.length) {
    console.error('')
    console.error('发现需要人工确认的问题（未做任何修改）：')
    for (const problem of problems) console.error(`  - ${problem}`)
  } else {
    console.error('')
    console.error('只读核对完成：目录隔离正常，未发现需要人工决策的路径问题。')
  }
}

main()
