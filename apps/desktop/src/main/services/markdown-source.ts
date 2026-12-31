import { promises as fs } from 'node:fs'
import path from 'node:path'
import { crc32 } from 'node:zlib'
import { open, type Entry, type ZipFile } from 'yauzl'
import type { ImportRow } from '../../markdown-import.types'

const maxFiles = 20000
const maxBody = 2 * 1024 * 1024
const maxTotal = 64 * 1024 * 1024

export function localDate(key: string) {
  const [year, month, day] = key.split('-').map(Number)
  return new Date(year!, month! - 1, day!)
}

function valid(key: string) {
  const d = localDate(key)
  return (
    [
      d.getFullYear(),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0')
    ].join('-') === key
  )
}

export function comparable(text: string) {
  return text.replace(/\r\n?/g, '\n').trimStart().replace(/\n+$/, '')
}

async function readLimited(stream: NodeJS.ReadableStream, size: number) {
  const parts: Buffer[] = []
  let length = 0
  for await (const part of stream) {
    if (typeof part === 'string') throw new Error('文件流格式异常')
    length += part.length
    if (length > size) throw new Error('文件大小发生变化或 ZIP 损坏')
    parts.push(part)
  }
  if (length !== size) throw new Error('文件不完整')
  return Buffer.concat(parts)
}

async function visitZip(
  file: string,
  visit: (name: string, size: number, read: () => Promise<Buffer>) => Promise<void>
) {
  const zip = await new Promise<ZipFile>((resolve, reject) =>
    open(file, { lazyEntries: true, autoClose: false }, (err, z) =>
      err ? reject(err) : resolve(z!)
    )
  )
  try {
    if (zip.entryCount > maxFiles) throw new Error('压缩包条目超过 20000')
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject)
      zip.once('end', resolve)
      zip.on('entry', (e: Entry) => {
        if (
          e.isEncrypted() ||
          ((e.externalFileAttributes >>> 16) & 0xf000) === 0xa000 ||
          /(^\/|:|[\0\\]|(^|\/)\.\.(\/|$))/.test(e.fileName)
        ) {
          reject(new Error('不支持加密、链接或路径异常的 ZIP 条目'))
          return
        }
        visit(e.fileName, e.uncompressedSize, async () => {
          const stream = await new Promise<NodeJS.ReadableStream>((ok, fail) =>
            zip.openReadStream(e, (err, s) => (err ? fail(err) : ok(s!)))
          )
          const bytes = await readLimited(stream, e.uncompressedSize)
          if (crc32(bytes) !== e.crc32) throw new Error('ZIP 校验失败')
          return bytes
        }).then(() => zip.readEntry(), reject)
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
}

export async function scanMarkdown(file: string, kind: 'folder' | 'zip') {
  const rows: ImportRow[] = []
  let ignored = 0,
    total = 0,
    count = 0
  const visit = async (name: string, size: number, read: () => Promise<Buffer>) => {
    if (name.endsWith('/')) return
    const match = /(?:^|\/)(\d{4}-\d\d-\d\d)\.md$/i.exec(name)
    if (!match) {
      ignored++
      return
    }
    if (name.length > 1024 || size > maxBody || (total += size) > maxTotal)
      throw new Error('路径过长或日记过大（单篇 2 MB，合计 64 MB）')
    const date = match[1]!
    const folder = /(?:^|\/)(\d{4})\/(\d\d)\//.exec(name)
    const row: ImportRow = {
      path: name,
      date,
      original: '',
      content: '',
      cleaned: false,
      misplaced: !!folder && folder[1] + '-' + folder[2] !== date.slice(0, 7),
      status: 'invalid'
    }
    rows.push(row)
    if (!valid(date)) return
    const bytes = await read()
    try {
      row.original = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return
    }
    if (row.original.includes('\0')) return
    const lines = row.original.replace(/\r\n?/g, '\n').split('\n')
    const body = lines.filter((line) => !/^[ \t]*\u200d[ \t]*$/.test(line))
    row.cleaned = body.length !== lines.length
    row.content = body.join('\n').trimStart()
    row.status = row.content.trim() ? 'ready' : 'empty'
  }
  async function walk(dir: string, depth: number) {
    if (depth > 32) throw new Error('目录层级超过 32')
    for await (const entry of await fs.opendir(dir)) {
      if (++count > maxFiles) throw new Error('文件夹条目超过 20000')
      const target = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(target, depth + 1)
      else if (entry.isFile()) {
        const stat = await fs.lstat(target)
        if (!stat.isFile()) throw new Error('文件类型发生变化')
        await visit(path.relative(file, target).split(path.sep).join('/'), stat.size, async () => {
          const handle = await fs.open(target, 'r')
          try {
            return await readLimited(handle.createReadStream(), stat.size)
          } finally {
            await handle.close()
          }
        })
      } else ignored++
    }
  }
  if ((await fs.lstat(file)).isSymbolicLink()) throw new Error('请选择实际目录或文件')
  if (kind === 'zip') await visitZip(file, visit)
  else await walk(file, 0)
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.path.localeCompare(b.path))
  const groups = new Map<string, ImportRow[]>()
  for (const row of rows) {
    if (row.status !== 'ready') continue
    const group = groups.get(row.date) ?? []
    group.push(row)
    groups.set(row.date, group)
  }
  for (const group of groups.values()) {
    const first = group[0]!
    const conflict = group.some((r) => comparable(r.content) !== comparable(first.content))
    for (const row of group)
      if (conflict || row !== first) row.status = conflict ? 'conflict' : 'duplicate'
  }
  return { rows, ignored }
}
