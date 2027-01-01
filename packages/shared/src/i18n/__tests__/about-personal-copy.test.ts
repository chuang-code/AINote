import { describe, expect, it } from 'vitest'
import { UI_LOCALE_CATALOGS, type UiLocaleCode } from '../locales/all-locales'

const LOCALES: UiLocaleCode[] = ['zh', 'zh-TW', 'ja', 'en']

const PERSONAL_KEYS = [
  'about.personal_build_label',
  'about.personal_build_desc',
  'privacy.personal_storage_title',
  'privacy.personal_storage_desc',
  'privacy.personal_network_title',
  'privacy.personal_network_desc',
  'privacy.personal_sync_title',
  'privacy.personal_sync_desc',
  'privacy.client_policy_modal_title_personal',
  'privacy.client_policy_link_personal',
  'privacy.client_policy_desc_personal',
  'privacy.consent_modal_summary_personal',
  'settings.personal_privacy_title'
] as const

const CONSERVATIVE_NETWORK_MARKERS: Record<UiLocaleCode, string[]> = {
  zh: ['取决于', '默认地址', '确认'],
  'zh-TW': ['取決於', '預設位址', '確認'],
  ja: ['異なります', '既定アドレス', '確認'],
  en: ['depend', 'default address', 'confirm']
}

const ABSOLUTE_ONLY_MARKERS: Record<UiLocaleCode, string[]> = {
  zh: ['只在你', '仅在', '才会向你指定'],
  'zh-TW': ['只在你', '僅在', '才會向你指定'],
  ja: ['のみ', 'だけ'],
  en: ['only sends', 'only when you', 'only to the']
}

const FORBIDDEN_OFFICIAL_MARKERS: Record<UiLocaleCode, string[]> = {
  zh: [
    '官方客服',
    '官方云',
    '会员',
    '续费',
    '购买',
    '开通',
    '加购',
    'ansontrio1004',
    '狐信',
    'QQ群'
  ],
  'zh-TW': [
    '官方客服',
    '官方雲',
    '會員',
    '續訂',
    '購買',
    '開通',
    '加購',
    'ansontrio1004',
    '狐信',
    'QQ群'
  ],
  ja: [
    '公式サポート',
    '公式クラウド',
    '会員',
    '更新',
    '購入',
    '契約',
    'ansontrio1004',
    '狐信',
    'QQ'
  ],
  en: [
    'official support',
    'official cloud',
    'membership',
    'renew',
    'purchase',
    'subscribe',
    'ansontrio1004',
    'foxletters',
    'qq group'
  ]
}

function readPersonalValue(locale: UiLocaleCode, key: (typeof PERSONAL_KEYS)[number]): string {
  const catalog = UI_LOCALE_CATALOGS[locale] as unknown as Record<string, Record<string, string>>
  const [group, leaf] = key.split('.') as [string, string]
  return catalog[group]?.[leaf] ?? ''
}

describe('personal build about/privacy copy in all four locales', () => {
  it('registers every personal-build key in the merged catalog of each locale', () => {
    for (const locale of LOCALES) {
      for (const key of PERSONAL_KEYS) {
        expect(readPersonalValue(locale, key), `${locale} missing ${key}`).toBeTruthy()
      }
    }
  })

  it('keeps the personal-build copy free of official support, paid membership and official cloud claims', () => {
    for (const locale of LOCALES) {
      for (const key of PERSONAL_KEYS) {
        const value = readPersonalValue(locale, key).toLowerCase()
        for (const marker of FORBIDDEN_OFFICIAL_MARKERS[locale]) {
          expect(value, `${locale} ${key} must not mention ${marker}`).not.toContain(
            marker.toLowerCase()
          )
        }
      }
    }
  })

  it('carries no interpolation placeholders and keeps a non-trivial sync description', () => {
    for (const locale of LOCALES) {
      for (const key of PERSONAL_KEYS) {
        expect(
          readPersonalValue(locale, key),
          `${locale} ${key} must not contain placeholders`
        ).not.toMatch(/\{\{|\$[a-zA-Z]/)
      }
      expect(readPersonalValue(locale, 'privacy.personal_sync_desc').length).toBeGreaterThan(10)
    }
  })

  it('describes network requests as dependent on enabled features and asks to confirm the target', () => {
    for (const locale of LOCALES) {
      const value = readPersonalValue(locale, 'privacy.personal_network_desc').toLowerCase()
      for (const marker of CONSERVATIVE_NETWORK_MARKERS[locale]) {
        expect(value, `${locale} network copy must mention ${marker}`).toContain(
          marker.toLowerCase()
        )
      }
      for (const marker of ABSOLUTE_ONLY_MARKERS[locale]) {
        expect(value, `${locale} network copy must not promise ${marker}`).not.toContain(
          marker.toLowerCase()
        )
      }
    }
  })
})
