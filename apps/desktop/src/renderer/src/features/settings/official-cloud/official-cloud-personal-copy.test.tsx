import React from 'react'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { enablePersonalUiCopyOverlay } from '@baishou/shared'
import { OfficialCloudLoginHeroSection } from './OfficialCloudLoginHeroSection'

const FORBIDDEN_MARKERS = [
  '官方',
  '会员',
  '订阅',
  '套餐',
  '加油包',
  '开通',
  '续费',
  '购买',
  '兑换',
  '白守',
  '零知识',
  '端到端',
  '无法查看',
  '30 天'
]

describe('personal build login hero copy (real i18n)', () => {
  it('renders the official copy while the personal overlay is disabled', () => {
    const { container } = render(<OfficialCloudLoginHeroSection />)
    const text = container.textContent ?? ''

    expect(text).toContain('白守')
    expect(text).not.toContain('自建云同步服务')
  })

  it('renders self-hosted copy without official promo once the overlay is enabled', async () => {
    await enablePersonalUiCopyOverlay()

    const { container } = render(<OfficialCloudLoginHeroSection />)
    const text = container.textContent ?? ''

    expect(text).toContain('自建云同步服务')
    expect(text).toContain('上传前在本机加密')
    for (const marker of FORBIDDEN_MARKERS) {
      expect(text, `personal hero still contains "${marker}"`).not.toContain(marker)
    }
  })
})
