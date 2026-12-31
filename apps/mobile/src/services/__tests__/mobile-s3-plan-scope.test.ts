import { describe, expect, it } from 'vitest'
import {
  buildIncrementalSyncPlanMergeResult,
  buildIncrementalSyncPlanPreview,
  finalizeIncrementalSyncManifest,
  isDeviceLocalSyncPath,
  type SyncManifest
} from '@baishou/shared'
import { collectDeviceLocalPaths, scopeMobilePlanDecisions } from '../mobile-s3-sync.util'

const t0 = 1_700_000_000_000

// 截图里的五条路径：四条本机专属 + 一篇被挂起的日记；另加一条正常业务 JSONL 作为对照。
const registry = 'vault_registry.json'
const graphNodes = 'Personal/Graph/nodes/2026-12.jsonl'
const graphEdges = 'Personal/Graph/edges/2026-12.jsonl'
const graphExtract = 'Personal/Graph/extract-state/2026-12.jsonl'
const heldDiary = 'Personal/Journals/2026/12/2026-12-31.md'
const businessJsonl = 'Personal/Sessions/2026/12/session-1.jsonl'
const deviceLocalPaths = [registry, graphNodes, graphEdges, graphExtract]

function manifest(files: Record<string, { hash: string; lastModified?: number; size?: number }>) {
  return {
    version: 2,
    deviceId: 'dev-mobile',
    updatedAt: t0,
    files: Object.fromEntries(
      Object.entries(files).map(([path, entry]) => [
        path,
        { hash: entry.hash, lastModified: entry.lastModified ?? t0, size: entry.size ?? 64 }
      ])
    )
  } as unknown as SyncManifest
}

describe('手动同步预览：本机专属文件与挂起对象', () => {
  const ancestor = manifest({
    [registry]: { hash: 'h-registry-base' },
    [graphNodes]: { hash: 'h-nodes-base' },
    [graphEdges]: { hash: 'h-edges-base' },
    [graphExtract]: { hash: 'h-extract-base' },
    [heldDiary]: { hash: 'h-diary-base' },
    [businessJsonl]: { hash: 'h-session-base' }
  })

  // 本机：注册表与两个 Graph 索引被改写（否则会变成上传），日记与业务 JSONL 也改了。
  const local = manifest({
    [registry]: { hash: 'h-registry-local', lastModified: t0 + 10_000 },
    [graphNodes]: { hash: 'h-nodes-local', lastModified: t0 + 10_000 },
    [graphEdges]: { hash: 'h-edges-base' },
    [graphExtract]: { hash: 'h-extract-base' },
    [heldDiary]: { hash: 'h-diary-local', lastModified: t0 + 10_000 },
    [businessJsonl]: { hash: 'h-session-local', lastModified: t0 + 10_000 }
  })

  // 云端：注册表与 Graph 节点被改写（否则会变成下载），Graph 边已被删（否则会变成删除本机文件），
  // 日记也被电脑改写（两端都改过）。
  const remote = manifest({
    [registry]: { hash: 'h-registry-remote', lastModified: t0 + 20_000 },
    [graphNodes]: { hash: 'h-nodes-remote', lastModified: t0 + 20_000 },
    [graphExtract]: { hash: 'h-extract-remote', lastModified: t0 + 20_000 },
    [heldDiary]: { hash: 'h-diary-remote', lastModified: t0 + 20_000 },
    [businessJsonl]: { hash: 'h-session-base' }
  })

  const buildPlan = () => {
    const deviceLocal = collectDeviceLocalPaths(local, remote, ancestor)
    const heldPaths = new Set([heldDiary])
    const { decisions: rawDecisions } = buildIncrementalSyncPlanMergeResult(
      local,
      remote,
      ancestor,
      ancestor,
      {
        ignoreDeleteRemotePaths: deviceLocal,
        protectDiaryConflicts: true
      }
    )
    const decisions = scopeMobilePlanDecisions({
      decisions: rawDecisions,
      deviceLocalPaths: deviceLocal,
      heldPaths
    })
    return { deviceLocal, heldPaths, rawDecisions, decisions }
  }

  it('四条本机专属路径既不传输也不删除', () => {
    const { deviceLocal, rawDecisions, decisions } = buildPlan()
    expect([...deviceLocal].sort()).toEqual([...deviceLocalPaths].sort())
    for (const path of deviceLocalPaths) {
      expect(isDeviceLocalSyncPath(path)).toBe(true)
      expect(decisions.some((d) => d.filePath === path)).toBe(false)
    }
    // 未加保护时，云端删掉 Graph 边会变成「删除本机文件」；本轮必须拦掉。
    expect(rawDecisions.find((d) => d.filePath === graphEdges)?.type).toBe('delete-local')
    expect(decisions.some((d) => d.type === 'delete-local' || d.type === 'delete-remote')).toBe(
      false
    )
  })

  it('挂起的日记不进入计划，既不算上传也不算下载', () => {
    const { decisions } = buildPlan()
    expect(decisions.some((d) => d.filePath === heldDiary)).toBe(false)
  })

  it('正常业务 JSONL 不被排除，仍按上传处理', () => {
    const { decisions } = buildPlan()
    const session = decisions.find((d) => d.filePath === businessJsonl)
    expect(session?.type).toBe('upload')
  })

  it('预览的数量与字节只含真正会传输的对象，与实际执行一致', () => {
    const { decisions } = buildPlan()
    const preview = buildIncrementalSyncPlanPreview({
      decisions,
      registeredVaults: ['Personal'],
      diskVaultNames: ['Personal'],
      activeVaultName: 'Personal'
    })

    expect(preview.changeCount).toBe(1)
    expect(preview.items.map((item) => item.filePath)).toEqual([businessJsonl])
    expect(preview.totalDownloadBytes).toBe(0)

    // 实际执行只看这批决策：上传 1、下载 0、删除 0，与预览一致。
    const executed = {
      uploaded: decisions.filter((d) => d.type === 'upload').map((d) => d.filePath),
      downloaded: decisions.filter((d) => d.type === 'download').map((d) => d.filePath),
      deleted: decisions.filter((d) => d.type === 'delete-local' || d.type === 'delete-remote')
        .length
    }
    expect(executed).toEqual({ uploaded: [businessJsonl], downloaded: [], deleted: 0 })
    expect(preview.items.filter((item) => item.action === 'upload').length).toBe(
      executed.uploaded.length
    )
  })

  it('收尾清单不写入本机专属文件，也不产生删除记录，云端遗留条目原样保留', () => {
    const { deviceLocal, decisions } = buildPlan()
    const finalManifest = finalizeIncrementalSyncManifest({
      scanned: local,
      baselineRemote: remote,
      decisions,
      deviceId: 'dev-mobile',
      nowMs: t0 + 60_000,
      skipDecisionPaths: deviceLocal
    })

    expect(Object.keys(finalManifest.files)).not.toContain(graphEdges)
    expect(finalManifest.removed?.[graphEdges]).toBeUndefined()
    expect(finalManifest.files[registry]?.hash).toBe('h-registry-remote')
    expect(finalManifest.files[graphNodes]?.hash).toBe('h-nodes-remote')
    expect(finalManifest.files[businessJsonl]?.hash).toBe('h-session-local')
  })
})
