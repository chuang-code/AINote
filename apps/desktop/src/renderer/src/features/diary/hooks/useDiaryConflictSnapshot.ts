import { useEffect, useState } from 'react'
import type { S3PendingItem } from '@baishou/shared'
import type { DiaryHistoryConflictSnapshot } from '@baishou/ui'

/**
 * 读取某篇未解决冲突的云端快照，供普通历史版本页顶部固定展示。
 *
 * 快照只用于查看，不作为可恢复版本：来源（当前云端对象 / 本机保存的可校验副本）、
 * 获取时间与是否过期都要如实标注；读不到时明确说明未获取，不能空白或冒充已备份。
 */
export function useDiaryConflictSnapshot(
  item: S3PendingItem | undefined
): DiaryHistoryConflictSnapshot | null {
  const [snapshot, setSnapshot] = useState<DiaryHistoryConflictSnapshot | null>(null)
  const path = item?.path
  const remoteHash = item?.remote?.hash ?? ''

  useEffect(() => {
    if (!path) {
      setSnapshot(null)
      return undefined
    }
    let cancelled = false
    setSnapshot({ path, remoteSource: 'unavailable' })
    void (async () => {
      try {
        const content = await window.api.incrementalSync.s3ConflictContent(path)
        if (cancelled) return
        setSnapshot({
          path,
          remoteContent: content.remote,
          remoteSource: content.remoteFromCopy ? 'copy' : 'live',
          fetchedAt: content.remoteFromCopy ? content.remoteCopyAt : Date.now(),
          stale: Boolean(remoteHash && content.remoteHash && content.remoteHash !== remoteHash)
        })
      } catch (err) {
        if (cancelled) return
        setSnapshot({
          path,
          remoteSource: 'unavailable',
          error: err instanceof Error ? err.message : String(err)
        })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [path, remoteHash])

  return path ? snapshot : null
}
