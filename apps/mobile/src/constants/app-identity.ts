import * as Application from 'expo-application'

/** 自用版（com.ainote.personal）：独立包名、独立内部存储，不参与上游更新 */
export const IS_PERSONAL_BUILD =
  process.env.EXPO_PUBLIC_AINOTE_PERSONAL === '1' ||
  Application.applicationId === 'com.ainote.cloudlab' ||
  Application.applicationId === 'com.ainote.personal'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const personalIcon = require('../../assets/images/icon-personal.png') as number
// eslint-disable-next-line @typescript-eslint/no-require-imports
const officialIcon = require('../../assets/images/icon.png') as number

/** 引导页与隐私弹窗使用的应用图标；自用版使用独立图标资源 */
export const APP_ICON: number = IS_PERSONAL_BUILD ? personalIcon : officialIcon
