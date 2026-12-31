import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DiaryService,
  FileSyncServiceImpl,
  ThreeWaySyncService,
  VaultIndexServiceImpl
} from '@baishou/core-desktop'
import { formatLocalDate } from '@baishou/shared'
import type { ImportPreview, ImportResult } from '../../markdown-import.types'
import { scanMarkdown, comparable, localDate } from '../services/markdown-source'
import { backupJournals, digest, publishNew } from '../services/markdown-import-files'
import { registerImportRecovery, withImportGuard } from '../services/markdown-import-guard'
import { diaryLocalHistoryService } from '../services/diary-local-history.service'
import { diaryWatcher } from '../services/diary-watcher.service'
import { getSharedShadowSync } from '../services/shadow-sync.registry'
import { fileSystem, getActiveVaultShadowRepo, pathService, resolveActiveVault } from './vault.ipc'
import { handleExclusiveSync, markImportedJournalsDirty } from './self-hosted-s3.ipc'
import { ensureSyncServicesInitialized, peekSyncService } from './incremental-sync-service.factory'

type Source = {
  file: string
  kind: 'zip' | 'folder'
  owner: number
  token: string
  hash: string
  vault: string
  root: string
}
type Checkpoint = { vault: string; root: string; date: string; id: number; hash: string }
let pending: Source | undefined
let active: { owner: number; cancel: boolean } | undefined
const base = () => path.join(app.getPath('userData'), 'markdown-imports')
const marker = () => path.join(base(), 'pending.json')

async function assertVault(scope: { vault: string; root: string }) {
  if (
    scope.vault !== resolveActiveVault().id ||
    path.resolve(scope.root) !== path.resolve(await pathService.getJournalsBaseDirectory())
  )
    throw new Error('工作区已变更，请切回原工作区后重试')
}

async function inspect(source: Source) {
  await assertVault(source)
  const rel = path.relative(await pathService.getRootDirectory(), base())
  if (!rel || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..'))
    throw new Error('备份目录与同步目录重叠，已停止操作')
  const scan = await scanMarkdown(source.file, source.kind)
  const repo = getActiveVaultShadowRepo()
  const files = new FileSyncServiceImpl(pathService, fileSystem)
  await ensureSyncServicesInitialized()
  const sync = peekSyncService()
  const held = new Set<string>()
  if (sync instanceof ThreeWaySyncService) {
    const prefix =
      path.relative(await pathService.getRootDirectory(), source.root).replace(/\\/g, '/') + '/'
    const manifest = await sync.getLocalManifest()
    const paths = [
      ...(await sync.getPendingSyncConflicts()).map((item) => item.path),
      ...Object.keys(manifest.removed ?? {})
    ]
    for (const item of paths) {
      if (!item.replace(/\\/g, '/').startsWith(prefix)) continue
      const key = item.match(/(?:^|[\\/])(\d{4}-\d\d-\d\d)\.md$/i)?.[1]
      if (key) held.add(key)
    }
  }
  for (const row of scan.rows) {
    if (row.status !== 'ready') continue
    if (held.has(row.date)) {
      row.status = 'conflict'
      continue
    }
    const index = await repo.findByDate(row.date)
    const existing = await files.readJournal(localDate(row.date), index?.filePath)
    if (existing || index)
      row.status =
        existing && comparable(existing.content ?? '') === comparable(row.content)
          ? 'existing'
          : 'different'
  }
  await assertVault(source)
  return scan
}

async function verify(check: Checkpoint, repair: boolean) {
  await assertVault(check)
  const file = await new FileSyncServiceImpl(pathService, fileSystem).readJournal(
    localDate(check.date)
  )
  if (!file && repair) return false // Interrupted before publication.
  if (
    !file ||
    file.id !== check.id ||
    formatLocalDate(file.date) !== check.date ||
    digest(file.content ?? '') !== check.hash
  )
    throw new Error(check.date + ' 导入文件与预期不符，请检查日记和本地备份')
  if (repair) await getSharedShadowSync().syncJournal(check.date, true)
  const row = await getActiveVaultShadowRepo().findByDate(check.date)
  if (row?.id !== check.id) throw new Error(check.date + ' 索引未完成，请重试核验')
  return true
}

function canonical(check: Checkpoint) {
  return path.join(check.root, check.date.slice(0, 4), check.date.slice(5, 7), check.date + '.md')
}

async function recover() {
  let raw: string
  try {
    raw = await fs.readFile(marker(), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return
    throw e
  }
  const check = JSON.parse(raw) as Checkpoint
  await withImportGuard(async () => {
    const published = await verify(check, true)
    await fs.unlink(marker())
    if (published) markImportedJournalsDirty([canonical(check)])
  })
}

async function execute(
  sender: WebContents,
  source: Source,
  stop: () => boolean
): Promise<ImportResult> {
  const scan = await inspect(source)
  if (digest(JSON.stringify(scan)) !== source.hash)
    throw new Error('来源或工作区日记已变化，请重新扫描')
  const ready = scan.rows.filter((row) => row.status === 'ready')
  if (!ready.length) throw new Error('没有可新增的日记')
  const folder = path.join(base(), source.token)
  const report = path.join(folder, 'report.jsonl')
  await backupJournals(source.root, path.join(folder, 'before'), stop)
  const record = (data: unknown) => fs.appendFile(report, JSON.stringify(data) + '\n')
  await record({
    vault: source.vault,
    started: new Date(),
    items: scan.rows.map((r) => ({ date: r.date, status: r.status, hash: digest(r.content) }))
  })
  const repo = getActiveVaultShadowRepo()
  const memory = new VaultIndexServiceImpl()
  let check: Checkpoint | undefined
  const files = new FileSyncServiceImpl(
    pathService,
    fileSystem,
    undefined,
    async (target, text) => {
      if (!check) throw new Error('导入状态失效')
      await assertVault(check)
      const root = await fs.realpath(source.root)
      const [year, month] = check.date.split('-')
      if (
        (await fs.realpath(path.dirname(target))) !== path.join(root, year!, month!) ||
        path.basename(target) !== check.date + '.md'
      )
        throw new Error('目标日记路径异常')
      await publishNew(marker(), JSON.stringify(check))
      try {
        await publishNew(target, text)
      } catch (e) {
        await fs.unlink(marker())
        throw e
      }
    }
  )
  const manager = new DiaryService(repo, files, getSharedShadowSync(), memory)
  const result: ImportResult = { added: 0, stopped: false, report }
  const verified: string[] = []
  let last = 0
  const release = diaryWatcher.suspendRagSync()
  try {
    for (const row of ready) {
      if (stop()) {
        result.stopped = true
        break
      }
      await assertVault(source)
      if (await repo.findByDate(row.date)) throw new Error(row.date + ' 已在工作区出现，请重新扫描')
      let id = Math.max(Date.now(), last + 1)
      while (await repo.findById(id)) id++
      last = id
      check = {
        id,
        date: row.date,
        hash: digest(row.content),
        root: source.root,
        vault: source.vault
      }
      await record({ date: row.date, id, status: 'writing' })
      const input = { id, date: localDate(row.date), content: row.content }
      const saved = await manager.create(input, { skipRag: true })
      await verify(check, false)
      if (!memory.getAll().some((item) => item.id === id)) throw new Error('内存索引未更新')
      await fs.unlink(marker())
      result.added++
      verified.push(canonical(check))
      await record({ date: row.date, id, status: 'imported' })
      await diaryLocalHistoryService.captureSnapshot({
        vaultId: source.vault,
        dateStr: row.date,
        content: row.content,
        tags: saved.tags,
        reason: 'save'
      })
      if (!sender.isDestroyed()) sender.send('markdown:progress', row.date)
    }
  } catch (error) {
    result.error =
      (check?.date ?? '') + ' ' + (error instanceof Error ? error.message : String(error))
  } finally {
    release()
    markImportedJournalsDirty(verified)
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed()) w.webContents.send('diary:sync-event', { type: 'indexing-complete' })
  }
  await record({
    finished: new Date(),
    added: result.added,
    stopped: result.stopped,
    failed: !!result.error
  })
  return result
}

export function registerMarkdownImportIPC() {
  registerImportRecovery(recover)
  handleExclusiveSync('markdown:recover', async () => true)
  ipcMain.handle(
    'markdown:choose',
    async (event, kind: 'zip' | 'folder'): Promise<ImportPreview | null> => {
      if (kind !== 'folder' && kind !== 'zip') throw new Error('来源无效')
      const choice = await dialog.showOpenDialog(
        kind === 'zip'
          ? { properties: ['openFile'], filters: [{ name: 'Markdown ZIP', extensions: ['zip'] }] }
          : { properties: ['openDirectory'] }
      )
      const file = choice.filePaths[0]
      if (!file || choice.canceled) return null
      const vault = resolveActiveVault()
      const source: Source = {
        file,
        kind,
        owner: event.sender.id,
        token: randomUUID(),
        hash: '',
        vault: vault.id,
        root: await pathService.getJournalsBaseDirectory()
      }
      const scan = await inspect(source)
      source.hash = digest(JSON.stringify(scan))
      pending = source
      return { ...scan, token: source.token, vault: vault.name, source: path.basename(file) }
    }
  )
  handleExclusiveSync('markdown:run', async (event, token: string) => {
    const source = pending
    if (!source || source.owner !== event.sender.id || source.token !== token)
      throw new Error('预览已失效，请重新扫描')
    pending = undefined
    const task = { owner: source.owner, cancel: false }
    active = task
    try {
      return await withImportGuard(() =>
        execute(event.sender, source, () => task.cancel || event.sender.isDestroyed())
      )
    } finally {
      active = undefined
    }
  })
  ipcMain.handle('markdown:cancel', (event) => {
    if (active?.owner === event.sender.id) active.cancel = true
  })
}
