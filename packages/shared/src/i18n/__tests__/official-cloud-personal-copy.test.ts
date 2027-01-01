import { describe, expect, it } from 'vitest'
import { UI_LOCALE_CATALOGS, type UiLocaleCode } from '../locales/all-locales'

const LOCALES: UiLocaleCode[] = ['zh', 'zh-TW', 'ja', 'en']

const PERSONAL_CLOUD_COPY_KEYS = [
  'page_title_personal',
  'loading_state_personal',
  'account_section_title_personal',
  'toast_login_success_personal',
  'mobile_login_card_title_personal',
  'mobile_register_card_title_personal',
  'member_plaque_syncing_title_personal',
  'member_plaque_syncing_desc_personal',
  'sync_console_title_personal'
] as const

const FORBIDDEN_MARKERS: Record<UiLocaleCode, string[]> = {
  zh: ['官方', '会员', '续费', '开通', '购买', '兑换'],
  'zh-TW': ['官方', '會員', '續費', '開通', '購買', '兌換'],
  ja: ['公式', '会員', '更新', '契約', '購入', '引き換え'],
  en: ['official', 'membership', 'renew', 'subscribe', 'purchase', 'redeem']
}

function readCloudValue(locale: UiLocaleCode, leaf: string): string {
  const catalog = UI_LOCALE_CATALOGS[locale] as unknown as Record<string, Record<string, string>>
  return catalog.official_cloud?.[leaf] ?? ''
}

function readSettingsValue(locale: UiLocaleCode, leaf: string): string {
  const catalog = UI_LOCALE_CATALOGS[locale] as unknown as Record<string, Record<string, string>>
  return catalog.settings?.[leaf] ?? ''
}

describe('personal build official-cloud copy overrides in all four locales', () => {
  it('registers every personal override key in each locale', () => {
    for (const locale of LOCALES) {
      for (const leaf of PERSONAL_CLOUD_COPY_KEYS) {
        expect(
          readCloudValue(locale, leaf),
          `${locale} missing official_cloud.${leaf}`
        ).toBeTruthy()
      }
    }
  })

  it('keeps the personal overrides free of official cloud and membership wording', () => {
    for (const locale of LOCALES) {
      for (const leaf of PERSONAL_CLOUD_COPY_KEYS) {
        const value = readCloudValue(locale, leaf).toLowerCase()
        for (const marker of FORBIDDEN_MARKERS[locale]) {
          expect(
            value,
            `${locale} official_cloud.${leaf} must not mention ${marker}`
          ).not.toContain(marker.toLowerCase())
        }
      }
    }
  })

  it('leaves the official keys untouched so non-personal builds keep their copy', () => {
    for (const locale of LOCALES) {
      for (const leaf of PERSONAL_CLOUD_COPY_KEYS) {
        const officialLeaf = leaf.replace(/_personal$/, '')
        const officialValue = readCloudValue(locale, officialLeaf)
        if (!officialValue) continue
        expect(readCloudValue(locale, leaf)).not.toBe(officialValue)
      }
    }
  })

  it('carries no interpolation placeholders in the personal overrides', () => {
    for (const locale of LOCALES) {
      for (const leaf of PERSONAL_CLOUD_COPY_KEYS) {
        expect(readCloudValue(locale, leaf)).not.toMatch(/\{\{|\$[a-zA-Z]/)
      }
    }
  })
})

describe('personal build cloud navigation label in all four locales', () => {
  it('registers the personal navigation label in each locale', () => {
    for (const locale of LOCALES) {
      expect(
        readSettingsValue(locale, 'official_cloud_sync_personal'),
        `${locale} missing settings.official_cloud_sync_personal`
      ).toBeTruthy()
    }
  })

  it('keeps the personal navigation label free of official cloud wording', () => {
    for (const locale of LOCALES) {
      const value = readSettingsValue(locale, 'official_cloud_sync_personal').toLowerCase()
      for (const marker of FORBIDDEN_MARKERS[locale]) {
        expect(value, `${locale} personal nav label must not mention ${marker}`).not.toContain(
          marker.toLowerCase()
        )
      }
    }
  })

  it('differs from the official navigation label', () => {
    for (const locale of LOCALES) {
      expect(readSettingsValue(locale, 'official_cloud_sync_personal')).not.toBe(
        readSettingsValue(locale, 'official_cloud_sync')
      )
    }
  })
})

describe('personal build help-docs note in all four locales', () => {
  it('registers the note in each locale', () => {
    for (const locale of LOCALES) {
      expect(
        readSettingsValue(locale, 'help_docs_personal_note'),
        `${locale} missing settings.help_docs_personal_note`
      ).toBeTruthy()
    }
  })

  it('keeps the note free of official cloud and membership wording', () => {
    for (const locale of LOCALES) {
      const value = readSettingsValue(locale, 'help_docs_personal_note').toLowerCase()
      for (const marker of FORBIDDEN_MARKERS[locale]) {
        expect(value, `${locale} help-docs note must not mention ${marker}`).not.toContain(
          marker.toLowerCase()
        )
      }
    }
  })

  it('never points the note at an upstream address', () => {
    for (const locale of LOCALES) {
      const value = readSettingsValue(locale, 'help_docs_personal_note')
      expect(value).not.toMatch(/https?:\/\//)
      expect(value).not.toContain('foxletters')
    }
  })

  it('leaves the official help-docs copy untouched', () => {
    for (const locale of LOCALES) {
      expect(readSettingsValue(locale, 'help_docs')).toBeTruthy()
      expect(readSettingsValue(locale, 'help_docs_personal_note')).not.toBe(
        readSettingsValue(locale, 'help_docs')
      )
    }
  })
})
