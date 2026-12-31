import { _electron } from 'playwright-core'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
const exe = resolve(
  import.meta.dirname,
  '../../../Cloud-Preview/Windows/win-unpacked/BaiShou-Personal.exe'
)
const temp = mkdtempSync(join(tmpdir(), 'ainote-cloudlab-'))
const secret = (name) =>
  execFileSync(
    'wsl.exe',
    ['-d', 'Ubuntu-26.04', '--', 'bash', '-lc', 'cat ~/.local/share/ainote-cloud/lab-' + name],
    { encoding: 'utf8' }
  ).trim()
const password = secret('login'),
  masterPassword = secret('sync')
process.chdir(dirname(exe))
const app = await _electron.launch({
  executablePath: exe,
  args: ['--user-data-dir=' + temp],
  timeout: 30000
})
try {
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), temp)
  const page = await app.firstWindow({ timeout: 20000 })
  await page.waitForFunction(() => !!window.api?.baishouCloud, undefined, { timeout: 15000 })
  const result = await page.evaluate(
    async ({ password, masterPassword }) => {
      const c = window.api.baishouCloud,
        apiBaseUrl = 'http://127.0.0.1:3100'
      await c.setApiBaseUrl(apiBaseUrl)
      if ((await c.getSessionState()).apiBaseUrl !== apiBaseUrl) throw Error('Endpoint not saved')
      try {
        await c.login({ email: 'lab@example.com', mode: 'password', apiBaseUrl, password })
        await c.unlockWithMasterPassword({ masterPassword })
        const s = await c.getSessionState()
        const versions = await c.listCloudFileVersions('CloudLab/Journals/2026-12-30.md')
        return {
          loggedIn: s.loggedIn,
          unlocked: s.unlocked,
          endpoint: s.apiBaseUrl,
          versions: (versions.versions || versions).length
        }
      } finally {
        await c.logout({ purgeBoundDek: true })
      }
    },
    { password, masterPassword }
  )
  console.log(result)
  assert(result.loggedIn && result.unlocked && result.versions >= 3)
} finally {
  await app.close()
}
