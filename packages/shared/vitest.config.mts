import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import {
  classifyPackageTests,
  compactVitestProjects,
  resolveVitestMaxWorkers
} from '../../scripts/vitest-workspace.util.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const sharedCleanup = path.resolve(rootDir, '../../scripts/vitest-shared-cleanup.mjs')

const buckets = classifyPackageTests({
  rootDir,
  scanDirs: ['src'],
  hasJsdom: false,
  // 该测试会开启自用版文案覆盖并改写共享 i18n 单例，必须独立 worker，避免污染其它用例
  forceIsolated: ['src/i18n/__tests__/personal-overlay-apply.test.ts']
})

export default defineConfig({
  test: {
    pool: 'threads',
    maxWorkers: resolveVitestMaxWorkers({ kind: 'default' }),
    globals: true,
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html']
    },
    projects: compactVitestProjects([
      {
        extends: true,
        test: {
          name: 'node',
          isolate: false,
          setupFiles: [sharedCleanup],
          include: buckets.nodeShared
        }
      },
      {
        extends: true,
        test: {
          name: 'node-isolated',
          isolate: true,
          include: buckets.nodeIsolated
        }
      }
    ])
  }
})
