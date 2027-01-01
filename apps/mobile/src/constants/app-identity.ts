import { IS_PERSONAL_BUILD } from './personal-build-flag'

export { IS_PERSONAL_BUILD }

// eslint-disable-next-line @typescript-eslint/no-require-imports
const personalIcon = require('../../assets/images/icon-personal.png') as number
// eslint-disable-next-line @typescript-eslint/no-require-imports
const officialIcon = require('../../assets/images/icon.png') as number

/** 引导页与隐私弹窗使用的应用图标；自用版使用独立图标资源 */
export const APP_ICON: number = IS_PERSONAL_BUILD ? personalIcon : officialIcon
