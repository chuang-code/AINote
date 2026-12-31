import { cacheDirectory, documentDirectory } from './mobile-sandbox-fs'

export function getAppDocumentDirectory(): string {
  if (process.env.EXPO_PUBLIC_AINOTE_SANDBOX === '1' && !documentDirectory)
    throw new Error('Sandbox unavailable')
  return documentDirectory || 'file:///data/user/0/com.baishou.baishou/files/'
}

export function getAppCacheDirectory(): string {
  return cacheDirectory || `${getAppDocumentDirectory()}cache/`
}
