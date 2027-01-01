import type { TFunction } from 'i18next'
import {
  DEFAULT_BAISHOU_CLOUD_API_URL,
  normalizeBaiShouCloudApiBaseUrl,
  type BaiShouCloudSessionStateDto
} from '@baishou/shared'
import { IS_PERSONAL_BUILD } from '../../constants/personal-build-flag'

type EndpointSession = Pick<BaiShouCloudSessionStateDto, 'apiBaseUrl' | 'apiBaseUrlExplicit'> | null

/**
 * 自用版且会话尚未由用户显式保存服务器地址时，登录界面不得回落到上游默认节点。
 * 底层地址解析与加密 scope 规则不变，仅做前置阻断。
 */
export function requiresExplicitMobileCloudEndpoint(session: EndpointSession): boolean {
  return IS_PERSONAL_BUILD && session?.apiBaseUrlExplicit !== true
}

export function resolveMobileCloudLoginInitialEndpoint(session: EndpointSession): string {
  if (requiresExplicitMobileCloudEndpoint(session)) return ''
  return session?.apiBaseUrl || DEFAULT_BAISHOU_CLOUD_API_URL
}

export function resolveMobileCloudEndpointDraft(savedUrl: string): string {
  const raw = (savedUrl ?? '').trim()
  if (!raw) return IS_PERSONAL_BUILD ? '' : DEFAULT_BAISHOU_CLOUD_API_URL
  return normalizeBaiShouCloudApiBaseUrl(raw)
}

/** 返回 true 表示可以继续发起认证请求；否则已通过 showError 提示原因。 */
export function guardMobileCloudEndpoint(
  dirty: boolean,
  url: string,
  t: TFunction,
  showError: (message: string) => void
): boolean {
  if (dirty) {
    showError(t('official_cloud.toast_endpoint_unsaved', '服务器地址尚未保存，请先保存节点'))
    return false
  }
  if (!url.trim()) {
    showError(
      t('official_cloud.toast_endpoint_required', '请先在高级连接设置中填写并保存自建服务器地址')
    )
    return false
  }
  return true
}
