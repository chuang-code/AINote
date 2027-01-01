import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultValue?: string) => defaultValue ?? key
  })
}))

vi.mock('@baishou/shared', () => ({
  formatAppVersion: (version: string) => `v${version}`
}))

vi.mock('../../Toast/useToast', () => ({
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() })
}))

vi.mock('../../DeveloperOptionsView', () => ({
  DeveloperOptionsView: () => <div data-testid="developer-options" />
}))

vi.mock('../../VersionManager/index', () => ({
  VersionManager: () => <div data-testid="version-manager" />
}))

vi.mock('../AboutCloudLegalSection', () => ({
  AboutCloudLegalSection: () => <div data-testid="official-legal-section" />
}))

import { AboutSettingsCard } from '..'

function renderCard(personalBuild: boolean) {
  return render(
    <AboutSettingsCard
      version="1.0.0"
      personalBuild={personalBuild}
      onExportDiagnosticLog={async () => ({ fileName: 'log.txt' })}
      onCopyDiagnosticLog={async () => {}}
    />
  )
}

function openSubPage(title: string) {
  fireEvent.click(screen.getAllByText(title)[0]!)
}

describe('desktop AboutSettingsCard personal build', () => {
  beforeEach(() => {
    const portalTarget = document.createElement('div')
    portalTarget.className = 'settings-content-area'
    document.body.appendChild(portalTarget)
  })

  afterEach(() => {
    cleanup()
    document.body.innerHTML = ''
  })

  it('drops the official legal section from the about page but keeps copyright, AGPL and diagnostic logs', () => {
    renderCard(true)
    openSubPage('关于 AINote')

    expect(screen.queryByTestId('official-legal-section')).toBeNull()
    expect(screen.queryByText(/狐信|Foxletters|基于白守/)).toBeNull()
    expect(screen.getByText('开发维护')).toBeTruthy()
    expect(screen.getByText('chuang')).toBeTruthy()
    fireEvent.click(screen.getByText('开源许可与法律声明'))
    expect(screen.getByText(/Copyright .*Foxletters/)).toBeTruthy()
    expect(screen.getByText(/AGPL-3.0-or-later/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '返回关于页面' }))
    expect(screen.queryByText(/Foxletters/)).toBeNull()
    expect(screen.getByText('导出到桌面')).toBeTruthy()
    expect(screen.getByText('复制到剪贴板')).toBeTruthy()
  })

  it('keeps the developer entry reachable through the hidden tap target', () => {
    renderCard(true)
    openSubPage('关于 AINote')

    const tapTarget = document.querySelector('.about-flat-developer-tap')
    expect(tapTarget).toBeTruthy()
    for (let i = 0; i < 10; i++) {
      fireEvent.click(tapTarget!)
    }

    expect(screen.getByTestId('developer-options')).toBeTruthy()
  })

  it('shows personal privacy copy without the official legal section', () => {
    renderCard(true)
    openSubPage('数据与隐私说明')

    expect(screen.queryByTestId('official-legal-section')).toBeNull()
    expect(screen.getByText('1. 本地数据')).toBeTruthy()
    expect(screen.getByText('2. 网络请求')).toBeTruthy()
    expect(screen.getByText('3. 自建同步')).toBeTruthy()
    expect(screen.queryByText('1. 数据主权')).toBeNull()
  })

  it('keeps the official legal section and official privacy copy for non-personal builds', () => {
    renderCard(false)
    openSubPage('关于白守')
    expect(screen.getByTestId('official-legal-section')).toBeTruthy()
    expect(screen.queryByText('自用版说明')).toBeNull()

    openSubPage('开发哲学与无痕承诺')
    expect(screen.getByTestId('official-legal-section')).toBeTruthy()
    expect(screen.getByText('1. 数据主权')).toBeTruthy()
    expect(screen.queryByText('3. 自建同步')).toBeNull()
  })
})
