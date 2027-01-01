import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'

import { resolveAppLanguage } from '../utils/main-i18n-language'
import zh from './locales/zh'
import zhPersonalOverlay from './personal-overlay/zh.json'

export const defaultNS = 'translation'

const localeLoaders: Record<string, () => Promise<unknown>> = {
  en: () => import('./locales/en'),
  ja: () => import('./locales/ja'),
  'zh-TW': () => import('./locales/zh-TW')
}

const personalOverlayLoaders: Record<string, () => Promise<unknown>> = {
  en: () => import('./personal-overlay/en.json'),
  ja: () => import('./personal-overlay/ja.json'),
  'zh-TW': () => import('./personal-overlay/zh-TW.json')
}

const loadedLocales = new Set<string>(['zh'])
const inflightLocales = new Map<string, Promise<void>>()
let personalCopyEnabled = false
const personalOverlayLocales = new Set<string>()

function readCatalog(mod: unknown): object {
  if (mod && typeof mod === 'object' && 'default' in mod) {
    const catalog = (mod as { default: unknown }).default
    if (catalog && typeof catalog === 'object') return catalog
  }
  if (mod && typeof mod === 'object') return mod
  return {}
}

async function applyPersonalUiCopyOverlay(code: string): Promise<void> {
  if (!personalCopyEnabled || personalOverlayLocales.has(code)) return
  if (code === 'zh') {
    i18n.addResourceBundle('zh', defaultNS, readCatalog(zhPersonalOverlay), true, true)
    personalOverlayLocales.add('zh')
    return
  }
  const loader = personalOverlayLoaders[code]
  if (!loader) return
  i18n.addResourceBundle(code, defaultNS, readCatalog(await loader()), true, true)
  personalOverlayLocales.add(code)
}

/** 按语言加载 UI 目录；默认语言 zh 已打进初始包。 */
export async function ensureUiLocaleLoaded(lng: string): Promise<void> {
  const code = resolveAppLanguage(lng)
  if (loadedLocales.has(code)) return
  const loader = localeLoaders[code]
  if (!loader) return

  const pending = inflightLocales.get(code)
  if (pending) {
    await pending
    return
  }

  const load = loader()
    .then(async (mod) => {
      i18n.addResourceBundle(code, defaultNS, readCatalog(mod), true, true)
      loadedLocales.add(code)
      await applyPersonalUiCopyOverlay(code)
    })
    .finally(() => {
      inflightLocales.delete(code)
    })
  inflightLocales.set(code, load)
  await load
}

/**
 * 自用版构建：把自建云同步文案覆盖到已加载与后续加载的 UI 语言目录上。
 * 只覆盖文案，不改动任何功能逻辑；官方构建不会调用此函数。
 */
export async function enablePersonalUiCopyOverlay(): Promise<void> {
  personalCopyEnabled = true
  // zh 走静态打包，调用时同步生效，避免首帧出现官方文案
  await applyPersonalUiCopyOverlay('zh')
  const codes = new Set<string>([...loadedLocales, resolveAppLanguage(i18n.language || 'zh')])
  for (const code of codes) {
    if (code === 'zh') continue
    await ensureUiLocaleLoaded(code)
    await applyPersonalUiCopyOverlay(code)
  }
}

export const resources = {
  zh: { translation: zh }
} as const

i18n.use(initReactI18next).init({
  resources,
  lng: 'zh',
  fallbackLng: 'en',
  ns: [defaultNS],
  defaultNS,
  partialBundledLanguages: true,
  interpolation: {
    escapeValue: false // React protects against XSS
  }
})

const originalChangeLanguage = i18n.changeLanguage.bind(i18n)
i18n.changeLanguage = (async (lng, callback) => {
  if (lng) await ensureUiLocaleLoaded(lng)
  return originalChangeLanguage(lng, callback)
}) as typeof i18n.changeLanguage

export default i18n
