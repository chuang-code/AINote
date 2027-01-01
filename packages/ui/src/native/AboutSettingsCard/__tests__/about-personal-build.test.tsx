import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, defaultValue?: string) => defaultValue ?? key
  })
}))

vi.mock('react-native', () => ({
  View: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: React.ReactNode }) => <span>{children}</span>,
  Pressable: ({ children, onPress }: { children?: React.ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={() => onPress?.()}>
      {children}
    </button>
  ),
  Image: () => <img alt="" />,
  Linking: { openURL: vi.fn() },
  StyleSheet: {
    create: <T extends Record<string, unknown>>(styles: T): T => styles,
    hairlineWidth: 1
  }
}))

vi.mock('../../theme', () => ({
  useNativeTheme: () => ({
    colors: {
      bgSurface: '#ffffff',
      bgSurfaceNormal: '#f2f2f2',
      borderControl: '#d0d0d0',
      borderSubtle: '#e0e0e0',
      textPrimary: '#111111',
      textSecondary: '#666666',
      textTertiary: '#999999',
      primaryContainer: '#eef4ff'
    },
    tokens: {
      radius: { md: 12, lg: 16 },
      spacing: { xs: 4, sm: 8, md: 12, lg: 16 }
    }
  })
}))

vi.mock('../../Button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="native-button">{children}</div>
  )
}))

vi.mock('../AboutCloudLegalSection', () => ({
  AboutCloudLegalSection: () => <div data-testid="official-legal-section" />
}))

vi.mock('lucide-react-native', () => ({
  Info: () => <span data-testid="icon-info" />,
  MessageSquare: () => <span data-testid="icon-feedback" />,
  ShieldCheck: () => <span data-testid="icon-privacy" />
}))

import { AboutSettingsAboutContent } from '../AboutSettingsAboutContent'
import { PersonalLegalContent } from '../PersonalLegalContent'
import { AboutSettingsPrivacyContent } from '../AboutSettingsPrivacyContent'
import { AboutSettingsCard } from '../AboutSettingsCard'

describe('native About settings personal build', () => {
  afterEach(cleanup)

  it('replaces the official legal section on the about page while keeping copyright, AGPL and the developer tap entry', () => {
    const onOpenLegal = vi.fn()
    const onDevTap = vi.fn()
    render(
      <AboutSettingsAboutContent
        version="v1.0.0"
        personalBuild
        onOpenGithubHost={vi.fn()}
        onLogoTap={vi.fn()}
        onOpenLegal={onOpenLegal}
        onDevTap={onDevTap}
      />
    )

    expect(screen.queryByTestId('official-legal-section')).toBeNull()
    expect(screen.queryByText(/狐信|Foxletters|基于白守/)).toBeNull()
    expect(screen.getByText('开发维护')).toBeTruthy()
    expect(screen.getByText('chuang')).toBeTruthy()
    fireEvent.click(screen.getByText('开源许可与法律声明'))
    expect(onOpenLegal).toHaveBeenCalledOnce()
    expect(screen.queryByTestId('native-button')).toBeNull()

    fireEvent.click(screen.getByText('chuang'))
    expect(onDevTap).toHaveBeenCalled()
  })

  it('shows the original copyright and source links on the legal screen', () => {
    render(<PersonalLegalContent />)
    expect(screen.getByText(/Copyright .*Foxletters/)).toBeTruthy()
    expect(screen.getByText(/AGPL-3.0-or-later/)).toBeTruthy()
    expect(screen.getByText(/AINote 源码/)).toBeTruthy()
  })

  it('keeps the official legal section and GitHub entry for non-personal builds', () => {
    render(
      <AboutSettingsAboutContent
        version="v1.0.0"
        onOpenGithubHost={vi.fn()}
        onLogoTap={vi.fn()}
        onDevTap={vi.fn()}
      />
    )

    expect(screen.getByTestId('official-legal-section')).toBeTruthy()
    expect(screen.getByTestId('native-button')).toBeTruthy()
    expect(screen.queryByText('自用版说明')).toBeNull()
  })

  it('shows personal privacy copy without the official legal section', () => {
    render(<AboutSettingsPrivacyContent personalBuild onCopySupportEmail={vi.fn()} />)

    expect(screen.queryByTestId('official-legal-section')).toBeNull()
    expect(screen.getByText('数据与隐私说明')).toBeTruthy()
    expect(screen.getByText('1. 本地数据')).toBeTruthy()
    expect(screen.getByText('2. 网络请求')).toBeTruthy()
    expect(screen.getByText('3. 自建同步')).toBeTruthy()
    expect(screen.queryByText('1. 数据主权')).toBeNull()
  })

  it('keeps official privacy copy and the legal section for non-personal builds', () => {
    render(<AboutSettingsPrivacyContent onCopySupportEmail={vi.fn()} />)

    expect(screen.getByTestId('official-legal-section')).toBeTruthy()
    expect(screen.getByText('开发哲学与无痕承诺')).toBeTruthy()
    expect(screen.getByText('1. 数据主权')).toBeTruthy()
    expect(screen.queryByText('3. 自建同步')).toBeNull()
  })

  it('labels the privacy row for personal builds and hides the feedback row', () => {
    const { unmount } = render(
      <AboutSettingsCard
        personalBuild
        onNavigateAbout={vi.fn()}
        onNavigatePrivacy={vi.fn()}
        onOpenFeedback={vi.fn()}
      />
    )

    expect(screen.getByText('数据与隐私说明')).toBeTruthy()
    expect(screen.queryByText('问题反馈')).toBeNull()
    unmount()

    render(
      <AboutSettingsCard
        onNavigateAbout={vi.fn()}
        onNavigatePrivacy={vi.fn()}
        onOpenFeedback={vi.fn()}
      />
    )
    expect(screen.getByText('开发哲学与无痕承诺')).toBeTruthy()
    expect(screen.getByText('问题反馈')).toBeTruthy()
  })
})
