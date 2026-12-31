import { promises as fs } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

export function digest(text: string | Buffer) {
  return createHash('sha256').update(text).digest('hex')
}

// Stage in the same directory. link() publishes complete bytes and refuses to
// replace a file even if another process created it after preview.
export async function publishNew(target: string, body: string) {
  const temp = path.join(path.dirname(target), '.md-import-' + randomUUID() + '.tmp')
  await fs.writeFile(temp, body, { flag: 'wx', flush: true })
  try {
    await fs.link(temp, target)
  } finally {
    await fs.unlink(temp).catch(() => {})
  }
}

export async function backupJournals(root: string, destination: string, stop: () => boolean) {
  const base = await fs.realpath(root)
  const relative = path.relative(base, path.resolve(destination))
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..'))
    throw new Error('备份位置不能在日记目录内')
  await fs.mkdir(destination, { recursive: true })
  async function copy(dir: string) {
    for await (const entry of await fs.opendir(dir)) {
      if (stop()) throw new Error('备份已取消，未写入日记')
      const source = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) throw new Error('日记目录包含链接，无法安全备份')
      if (entry.isDirectory()) await copy(source)
      else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const output = path.join(destination, path.relative(base, source))
        await fs.mkdir(path.dirname(output), { recursive: true })
        await fs.copyFile(source, output, fs.constants.COPYFILE_EXCL)
        if (digest(await fs.readFile(output)) !== digest(await fs.readFile(source)))
          throw new Error('日记备份校验失败')
      }
    }
  }
  await copy(base)
}
