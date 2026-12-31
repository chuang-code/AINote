import { describe, expect, it } from 'vitest'
import { mergeDiaryHistoryVersions } from '../diary-history-merge.util'

describe('历史版本正文来源透传', () => {
  it('本地快照的正文来源原样带到合并结果', () => {
    const merged = mergeDiaryHistoryVersions(
      [
        {
          id: 'local:1',
          createdAt: '2026-12-24T10:00:00.000Z',
          sizeBytes: 10,
          reason: 'before-edit',
          contentSource: 'local-edit'
        },
        {
          id: 'local:2',
          createdAt: '2026-12-24T09:00:00.000Z',
          sizeBytes: 12,
          reason: 'sync-conflict',
          contentSource: 'manual-merge'
        }
      ],
      []
    )
    expect(merged.map((item) => item.contentSource)).toEqual(['local-edit', 'manual-merge'])
  })

  it('只有云端版本或老记录时保持缺省，界面显示来源未知', () => {
    const merged = mergeDiaryHistoryVersions(
      [
        {
          id: 'local:legacy',
          createdAt: '2026-12-24T08:00:00.000Z',
          sizeBytes: 8,
          reason: 'legacy'
        }
      ],
      [
        {
          id: 'cloud:abc::v1',
          createdAt: '2026-12-24T07:00:00.000Z',
          sizeBytes: 6
        }
      ]
    )
    expect(merged).toHaveLength(2)
    for (const item of merged) expect(item.contentSource).toBeUndefined()
  })
})
