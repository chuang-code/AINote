import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const settingsDir = join(here, '..')

async function loadWithPersonalFlag(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../lib/personal-build', () => ({ IS_PERSONAL_BUILD: personalBuild }))
  vi.doMock('react-i18next', async (importOriginal) => ({
    ...(await importOriginal<typeof import('react-i18next')>()),
    useTranslation: () => ({
      t: (key: string, fallback?: string) => fallback ?? key,
      i18n: { language: 'zh' }
    })
  }))
  vi.doMock('@baishou/ui', () => ({
    Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button type="button" {...rest}>
        {children}
      </button>
    ),
    SettingsPageChrome: ({
      title,
      children
    }: {
      title?: React.ReactNode
      children?: React.ReactNode
    }) => (
      <div>
        <h2>{title}</h2>
        {children}
      </div>
    )
  }))
  return {
    HelpDocsPane: (await import('../components/HelpDocsPane')).HelpDocsPane,
    LatteProfileIntro: (await import('../components/LatteProfileIntro')).LatteProfileIntro
  }
}

function installWindowApi() {
  const openExternal = vi.fn()
  const target = window as unknown as { api?: unknown }
  const original = target.api
  target.api = { shell: { openExternal } }
  return {
    openExternal,
    restore: () => {
      if (original === undefined) delete target.api
      else target.api = original
    }
  }
}

describe('personal build hides upstream help-docs entries', () => {
  afterEach(() => {
    cleanup()
    vi.resetModules()
    vi.doUnmock('../../../lib/personal-build')
    vi.doUnmock('react-i18next')
    vi.doUnmock('@baishou/ui')
  })

  it('never creates the upstream webview or opens the upstream page in the personal build', async () => {
    const { HelpDocsPane } = await loadWithPersonalFlag(true)
    const api = installWindowApi()
    const createElementSpy = vi.spyOn(document, 'createElement')

    const { container } = render(<HelpDocsPane />)

    expect(screen.getByText('自用版不内置在线教程，请参考你自建服务的说明文档。')).toBeTruthy()
    expect(container.querySelector('webview')).toBeNull()
    expect(createElementSpy.mock.calls.some(([tag]) => tag === 'webview')).toBe(false)
    expect(api.openExternal).not.toHaveBeenCalled()

    createElementSpy.mockRestore()
    api.restore()
  })

  it('still embeds the upstream tutorial page in official builds', async () => {
    const { HelpDocsPane } = await loadWithPersonalFlag(false)
    const api = installWindowApi()
    const createElementSpy = vi.spyOn(document, 'createElement')

    render(<HelpDocsPane />)

    expect(createElementSpy.mock.calls.some(([tag]) => tag === 'webview')).toBe(true)

    createElementSpy.mockRestore()
    api.restore()
  })

  it('drops the upstream character-sheet link from the Latte intro in the personal build', async () => {
    const { LatteProfileIntro } = await loadWithPersonalFlag(true)
    const api = installWindowApi()

    render(<LatteProfileIntro />)

    expect(screen.queryByText('查看完整角色设定')).toBeNull()
    expect(api.openExternal).not.toHaveBeenCalled()
    api.restore()
  })

  it('keeps the character-sheet link in official builds', async () => {
    const { LatteProfileIntro } = await loadWithPersonalFlag(false)
    const api = installWindowApi()

    render(<LatteProfileIntro />)

    expect(screen.getByText('查看完整角色设定')).toBeTruthy()
    api.restore()
  })

  it('gates the settings navigation help-docs entry behind the personal flag', () => {
    const shellSrc = readFileSync(join(settingsDir, 'SettingsShell.tsx'), 'utf8')

    expect(shellSrc).toContain("import { IS_PERSONAL_BUILD } from '../../lib/personal-build'")
    const gateIndex = shellSrc.indexOf('...(IS_PERSONAL_BUILD')
    const itemIndex = shellSrc.indexOf("t('settings.help_docs', '使用教程')")
    expect(gateIndex).toBeGreaterThan(-1)
    expect(itemIndex).toBeGreaterThan(gateIndex)
  })
})
