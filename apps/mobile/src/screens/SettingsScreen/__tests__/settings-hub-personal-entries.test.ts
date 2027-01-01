import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const settingsScreenDir = join(here, '..')

async function loadHubItems(personalBuild: boolean) {
  vi.resetModules()
  vi.doMock('../../../constants/personal-build-flag', () => ({
    IS_PERSONAL_BUILD: personalBuild
  }))
  return import('../settingsHubItems')
}

function collectItemIds(groups: { items: { id: string }[] }[]): string[] {
  return groups.flatMap((group) => group.items.map((item) => item.id))
}

describe('mobile personal build hides upstream help-docs entries', () => {
  beforeEach(() => {
    vi.resetModules()
  })

  it('drops the help-docs hub entry in the personal build but keeps every other entry', async () => {
    const { SETTINGS_HUB_GROUPS } = await loadHubItems(true)
    const ids = collectItemIds(SETTINGS_HUB_GROUPS)

    expect(ids).not.toContain('help-docs')
    expect(ids).toContain('official-cloud')
    expect(ids).toContain('latte')
  })

  it('keeps the help-docs hub entry in official builds', async () => {
    const { SETTINGS_HUB_GROUPS } = await loadHubItems(false)
    const ids = collectItemIds(SETTINGS_HUB_GROUPS)

    expect(ids).toContain('help-docs')
  })

  it('returns before mounting the upstream WebView in the personal help-docs screen', () => {
    const src = readFileSync(
      join(settingsScreenDir, '..', 'HelpDocsScreen', 'HelpDocsScreen.tsx'),
      'utf8'
    )

    const guardIndex = src.indexOf('if (IS_PERSONAL_BUILD)')
    const webViewIndex = src.indexOf('<WebView', guardIndex)
    expect(guardIndex).toBeGreaterThan(-1)
    expect(webViewIndex).toBeGreaterThan(guardIndex)
    expect(src.slice(guardIndex, webViewIndex)).toContain('settings.help_docs_personal_note')
  })

  it('hides the upstream character-sheet link in the personal Latte section', () => {
    const src = readFileSync(
      join(settingsScreenDir, 'components', 'LatteSettingsSection.tsx'),
      'utf8'
    )

    const guardIndex = src.indexOf('{IS_PERSONAL_BUILD ? null : (')
    const linkIndex = src.indexOf('getHelpDocsLatteUrl(i18n.language)')
    expect(guardIndex).toBeGreaterThan(-1)
    expect(linkIndex).toBeGreaterThan(guardIndex)
  })
})
