import { isSessionJsonSyncPath } from './session-json-merge.util'

export type SyncPathCategory = 'journal' | 'session' | 'config' | 'attachment' | 'other'

export interface SyncPathDisplay {
  category: SyncPathCategory
  /** 分组标题，如「日记」「伙伴对话」「配置」 */
  group: string
  /** 用户可读名称，如「2026 年 12 月 24 日」 */
  title: string
  /** 列表中展示的一行文本 */
  label: string
}

const CATEGORY_GROUP: Record<SyncPathCategory, string> = {
  journal: '日记',
  session: '伙伴对话',
  config: '配置',
  attachment: '附件',
  other: '其他'
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\//, '')
}

function journalTitle(fileName: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})\.md$/.exec(fileName)
  if (!match) return fileName
  const [, year, month, day] = match
  return `${year} 年 ${Number(month)} 月 ${Number(day)} 日`
}

/** 同步路径 → 用户可读名称（分类 + 标题），避免把 JSON 路径直接暴露给用户。 */
export function describeSyncPathForUser(path: string): SyncPathDisplay {
  const rel = normalize(path)
  const segments = rel.split('/')
  const base = segments[segments.length - 1] ?? rel

  if (/^Journals?\//.test(rel) || /\.md$/i.test(base)) {
    return {
      category: 'journal',
      group: CATEGORY_GROUP.journal,
      title: journalTitle(base),
      label: `日记 · ${journalTitle(base)}`
    }
  }
  if (isSessionJsonSyncPath(rel) || /\/Sessions\/[^/]+\.json$/.test(`/${rel}`)) {
    const id = base.replace(/\.json$/i, '')
    const short = id.slice(-6)
    return {
      category: 'session',
      group: CATEGORY_GROUP.session,
      title: `标识末 6 位 ${short}`,
      label: `伙伴对话 · 标识末 6 位 ${short}`
    }
  }
  if (rel.includes('/.baishou/settings/') || rel.startsWith('.baishou/settings/')) {
    const module = base.replace(/\.json$/i, '')
    return {
      category: 'config',
      group: CATEGORY_GROUP.config,
      title: module,
      label: `配置 · ${module}`
    }
  }
  if (rel.includes('/Attachments/') || rel.startsWith('Attachments/')) {
    return {
      category: 'attachment',
      group: CATEGORY_GROUP.attachment,
      title: base,
      label: `附件 · ${base}`
    }
  }
  return {
    category: 'other',
    group: CATEGORY_GROUP.other,
    title: base,
    label: `其他 · ${base}`
  }
}
