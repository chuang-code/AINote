import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('react-native', async () => {
  const react = await import('react')
  const passthrough = (tag: string) =>
    function Passthrough({ children }: { children?: React.ReactNode }) {
      return react.createElement(tag, null, children)
    }
  return {
    View: passthrough('div'),
    Text: passthrough('span'),
    StyleSheet: {
      create: <T,>(styles: T): T => styles,
      hairlineWidth: 1
    }
  }
})

vi.mock('lucide-react-native', () => ({
  Clock: () => null,
  ShieldCheck: () => null,
  Smartphone: () => null
}))

import { enablePersonalUiCopyOverlay } from '@baishou/shared'
import { OfficialCloudMobileHeroSection } from '../OfficialCloudMobileHeroSection'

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

const colors = new Proxy({}, { get: () => '#000000' }) as never

function renderHero(): string {
  return renderToStaticMarkup(<OfficialCloudMobileHeroSection colors={colors} />)
}

describe('personal build mobile login hero copy (real i18n)', () => {
  it('renders the official copy while the personal overlay is disabled', () => {
    const html = renderHero()

    expect(html).toContain('零知识')
    expect(html).not.toContain('上传前在本机加密')
  })

  it('renders self-hosted copy without official promo once the overlay is enabled', async () => {
    await enablePersonalUiCopyOverlay()

    const html = renderHero()

    expect(html).toContain('上传前在本机加密')
    expect(html).toContain('云同步加密密码')
    for (const marker of FORBIDDEN_MARKERS) {
      expect(html, `personal mobile hero still contains "${marker}"`).not.toContain(marker)
    }
  })
})
