type Signal = 'configuration' | 'aligned' | 'pending'
const listeners = new Set<(signal: Signal) => void>()
export function signalMobileS3(signal: Signal): void {
  listeners.forEach((fn) => fn(signal))
}
export function onMobileS3(fn: (signal: Signal) => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
const editors = new Set<() => Promise<boolean>>()
export function registerS3Editor(save: () => Promise<boolean>): () => void {
  editors.add(save)
  return () => editors.delete(save)
}
export async function flushS3Editors(): Promise<boolean> {
  for (const save of editors) if (!(await save())) return false
  return true
}
