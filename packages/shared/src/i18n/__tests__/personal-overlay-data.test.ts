import { describe, expect, it } from 'vitest'
import { UI_LOCALE_CATALOGS, type UiLocaleCode } from '../locales/all-locales'
import enOverlay from '../personal-overlay/en.json'
import jaOverlay from '../personal-overlay/ja.json'
import zhOverlay from '../personal-overlay/zh.json'
import zhTWOverlay from '../personal-overlay/zh-TW.json'

const LOCALES: UiLocaleCode[] = ['zh', 'zh-TW', 'ja', 'en']

const OVERLAYS: Record<UiLocaleCode, Record<string, unknown>> = {
  zh: zhOverlay as Record<string, unknown>,
  'zh-TW': zhTWOverlay as Record<string, unknown>,
  ja: jaOverlay as Record<string, unknown>,
  en: enOverlay as Record<string, unknown>
}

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

function mustacheVars(value: string): string[] {
  return [
    ...new Set([...value.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]!))
  ].sort()
}

const BASE = {
  zh: flatten(UI_LOCALE_CATALOGS.zh as unknown as Record<string, unknown>),
  'zh-TW': flatten(UI_LOCALE_CATALOGS['zh-TW'] as unknown as Record<string, unknown>),
  ja: flatten(UI_LOCALE_CATALOGS.ja as unknown as Record<string, unknown>),
  en: flatten(UI_LOCALE_CATALOGS.en as unknown as Record<string, unknown>)
} satisfies Record<UiLocaleCode, Record<string, string>>

const OVERLAY = {
  zh: flatten(OVERLAYS.zh),
  'zh-TW': flatten(OVERLAYS['zh-TW']),
  ja: flatten(OVERLAYS.ja),
  en: flatten(OVERLAYS.en)
} satisfies Record<UiLocaleCode, Record<string, string>>

/** 自用版不允许出现的官方云宣传 / 会员 / 订阅措辞，以及无法为自建服务背书的承诺。 */
const FORBIDDEN_MARKERS: Record<UiLocaleCode, string[]> = {
  zh: [
    '官方',
    '会员',
    '订阅',
    '兑换',
    '套餐',
    '加油包',
    '开通',
    '续费',
    '购买',
    '白守',
    '零知识',
    '端到端',
    '无法查看',
    '任何人都',
    '30 天',
    '永久免费',
    '不限速',
    '不扫描'
  ],
  'zh-TW': [
    '官方',
    '會員',
    '訂閱',
    '兌換',
    '套餐',
    '加油包',
    '開通',
    '續費',
    '購買',
    '白守',
    '零知識',
    '端到端',
    '無法查看',
    '任何人都',
    '30 天',
    '永久免費',
    '不限速',
    '不掃描'
  ],
  ja: [
    '公式',
    '会員',
    '購読',
    '契約',
    '引き換え',
    'プラン',
    '追加パック',
    '購入',
    '白守',
    'ゼロ知識',
    'エンドツーエンド',
    '閲覧でき',
    '30 日',
    '永久無料',
    '無料',
    '無制限'
  ],
  en: [
    'official',
    'member',
    'subscri',
    'redeem',
    'add-on',
    'addon',
    'purchase',
    'renew',
    'zero-knowledge',
    'zero knowledge',
    'end-to-end',
    'cannot view',
    'baishou',
    '30 days',
    '30-day',
    'for free',
    'unlimited',
    'never scans'
  ]
}
const EN_FORBIDDEN_WORDS = [/\bplans?\b/i]

/** 自用版登录页与可达子页面必须被覆盖的文案键。 */
const MUST_COVER_KEYS = [
  'settings.official_cloud_sync',
  'diary.history_source_cloud',
  'official_cloud.hero_title',
  'official_cloud.hero_subtitle',
  'official_cloud.feat_e2ee_title',
  'official_cloud.feat_e2ee_desc',
  'official_cloud.feat_history_title',
  'official_cloud.feat_history_desc',
  'official_cloud.feat_history_clean_title',
  'official_cloud.feat_history_clean_desc',
  'official_cloud.mobile_login_card_title',
  'official_cloud.mobile_register_card_title',
  'official_cloud.agreement_modal_title',
  'official_cloud.loading_state',
  'official_cloud.sync_console_title',
  'official_cloud.account_section_title',
  'official_cloud.member_plaque_syncing_title',
  'official_cloud.member_plaque_syncing_desc',
  'official_cloud.toast_login_success',
  'official_cloud.e2ee_help_modal_title',
  'official_cloud.e2ee_help_item1_title',
  'official_cloud.e2ee_help_item1_desc',
  'official_cloud.e2ee_help_item3_desc',
  'official_cloud.key_unlock_intro',
  'official_cloud.recovery_warning',
  'official_cloud.recovery_purpose_desc',
  'official_cloud.versions_help_content',
  'official_cloud.quota_download_base_line',
  'official_cloud.quota_download_rule_hint',
  'official_cloud.sub_grace_banner',
  'official_cloud.sub_frozen_banner',
  'official_cloud.sub_purged_banner',
  'official_cloud.err_versions_subscription_locked',
  'official_cloud.toast_sync_need_subscribe',
  'official_cloud.capabilities_help_modal_title',
  'official_cloud.endpoint_official',
  'official_cloud.member_suffix',
  'official_cloud.tier_none'
]

describe('personal build UI copy overlay data', () => {
  it('covers every key the personal login page and its reachable sub-pages render', () => {
    for (const key of MUST_COVER_KEYS) {
      for (const locale of LOCALES) {
        expect(OVERLAY[locale][key], `missing overlay ${locale}:${key}`).toBeTruthy()
      }
    }
  })

  it('keeps the exact same key set in all four locales', () => {
    const baseline = Object.keys(OVERLAY.zh).sort()
    expect(baseline.length).toBeGreaterThanOrEqual(MUST_COVER_KEYS.length)
    for (const locale of LOCALES) {
      expect(Object.keys(OVERLAY[locale]).sort(), `${locale} overlay keys differ`).toEqual(baseline)
    }
  })

  it('only overrides keys that exist in the base catalogs', () => {
    for (const locale of LOCALES) {
      for (const key of Object.keys(OVERLAY[locale])) {
        expect(
          typeof BASE[locale][key],
          `overlay key ${locale}:${key} is not in the base catalog`
        ).toBe('string')
      }
    }
  })

  it('preserves interpolation placeholders of the base copy', () => {
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(OVERLAY[locale])) {
        expect(mustacheVars(value), `${locale}:${key} placeholder mismatch`).toEqual(
          mustacheVars(BASE[locale][key]!)
        )
      }
    }
  })

  it('never overrides a key with a value identical to the base in every locale', () => {
    const dead: string[] = []
    for (const key of Object.keys(OVERLAY.zh)) {
      if (LOCALES.every((locale) => OVERLAY[locale][key] === BASE[locale][key])) dead.push(key)
    }
    expect(dead).toEqual([])
  })

  it('contains no official cloud promo, membership wording, or unverifiable promises', () => {
    const violations: string[] = []
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(OVERLAY[locale])) {
        const stripped = value.replace(/\{\{[^}]*\}\}/g, '').toLowerCase()
        for (const marker of FORBIDDEN_MARKERS[locale]) {
          if (stripped.includes(marker.toLowerCase())) {
            violations.push(`${locale}:${key} contains "${marker}"`)
          }
        }
        if (locale === 'en') {
          for (const re of EN_FORBIDDEN_WORDS) {
            if (re.test(stripped)) violations.push(`${locale}:${key} matches ${re}`)
          }
        }
        if (value.includes('`')) violations.push(`${locale}:${key} contains a backtick`)
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps the personal copy free of official promo for every base key it overrides', () => {
    const violations: string[] = []
    for (const locale of LOCALES) {
      for (const key of Object.keys(OVERLAY[locale])) {
        const base = BASE[locale][key]!
        const strippedBase = base.replace(/\{\{[^}]*\}\}/g, '').toLowerCase()
        const baseHadMarker = FORBIDDEN_MARKERS[locale].some((marker) =>
          strippedBase.includes(marker.toLowerCase())
        )
        if (baseHadMarker && OVERLAY[locale][key] === base) {
          violations.push(`${locale}:${key} still uses the flagged base copy`)
        }
      }
    }
    expect(violations).toEqual([])
  })
})
