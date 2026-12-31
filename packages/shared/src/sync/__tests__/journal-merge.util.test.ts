import { describe, expect, it } from 'vitest'
import {
  diffJournalParagraphs,
  isJournalSyncPath,
  mergeJournalText,
  selectJournalMergeBase,
  splitJournalParagraphs
} from '../journal-merge.util'

describe('isJournalSyncPath', () => {
  it('识别日记文件', () => {
    expect(isJournalSyncPath('Personal/Journals/2026/12/2026-12-24.md')).toBe(true)
    expect(isJournalSyncPath('默认小窝\\Journals\\2026\\12\\2026-12-24.md')).toBe(true)
  })

  it('排除其它文件', () => {
    expect(isJournalSyncPath('Personal/Sessions/abc.json')).toBe(false)
    expect(isJournalSyncPath('Personal/Journals/2026/12/notes.md')).toBe(false)
  })
})

describe('splitJournalParagraphs', () => {
  it('按空行切段', () => {
    expect(splitJournalParagraphs('第一段\n\n第二段\n第三行\n\n第三段')).toEqual([
      '第一段',
      '第二段\n第三行',
      '第三段'
    ])
  })
})

describe('mergeJournalText', () => {
  const base = '原始段落\n\n第二段'

  it('只有一端改动时采用该端内容', () => {
    const result = mergeJournalText(base, '原始段落\n\n第二段\n\n本地新增', '原始段落\n\n第二段')
    expect(result.conflicts).toBe(0)
    expect(result.text).toContain('本地新增')
    expect(result.text).not.toContain('远端新增')
  })

  it('两端改动不同段落时两段都保留', () => {
    const result = mergeJournalText(
      base,
      '原始段落\n\n第二段\n\n本地新增',
      '原始段落\n\n第二段\n\n远端新增'
    )
    expect(result.conflicts).toBe(0)
    expect(result.text).toContain('本地新增')
    expect(result.text).toContain('远端新增')
  })

  it('两端改成同一内容时不产生冲突', () => {
    const result = mergeJournalText(
      base,
      '原始段落\n\n第二段\n\n共同新增',
      '原始段落\n\n第二段\n\n共同新增'
    )
    expect(result.conflicts).toBe(0)
    expect(result.text.match(/共同新增/g)).toHaveLength(1)
  })

  it('两端改动同一段时两版都保留并计为冲突', () => {
    const result = mergeJournalText(
      '原始段落\n\n第二段',
      '原始段落\n\n本地版本',
      '原始段落\n\n远端版本'
    )
    expect(result.conflicts).toBe(1)
    expect(result.text).toContain('本地版本')
    expect(result.text).toContain('远端版本')
  })

  it('合并结果与「谁是本地」无关，两端得到完全相同的内容', () => {
    const local = '原始段落\n\n第二段\n\n本地新增'
    const remote = '原始段落\n\n第二段\n\n远端版本'
    const forward = mergeJournalText(base, local, remote)
    const backward = mergeJournalText(base, remote, local)
    expect(forward.text).toBe(backward.text)
    expect(forward.conflicts).toBe(backward.conflicts)
  })
})

describe('selectJournalMergeBase', () => {
  it('取两端正文都包含、段落最多的那份候选', () => {
    const picked = selectJournalMergeBase(
      [
        { hash: 'h2', text: '第一段\n\n共同段' },
        { hash: 'h1', text: '第一段' }
      ],
      '第一段\n\n共同段\n\n本地新增',
      '第一段\n\n共同段\n\n远端新增'
    )
    expect(picked?.hash).toBe('h2')
  })

  it('候选都不在两端正文里时返回 null，交人工处理', () => {
    const picked = selectJournalMergeBase(
      [{ hash: 'h1', text: '另一篇日记' }],
      '第一段\n\n本地新增',
      '第一段\n\n远端新增'
    )
    expect(picked).toBeNull()
  })

  it('祖先 hash 精确命中时优先采用，即便某一端整段改写', () => {
    const picked = selectJournalMergeBase(
      [
        { hash: 'h2', text: '第一段\n\n第二段' },
        { hash: 'h1', text: '第一段' }
      ],
      '第一段\n\n本地改写',
      '第一段\n\n远端改写',
      'h2'
    )
    expect(picked?.hash).toBe('h2')
  })
})

describe('diffJournalParagraphs', () => {
  it('一端段落更多时列出另一端剩余段落', () => {
    const rows = diffJournalParagraphs('标题\n\nA 端改写', '标题\n\nA 端改写\n\n云端多的一段')
    expect(rows.map((row) => row.type)).toEqual(['same', 'same', 'rightOnly'])
    expect(rows[2]?.right).toBe('云端多的一段')
  })

  it('左端更长时列出左端剩余段落', () => {
    const rows = diffJournalParagraphs('标题\n\n本地多的一段', '标题')
    expect(rows.map((row) => row.type)).toEqual(['same', 'leftOnly'])
    expect(rows[1]?.left).toBe('本地多的一段')
  })

  it('同段改写时给出对照行', () => {
    const rows = diffJournalParagraphs('标题\n\nA 端改写', '标题\n\nB 端改写')
    expect(rows.map((row) => row.type)).toEqual(['same', 'changed'])
    expect(rows[1]?.left).toBe('A 端改写')
    expect(rows[1]?.right).toBe('B 端改写')
  })
})
