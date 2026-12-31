export type ImportStatus =
  | 'ready'
  | 'empty'
  | 'invalid'
  | 'duplicate'
  | 'conflict'
  | 'existing'
  | 'different'
  | 'imported'
export interface ImportRow {
  path: string
  date: string
  status: ImportStatus
  cleaned: boolean
  misplaced: boolean
  original: string
  content: string
}
export interface ImportPreview {
  token: string
  source: string
  vault: string
  ignored: number
  rows: ImportRow[]
}
export interface ImportResult {
  added: number
  stopped: boolean
  report: string
  error?: string
}
export interface MarkdownImportAPI {
  choose(kind: 'zip' | 'folder'): Promise<ImportPreview | null>
  run(token: string): Promise<ImportResult>
  recover(): Promise<boolean>
  cancel(): Promise<void>
  progress(cb: (date: string) => void): () => void
}
