import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const testState = vi.hoisted(() => ({ home: '' }))
vi.mock('electron', () => ({ app: { getPath: () => testState.home } }))
import { checkCloudLabRoot } from '../cloud-lab-path'

describe('cleanup test storage guard', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    if (testState.home) rmSync(testState.home, { recursive: true, force: true })
    testState.home = ''
  })

  it('allows the installed test client to select a workspace outside its profile', () => {
    vi.stubEnv('AINOTE_ISOLATED_TEST', '1')
    vi.stubEnv('AINOTE_CLOUD_LAB', '0')
    const chosen = join(tmpdir(), 'my-notes')
    expect(checkCloudLabRoot(chosen)).toBe(chosen)
  })

  it('keeps the separate legacy cloud lab harness confined', () => {
    vi.stubEnv('AINOTE_CLOUD_LAB', '1')
    testState.home = mkdtempSync(join(tmpdir(), 'ainote-isolated-guard-'))
    expect(checkCloudLabRoot(join(testState.home, 'Vaults'))).toBe(join(testState.home, 'Vaults'))
    expect(() => checkCloudLabRoot(dirname(testState.home))).toThrow('独立测试数据目录')
    expect(() =>
      checkCloudLabRoot(join(dirname(testState.home), 'BaiShou_Root_Personal'))
    ).toThrow()
  })
})
