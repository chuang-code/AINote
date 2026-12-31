/**
 * 会话（聊天）JSON 的三端合并。
 *
 * 会话文件是「每会话一个 JSON 快照」，两端并发发言时整文件 LWW 会直接丢掉对方的消息。
 * 这里按消息 id 求并集，保证任何一侧的消息都不会被静默丢弃。
 */

export interface SessionJsonMergeResult {
  merged: Record<string, unknown>
  /** 本地独有、被保留的消息数 */
  keptLocalOnly: number
  /** 远端独有、被并入的消息数 */
  addedRemoteOnly: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** `<Vault>/Sessions/<sessionId>.json`（排除冷分片 `<sessionId>.part-0001.json`） */
export function isSessionJsonSyncPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  if (/\.part-\d+\.json$/i.test(normalized)) return false
  return /(^|\/)Sessions\/[^/]+\.json$/i.test(normalized)
}

function toTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
    const numeric = Number(value)
    if (Number.isFinite(numeric)) return numeric
  }
  return 0
}

function messageTime(message: Record<string, unknown>): number {
  return toTimestamp(
    message.createdAt ?? message.created_at ?? message.timestamp ?? message.updatedAt ?? 0
  )
}

function messageOrder(message: Record<string, unknown>, fallback: number): number {
  const raw = message.orderIndex ?? message.order_index
  const num = Number(raw)
  return Number.isFinite(num) ? num : fallback
}

function stableKey(message: Record<string, unknown>): string {
  const id = typeof message.id === 'string' ? message.id.trim() : ''
  if (id) return `id:${id}`
  try {
    return `raw:${JSON.stringify(message)}`
  } catch {
    return `raw:${String(message)}`
  }
}

/** 稳定的序列化，用于「与本地/远端无关」的确定性比较。 */
function canonicalJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

/**
 * 两侧都有同一条记录且无法按时间分出胜负时，按内容定序取一条。
 * 合并结果必须与「哪一侧是本地」无关，否则两端各自合并会得到不同文件，
 * 之后每轮同步都会重新判定成分叉。
 */
function preferDeterministic<T>(a: T, b: T): T {
  return canonicalJson(a) <= canonicalJson(b) ? a : b
}

// 两台设备可能从同一序号开始各写一轮。先从各自原始列表提取归属，
// 否则合并后仅靠时间无法区分交叉生成的回复。
function groupCloudTurns(messages: unknown[], sources: readonly unknown[][]): unknown[] {
  const rows = messages.filter(isPlainObject)
  if (!rows.every((row) => typeof row.id === 'string' && row.id.trim())) return messages
  const byKey = new Map(rows.map((row) => [stableKey(row), row]))
  const parents = new Map<string, string>()
  for (const source of sources) {
    let user: string | undefined
    for (const row of source) {
      if (!isPlainObject(row)) continue
      const key = stableKey(row)
      if (row.role === 'user') user = key
      else if (user && (row.role === 'assistant' || row.role === 'tool')) {
        const previous = parents.get(key)
        if (!previous || user < previous) parents.set(key, user)
      }
    }
  }
  const groups = new Map<string, Record<string, unknown>[]>()
  for (const row of rows) {
    const key = parents.get(stableKey(row)) ?? stableKey(row)
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const left = byKey.get(a)!
    const right = byKey.get(b)!
    return (
      messageOrder(left, 0) - messageOrder(right, 0) ||
      messageTime(left) - messageTime(right) ||
      (a < b ? -1 : a > b ? 1 : 0)
    )
  })
  let next = rows.length ? messageOrder(rows[0]!, 0) : 0
  return keys.flatMap((key) => {
    const root = byKey.get(key)!
    return [root, ...groups.get(key)!.filter((row) => row !== root)].map((row) => {
      const orderIndex = Math.max(next, messageOrder(row, next))
      next = orderIndex + 1
      return { ...row, orderIndex, ...('order_index' in row ? { order_index: orderIndex } : {}) }
    })
  })
}

/** 合并两侧消息列表：同 id 取较新的一条，无 id 的按内容去重。 */
export function mergeSessionMessages(
  localMessages: readonly unknown[],
  remoteMessages: readonly unknown[]
): { messages: unknown[]; keptLocalOnly: number; addedRemoteOnly: number } {
  const merged = new Map<string, { message: unknown; time: number; order: number }>()
  let keptLocalOnly = 0
  let addedRemoteOnly = 0

  const put = (message: unknown, side: 'local' | 'remote'): void => {
    if (!isPlainObject(message)) return
    const key = stableKey(message)
    const time = messageTime(message)
    const existing = merged.get(key)
    if (!existing) {
      // 没有 orderIndex 时统一按 0 处理：数组下标随两侧排列不同，
      // 用它排序会让两端合并出不同的顺序。
      merged.set(key, { message, time, order: messageOrder(message, 0) })
      if (side === 'local') keptLocalOnly += 1
      else addedRemoteOnly += 1
      return
    }
    // 同一 id 的消息：取时间较新的一条；时间相同时按内容定序，两端结果一致。
    const winner =
      time > existing.time
        ? message
        : time < existing.time
          ? existing.message
          : preferDeterministic(existing.message, message)
    const winnerOrder = winner === message ? messageOrder(message, 0) : existing.order
    merged.set(key, { message: winner, time: Math.max(time, existing.time), order: winnerOrder })
  }

  localMessages.forEach((message) => put(message, 'local'))
  remoteMessages.forEach((message) => put(message, 'remote'))

  const list = [...merged.entries()]
    .sort((a, b) => {
      const orderDiff = a[1].order - b[1].order
      if (orderDiff !== 0) return orderDiff
      // 两端各自推进 orderIndex，合并后可能出现相同序号，此时按时间先后交错排列。
      if (a[1].time !== b[1].time) return a[1].time - b[1].time
      // 最后按稳定键定序，保证两端得到完全相同的消息顺序。
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
    })
    .map(([, value]) => value.message)

  return { messages: list, keptLocalOnly, addedRemoteOnly }
}

/** 冷分片元数据按 part 求并集；同 part 取消息覆盖范围更大的一份。 */
function mergeColdShards(localShards: unknown, remoteShards: unknown): unknown[] | undefined {
  const collect = (value: unknown): Map<number, Record<string, unknown>> => {
    const map = new Map<number, Record<string, unknown>>()
    if (!Array.isArray(value)) return map
    for (const item of value) {
      if (!isPlainObject(item)) continue
      const part = Number(item.part)
      if (!Number.isFinite(part)) continue
      const prev = map.get(part)
      if (!prev) {
        map.set(part, item)
        continue
      }
      const span = (shard: Record<string, unknown>): number =>
        Number(shard.maxOrderIndex ?? 0) - Number(shard.minOrderIndex ?? 0)
      map.set(part, span(item) > span(prev) ? item : prev)
    }
    return map
  }
  const local = collect(localShards)
  const remote = collect(remoteShards)
  if (local.size === 0 && remote.size === 0) return undefined
  const span = (shard: Record<string, unknown>): number =>
    Number(shard.maxOrderIndex ?? 0) - Number(shard.minOrderIndex ?? 0)
  const parts = new Set([...local.keys(), ...remote.keys()])
  return [...parts]
    .sort((a, b) => a - b)
    .map((part) => {
      const localPart = local.get(part)
      const remotePart = remote.get(part)
      if (!localPart) return remotePart!
      if (!remotePart) return localPart
      if (span(localPart) > span(remotePart)) return localPart
      if (span(remotePart) > span(localPart)) return remotePart
      return preferDeterministic(localPart, remotePart)
    })
}

/** 压缩快照按 createdAt 求并集，避免一侧的快照被整文件覆盖丢掉。 */
function mergeSnapshots(localSnapshots: unknown, remoteSnapshots: unknown): unknown[] | undefined {
  if (!Array.isArray(localSnapshots) && !Array.isArray(remoteSnapshots)) return undefined
  const key = (snapshot: Record<string, unknown>): string =>
    String(snapshot.id ?? `${snapshot.createdAt ?? ''}:${snapshot.messageCount ?? ''}`)
  const merged = new Map<string, Record<string, unknown>>()
  for (const snapshot of Array.isArray(localSnapshots) ? localSnapshots : []) {
    if (isPlainObject(snapshot)) merged.set(key(snapshot), snapshot)
  }
  for (const snapshot of Array.isArray(remoteSnapshots) ? remoteSnapshots : []) {
    if (!isPlainObject(snapshot)) continue
    const k = key(snapshot)
    const prev = merged.get(k)
    if (!prev) {
      merged.set(k, snapshot)
      continue
    }
    const localTime = toTimestamp(prev.createdAt)
    const remoteTime = toTimestamp(snapshot.createdAt)
    if (remoteTime > localTime) merged.set(k, snapshot)
    else if (remoteTime < localTime) merged.set(k, prev)
    else merged.set(k, preferDeterministic(prev, snapshot))
  }
  return [...merged.entries()]
    .sort((a, b) => {
      const timeDiff = toTimestamp(a[1].createdAt) - toTimestamp(b[1].createdAt)
      if (timeDiff !== 0) return timeDiff
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
    })
    .map(([, value]) => value)
}

/**
 * 合并两侧会话 JSON。结构不合法时返回 null，由调用方退回原有覆盖策略。
 */
export function mergeSessionJsonPayloads(
  local: unknown,
  remote: unknown,
  options: { groupChatTurns?: boolean } = {}
): SessionJsonMergeResult | null {
  if (!isPlainObject(local) || !isPlainObject(remote)) return null
  const localMessages = Array.isArray(local.messages) ? local.messages : []
  const remoteMessages = Array.isArray(remote.messages) ? remote.messages : []
  if (!Array.isArray(local.messages) || !Array.isArray(remote.messages)) return null

  const { messages, keptLocalOnly, addedRemoteOnly } = mergeSessionMessages(
    localMessages,
    remoteMessages
  )

  const localUpdatedAt = toTimestamp(local.updatedAt ?? local.updated_at ?? 0)
  const remoteUpdatedAt = toTimestamp(remote.updatedAt ?? remote.updated_at ?? 0)

  /**
   * 顶层字段：两侧都有且不同时取 updatedAt 更新的一侧；两侧 updatedAt 相同则按内容定序。
   * 键序按字典序固定，避免两端合并出的 JSON 键顺序不同导致哈希不同。
   */
  const merged: Record<string, unknown> = {}
  const allKeys = new Set([...Object.keys(local), ...Object.keys(remote)])
  for (const key of [...allKeys].sort()) {
    if (key === 'messages' || key === 'coldShards' || key === 'snapshots') continue
    const inLocal = key in local
    const inRemote = key in remote
    if (!inLocal) {
      merged[key] = remote[key]
      continue
    }
    if (!inRemote) {
      merged[key] = local[key]
      continue
    }
    if (canonicalJson(local[key]) === canonicalJson(remote[key])) {
      merged[key] = local[key]
      continue
    }
    if (localUpdatedAt !== remoteUpdatedAt) {
      merged[key] = localUpdatedAt > remoteUpdatedAt ? local[key] : remote[key]
      continue
    }
    merged[key] = preferDeterministic(local[key], remote[key])
  }
  merged.messages = options.groupChatTurns
    ? groupCloudTurns(messages, [localMessages, remoteMessages])
    : messages

  const coldShards = mergeColdShards(local.coldShards, remote.coldShards)
  if (coldShards) merged.coldShards = coldShards

  const snapshots = mergeSnapshots(local.snapshots, remote.snapshots)
  if (snapshots) merged.snapshots = snapshots

  return { merged, keptLocalOnly, addedRemoteOnly }
}
