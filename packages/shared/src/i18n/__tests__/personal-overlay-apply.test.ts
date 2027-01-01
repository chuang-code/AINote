import { describe, expect, it } from 'vitest'
import i18n, { enablePersonalUiCopyOverlay } from '../i18n'
import { UI_LOCALE_CATALOGS, type UiLocaleCode } from '../locales/all-locales'
import enOverlay from '../personal-overlay/en.json'
import jaOverlay from '../personal-overlay/ja.json'
import zhOverlay from '../personal-overlay/zh.json'
import zhTWOverlay from '../personal-overlay/zh-TW.json'

function flatten(
  node: Record<string, unknown>,
  prefix = '',
  out: Record<string, string> = {}
): Record<string, string> {
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      flatten(value as Record<string, unknown>, fullKey, out)
    } else if (typeof value === 'string') {
      out[fullKey] = value
    }
  }
  return out
}

const BASE: Record<UiLocaleCode, Record<string, string>> = {
  zh: flatten(UI_LOCALE_CATALOGS.zh as unknown as Record<string, unknown>),
  'zh-TW': flatten(UI_LOCALE_CATALOGS['zh-TW'] as unknown as Record<string, unknown>),
  ja: flatten(UI_LOCALE_CATALOGS.ja as unknown as Record<string, unknown>),
  en: flatten(UI_LOCALE_CATALOGS.en as unknown as Record<string, unknown>)
}

const OVERLAY: Record<UiLocaleCode, Record<string, string>> = {
  zh: flatten(zhOverlay as unknown as Record<string, unknown>),
  'zh-TW': flatten(zhTWOverlay as unknown as Record<string, unknown>),
  ja: flatten(jaOverlay as unknown as Record<string, unknown>),
  en: flatten(enOverlay as unknown as Record<string, unknown>)
}

const OTHER_LOCALES: UiLocaleCode[] = ['zh-TW', 'ja', 'en']

describe('enablePersonalUiCopyOverlay', () => {
  it('keeps the official copy until the overlay is enabled', () => {
    expect(i18n.t('official_cloud.hero_title')).toBe(BASE.zh['official_cloud.hero_title'])
    expect(i18n.t('official_cloud.hero_title')).not.toBe(OVERLAY.zh['official_cloud.hero_title'])
  })

  it('applies the personal copy to the current locale and leaves other keys untouched', async () => {
    await enablePersonalUiCopyOverlay()

    expect(i18n.t('official_cloud.hero_title')).toBe(OVERLAY.zh['official_cloud.hero_title'])
    expect(i18n.t('official_cloud.mobile_login_card_title')).toBe(
      OVERLAY.zh['official_cloud.mobile_login_card_title']
    )
    expect(i18n.t('official_cloud.endpoint_save')).toBe(BASE.zh['official_cloud.endpoint_save'])
  })

  it('applies the personal copy to locales loaded afterwards', async () => {
    await enablePersonalUiCopyOverlay()

    for (const locale of OTHER_LOCALES) {
      await i18n.changeLanguage(locale)
      expect(i18n.t('official_cloud.hero_title'), locale).toBe(
        OVERLAY[locale]['official_cloud.hero_title']
      )
      expect(i18n.t('official_cloud.versions_help_content'), locale).toBe(
        OVERLAY[locale]['official_cloud.versions_help_content']
      )
      expect(i18n.t('official_cloud.endpoint_save'), locale).toBe(
        BASE[locale]['official_cloud.endpoint_save']
      )
    }
  })

  it('keeps interpolation working for overridden keys', async () => {
    await enablePersonalUiCopyOverlay()
    await i18n.changeLanguage('en')

    const line = i18n.t('official_cloud.quota_download_base_line', {
      used: '1 GB',
      total: '2 GB'
    })
    expect(line).toContain('1 GB')
    expect(line).toContain('2 GB')
    expect(line).toBe(
      OVERLAY.en['official_cloud.quota_download_base_line']!
        .replace('{{used}}', '1 GB')
        .replace('{{total}}', '2 GB')
    )
  })

  it('is idempotent', async () => {
    await enablePersonalUiCopyOverlay()
    await enablePersonalUiCopyOverlay()
    await i18n.changeLanguage('zh')

    expect(i18n.t('official_cloud.hero_title')).toBe(OVERLAY.zh['official_cloud.hero_title'])
  })
})
