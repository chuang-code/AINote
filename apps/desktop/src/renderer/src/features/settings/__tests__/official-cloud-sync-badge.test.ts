import { describe, expect, it } from 'vitest'
import { resolveDesktopAutoSyncBadge } from '../official-cloud/official-cloud-sync-badge.util'

const t = (key: string, defaultValue: string) => defaultValue

describe('desktop auto-sync status badge', () => {
  it('keeps the active states unchanged', () => {
    expect(resolveDesktopAutoSyncBadge({ subStatus: 'active', isCloudSwitchOn: true, t })).toEqual({
      tone: 'success',
      text: '后台无感守护中'
    })

    expect(resolveDesktopAutoSyncBadge({ subStatus: 'active', isCloudSwitchOn: false, t })).toEqual(
      { tone: 'neutral', text: '已暂停自动同步' }
    )
  })

  it('shows a neutral administrator hint instead of membership wording for every known non-active status', () => {
    for (const subStatus of [
      'expired_readonly',
      'expired_frozen',
      'expired_purged',
      'inactive'
    ] as const) {
      const badge = resolveDesktopAutoSyncBadge({ subStatus, isCloudSwitchOn: true, t })

      expect(badge.tone).toBe('warn')
      expect(badge.text).toBe('订阅状态异常 · 请联系管理员')
      expect(badge.text).not.toContain('会员')
      expect(badge.text).not.toContain('续费')
      expect(badge.text).not.toContain('开通')
    }
  })

  it('distinguishes loading, refresh failure and unknown status while the subscription status is null', () => {
    expect(
      resolveDesktopAutoSyncBadge({
        subStatus: null,
        isCloudSwitchOn: true,
        isLoadingStatus: true,
        t
      })
    ).toEqual({ tone: 'neutral', text: '正在读取云端账户与服务状态…' })

    expect(
      resolveDesktopAutoSyncBadge({
        subStatus: null,
        isCloudSwitchOn: true,
        hasRefreshFailure: true,
        isLoadingStatus: true,
        t
      })
    ).toEqual({ tone: 'warn', text: '刷新账户状态失败' })

    expect(
      resolveDesktopAutoSyncBadge({
        subStatus: null,
        isCloudSwitchOn: true,
        t
      })
    ).toEqual({ tone: 'neutral', text: '账户状态未知 · 请刷新状态' })

    for (const text of [
      '正在读取云端账户与服务状态…',
      '刷新账户状态失败',
      '账户状态未知 · 请刷新状态'
    ]) {
      expect(text).not.toContain('会员')
      expect(text).not.toContain('续费')
      expect(text).not.toContain('开通')
    }
  })

  it('keeps a known non-active status visible even when the last refresh failed', () => {
    expect(
      resolveDesktopAutoSyncBadge({
        subStatus: 'expired_frozen',
        isCloudSwitchOn: true,
        hasRefreshFailure: true,
        t
      })
    ).toEqual({ tone: 'warn', text: '订阅状态异常 · 请联系管理员' })
  })
})
