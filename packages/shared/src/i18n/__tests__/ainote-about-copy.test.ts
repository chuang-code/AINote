import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('AINote about translations', () => {
  it('contains intact localized text in each supported locale', () => {
    const titles: Record<string, string> = {
      zh: '关于 AINote',
      'zh-TW': '關於 AINote',
      ja: 'AINote について',
      en: 'About AINote'
    }
    for (const [locale, title] of Object.entries(titles)) {
      const { about } = JSON.parse(
        readFileSync(join(__dirname, '../locales', locale, 'app-shell.json'), 'utf8')
      ) as { about: Record<string, string> }
      expect(about.ainote_title).toBe(title)
      for (const key of ['ainote_project', 'ainote_personal', 'ainote_origin']) {
        expect(about[key]).toBeTruthy()
        expect(about[key]).not.toContain('?')
      }
    }
  })
})
