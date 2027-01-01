// Keep the attribution and license destinations identical on both platforms.
const repo = 'https://github.com/chuang-code/AINote'
export const legalTitle = '开源许可与法律声明'
export const legalNotices = [
  [
    '原作版权',
    'AINote 基于白守（BaiShou）二次开发。原作版权归狐信科技 (Foxletters) 所有。',
    'Copyright (C) 2026 郑州市金水区狐信网络科技工作室 (Foxletters).'
  ],
  ['修改与维护', 'chuang 维护 AINote 个人版，修改了自建云同步、账号管理和存储设置等功能。'],
  [
    '开源许可',
    '客户端及核心源代码采用 GNU Affero General Public License 第 3 版或更高版本（AGPL-3.0-or-later）。你可以依照该许可使用、修改和再分发源代码。'
  ],
  [
    '免责声明',
    '在适用法律允许的范围内，本软件按现状提供，不提供任何明示或默示担保，包括适销性和特定用途适用性担保。'
  ],
  [
    '第三方组件',
    '第三方代码、图标和其他资源各自适用原许可。原项目的商标和官方美术资产不在 AGPL 授权范围内。'
  ]
] as const
export const legalLinks = [
  ['查看完整许可证', repo + '/blob/main/LICENSE'],
  ['AINote 源码', repo],
  ['白守原项目', 'https://github.com/foxletters-hq/BaiShou'],
  ['版权与第三方许可声明', repo + '/blob/main/legal/COPYRIGHT']
] as const
