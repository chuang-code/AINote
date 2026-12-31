/* eslint-disable i18n-chinese/no-hardcoded-chinese -- 诊断说明直接在同步概况里展示 */

/** 本机 `.baishou/` 下的四类元数据文件；自检用独立名字，不污染真实清单的诊断。 */
export type MobileS3StoreName = 'pending' | 'resolved' | 'history' | 'baseline' | 'selfcheck'

export type MobileS3WriteStage = 'read' | 'stage' | 'backup' | 'replace' | 'verify' | 'rollback'

export interface MobileS3WriteFailure {
  store: MobileS3StoreName
  stage: MobileS3WriteStage
  /** 脱敏错误码：不含路径、正文与密钥 */
  code: string
  at: number
}

const failures = new Map<MobileS3StoreName, MobileS3WriteFailure>()
const listeners = new Set<() => void>()

/** 元数据落盘状态变化（成功或失败）后通知界面，用于概况实时刷新。 */
export function notifyMobileS3StoreChanged(): void {
  listeners.forEach((fn) => {
    try {
      fn()
    } catch {
      // 订阅方异常不影响写入结果
    }
  })
}

export function subscribeMobileS3StoreChanged(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function recordMobileS3WriteFailure(input: Omit<MobileS3WriteFailure, 'at'>): void {
  failures.set(input.store, { ...input, at: Date.now() })
}

export function clearMobileS3WriteFailure(store: MobileS3StoreName): void {
  failures.delete(store)
}

export function getMobileS3WriteFailures(): MobileS3WriteFailure[] {
  return [...failures.values()].sort((a, b) => b.at - a.at)
}

export function resetMobileS3WriteFailures(): void {
  failures.clear()
}

/** 只留可展示的短错误码：绝不把路径、正文或密钥带进诊断。 */
export function desensitizedErrorCode(error: unknown): string {
  const raw = (error as { code?: unknown } | null | undefined)?.code
  if (typeof raw === 'string' && /^[A-Za-z0-9_.-]{1,32}$/.test(raw)) return raw
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (/FileAlreadyExists|already exists/i.test(message)) return 'E_FILE_EXISTS'
  if (/ENOENT|No such file|FileNotFound/i.test(message)) return 'ENOENT'
  if (/EACCES|Permission denied|SecurityException/i.test(message)) return 'EACCES'
  if (/ENOSPC|No space/i.test(message)) return 'ENOSPC'
  if (/EBUSY|in use/i.test(message)) return 'EBUSY'
  return 'E_UNKNOWN'
}

const STORE_LABEL: Record<MobileS3StoreName, string> = {
  pending: '待处理清单',
  resolved: '已处理留痕',
  history: '同步历史',
  baseline: '共同祖先正文',
  selfcheck: '存储自检'
}

const STAGE_LABEL: Record<MobileS3WriteStage, string> = {
  read: '读取',
  stage: '写临时文件',
  backup: '移走旧文件',
  replace: '替换正式文件',
  verify: '回读核对',
  rollback: '回滚旧文件'
}

export function describeMobileS3WriteFailure(failure: MobileS3WriteFailure): string {
  return `${STORE_LABEL[failure.store]}在「${STAGE_LABEL[failure.stage]}」失败（${failure.code}）`
}
