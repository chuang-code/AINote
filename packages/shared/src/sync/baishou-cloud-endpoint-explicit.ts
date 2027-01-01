/**
 * 自用版「自建服务器地址必须显式确认」判定。
 *
 * 仅新增标记字段，不改动 normalizeBaiShouCloudApiBaseUrl / validateCloudEndpoint /
 * canonicalizeBaiShouCloudScopeUrl，因此既有保存地址与加密 scope 解析保持不变。
 */

/** 旧数据缺少该字段（或字段损坏）时视为「已保存/已确认」，避免影响既有地址与登录态。 */
export function resolvePersistedApiBaseUrlExplicit(raw: unknown): boolean {
  return raw === false ? false : true
}

export function isPersonalEndpointConfirmationRequired(params: {
  personalBuild: boolean
  apiBaseUrlExplicit?: boolean
}): boolean {
  return params.personalBuild && params.apiBaseUrlExplicit === false
}

export const PERSONAL_CLOUD_ENDPOINT_REQUIRED_MESSAGE =
  '请先在高级连接设置中填写并保存自建服务器地址'

/**
 * 自用版：会话里没有当前作用域的端到端密钥时，拒绝采用同步配置/易失凭据里的旧密钥，
 * 避免把别的服务器或别的账号的密钥用到当前自建服务器上。
 */
export const PERSONAL_CLOUD_DEK_SCOPE_MISMATCH_MESSAGE =
  '自用版：当前会话尚未解锁端到端密钥，已拒绝使用同步配置中的旧密钥，请重新登录并解锁'

/**
 * 自用版：同步配置里残留的账号归属与当前会话账号不一致时拒绝同步，
 * 避免把旧账号的本地基线与当前自建服务器混用。
 */
export const PERSONAL_CLOUD_USER_SCOPE_MISMATCH_MESSAGE =
  '自用版：同步配置绑定了其他账号，已停止同步以避免跨账号混用，请重新登录或重新保存同步设置'

/**
 * 自用版：本地基线与存储标识按磁盘配置里的地址解析，磁盘残留地址与当前会话地址不一致时拒绝同步，
 * 避免把旧目标的本地基线套用到当前自建服务器上。
 */
export const PERSONAL_CLOUD_ADDRESS_MISMATCH_MESSAGE =
  '自用版：同步配置中保存的服务器地址与当前自建服务器地址不一致，已停止同步以避免连错目标，请在同步设置中重新保存'
