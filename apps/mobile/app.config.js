/** @type {import('expo/config').ExpoConfig} */
const original = require('./app.json').expo
const versionManifest = require('./src/version.json')
const sandbox = process.env.EXPO_PUBLIC_AINOTE_SANDBOX === '1'
const personal = !sandbox && process.env.AINOTE_PERSONAL_BUILD === '1'
const isolatedTest = personal && process.env.AINOTE_ISOLATED_TEST === '1'

const stable = process.env.AINOTE_STABLE === '1'
if (stable && (!personal || isolatedTest)) throw new Error('正式版必须单独启用个人构建')
const selectableStorage = stable || isolatedTest

const PERSONAL = {
  package: 'com.ainote.personal',
  scheme: 'baishou-personal',
  icon: './assets/images/icon-personal.png',
  adaptiveForeground: './assets/images/android-icon-foreground-personal.png',
  // 与图标圆形底色一致，自适应图标被系统遮罩裁切后不出现白边
  adaptiveBackground: '#2C2E3A'
}

const STORAGE_PERMISSIONS = [
  'android.permission.MANAGE_EXTERNAL_STORAGE',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE'
]

/** 旧版个人包和 S3 沙盒保持内部存储；当前 AINote 可按需切换到用户选择的目录 */
function withoutExternalStorage(android) {
  return {
    ...android,
    allowBackup: false,
    requestLegacyExternalStorage: false,
    permissions: android.permissions.filter(
      (permission) => !permission.endsWith('_EXTERNAL_STORAGE')
    ),
    blockedPermissions: STORAGE_PERMISSIONS
  }
}

function withPersonalIdentity(config) {
  return {
    ...config,
    name: stable ? 'AINote' : isolatedTest ? 'AINote 清理测试版' : '白守',
    scheme: stable ? 'ainote-stable' : isolatedTest ? 'ainote-cleanup-test' : PERSONAL.scheme,
    icon: PERSONAL.icon,
    // 版本唯一来源：src/version.json（与 scripts/sync-app-version.mjs 一致）
    version: versionManifest.version,
    android: {
      ...(selectableStorage
        ? { ...config.android, allowBackup: false }
        : withoutExternalStorage(config.android)),
      package: stable
        ? 'com.ainote.stable'
        : isolatedTest
          ? 'com.ainote.cleanup.test'
          : PERSONAL.package,
      versionCode: versionManifest.versionCode,
      adaptiveIcon: {
        foregroundImage: PERSONAL.adaptiveForeground,
        backgroundColor: PERSONAL.adaptiveBackground
      }
    },
    plugins: config.plugins
      .filter(
        (plugin) =>
          plugin !== './plugins/withAndroidDevVariant.js' &&
          (selectableStorage || plugin !== './plugins/withAndroidStoragePermissions.js')
      )
      .map((plugin) =>
        Array.isArray(plugin) && plugin[0] === 'expo-notifications'
          ? [plugin[0], { ...plugin[1], icon: PERSONAL.icon }]
          : plugin
      )
  }
}

const base = sandbox
  ? {
      ...original,
      name: 'AINote S3 Test',
      scheme: 'ainote-s3-test',
      android: {
        ...withoutExternalStorage(original.android),
        package: 'com.ainote.s3test'
      },
      plugins: original.plugins.filter(
        (p) =>
          ![
            './plugins/withAndroidStoragePermissions.js',
            './plugins/withAndroidReleaseSigning.js',
            './plugins/withAndroidDevVariant.js'
          ].includes(p)
      )
    }
  : personal
    ? withPersonalIdentity(original)
    : original

/**
 * 正式 Release 打包（BAISHOU_RELEASE_BUILD=1）不注入 expo-dev-client，
 * 避免安装后仍尝试连接 Metro / 开发菜单导致闪退或资源加载失败。
 */
module.exports = () => {
  const isReleaseBuild = process.env.BAISHOU_RELEASE_BUILD === '1'
  if (!isReleaseBuild) {
    return base
  }

  const plugins = base.plugins.filter((plugin) => {
    if (plugin === 'expo-dev-client') return false
    if (Array.isArray(plugin) && plugin[0] === 'expo-dev-client') return false
    return true
  })

  return { ...base, plugins }
}
