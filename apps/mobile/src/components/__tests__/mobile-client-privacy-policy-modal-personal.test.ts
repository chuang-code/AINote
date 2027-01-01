import { beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
;(globalThis as Record<string, unknown>).React = React

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: (initial: unknown) => [
      typeof initial === 'function' ? (initial as () => unknown)() : initial,
      vi.fn()
    ],
    useEffect: () => {},
    useMemo: <T>(factory: () => T) => factory()
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, defaultValue?: string) => defaultValue ?? key
  })
}))

vi.mock('react-native', () => ({
  Image: 'MockImage',
  Pressable: 'MockPressable',
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
    hairlineWidth: 1
  },
  Text: 'MockText',
  View: 'MockView'
}))

vi.mock('lucide-react-native', () => ({
  ChevronRight: 'MockIconChevronRight',
  FileText: 'MockIconFileText'
}))

vi.mock('@baishou/ui/native', () => ({
  Button: 'MockButton',
  Modal: 'MockModal',
  modalActionsStyle: {},
  useNativeTheme: () => ({ colors: {} })
}))

vi.mock('../AgreementMarkdownBody', () => ({
  AgreementMarkdownBody: 'MockAgreementBody'
}))

interface ReactEl {
  type: unknown
  props: Record<string, unknown>
}

function isReactEl(node: unknown): node is ReactEl {
  return typeof node === 'object' && node !== null && 'type' in node && 'props' in node
}

function findElements(root: unknown, predicate: (el: ReactEl) => boolean): ReactEl[] {
  const out: ReactEl[] = []
  const walk = (node: unknown) => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (!isReactEl(node)) return
    if (predicate(node)) out.push(node)
    walk(node.props.children)
  }
  walk(root)
  return out
}

function collectText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (isReactEl(node)) return collectText(node.props.children)
  return ''
}

interface AgreementBlockLike {
  type?: string
  rawText?: string
  runs?: Array<{ text?: string }>
}

function blocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return (blocks as AgreementBlockLike[])
    .map((block) => {
      if (block.type === 'heading') return block.rawText ?? ''
      if (Array.isArray(block.runs)) return block.runs.map((run) => run.text ?? '').join('')
      return ''
    })
    .join('\n')
}

async function loadModal(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../constants/app-identity', () => ({
    APP_ICON: 1,
    IS_PERSONAL_BUILD: personalBuild
  }))
  const mod = await import('../MobileClientPrivacyPolicyModal')
  return mod.MobileClientPrivacyPolicyModal
}

function renderConsentModal(component: (props: Record<string, unknown>) => unknown) {
  return component({ visible: true, mode: 'consent', onAccept: vi.fn(), onDeclineExit: vi.fn() })
}

describe('mobile first-launch privacy modal copy by build', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('shows the conservative personal notes without upstream contacts or commercial terms', async () => {
    const Modal = await loadModal(true)
    const tree = renderConsentModal(Modal as never)

    const titles = findElements(tree, (el) => el.type === 'MockModal').map(
      (el) => el.props.title as string | undefined
    )
    expect(titles).toContain('自用版客户端数据与隐私说明')

    const bodies = findElements(tree, (el) => el.type === 'MockAgreementBody')
    expect(bodies.length).toBeGreaterThan(0)
    const policyText = bodies.map((el) => blocksToText(el.props.blocks)).join('\n')
    expect(policyText).toContain('取决于')
    expect(policyText).toContain('默认地址')
    expect(policyText).toContain('管理员')
    expect(policyText).not.toContain('ansontrio1004@gmail.com')
    expect(policyText).not.toContain('官方客服')
    expect(policyText).not.toContain('支付宝')

    const summary = collectText(tree)
    expect(summary).toContain('实际请求目标取决于你启用的功能与所配置的服务')
    expect(summary).toContain('点击查看本地数据、网络请求与系统权限说明')
    expect(summary).not.toContain('不内置任何匿名遥测或广告统计')
  })

  it('keeps the upstream policy text and summary for non-personal builds', async () => {
    const Modal = await loadModal(false)
    const tree = renderConsentModal(Modal as never)

    const titles = findElements(tree, (el) => el.type === 'MockModal').map(
      (el) => el.props.title as string | undefined
    )
    expect(titles).toContain('白守客户端隐私政策')

    const bodies = findElements(tree, (el) => el.type === 'MockAgreementBody')
    const policyText = bodies.map((el) => blocksToText(el.props.blocks)).join('\n')
    expect(policyText).toContain('ansontrio1004@gmail.com')

    const summary = collectText(tree)
    expect(summary).toContain('不内置任何匿名遥测或广告统计')
    expect(summary).not.toContain('实际请求目标取决于')
  })
})
