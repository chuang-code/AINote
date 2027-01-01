import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { UI_LOCALE_CATALOGS, type UiLocaleCode } from '../locales/all-locales'

const LOCALES_ROOT = join(__dirname, '../locales')
const LOCALES = ['zh', 'zh-TW', 'ja', 'en'] as const

type OfficialCloudCatalog = Record<string, string>

function readOfficialCloud(locale: string): OfficialCloudCatalog {
  const raw = JSON.parse(
    readFileSync(join(LOCALES_ROOT, locale, 'official-cloud.json'), 'utf8')
  ) as { official_cloud: OfficialCloudCatalog }
  return raw.official_cloud
}

const EXPECTED_ADDON_NONE: Record<(typeof LOCALES)[number], string> = {
  zh: '流量加油包：当前未叠加加油包',
  'zh-TW': '流量加油包：目前未疊加加油包',
  ja: '通信量追加パック：現在未適用',
  en: 'Traffic Add-on: None active'
}

const FORBIDDEN_PURCHASE_GUIDANCE: Record<(typeof LOCALES)[number], string[]> = {
  zh: ['加购', '购买', '订阅方案页', '开通', '续费'],
  'zh-TW': ['加購', '購買', '訂閱方案頁', '開通', '續訂'],
  ja: ['追加購入', '購入', 'プラン画面', '契約', '更新'],
  en: ['purchase', 'buy', 'plans page', 'subscribe', 'renew']
}

const ADMIN_HINT_KEYS = [
  'overview_refresh_failed_title',
  'overview_refresh_failed_cached_desc',
  'subscription_abnormal_admin_hint',
  'account_sync_status_abnormal'
] as const

const ADMIN_MARKERS: Record<(typeof LOCALES)[number], string[]> = {
  zh: ['管理员'],
  'zh-TW': ['管理員'],
  ja: ['管理者'],
  en: ['administrator']
}

describe('official cloud self-hosted copy in all four locales', () => {
  it('shows no purchase guidance in the no-addon download quota line', () => {
    for (const locale of LOCALES) {
      const catalog = readOfficialCloud(locale)
      const value = catalog.quota_download_addon_none ?? ''
      expect(value, `${locale} quota_download_addon_none must exist`).toBeTruthy()
      expect(value).toBe(EXPECTED_ADDON_NONE[locale])
      for (const marker of FORBIDDEN_PURCHASE_GUIDANCE[locale]) {
        expect(
          value.toLowerCase(),
          `${locale} quota_download_addon_none must not mention ${marker}`
        ).not.toContain(marker.toLowerCase())
      }
    }
  })

  it('points locked history versions at the service administrator instead of renew/subscribe', () => {
    for (const locale of LOCALES) {
      const catalog = readOfficialCloud(locale)
      const value = catalog.err_versions_subscription_locked ?? ''
      expect(value, `${locale} err_versions_subscription_locked must exist`).toBeTruthy()
      for (const marker of FORBIDDEN_PURCHASE_GUIDANCE[locale]) {
        expect(
          value.toLowerCase(),
          `${locale} err_versions_subscription_locked must not mention ${marker}`
        ).not.toContain(marker.toLowerCase())
      }
      expect(
        ADMIN_MARKERS[locale].some((marker) => value.includes(marker)),
        `${locale} err_versions_subscription_locked must mention the administrator`
      ).toBe(true)
    }
  })

  it('provides refresh-failure and neutral abnormal-subscription hints in every locale', () => {
    for (const locale of LOCALES) {
      const catalog = readOfficialCloud(locale)
      for (const key of ADMIN_HINT_KEYS) {
        expect(catalog[key], `${locale} missing official_cloud.${key}`).toBeTruthy()
      }
      for (const marker of ADMIN_MARKERS[locale]) {
        expect(
          catalog.subscription_abnormal_admin_hint!.includes(marker),
          `${locale} subscription_abnormal_admin_hint must mention the administrator`
        ).toBe(true)
        expect(
          catalog.account_sync_status_abnormal!.includes(marker),
          `${locale} account_sync_status_abnormal must mention the administrator`
        ).toBe(true)
      }
      for (const marker of FORBIDDEN_PURCHASE_GUIDANCE[locale]) {
        expect(catalog.subscription_abnormal_admin_hint!.toLowerCase()).not.toContain(
          marker.toLowerCase()
        )
        expect(catalog.account_sync_status_abnormal!.toLowerCase()).not.toContain(
          marker.toLowerCase()
        )
      }
    }
  })
})

const ADDON_KEYS = [
  'quota_download_addon_readonly_detail',
  'quota_download_addon_readonly_inline',
  'quota_download_addon_frozen_paused'
] as const

describe('official cloud addon lifecycle copy in all four locales', () => {
  it('keeps renewal guidance out of the read-only and paused addon lines', () => {
    for (const locale of LOCALES) {
      const catalog = (
        UI_LOCALE_CATALOGS[locale as UiLocaleCode] as unknown as {
          official_cloud: Record<string, string>
        }
      ).official_cloud

      for (const key of ADDON_KEYS) {
        const value = catalog[key] ?? ''
        expect(value, `${locale} official_cloud.${key} must exist`).toBeTruthy()
        for (const marker of FORBIDDEN_PURCHASE_GUIDANCE[locale]) {
          expect(
            value.toLowerCase(),
            `${locale} official_cloud.${key} must not mention ${marker}`
          ).not.toContain(marker.toLowerCase())
        }
      }

      const frozen = catalog.quota_download_addon_frozen_paused!
      expect(
        ADMIN_MARKERS[locale].some((marker) => frozen.includes(marker)),
        `${locale} paused addon line must point at the administrator`
      ).toBe(true)
    }
  })

  it('no longer exposes membership expiry or unsubscribed badge copy', () => {
    for (const locale of LOCALES) {
      const catalog = (
        UI_LOCALE_CATALOGS[locale as UiLocaleCode] as unknown as {
          official_cloud: Record<string, string>
        }
      ).official_cloud

      expect(
        catalog.auto_sync_badge_expired,
        `${locale} expired badge must be gone`
      ).toBeUndefined()
      expect(
        catalog.auto_sync_badge_unsubscribed,
        `${locale} unsubscribed badge must be gone`
      ).toBeUndefined()
    }
  })
})
