import { describe, expect, it } from 'vitest'
import {
  BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN,
  BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL,
  BAISHOU_CLIENT_PRIVACY_POLICY_VERSION,
  BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN,
  BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL,
  BAISHOU_CLOUD_USER_AGREEMENT_VERSION,
  parseAgreementMarkdownBlocks,
  resolveBaiShouClientPrivacyPolicyMarkdown,
  resolveBaiShouCloudUserAgreementMarkdown
} from '../baishou-cloud-legal.constants'

const UPSTREAM_MARKERS = [
  'ansontrio1004@gmail.com',
  '234030411',
  '618635637',
  '狐信',
  '官方客服',
  '官方云',
  '微信',
  '支付宝',
  '续费',
  '会员',
  'foxletters'
]

describe('personal build legal fallback texts', () => {
  it('keeps the official constants and version numbers untouched', () => {
    expect(BAISHOU_CLOUD_USER_AGREEMENT_VERSION).toBe('2026-12-01')
    expect(BAISHOU_CLIENT_PRIVACY_POLICY_VERSION).toBe('2026-12-01')
    expect(BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN).toContain('ansontrio1004@gmail.com')
    expect(BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN).toContain('ansontrio1004@gmail.com')
  })

  it('resolves the personal or official text by build flag without touching versions', () => {
    expect(resolveBaiShouClientPrivacyPolicyMarkdown(true)).toBe(
      BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL
    )
    expect(resolveBaiShouClientPrivacyPolicyMarkdown(false)).toBe(
      BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN
    )
    expect(resolveBaiShouCloudUserAgreementMarkdown(true)).toBe(
      BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL
    )
    expect(resolveBaiShouCloudUserAgreementMarkdown(false)).toBe(
      BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN
    )
  })

  it('drops upstream contacts, commercial terms and official cloud claims from personal texts', () => {
    for (const markdown of [
      BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL,
      BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL
    ]) {
      for (const marker of UPSTREAM_MARKERS) {
        expect(markdown, `personal text must not mention ${marker}`).not.toContain(marker)
      }
    }
  })

  it('keeps the personal texts conservative and parseable', () => {
    for (const markdown of [
      BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL,
      BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL
    ]) {
      const blocks = parseAgreementMarkdownBlocks(markdown)
      expect(blocks.length).toBeGreaterThan(3)
      expect(blocks.some((block) => block.type === 'heading')).toBe(true)
      expect(markdown).toContain('管理员')
    }

    // 隐私说明不得承诺“仅向用户指定地址请求”
    expect(BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL).toContain('取决于')
    expect(BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL).toContain('默认地址')

    // 协议回退文本必须说明服务端返回的协议优先，且仍提交内置版本号
    expect(BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL).toContain('优先')
    expect(BAISHOU_CLOUD_USER_AGREEMENT_MARKDOWN_PERSONAL).toContain(
      BAISHOU_CLOUD_USER_AGREEMENT_VERSION
    )
    expect(BAISHOU_CLIENT_PRIVACY_POLICY_MARKDOWN_PERSONAL).toContain(
      BAISHOU_CLIENT_PRIVACY_POLICY_VERSION
    )
  })
})
