import { isDiaryHistoryEligiblePath } from './incremental-sync-path-classify.util'
import { assertSafeSyncRelPath } from './sync-rel-path.util'

type Snapshot = { versionId: string; createdAt: string }

/** Only accept media in the journal's own attachment directory. */
export function journalMediaNames(path: string, markdown: string): string[] {
  const names = new Set<string>()
  if (!isDiaryHistoryEligiblePath(path)) return []
  for (const match of markdown.matchAll(/\]\(\s*<?(?:\.\/)?attachment\/([^)>\r\n]+)>?\s*\)/gi)) {
    try {
      const name = decodeURIComponent(match[1]!.trim().split(/[?#]/)[0]!)
      if (
        !/^[^./\\:<>|?*"\x00-\x1f][^/\\:<>|?*"\x00-\x1f]*\.(png|jpe?g|gif|webp|heic|avif|bmp|wav|mp3|aac|m4a|ogg|flac|opus|mp4|mov|webm)$/i.test(
          name
        )
      )
        continue
      assertSafeSyncRelPath('attachment/' + name)
      names.add(name)
    } catch {
      // Malformed URL in user Markdown.
    }
  }
  return [...names]
}

export async function restoreMissingJournalMedia(input: {
  path: string
  markdown: string
  versionId?: string
  exists: (name: string) => Promise<boolean>
  versions: (path: string) => Promise<Snapshot[]>
  save: (name: string, path: string, versionId: string) => Promise<void>
}): Promise<string[]> {
  const missing: string[] = []
  let cutoff: number | undefined
  for (const name of journalMediaNames(input.path, input.markdown)) {
    const path = assertSafeSyncRelPath(
      input.path.slice(0, input.path.lastIndexOf('/') + 1) + 'attachment/' + name
    )
    try {
      if (await input.exists(name)) continue
      if (cutoff === undefined) {
        const version = input.versionId
          ? (await input.versions(input.path)).find((v) => v.versionId === input.versionId)
          : undefined
        cutoff = version ? Date.parse(version.createdAt) : Infinity
      }
      const history = [...(await input.versions(path))].sort(
        (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
      )
      // A new file may have finished uploading just after the journal itself.
      const selected = history.find((v) => Date.parse(v.createdAt) <= cutoff!) ?? history.at(-1)
      if (!selected) missing.push(name)
      else await input.save(name, path, selected.versionId)
    } catch {
      missing.push(name)
    }
  }
  return missing
}
