// Run the built sandbox with --user-data-dir=<new empty temporary directory>.
// The dialog is the only source selector replaced. Use real main handlers and SQLite.
const { app, dialog, ipcMain, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const profile = app.commandLine.getSwitchValue('user-data-dir')
if (
  !profile ||
  !path.basename(profile).startsWith('md-smoke-') ||
  process.env.AINOTE_SANDBOX !== '1'
)
  throw Error('Isolated test profile required')
app.setPath('userData', profile)
const root = path.join(profile, 'storage')
const source = path.join(profile, 'samples')
const settings = path.join(profile, 'baishou_settings.json')
if (!fs.existsSync(settings)) {
  fs.mkdirSync(root)
  fs.mkdirSync(source)
  fs.writeFileSync(
    settings,
    JSON.stringify({ custom_storage_root: root, onboarding_completed: true }),
    { flag: 'wx' }
  )
} else assert.equal(JSON.parse(fs.readFileSync(settings)).custom_storage_root, root)
const handlers = new Map()
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (name, fn) => {
  handlers.set(name, fn)
  handle(name, fn)
}
let selected = source
dialog.showOpenDialog = async () => ({ filePaths: [selected], canceled: false })
dialog.showErrorBox = (title, message) => console.error(title, message)
BrowserWindow.prototype.show = function () {}
const log = (...items) =>
  fs.appendFileSync(path.join(profile, 'checks.log'), items.join(' ') + '\n')
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms))
const timeout = setTimeout(() => {
  log('timeout')
  app.exit(2)
}, 180000)
async function run() {
  while (!handlers.has('markdown:run')) await wait(200)
  await wait(800)
  assert.equal(app.getPath('userData'), profile)
  let cancel = false
  let exclusion
  const event = {
    sender: {
      id: 42,
      isDestroyed: () => false,
      send(name) {
        if (cancel && name === 'markdown:progress') {
          exclusion = Promise.all([
            assert.rejects(() => call('incrementalSync:planSync')),
            assert.rejects(() => call('vault:switch', 'Personal'), /正在导入/),
            assert.rejects(
              () => call('diary:create', { date: '2019-01-01', content: '禁止并发写入' }),
              /正在导入/
            ),
            call('s3Auto:run', 'isolated').then((r) => assert.equal(r.outcome, 'busy'))
          ])
          void call('markdown:cancel')
        }
      }
    }
  }
  const call = (name, ...args) => handlers.get(name)(event, ...args)
  const choose = () => call('markdown:choose', selected.endsWith('.zip') ? 'zip' : 'folder')
  const add = (key, content) => fs.writeFileSync(path.join(source, key + '.md'), content)
  const preview = async () => {
    const p = await choose()
    log('scan', p.rows.length, p.rows.filter((r) => r.status === 'ready').length)
    return p
  }
  const runBatch = async (p) => {
    const r = await call('markdown:run', p.token)
    log('result', r.added, r.stopped, r.error || 'ok')
    assert.ok(!r.error)
    return r
  }
  const sample = process.env.MD_IMPORT_SAMPLE
  if (sample) {
    selected = sample
    const p = await preview()
    assert.equal(p.rows.length, 7)
    if (process.env.MD_RESTART === '1') assert.ok(p.rows.every((r) => r.status === 'existing'))
    else assert.equal((await runBatch(p)).added, 7)
    for (const row of p.rows) {
      const d = await call('diary:findByDate', row.date)
      assert.equal(d.content, row.content)
    }
    assert.ok((await preview()).rows.every((r) => r.status === 'existing'))
    log('7 verified')
    const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())
    assert.ok(win)
    const js = (code) => win.webContents.executeJavaScript(code)
    while (win.webContents.isLoading()) await wait(150)
    await js("location.hash='/settings/general'")
    const until = async (expr) => {
      for (let i = 0; i < 60; i++) {
        if (await js(expr)) return
        await wait(200)
      }
      throw Error('Missing UI: ' + expr + ' route ' + (await js('location.hash')))
    }
    const nav =
      "Array.from(document.querySelectorAll('.settings-nav-group button')).find(b=>b.innerText.includes('导入 Markdown'))"
    await until('!!' + nav)
    await js(nav + '.click()')
    await until("document.body.innerText.includes('选择 ZIP')")
    await js(
      "Array.from(document.querySelectorAll('button')).find(b=>b.innerText.includes('选择 ZIP')).click()"
    )
    await until("document.body.innerText.includes('预计新增 0')")
    log('settings UI verified')
    if (process.env.MD_RESTART === '1') {
      selected = source
      const again = await preview()
      assert.equal(again.rows.filter((r) => r.status === 'ready').length, 0)
      const ids = new Set()
      for (const row of again.rows.filter((r) => r.date.startsWith('199'))) {
        const day = await call('diary:findByDate', row.date)
        assert.equal(day.content, row.content)
        assert.ok(day.id && !ids.has(day.id))
        ids.add(day.id)
      }
      log('post-restart unique IDs verified', ids.size)
    }
    selected = fs.mkdtempSync(path.join(profile, 'ui-'))
    const date = process.env.MD_RESTART === '1' ? '2009-01-02' : '2009-01-01'
    fs.writeFileSync(path.join(selected, date + '.md'), '界面测试')
    await js(
      "Array.from(document.querySelectorAll('button')).find(b=>b.innerText.includes('选择文件夹')).click()"
    )
    await until("document.body.innerText.includes('预计新增 1')")
    await js(
      "Array.from(document.querySelectorAll('label')).find(b=>b.innerText.includes('我已核对')).querySelector('input').click()"
    )
    await js(
      "Array.from(document.querySelectorAll('button')).find(b=>b.innerText.includes('确认新增')).click()"
    )
    await until("document.body.innerText.includes('本地导入完成')")
    assert.equal((await call('diary:findByDate', date)).content, '界面测试')
    log('UI write verified')
  }
  if (process.env.MD_RESTART !== '1') {
    selected = source
    add('2017-02-01', '原文\n\n👩‍💻')
    const before = await preview()
    add('2017-02-01', '正文已变')
    await assert.rejects(() => call('markdown:run', before.token), /重新扫描/)
    add('2017-02-02', '第二篇')
    cancel = true
    assert.equal((await runBatch(await preview())).added, 1)
    assert.ok(exclusion)
    await exclusion
    log('sync and write exclusion verified')
    cancel = false
    add('2017-02-01', '拒绝覆盖')
    const p = await preview()
    assert.equal(p.rows[0].status, 'different')
    assert.equal((await runBatch(p)).added, 1)
    assert.equal((await call('diary:findByDate', '2017-02-01')).content, '正文已变')
    log('stale, cancel, conflict verified')
    const pending = path.join(profile, 'markdown-imports', 'pending.json')
    add('2017-02-03', '测试中断')
    const interrupted = await preview()
    const unlink = fs.promises.unlink
    fs.promises.unlink = async (file) => {
      if (path.resolve(file) === pending) throw new Error('injected interruption')
      return unlink(file)
    }
    try {
      const response = await call('markdown:run', interrupted.token)
      assert.match(response.error, /injected interruption/)
      assert.ok(fs.existsSync(pending))
    } finally {
      fs.promises.unlink = unlink
    }
    await call('markdown:recover')
    assert.ok(!fs.existsSync(pending))
    log('checkpoint verified')
    const n = Number(process.env.MD_STRESS || 0)
    if (n) {
      for (let i = 0; i < n; i++)
        add(
          new Date(Date.UTC(1990, 0, i + 1)).toISOString().slice(0, 10),
          '第 ' + i + ' 篇\n\n#测试'
        )
      const start = Date.now()
      assert.equal((await runBatch(await preview())).added, n)
      log('stress', n, Date.now() - start)
    }
  }
  clearTimeout(timeout)
  log('PASS')
  app.exit(0)
}
if (process.env.MD_ASAR === '1') {
  require(
    path.resolve(
      __dirname,
      '../../../../Release-2.2.0/win-unpacked/resources/app.asar/out/main/index.js'
    )
  )
} else require('../out/main/index.js')
run().catch((e) => {
  log('FAIL', e.stack)
  app.exit(1)
})
