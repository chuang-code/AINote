import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { createHash } from 'node:crypto'

/**
 * 先将旧文件移到同目录临时位置，再核对实际移出的内容。
 * 独占复制仅在目标不存在时成功，不会覆盖在此期间由编辑器新建的文件。
 */
export async function replaceAutoDownload(
  file: string,
  bytes: Uint8Array,
  expected?: string
): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const stage = file + '.' + randomUUID() + '.tmp'
  const previous = stage + '.previous.tmp'
  await fs.writeFile(stage, bytes, { flag: 'wx' })
  let moved = false
  try {
    if (expected) {
      await fs.rename(file, previous)
      moved = true
      if (
        createHash('md5')
          .update(await fs.readFile(previous))
          .digest('hex') !== expected
      )
        throw new Error('local drift')
    }
    await fs.copyFile(stage, file, fs.constants.COPYFILE_EXCL)
  } catch (e) {
    if (moved) {
      // 目标已经被其他写入者占用时保留移出的独立副本。
      await fs.copyFile(previous, file, fs.constants.COPYFILE_EXCL)
      await fs.unlink(previous)
    }
    throw e
  } finally {
    await fs.unlink(stage)
  }
  if (moved) await fs.unlink(previous)
}
