import { _electron } from 'playwright-core'
import { join, resolve, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const root = resolve(process.env.AINOTE_PACK_OUT || 'D:/AINote-Cloud-Test')
const exe = join(root, 'win-unpacked', 'BaiShou-Cloud-Test.exe')
const profile = join(root, 'CloudLab-Data')
const apiBaseUrl = 'http://127.0.0.1:3100'
const secret = (name) =>
  execFileSync(
    'wsl.exe',
    ['-d', 'Ubuntu-26.04', '--', 'bash', '-lc', 'cat ~/.local/share/ainote-cloud/lab-' + name],
    { encoding: 'utf8' }
  ).trim()
process.chdir(dirname(exe))
const app = await _electron.launch({ executablePath: exe, args: [], timeout: 30000 })
try {
  const identity = await app.evaluate(({ app }) => [
    app.getName(),
    app.getPath('userData'),
    app.getPath('sessionData')
  ])
  console.log(identity)
  assert.deepEqual(identity, ['白守 云同步测试版', profile, profile])
  const p = await app.firstWindow({ timeout: 15000 })
  await p.waitForFunction(() => !!window.api?.baishouCloud, undefined, { timeout: 15000 })
  const state = await p.evaluate(async () => {
    const { onboarding, incrementalSync, baishouCloud } = window.api
    const o = await onboarding.check()
    const c = await incrementalSync.getConfig()
    const s = await baishouCloud.getSessionState()
    return {
      root: o.currentPath,
      first: o.needsOnboarding,
      target: c.target,
      enabled: c.enabled,
      s3: !!(c.bucket || c.accessKey || c.secretKey || c.s3AccessKey || c.s3SecretKey),
      url: s.apiBaseUrl,
      lab: s.user?.email === 'lab@example.com',
      loggedIn: s.loggedIn,
      unlocked: s.unlocked
    }
  })
  console.log(state)
  assert.equal(resolve(state.root), join(profile, 'Vaults'))
  assert.equal(state.target, 'baishou-cloud')
  assert(!state.s3 && (!state.loggedIn || state.lab))
  assert.equal(state.url, apiBaseUrl)
  if (process.argv[2] === 'verify') {
    assert(!state.first && state.lab && state.enabled && state.unlocked)
    await assert.rejects(
      p.evaluate(() =>
        window.api.incrementalSync.testConnection({ target: 's3', endpoint: 'http://127.0.0.1:1' })
      ),
      /仅支持官方云同步/
    )
    await assert.rejects(
      p.evaluate((path) => window.api.onboarding.setDirectory(path), join(root, 'outside-test')),
      /CloudLab-Data/
    )
    await p.getByText('WSL-SSE-OK', { exact: false }).first().waitFor({ timeout: 15000 })
    console.log('Restart, S3 block, external directory block, cloud note OK')
  }
  if (process.argv[2] === 'prepare') {
    if (state.first) {
      await p.evaluate(async () => {
        await window.api.onboarding.finish()
      })
      await p.waitForTimeout(2000)
    }
    if (!state.loggedIn || !state.unlocked) {
      await p.evaluate(
        async ({ apiBaseUrl, password, masterPassword }) => {
          const c = window.api.baishouCloud
          await c.login({ email: 'lab@example.com', mode: 'password', apiBaseUrl, password })
          await c.unlockWithMasterPassword({ masterPassword })
        },
        { apiBaseUrl, password: secret('login'), masterPassword: secret('sync') }
      )
    }
    const result = await p.evaluate(async (apiBaseUrl) => {
      const { baishouCloud: c, incrementalSync: i } = window.api
      const s = await c.getSessionState()
      if (!s.unlocked || s.user?.email !== 'lab@example.com' || s.apiBaseUrl !== apiBaseUrl)
        throw Error('Not lab')
      const cfg = await i.getConfig()
      const next = {
        ...cfg,
        enabled: true,
        target: 'baishou-cloud',
        cloudApiBaseUrl: apiBaseUrl,
        cloudUserId: s.user.id,
        path: ''
      }
      await i.testConnection(next)
      await i.updateConfig(next)
      const r = await i.sync()
      return {
        ok: r.success,
        up: r.uploadedCount,
        down: r.downloadedCount,
        errors: r.errors?.length
      }
    }, apiBaseUrl)
    console.log(result)
  }
  await p.waitForTimeout(1500)
  console.log('Badge:', await p.locator('[data-testid=desktop-instance-badge]').allTextContents())
  await p.screenshot({ path: join(root, 'cloud-lab.png') })
} finally {
  await app.close()
}
