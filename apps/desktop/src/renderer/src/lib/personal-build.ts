import officialIcon from '@baishou/shared/assets/images/icon.png'
import personalIcon from '../../../../resources/icon-personal.png?asset'

/** 自用版构建标识：由构建期常量内联（见 electron.vite.config.ts） */
export const IS_PERSONAL_BUILD = process.env.AINOTE_PERSONAL === '1'

/** 侧栏与引导页使用的应用图标；自用版使用独立图标资源 */
export const APP_ICON = IS_PERSONAL_BUILD ? personalIcon : officialIcon
