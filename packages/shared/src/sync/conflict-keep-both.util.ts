/**
 * 人工裁决「保留两段」时，按对象类型安全地生成合并内容。
 *
 * 聊天 JSON 必须按消息 id 求并集，日记按段落逐块取值，
 * 其余（设置、二进制、未知类型）不能盲目拼接，改为带说明地保留两版。
 */
import { isJournalSyncPath, mergeJournalKeepBoth } from './journal-merge.util'
import { isSessionJsonSyncPath, mergeSessionJsonPayloads } from './session-json-merge.util'

export type ConflictContentKind = 'journal' | 'session' | 'text' | 'binary'

export interface KeepBothResult {
  kind: ConflictContentKind
  /** 合并后的内容（可直接写回文件） */
  text: string
  /** 给用户看的说明，说明这份内容是怎么来的 */
  notice?: string
}

/** 判断冲突对象的类型 */
export function classifyConflictContent(filePath: string): ConflictContentKind {
  const normalized = filePath.replace(/\\/g, '/')
  if (isJournalSyncPath(normalized)) return 'journal'
  if (isSessionJsonSyncPath(normalized)) return 'session'
  if (/\.(json|txt|md|markdown|log|csv|ya?ml)$/i.test(normalized)) return 'text'
  return 'binary'
}

function looksBinary(text: string): boolean {
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)
}

/** 两版内容之间插入的可读分隔说明 */
export function keepBothSeparator(label: string): string {
  return `--- ${label} ---`
}

/**
 * 生成「保留两段」的内容。
 *
 * @param filePath 冲突对象在库中的相对路径
 * @param local 本地版本内容
 * @param remote 远端版本内容
 */
export function buildKeepBothContent(
  filePath: string,
  local: string,
  remote: string,
  labels?: { local?: string; remote?: string }
): KeepBothResult {
  const kind = classifyConflictContent(filePath)
  const remoteLabel = labels?.remote ?? '云端版本'

  if (kind === 'journal') {
    return {
      kind,
      text: mergeJournalKeepBoth(local, remote),
      notice: '已按段落合并：未冲突的段落只保留一份，两端各自改写的内容都保留。'
    }
  }

  if (kind === 'session') {
    try {
      const merged = mergeSessionJsonPayloads(
        JSON.parse(local) as unknown,
        JSON.parse(remote) as unknown
      )
      if (merged) {
        return {
          kind,
          text: `${JSON.stringify(merged.merged, null, 2)}\n`,
          notice: `已按消息 id 合并聊天记录：本地独有 ${merged.keptLocalOnly} 条，云端并入 ${merged.addedRemoteOnly} 条。`
        }
      }
    } catch {
      // 结构不合法时退回带说明的两版保留
    }
    return {
      kind,
      text: `${local.trimEnd()}\n\n${keepBothSeparator(remoteLabel)}\n${remote.trimEnd()}\n`,
      notice: '聊天记录结构无法安全合并，已保留两版内容，请人工确认后保存。'
    }
  }

  if (kind === 'text') {
    if (looksBinary(local) || looksBinary(remote)) {
      return {
        kind: 'binary',
        text: `${local.trimEnd()}\n\n${keepBothSeparator(remoteLabel)}\n${remote.trimEnd()}\n`,
        notice: '文件包含无法解析的字符，已保留两版内容，请人工确认后保存。'
      }
    }
    return {
      kind,
      text: `${local.trimEnd()}\n\n${keepBothSeparator(remoteLabel)}\n${remote.trimEnd()}\n`,
      notice: '已保留两版内容，请人工确认后保存。'
    }
  }

  return {
    kind: 'binary',
    text: `${local.trimEnd()}\n\n${keepBothSeparator(remoteLabel)}\n${remote.trimEnd()}\n`,
    notice: '该文件不是可解析的文本，已保留两版内容，请人工确认后保存。'
  }
}
