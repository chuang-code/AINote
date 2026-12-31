import { ipcMain, type IpcMainInvokeEvent } from 'electron'

let importing = false
let writers = 0
let recover: (() => Promise<void>) | undefined

export function registerImportRecovery(check: () => Promise<void>) {
  recover = check
}

// Called with the existing manual/automatic sync lock held.
export async function verifyInterruptedImport() {
  if (recover) await recover()
}

export async function withImportGuard<T>(run: () => Promise<T>) {
  if (importing || writers) throw new Error('工作区正在写入，请稍后重试')
  importing = true
  try {
    return await run()
  } finally {
    importing = false
  }
}

export function handleWorkspaceWrite<T extends unknown[], R>(
  channel: string,
  fn: (event: IpcMainInvokeEvent, ...args: T) => Promise<R>
) {
  ipcMain.handle(channel, async (event, ...args: T) => {
    if (importing) throw new Error('正在导入日记，请完成后重试')
    writers++
    try {
      return await fn(event, ...args)
    } finally {
      writers--
    }
  })
}
