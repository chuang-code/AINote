/**
 * 同日日记的三方合并。
 *
 * 两端各自在同一天的日记里写内容时，整文件覆盖会丢掉一端。
 * 这里以「上一次同步后的共同祖先」为基准做段落级三方合并：
 * - 只有一端改动的段落直接采用；
 * - 两端改动互不重叠时各自保留；
 * - 两端改动了同一段落时两版都保留，并计为冲突，交由界面做人工取舍。
 */

/** 日记文件路径：`<Vault>/Journals/YYYY/MM/YYYY-MM-DD.md` */
export function isJournalSyncPath(filePath: string): boolean {
  return /(?:^|\/)\d{4}-\d{2}-\d{2}\.md$/i.test(filePath.replace(/\\/g, '/'))
}

/**
 * 日记正文：Journals 目录下的 Markdown。
 *
 * 除日期命名的文件外，自定义文件名的日记同样属于用户正文，
 * 冲突时必须走合并或挂起，不能按设备时钟或云端对象时间覆盖。
 */
export function isDiaryContentSyncPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  if (/\/Journals\//i.test(normalized) && /\.md$/i.test(normalized)) return true
  return isJournalSyncPath(normalized)
}

/** 按空行切段，保留段内换行 */
export function splitJournalParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

/** 把段落数组还原成文本；空数组得到空串 */
export function joinJournalParagraphs(paragraphs: string[]): string {
  return paragraphs.join('\n\n')
}

interface Hunk {
  /** 共同祖先中被替换的段落区间 [start, end) */
  start: number
  end: number
  /** 替换成的新段落 */
  lines: string[]
}

/**
 * 用最长公共子序列求 base → other 的替换块。
 * 日记段落数量有限，O(n·m) 的动态规划足够。
 */
function computeHunks(base: string[], other: string[]): Hunk[] {
  const n = base.length
  const m = other.length
  // lcs[i][j]：base[i..] 与 other[j..] 的最长公共子序列长度
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        base[i] === other[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const hunks: Hunk[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === other[j]) {
      i += 1
      j += 1
      continue
    }
    const start = i
    const lines: string[] = []
    while (i < n || j < m) {
      if (i < n && j < m && base[i] === other[j]) break
      if (j < m && (i >= n || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
        lines.push(other[j]!)
        j += 1
      } else if (i < n) {
        i += 1
      } else {
        break
      }
    }
    hunks.push({ start, end: i, lines })
  }
  return hunks
}

export interface JournalMergeResult {
  /** 合并后的正文 */
  text: string
  /** 合并后的段落数组 */
  paragraphs: string[]
  /** 两端改动同一段落的冲突数量 */
  conflicts: number
}

export interface JournalDiffRow {
  /** same：两端一致；changed：同一位置的段落被两端改写；leftOnly/rightOnly：仅一端存在 */
  type: 'same' | 'changed' | 'leftOnly' | 'rightOnly'
  left?: string
  right?: string
}

/**
 * 段落级差异，用于把「本地」与「云端」两版日记并排展示给用户裁决。
 */
export function diffJournalParagraphs(left: string, right: string): JournalDiffRow[] {
  const a = splitJournalParagraphs(left)
  const b = splitJournalParagraphs(right)
  const n = a.length
  const m = b.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  // 找出两端一致的锚点，其余段落按位置配成差异行。
  const rows: JournalDiffRow[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      rows.push({ type: 'same', left: a[i], right: b[j] })
      i += 1
      j += 1
      continue
    }
    // 一端先用尽时，另一端剩下的段落整段列出；不推进指针会在这里死循环。
    if (i >= n) {
      for (; j < m; j += 1) rows.push({ type: 'rightOnly', right: b[j] })
      continue
    }
    if (j >= m) {
      for (; i < n; i += 1) rows.push({ type: 'leftOnly', left: a[i] })
      continue
    }
    const startI = i
    const startJ = j
    while (i < n && j < m && a[i] !== b[j]) {
      const skipLeft = lcs[i + 1]![j]!
      const skipRight = lcs[i]![j + 1]!
      // 两端跳过同样多的内容时，说明是同一段被两端各自改写：左右一起推进，
      // 才会被配成一行「本地版本 / 云端版本」的对照，而不是拆成两行单边内容。
      if (skipLeft > skipRight) i += 1
      else if (skipRight > skipLeft) j += 1
      else {
        i += 1
        j += 1
      }
    }
    const leftBlock = a.slice(startI, i)
    const rightBlock = b.slice(startJ, j)
    const height = Math.max(leftBlock.length, rightBlock.length)
    for (let k = 0; k < height; k += 1) {
      const l = leftBlock[k]
      const r = rightBlock[k]
      if (l !== undefined && r !== undefined) rows.push({ type: 'changed', left: l, right: r })
      else if (l !== undefined) rows.push({ type: 'leftOnly', left: l })
      else rows.push({ type: 'rightOnly', right: r })
    }
  }
  return rows
}

/**
 * 一端的段落是否完整包含另一端的段落。
 *
 * 只用来判断「一端只是在另一端基础上继续写」还是「两端各改各的」：
 * 段落集合包含关系成立时，两端内容兼容；否则说明同一段被改写过，
 * 没有共同祖先时不能猜，只能交人工处理。
 */ export function isJournalParagraphSuperset(maybeSuperset: string, other: string): boolean {
  const counts = new Map<string, number>()
  for (const part of splitJournalParagraphs(maybeSuperset)) {
    counts.set(part, (counts.get(part) ?? 0) + 1)
  }
  for (const part of splitJournalParagraphs(other)) {
    const remaining = counts.get(part) ?? 0
    if (remaining === 0) return false
    counts.set(part, remaining - 1)
  }
  return true
}

/**
 * 两端日记内容是否兼容（其中一端只是另一端的推进）。
 */
export function isJournalContentCompatible(left: string, right: string): boolean {
  return isJournalParagraphSuperset(left, right) || isJournalParagraphSuperset(right, left)
}

export interface JournalMergeBaseCandidate {
  /** 内容哈希 */
  hash: string
  /** 候选祖先正文 */
  text: string
}

/** needle 的段落是否按顺序出现在 haystack 中（子序列判定） */
function isParagraphSubsequence(needle: string[], haystack: string[]): boolean {
  let matched = 0
  for (const item of haystack) {
    if (matched < needle.length && needle[matched] === item) matched += 1
  }
  return matched === needle.length
}

/**
 * 从候选共同祖先里挑出最适合当合并基准的一份。
 *
 * 优先用祖先条目 hash 精确命中的候选：它就是上一次同步后的内容，
 * 即便某一端把某一段整段改写，也依然是正确的合并基准。
 * 没有精确命中时退回启发式：取同时按顺序出现在本地与远端正文里、段落最多的那份。
 * 找不到任何可用候选时返回 null，调用方应转人工处理而不是猜。
 */
export function selectJournalMergeBase(
  candidates: JournalMergeBaseCandidate[],
  local: string,
  remote: string,
  ancestorHash?: string
): JournalMergeBaseCandidate | null {
  if (ancestorHash) {
    const exact = candidates.find((candidate) => candidate.hash === ancestorHash)
    if (exact) return exact
  }
  const localParts = splitJournalParagraphs(local)
  const remoteParts = splitJournalParagraphs(remote)
  let best: JournalMergeBaseCandidate | null = null
  let bestLength = -1
  for (const candidate of candidates) {
    const parts = splitJournalParagraphs(candidate.text)
    if (parts.length <= bestLength) continue
    if (!isParagraphSubsequence(parts, localParts)) continue
    if (!isParagraphSubsequence(parts, remoteParts)) continue
    best = candidate
    bestLength = parts.length
  }
  return best
}

/**
 * 段落级三方合并。
 *
 * @param base 共同祖先正文（没有祖先时传空串）
 * @param local 本地正文
 * @param remote 远端正文
 */
export function mergeJournalText(base: string, local: string, remote: string): JournalMergeResult {
  const baseParts = splitJournalParagraphs(base)
  const localParts = splitJournalParagraphs(local)
  const remoteParts = splitJournalParagraphs(remote)
  const localHunks = computeHunks(baseParts, localParts)
  const remoteHunks = computeHunks(baseParts, remoteParts)

  // 把两侧的改动块按祖先区间归并成互不重叠的改动区
  const regions: {
    start: number
    end: number
    local?: string[]
    remote?: string[]
  }[] = []
  const push = (start: number, end: number, side: 'local' | 'remote', lines: string[]): void => {
    const last = regions[regions.length - 1]
    if (last && last.end === start && (side === 'local' ? last.local : last.remote) === undefined) {
      if (side === 'local') last.local = lines
      else last.remote = lines
      last.end = end
      return
    }
    regions.push({
      start,
      end,
      ...(side === 'local' ? { local: lines } : { remote: lines })
    })
  }
  const ordered = [
    ...localHunks.map((h) => ({ hunk: h, side: 'local' as const })),
    ...remoteHunks.map((h) => ({ hunk: h, side: 'remote' as const }))
  ].sort((a, b) => a.hunk.start - b.hunk.start || a.hunk.end - b.hunk.end)
  for (const item of ordered) {
    const last = regions[regions.length - 1]
    if (last && item.hunk.start < last.end) {
      // 改动区间重叠：并入同一改动区，两侧都保留
      last.end = Math.max(last.end, item.hunk.end)
      if (item.side === 'local') last.local = item.hunk.lines
      else last.remote = item.hunk.lines
      continue
    }
    push(item.hunk.start, item.hunk.end, item.side, item.hunk.lines)
  }

  const merged: string[] = []
  let conflicts = 0
  let cursor = 0
  for (const region of regions) {
    for (let i = cursor; i < region.start; i += 1) merged.push(baseParts[i] ?? '')
    cursor = Math.max(cursor, region.end)
    if (region.local && region.remote) {
      const localText = region.local.join('\n\n')
      const remoteText = region.remote.join('\n\n')
      if (localText === remoteText) {
        merged.push(...region.local)
      } else if (region.end > region.start) {
        // 双方改写了同一段祖先内容：两版都保留，计为冲突。
        conflicts += 1
        const variants = [localText, remoteText].sort()
        merged.push(...variants.flatMap((variant) => variant.split('\n\n')))
      } else {
        /**
         * 双方在同一位置各自新增内容：取并集，同一段只保留一次。
         * 两端各自合并必须得到完全相同的文件，所以顺序按内容定序，不看谁是本地。
         */
        const variants = [region.local, region.remote].sort((a, b) =>
          a.join('\n\n') <= b.join('\n\n') ? -1 : 1
        )
        const seen = new Set<string>()
        for (const variant of variants) {
          for (const line of variant) {
            if (seen.has(line)) continue
            seen.add(line)
            merged.push(line)
          }
        }
      }
    } else if (region.local) {
      merged.push(...region.local)
    } else if (region.remote) {
      merged.push(...region.remote)
    }
  }
  for (let i = cursor; i < baseParts.length; i += 1) merged.push(baseParts[i] ?? '')

  return {
    text: joinJournalParagraphs(merged),
    paragraphs: merged,
    conflicts
  }
}

/** 带原始缩进与前置空行数的段落 */
export interface JournalRawParagraph {
  /** 段落原文，保留缩进 */
  text: string
  /** 该段落之前连续空行的行数（0 表示文件开头） */
  blankBefore: number
}

/**
 * 按空行切段，但保留每段的原始缩进与前置空行数。
 *
 * 人工裁决「保留两段」时必须原样保留用户写下的缩进与空行，
 * 因此这里不能用 {@link splitJournalParagraphs}（它会 trim 掉缩进）。
 */
export function splitJournalRawParagraphs(text: string): JournalRawParagraph[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: JournalRawParagraph[] = []
  let current: string[] = []
  let pendingBlanks = 0
  const flush = (): void => {
    if (current.length === 0) return
    blocks.push({ text: current.join('\n'), blankBefore: pendingBlanks })
    current = []
    pendingBlanks = 0
  }
  for (const line of lines) {
    if (line.trim() === '') {
      if (current.length > 0) {
        flush()
        pendingBlanks = 1
      } else {
        pendingBlanks += 1
      }
      continue
    }
    current.push(line)
  }
  flush()
  return blocks
}

/** 段落前后对比的一行，保留原始缩进 */
export interface JournalRawDiffRow {
  type: 'same' | 'changed' | 'leftOnly' | 'rightOnly'
  left?: JournalRawParagraph
  right?: JournalRawParagraph
}

/**
 * 段落级差异（保留原始缩进）。
 *
 * 与 {@link diffJournalParagraphs} 同样的配对规则，但两侧是原始段落，
 * 供「保留两段」逐块取值，避免整篇拼接导致公共标题重复出现。
 */
export function diffJournalRawParagraphs(left: string, right: string): JournalRawDiffRow[] {
  const a = splitJournalRawParagraphs(left)
  const b = splitJournalRawParagraphs(right)
  const at = a.map((p) => p.text.trim())
  const bt = b.map((p) => p.text.trim())
  const n = at.length
  const m = bt.length
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i]![j] =
        at[i] === bt[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!)
    }
  }
  const rows: JournalRawDiffRow[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && at[i] === bt[j]) {
      rows.push({ type: 'same', left: a[i], right: b[j] })
      i += 1
      j += 1
      continue
    }
    if (i >= n) {
      for (; j < m; j += 1) rows.push({ type: 'rightOnly', right: b[j] })
      continue
    }
    if (j >= m) {
      for (; i < n; i += 1) rows.push({ type: 'leftOnly', left: a[i] })
      continue
    }
    const startI = i
    const startJ = j
    while (i < n && j < m && at[i] !== bt[j]) {
      const skipLeft = lcs[i + 1]![j]!
      const skipRight = lcs[i]![j + 1]!
      if (skipLeft > skipRight) i += 1
      else if (skipRight > skipLeft) j += 1
      else {
        i += 1
        j += 1
      }
    }
    const leftBlock = a.slice(startI, i)
    const rightBlock = b.slice(startJ, j)
    const height = Math.max(leftBlock.length, rightBlock.length)
    for (let k = 0; k < height; k += 1) {
      const l = leftBlock[k]
      const r = rightBlock[k]
      if (l && r) rows.push({ type: 'changed', left: l, right: r })
      else if (l) rows.push({ type: 'leftOnly', left: l })
      else if (r) rows.push({ type: 'rightOnly', right: r })
    }
  }
  return rows
}

/** 拆出 YAML front matter 与正文 */
export function splitJournalFrontMatter(text: string): { meta: string | null; body: string } {
  const normalized = text.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { meta: null, body: normalized }
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) return { meta: null, body: normalized }
  const after = normalized.indexOf('\n', end + 1)
  if (after < 0) return { meta: null, body: normalized }
  const meta = normalized.slice(4, end).replace(/^\n+/, '').replace(/\s+$/, '')
  const body = normalized.slice(after + 1).replace(/^\n+/, '')
  return { meta, body }
}

/** 取出 front matter 里的 title 值 */
export function journalFrontMatterTitle(meta: string | null): string | null {
  if (!meta) return null
  const match = /^title:\s*(.*)$/m.exec(meta)
  return match ? match[1]!.trim() : null
}

/**
 * 同一位置被两端各改一段时，输出哪些段落。
 *
 * 只有两端首尾行完全相同（能确定共同前后文）时才按行合并：共同行只留一份，
 * 双方不同的行各留一份，中间内容不做任何去重。
 * 首尾都没有共同行时无法判断是改写还是巧合，照旧两版整段都保留，由用户在预览里编辑。
 */
function mergeChangedRawParagraphs(
  left: JournalRawParagraph,
  right: JournalRawParagraph
): JournalRawParagraph[] {
  const leftLines = left.text.split('\n')
  const rightLines = right.text.split('\n')
  let prefix = 0
  while (
    prefix < leftLines.length &&
    prefix < rightLines.length &&
    leftLines[prefix] === rightLines[prefix]
  ) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < leftLines.length - prefix &&
    suffix < rightLines.length - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix += 1
  }
  if (prefix === 0 && suffix === 0) return [left, right]
  const leftMiddle = leftLines.slice(prefix, leftLines.length - suffix)
  const rightMiddle = rightLines.slice(prefix, rightLines.length - suffix)
  if (leftMiddle.length === 0 && rightMiddle.length === 0) return [left, right]
  const lines = [
    ...leftLines.slice(0, prefix),
    ...leftMiddle,
    ...rightMiddle,
    ...leftLines.slice(leftLines.length - suffix)
  ]
  return [{ text: lines.join('\n'), blankBefore: left.blankBefore }]
}

/**
 * 「保留两段」：按段落差异逐块取值，两端内容都留下，公共部分只出现一次。
 *
 * - 未冲突的段落只保留一份；
 * - 两端各自改写的段落两版都保留（本地在前、云端在后），段内共同的首尾行只留一份；
 * - 只在一端出现的段落保留该端；
 * - front matter 只写一份；两端都改了标题时单独取本地的标题，不重复标题行；
 * - 保留原有段落顺序、缩进与空行；不按整篇字符串去重，合法重复照旧保留。
 */
export function mergeJournalKeepBoth(local: string, remote: string): string {
  const localParts = splitJournalFrontMatter(local)
  const remoteParts = splitJournalFrontMatter(remote)

  let meta = localParts.meta ?? remoteParts.meta
  if (localParts.meta && remoteParts.meta && localParts.meta !== remoteParts.meta) {
    // 两端都改了 front matter：标题单独取一端的值，绝不写两份标题。
    const localTitle = journalFrontMatterTitle(localParts.meta)
    const remoteTitle = journalFrontMatterTitle(remoteParts.meta)
    meta =
      !localTitle && remoteTitle
        ? `${localParts.meta}\ntitle: ${remoteTitle}`.trim()
        : localParts.meta
  }

  const rows = diffJournalRawParagraphs(localParts.body, remoteParts.body)
  const blocks: JournalRawParagraph[] = []
  const emit = (para: JournalRawParagraph | undefined): void => {
    if (!para) return
    blocks.push({
      text: para.text,
      blankBefore: blocks.length === 0 ? 0 : Math.max(1, para.blankBefore)
    })
  }
  for (const row of rows) {
    if (row.type === 'same') {
      emit(row.left)
      continue
    }
    if (row.type === 'changed') {
      if (row.left && row.right) {
        for (const para of mergeChangedRawParagraphs(row.left, row.right)) emit(para)
      } else {
        emit(row.left)
        emit(row.right)
      }
    } else if (row.type === 'leftOnly') emit(row.left)
    else emit(row.right)
  }

  let body = ''
  blocks.forEach((block, index) => {
    if (index === 0) {
      body = block.text
      return
    }
    body += `${'\n'.repeat(block.blankBefore + 1)}${block.text}`
  })

  const head = meta ? `---\n${meta}\n---\n\n` : ''
  const tail = /\n$/.test(local) || /\n$/.test(remote) ? '\n' : ''
  return `${head}${body}${tail}`
}
