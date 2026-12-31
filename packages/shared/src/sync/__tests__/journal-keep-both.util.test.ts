import { describe, expect, it } from 'vitest'
import { mergeJournalKeepBoth } from '../journal-merge.util'

describe('mergeJournalKeepBoth', () => {
  it('公共标题与公共段落各只出现一次', () => {
    const local = '# 同步验证 0824J\n\n基准段落 0824J\n\nA 端追加 0824J\n'
    const remote = '# 同步验证 0824J\n\n基准段落 0824J\n\nB 端追加 0824J\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged.match(/# 同步验证 0824J/g)).toHaveLength(1)
    expect(merged.match(/基准段落 0824J/g)).toHaveLength(1)
    expect(merged).toContain('A 端追加 0824J')
    expect(merged).toContain('B 端追加 0824J')
  })

  it('只写一个 front matter，双方都改标题时取本地标题', () => {
    const local = '---\ntitle: 本地标题\n---\n\n正文\n'
    const remote = '---\ntitle: 云端标题\n---\n\n正文\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged.match(/---/g)).toHaveLength(2)
    expect(merged.match(/title:/g)).toHaveLength(1)
    expect(merged).toContain('title: 本地标题')
    expect(merged).toContain('正文')
  })

  it('保留缩进与空行', () => {
    const local = '# 标题\n\n- 第一项\n  - 嵌套\n\n结尾\n'
    const remote = '# 标题\n\n- 第一项\n  - 嵌套\n\n云端结尾\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged).toContain('  - 嵌套')
    expect(merged).toContain('- 第一项')
    expect(merged).toContain('结尾')
    expect(merged).toContain('云端结尾')
    expect(merged.match(/# 标题/g)).toHaveLength(1)
  })

  it('合法重复段落不丢', () => {
    const local = '重复段\n\n重复段\n\n本地新增\n'
    const remote = '重复段\n\n重复段\n\n云端新增\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged.match(/重复段/g)).toHaveLength(2)
    expect(merged).toContain('本地新增')
    expect(merged).toContain('云端新增')
  })

  it('两端内容相同时结果与原文一致', () => {
    const text = '# 标题\n\n第一段\n\n第二段\n'
    expect(mergeJournalKeepBoth(text, text)).toBe(text)
  })

  it('同一段内共同首行只保留一次，双方不同的行各保留一次', () => {
    const local = '12 月 25 日\n本地写的一行\n'
    const remote = '12 月 25 日\n云端写的一行\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged.match(/12 月 25 日/g)).toHaveLength(1)
    expect(merged).toContain('本地写的一行')
    expect(merged).toContain('云端写的一行')
  })

  it('段内没有共同首尾行时两版整段都保留', () => {
    const local = '本地第一行\n本地第二行\n'
    const remote = '云端第一行\n云端第二行\n'
    const merged = mergeJournalKeepBoth(local, remote)
    expect(merged).toContain('本地第一行\n本地第二行')
    expect(merged).toContain('云端第一行\n云端第二行')
  })
})
