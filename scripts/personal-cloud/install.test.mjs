import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

function runIsolatedInstaller(t, config) {
  const root = mkdtempSync(join(tmpdir(), 'ainote-install-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const log = join(root, 'calls.log')
  mkdirSync(join(home, '.config'), { recursive: true })
  mkdirSync(bin)
  if (config) writeFileSync(join(home, '.config', 'ainote-cloud.env'), config)
  for (const name of ['systemctl', 'curl']) {
    writeFileSync(join(bin, name), '#!/bin/sh\nprintf "%s\\n" "' + name + ' $*" >> "$TEST_LOG"\n', {
      mode: 0o755
    })
  }
  const result = spawnSync('bash', [join(import.meta.dirname, 'install.sh')], {
    cwd: import.meta.dirname,
    env: {
      ...process.env,
      HOME: home,
      XDG_RUNTIME_DIR: root,
      PATH: bin + ':' + process.env.PATH,
      TEST_LOG: log
    },
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr || result.stdout)
  const units = join(home, '.config', 'systemd', 'user')
  return {
    service: readFileSync(join(units, 'ainote-cloud.service'), 'utf8'),
    backup: readFileSync(join(units, 'ainote-backup.service'), 'utf8'),
    web: readFileSync(join(home, '.local', 'lib', 'ainote-cloud', 'web', 'index.html'), 'utf8'),
    webServer: readFileSync(join(home, '.local', 'lib', 'ainote-cloud', 'web-server.mjs'), 'utf8'),
    calls: readFileSync(log, 'utf8'),
    output: result.stdout
  }
}

test(
  'installer uses the same environment file for service and backup',
  { skip: process.platform === 'win32' },
  (t) => {
    const result = runIsolatedInstaller(t, 'PORT=3117\nAINOTE_DATA=/isolated/cloud-data\n')
    const environment = 'EnvironmentFile=-%h/.config/ainote-cloud.env'
    assert.match(result.service, /AINOTE_SETUP_FILE=%t\/ainote-cloud-setup-code/)
    assert.ok(result.service.includes(environment))
    assert.ok(result.backup.includes(environment))
    assert.match(result.web, /AINote Cloud/)
    assert.match(result.webServer, /serveManagementPage/)
    assert.match(result.output, /Custom PORT\/PUBLIC_URL configured/)
    assert.doesNotMatch(result.calls, /curl /)
  }
)

test(
  'installer checks the default health endpoint with default settings',
  { skip: process.platform === 'win32' },
  (t) => {
    const result = runIsolatedInstaller(t, '')
    assert.match(result.calls, /curl -fsS http:\/\/127\.0\.0\.1:3100\/health/)
  }
)

test(
  'installer avoids the default health check for a configured public origin',
  { skip: process.platform === 'win32' },
  (t) => {
    const result = runIsolatedInstaller(t, 'PUBLIC_URL=https://sync.example.com\n')
    assert.match(result.output, /Custom PORT\/PUBLIC_URL configured/)
    assert.doesNotMatch(result.calls, /curl /)
  }
)
