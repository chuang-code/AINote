import { beforeEach, afterEach, it, expect } from 'vitest'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import archiver from 'archiver'
import { createWriteStream } from 'node:fs'
import { scanMarkdown } from '../markdown-source'
import { backupJournals, publishNew } from '../markdown-import-files'

let dir: string
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'md-source-'))
})
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true })
})

it('keeps headings, paragraphs and emoji, rejects invalid dates, encoding and empty entries', async () => {
  const samples: Record<string, string | Buffer> = {
    '2024-02-29.md': '\ufeff\u200d\r\n\r\n# 标题\r\n\r\n👩‍💻\r\n',
    '2023-02-29.md': 'bad',
    '2024-02-01.md': '\u200d\n',
    '2024-02-02.md': Buffer.from([255]),
    '年.md': 'skip'
  }
  for (const [name, text] of Object.entries(samples)) await fs.writeFile(path.join(dir, name), text)
  const { rows, ignored } = await scanMarkdown(dir, 'folder')
  expect(ignored).toBe(1)
  expect(rows.map((r) => r.status)).toEqual(['invalid', 'empty', 'invalid', 'ready'])
  expect(rows.at(-1)).toMatchObject({ content: '# 标题\n\n👩‍💻\n', cleaned: true })
})

it('groups source duplicates and conflicts in ZIP without extracting', async () => {
  const target = path.join(dir, 'a.zip')
  const archive = archiver('zip')
  const stream = createWriteStream(target)
  const closed = new Promise<void>((ok, fail) => {
    stream.on('close', ok)
    stream.on('error', fail)
  })
  archive.pipe(stream)
  for (const i of ['a', 'b']) {
    archive.append('same', { name: i + '/2025-01-01.md' })
    archive.append(i, { name: i + '/2025-01-02.md' })
  }
  await archive.finalize()
  await closed
  const { rows } = await scanMarkdown(target, 'zip')
  expect(rows.map((r) => r.status)).toEqual(['ready', 'duplicate', 'conflict', 'conflict'])
  expect(await fs.readdir(dir)).toEqual(['a.zip'])
})

it('does not overwrite even in a race and verifies a private backup', async () => {
  const root = path.join(dir, 'vault')
  await fs.mkdir(root)
  const target = path.join(root, '2025-02-01.md')
  await publishNew(target, 'existing')
  await expect(publishNew(target, 'changed')).rejects.toThrow()
  await backupJournals(root, path.join(dir, 'backup'), () => false)
  expect(await fs.readFile(path.join(dir, 'backup', '2025-02-01.md'), 'utf8')).toBe('existing')
  await expect(backupJournals(root, path.join(root, 'nested'), () => false)).rejects.toThrow()
})
it('refuses oversized files', async () => {
  await fs.writeFile(path.join(dir, '2020-02-02.md'), Buffer.alloc(2 * 1024 * 1024 + 1))
  await expect(scanMarkdown(dir, 'folder')).rejects.toThrow('过大')
})
