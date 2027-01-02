# AINote 自建云第一阶段交接

> 历史交付记录。当前基线见 [AI 接手说明](AI-HANDOFF.md)，新方案见 [自建云与 S3 直传](ainote-cloud-s3-next.md)。

2026-12-31 · 基线 `ainote-v2.2.0`（`db24417`） · 上游 [BaiShou v2.0.20](https://github.com/foxletters-hq/BaiShou/tree/v2.0.20)

## 代码入口

| 目录 | 用途 |
| --- | --- |
| [scripts/personal-cloud](../scripts/personal-cloud/README.md) | 自建服务、SQLite 存储、设备会话、同步及历史、WSL 安装和备份。默认本机端口 3100 |
| [scripts/wsl-cloud](../scripts/wsl-cloud/README.md) | 早期模拟服务，3199 仅限虚构数据。isolated.gradle 用于安卓独立版打包 |
| apps/desktop、apps/mobile | 自定义节点、实时通知、离线恢复、伙伴消息触发、历史版本与关联媒体恢复 |
| packages/core、packages/shared | 同步范围、跨端目录、问答排序、三方同步清单及附件选择 |

本阶段由客户端直接连接自建服务，文件和历史保存在服务器。保留原 S3/OSS 模式，两种模式不要同时写同一库。Windows 独立联调版限制为官方云协议。正式使用的 S3 程序和数据目录与联调版分离。

## 构建和验证

按仓库说明准备开发依赖。以下命令从仓库根目录运行。Windows 在新的 PowerShell 会话中构建，使用独立输出目录，数据保存在 win-unpacked 同级的 CloudLab-Data。

```powershell
$env:AINOTE_CLOUD_LAB = '1'
$env:AINOTE_PACK_OUT = Join-Path $PWD 'apps/desktop/dist-cloud-lab'
node apps/desktop/scripts/build-sandbox.mjs
```

安卓使用 JDK 17、Android SDK 和本机调试签名。使用同一调试签名才能覆盖更新既有测试版。签名文件不入库。

```powershell
Push-Location apps/mobile/android
./gradlew.bat -I ../../../scripts/wsl-cloud/isolated.gradle :app:assembleRelease
Pop-Location
```

服务端测试会启动临时实例。下面的共享层回归不依赖手机或真实账号。

```powershell
wsl.exe -d Ubuntu-26.04 -- node --test scripts/personal-cloud/test.mjs
Push-Location packages/shared
node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts session-json-merge cloud-journal-media three-way-merge baishou-cloud-keyed-hash sync-manifest-removed
Pop-Location
```

## 验收结论

| 项目 | 结果 |
| --- | --- |
| 数据范围 | 45 个样本中 43 个跨端一致，2 个聊天背景按设计仅留本机。含日记、总结、记忆、图谱、资料、伙伴和附件 |
| 伙伴聊天 | 消息和回复结束触发同步，双端问答按组排列 |
| 离线和重启 | 双端断开恢复、前后台切换、客户端强制退出、服务重启和上传中断已验证，失败后按整文件重传 |
| 删除和首次恢复 | 双向删除、离线删除、历史预览与回退已验证。空白 Windows 恢复 62 个文件，重启再同步无重复上传 |
| 批量和高频 | WSL 副本一次新增 259 项约 3.2 秒。空白安卓接收 321 个文件约 26.5 秒，与 Windows、云端逐项一致。连续写入 60 次后收敛到最终内容 |
| 恢复媒体 | 双端时光机均能找回缺失的相对路径 PNG、WAV，内容与原件一致。保留已有附件。缺失版本会提示 |
| 稳定性 | 静置 20 分钟，21 次采样进程及版本均稳定，随后安卓恢复历史，Windows 自动收到，附件未重复上传 |
| 最后一轮回归 | 共享层 81、安卓 14、桌面 11、WSL 2，共 108 项通过。四个 TypeScript 检查目标通过 |

这些结果来自本机 WSL 和 USB 转发。未测公网 5 Mbps、跨夜稳定性及超大库。日记和附件没有严格绑定的版本对，按日记历史时间选择可用媒体版本。暂未调整日记并发冲突策略。

## 后续范围

第二阶段拟清理会员、推广、联系官方和上游更新入口。第三阶段再增加可选的自建云管理与 S3 直传。继续保留纯服务器模式。

源码、官网、官方美术与商标适用不同的仓库声明。参见 [LICENSE](../LICENSE)、[美术资产说明](../legal/LICENSE-ASSETS.md) 和 [商标规则](../legal/TRADEMARK.md)。本阶段仅做个人自用联调，未制作公开发行包。
