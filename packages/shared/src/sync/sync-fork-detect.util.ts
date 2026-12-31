/**
 * 会话分叉检测：两端各自在同一会话里追加了不同消息时，
 * 仅靠「哈希不同 + 祖先一致」无法区分「对端更新」与「对端分叉」。
 * 直接按哈希覆盖会静默丢掉本端消息，因此这里按消息 ID 集合比较，
 * 两端各自存在对方没有的消息即判定为分叉，交由人工处理。
 */

export interface SyncForkInfo {
  /** 本端独有（远端没有）的消息 ID */
  localOnly: string[]
  /** 远端独有（本端没有）的消息 ID */
  remoteOnly: string[]
}

interface SessionLike {
  messages?: { id?: unknown; isSummary?: unknown }[]
}

function readMessageIds(bytes: Uint8Array): string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const messages = (parsed as SessionLike).messages
  if (!Array.isArray(messages)) return null
  const ids: string[] = []
  for (const message of messages) {
    // 摘要消息由各端独立生成，ID 天然不同，不参与分叉判定。
    if (message?.isSummary === true) continue
    const id = message?.id
    if (typeof id === 'string' && id) ids.push(id)
  }
  return ids
}

/**
 * 判断本地与远端内容是否为「分叉」关系。
 * 只有两端各自都有对方没有的消息时才判定为分叉；
 * 一方是另一方的超集属于正常推进（对端只是还没拿到新消息）。
 */
export function detectSyncContentFork(
  localBytes: Uint8Array,
  remoteBytes: Uint8Array
): SyncForkInfo | null {
  const localIds = readMessageIds(localBytes)
  const remoteIds = readMessageIds(remoteBytes)
  if (!localIds || !remoteIds) return null
  const remoteSet = new Set(remoteIds)
  const localSet = new Set(localIds)
  const localOnly = localIds.filter((id) => !remoteSet.has(id))
  const remoteOnly = remoteIds.filter((id) => !localSet.has(id))
  if (!localOnly.length || !remoteOnly.length) return null
  return { localOnly, remoteOnly }
}
