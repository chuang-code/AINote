import { resolve, dirname } from 'path'
import { fileURLToPath } from 'url'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

const configDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(configDir, '../..')

/** 打进 main/preload bundle 的包：monorepo 工作区 + 小型 electron 工具库 */ const bundleIntoMain =
  [
    '@baishou/ai',
    '@baishou/core-desktop',
    '@baishou/database-desktop',
    '@baishou/shared',
    '@baishou/store',
    '@baishou/ui',
    '@electron-toolkit/utils',
    '@electron-toolkit/preload'
  ]

const workspaceAliases = {
  '@baishou/ai': resolve(repoRoot, 'packages/ai'),
  '@baishou/core/shared': resolve(repoRoot, 'packages/core/src/index.shared.ts'),
  '@baishou/core-desktop': resolve(repoRoot, 'packages/core-desktop'),
  '@baishou/database-desktop': resolve(repoRoot, 'packages/database-desktop'),
  '@baishou/shared/cache': resolve(repoRoot, 'packages/shared/src/cache/index.ts'),
  '@baishou/shared': resolve(repoRoot, 'packages/shared'),
  '@baishou/store': resolve(repoRoot, 'packages/store'),
  '@baishou/ui': resolve(repoRoot, 'packages/ui/src')
}

/** 主进程与 preload 共用同一份构建期常量，避免窗口标识与渲染层标识不一致 */
const buildTimeDefines = {
  'process.env.AINOTE_CLOUD_LAB': JSON.stringify(process.env.AINOTE_CLOUD_LAB === '1' ? '1' : '0'),
  'process.env.AINOTE_SANDBOX': JSON.stringify(process.env.AINOTE_SANDBOX === '1' ? '1' : '0'),
  'process.env.AINOTE_PERSONAL': JSON.stringify(process.env.AINOTE_PERSONAL === '1' ? '1' : '0'),
  'process.env.AINOTE_STABLE': JSON.stringify(process.env.AINOTE_STABLE === '1' ? '1' : '0'),
  'process.env.AINOTE_ISOLATED_TEST': JSON.stringify(
    process.env.AINOTE_ISOLATED_TEST === '1' ? '1' : '0'
  ),
  // 短构建号随产物内联，保证换包后窗口标识能反映真实版本
  'process.env.AINOTE_BUILD_TAG': JSON.stringify(process.env.AINOTE_BUILD_TAG ?? '')
}

export default defineConfig({
  main: {
    define: buildTimeDefines,
    plugins: [
      {
        name: 'resolve-workspace-subpaths',
        resolveId(id) {
          if (id === '@baishou/core/shared') {
            return workspaceAliases['@baishou/core/shared']
          }
          if (id === '@baishou/shared/cache') {
            return workspaceAliases['@baishou/shared/cache']
          }
          if (
            id === 'better-sqlite3' ||
            id.startsWith('better-sqlite3/') ||
            id === 'sqlite-vec' ||
            id.startsWith('sqlite-vec/') ||
            id === 'dugite' ||
            id.startsWith('dugite/') ||
            id === '@libsql/client' ||
            id.startsWith('@libsql/client/')
          ) {
            return { id, external: true }
          }
          return null
        }
      },
      externalizeDepsPlugin({ exclude: bundleIntoMain })
    ],
    resolve: {
      alias: workspaceAliases
    },
    ssr: {
      external: ['better-sqlite3', 'sqlite-vec', 'dugite', '@libsql/client']
    },
    build: {
      rollupOptions: {
        output: {
          interop: 'compat'
        },
        external: (id) => {
          if (
            id === 'electron' ||
            id === 'pdf-parse' ||
            id.includes('better-sqlite3') ||
            id.includes('sqlite-vec') ||
            id.includes('dugite') ||
            id.includes('@libsql/client')
          ) {
            return true
          }
          return false
        }
      }
    }
  },
  preload: {
    define: buildTimeDefines,
    plugins: [externalizeDepsPlugin({ exclude: bundleIntoMain })],
    resolve: {
      alias: workspaceAliases
    },
    build: {
      rollupOptions: {
        output: {
          interop: 'compat'
        },
        external: ['electron', '@libsql/client']
      }
    }
  },
  renderer: {
    define: buildTimeDefines,
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        react: resolve(repoRoot, 'node_modules/react'),
        'react-dom': resolve(repoRoot, 'node_modules/react-dom'),
        ...workspaceAliases
      }
    },
    plugins: [react()],
    // 硬刷新（清空模块缓存）时预打包常用重依赖，缩短 Vite 冷 transform
    optimizeDeps: {
      include: [
        'react',
        'react-dom',
        'react-router-dom',
        'framer-motion',
        'i18next',
        'react-i18next',
        'zustand',
        'lucide-react',
        'd3-force',
        'katex',
        'highlight.js'
      ]
    }
  }
})
