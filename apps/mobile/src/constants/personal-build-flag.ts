import * as Application from 'expo-application'

/**
 * 自用版（com.ainote.personal）与云同步测试版（com.ainote.cloudlab）识别。
 * 单独成模块以便仅需构建标识的服务在测试环境中无需加载图标资源。
 */
export const IS_PERSONAL_BUILD =
  process.env.EXPO_PUBLIC_AINOTE_PERSONAL === '1' ||
  Application.applicationId === 'com.ainote.cloudlab' ||
  Application.applicationId === 'com.ainote.stable' ||
  Application.applicationId === 'com.ainote.cleanup.test' ||
  Application.applicationId === 'com.ainote.personal'
