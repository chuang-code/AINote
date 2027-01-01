import { beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
;(globalThis as Record<string, unknown>).React = React

const hookSlots: unknown[] = []
const effects: Array<() => void | (() => void)> = []
let slotCursor = 0

const getLegalAgreement = vi.fn()
const isApiBaseUrlExplicit = vi.fn(async () => true)

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = slotCursor++
      if (!(idx in hookSlots)) {
        hookSlots[idx] = typeof initial === 'function' ? (initial as () => unknown)() : initial
      }
      const setState = (next: unknown) => {
        hookSlots[idx] =
          typeof next === 'function' ? (next as (prev: unknown) => unknown)(hookSlots[idx]) : next
      }
      return [hookSlots[idx], setState]
    },
    useEffect: (fn: () => void | (() => void)) => {
      effects.push(fn)
    },
    useMemo: <T>(factory: () => T) => factory(),
    useRef: (initial: unknown) => ({ current: initial })
  }
})

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string, defaultValue?: string) => defaultValue ?? key })
}))

vi.mock('react-native', () => ({ View: 'MockView' }))

vi.mock('@baishou/ui/native', () => ({
  Button: 'MockButton',
  Modal: 'MockModal',
  modalActionsStyle: {}
}))

vi.mock('../../../components/AgreementMarkdownBody', () => ({
  AgreementMarkdownBody: 'MockAgreementBody'
}))

vi.mock('../official-cloud-modal-layout.util', () => ({
  useOfficialCloudModalMaxHeight: () => 480
}))

vi.mock('../../../services/mobile-baishou-cloud-session.store', () => ({
  mobileBaiShouCloudSessionStore: {
    createApiClient: () => ({ getLegalAgreement }),
    isApiBaseUrlExplicit
  }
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

async function loadModal(personalBuild: boolean): Promise<ModalComponent> {
  vi.resetModules()
  vi.doMock('../../../constants/personal-build-flag', () => ({
    IS_PERSONAL_BUILD: personalBuild
  }))
  const mod = await import('../OfficialCloudMobileAgreementModal')
  return mod.OfficialCloudMobileAgreementModal as unknown as ModalComponent
}

type ModalComponent = (props: Record<string, unknown>) => unknown

function renderModal(component: ModalComponent, onAccept: (version?: string) => void) {
  slotCursor = 0
  return component({
    visible: true,
    apiBaseUrl: 'https://sync.example.test',
    colors: {},
    onClose: vi.fn(),
    onAccept,
    onVersionLoaded: vi.fn()
  })
}

async function flushEffects() {
  for (const effect of effects.splice(0, effects.length)) effect()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('mobile cloud agreement modal fallback by build', () => {
  beforeEach(() => {
    hookSlots.length = 0
    effects.length = 0
    slotCursor = 0
    getLegalAgreement.mockReset()
    isApiBaseUrlExplicit.mockReset()
    isApiBaseUrlExplicit.mockResolvedValue(true)
  })

  it('shows the personal fallback text and still submits the built-in version when the server has no agreement', async () => {
    getLegalAgreement.mockRejectedValue(new Error('offline'))
    const Modal = (await loadModal(true)) as ModalComponent
    const onAccept = vi.fn()

    let tree = renderModal(Modal, onAccept)
    const fallbackText = findElements(tree, (el) => el.type === 'MockAgreementBody')
      .map((el) => blocksToText(el.props.blocks))
      .join('\n')
    expect(fallbackText).toContain('优先于本文本')
    expect(fallbackText).toContain('管理员')
    expect(fallbackText).not.toContain('ansontrio1004@gmail.com')
    expect(fallbackText).not.toContain('官方客服')

    await flushEffects()
    tree = renderModal(Modal, onAccept)

    const acceptButtons = findElements(tree, (el) => el.type === 'MockButton')
    expect(acceptButtons.length).toBeGreaterThan(0)
    ;(acceptButtons[acceptButtons.length - 1]!.props.onPress as () => void)()
    expect(onAccept).toHaveBeenCalledWith('2026-12-01')
  })

  it('keeps the upstream fallback text for non-personal builds', async () => {
    getLegalAgreement.mockRejectedValue(new Error('offline'))
    const Modal = (await loadModal(false)) as ModalComponent

    const tree = renderModal(Modal, vi.fn())
    const fallbackText = findElements(tree, (el) => el.type === 'MockAgreementBody')
      .map((el) => blocksToText(el.props.blocks))
      .join('\n')
    expect(fallbackText).toContain('ansontrio1004@gmail.com')
  })

  it('skips the remote agreement fetch for personal builds until an endpoint is confirmed', async () => {
    isApiBaseUrlExplicit.mockResolvedValue(false)
    getLegalAgreement.mockResolvedValue({
      version: '2027-02-02',
      markdown: '# 服务端协议\n\n由服务管理员提供。'
    })
    const Modal = (await loadModal(true)) as ModalComponent

    renderModal(Modal, vi.fn())
    await flushEffects()
    const tree = renderModal(Modal, vi.fn())

    expect(getLegalAgreement).not.toHaveBeenCalled()
    const bodyText = findElements(tree, (el) => el.type === 'MockAgreementBody')
      .map((el) => blocksToText(el.props.blocks))
      .join('\n')
    expect(bodyText).toContain('优先于本文本')
  })

  it('still prefers the server agreement text and version for personal builds', async () => {
    getLegalAgreement.mockResolvedValue({
      version: '2027-02-02',
      markdown: '# 服务端协议\n\n由服务管理员提供。'
    })
    const Modal = (await loadModal(true)) as ModalComponent
    const onAccept = vi.fn()

    renderModal(Modal, onAccept)
    await flushEffects()
    const tree = renderModal(Modal, onAccept)

    const bodyText = findElements(tree, (el) => el.type === 'MockAgreementBody')
      .map((el) => blocksToText(el.props.blocks))
      .join('\n')
    expect(bodyText).toContain('由服务管理员提供。')
    expect(bodyText).not.toContain('优先于本文本')

    const acceptButtons = findElements(tree, (el) => el.type === 'MockButton')
    ;(acceptButtons[acceptButtons.length - 1]!.props.onPress as () => void)()
    expect(onAccept).toHaveBeenCalledWith('2027-02-02')
  })
})
