# AINote 二次开发：AI 接手说明

## 当前交接 · 2.3.2 已发布，下一阶段为 2.4.0

先读 [开发规则](../AGENTS.md) 和 [任务清单](../TODO.md)。2.3.2 正式版采用全新身份，保留两个在用的历史客户端。按 [正式版构建说明](ainote-windows-installer.md) 打包，发布脚本校验正式版身份与签名。下文清理测试版的构建标志和路径仅用于旧测试渠道。

- [2.3.2 下载](https://github.com/chuang-code/AINote/releases/tag/ainote-v2.3.2) 包含 Windows x64 安装版、免安装版和 Android ARM64 APK。Windows 未签名。桌面与 Android 定向验收通过，Android 已验证同版本覆盖安装。跨正式版本升级待后续实测。
- 2.3.2 源码 `fa6d138`，构建记录见 [任务清单](../TODO.md)。Windows 使用 `%APPDATA%\AINote-Stable`，Android 为 `com.ainote.stable`，版本码 235。正式版签名配置在本机 `D:\AINote-Signing\Stable\key.properties`，仅供构建工具通过环境变量引用，勿输出内容。旧测试版与旧个人版可并存。
- 历史版本 [2.3.1 Release](https://github.com/chuang-code/AINote/releases/tag/ainote-v2.3.1) 包含 Windows x64 安装版、免安装版和 Android ARM64 APK（版本码 234）。Windows 包未签名。2.3.1 恢复两端自选存储目录，维护署名为 chuang，原作版权在「开源许可与法律声明」。
- 本机开发分支 `feat/self-hosted-cloud-phase1` 的 4693e33 与 GitHub `ainote/main` 的 fb46c4d 在发布时文件树相同。标签 `ainote-v2.3.1` 指向 GitHub 提交。动手前查看 git status 和 git diff。原有未跟踪的 e2e/desktop/s3-dual/probe-click-buttons.mjs、probe-text.mjs 未随版本发布。
- **混合同步开发前读 [自建云版本管理与 S3 直传](ainote-cloud-s3-next.md)**。目前独立 S3/OSS 与自建云均已实现。混合模式尚未开发。建议先打通隔离桶内的上传、下载和历史恢复，再验证带宽。
- 操作指南见 [部署与管理](ainote-cloud-deployment.md)、[三件套发版](ainote-windows-installer.md)。[早期 S3 交付](self-hosted-s3-autosync.md) 和 [2.2.0 第一阶段](ainote-cloud-phase1.md) 仅供追溯。

这份文档记录本轮交接时的项目状态和操作边界。开始任何新任务前，先检查当前 Git 分支、工作区改动和用户最新要求；不要假定本机路径、正在运行的进程或测试结果永远不变。

## 项目与本轮范围

- AINote 是 BaiShou 的二次开发项目，包含 Windows 桌面端、Android 端、自建 S3/OSS 自动同步和自建云同步。保留原有同步功能，不要为清理上游界面而删除两套同步链路或兼容数据。
- 前期已清理个人版中的官方会员、升级和推广入口，调整自建云与「关于」文案，增加独立测试版，并为自建云增加 Web 控制台。`official-cloud` 等代码名仍被兼容接口和测试使用，不应仅按名称批量删除。
- 自建云实现位于 `scripts/personal-cloud/`；客户端相关实现分布在 `apps/desktop`、`apps/mobile` 和 `packages/core`、`packages/shared`。Web 入口是 `scripts/personal-cloud/web/` 和 `web-server.mjs`。
- 上游项目许可证、版权、第三方依赖及其必要归属信息仍应保留。清理产品内官方个人特色不等于删除法律声明。

## 严格区分现用数据与测试数据

- 旧 S3 个人版和 2.3.1 清理测试版均有日常使用场景。以设备、工作区和远端目标区分用途。当前 ADB 专用测试手机上的测试应用可按需覆盖、卸载和重置。
- 清理测试版 Android 包名为 `com.ainote.cleanup.test`，默认使用应用私有目录，用户可以通过系统选择器授权其他目录。Windows 默认使用系统用户配置目录，已有 2.3.0 配置继续生效。存储位置由用户选择。自动化测试时显式指定临时配置与工作区，不能把本机测试目录写成客户端限制。
- 可复用本地 RustFS、自建云测试账号和指定的阿里云 OSS 测试桶。旧配置可能仍指向个人 OSS，操作前核对实际目标。
- Android 另有 `com.ainote.cloudlab` 和 `com.ainote.s3test` 等旧测试包。安装前核对目标设备、包名和签名。

## 本机工作区与构建

- 此机器的源码仓库位于 `E:\MyCode\AINote\BaiShou`；已有依赖留在 E 盘复用，构建产物、归档、测试数据和备份整理在 `D:\AINote-Cloud-Test`。可以在 E 盘使用独立临时构建工程，完成后将成品复制到 D 盘并核对哈希；不要复制一整套依赖到 C 盘。
- 清理测试版 Windows 构建必须同时启用个人版构建和 `AINOTE_ISOLATED_TEST=1`。Android 必须同时设置 `AINOTE_PERSONAL_BUILD=1`、`AINOTE_ISOLATED_TEST=1`、`EXPO_PUBLIC_AINOTE_PERSONAL=1`；Release 预构建还使用 `BAISHOU_RELEASE_BUILD=1`。仅设置个人版标志会得到 `com.ainote.personal`，不能用作隔离测试。
- Android 独立测试包使用测试签名。测试签名备份存放在 D 盘本机的 `BuildTools/test-signing/`，不在 Git 仓库；更新已安装的同包名测试版时必须确认签名一致。不要读取、复制、上传或替换正式签名和私钥。
- `D:\AINote-Cloud-Test\BuildTools\build-personal-to-d.ps1 -Platform Android` 目前有保护性禁用，不能当作可用的自动构建脚本。Android 隔离构建应在独立临时工程完成 Expo prebuild，应用 `plain-splash-patch.mjs`，使用 E 盘现有依赖，再将 APK 复制到 D 盘。不要在现用源码的 Android 工程里随意执行会清空配置的 `prebuild --clean`。
- 构建后检查**最终成品**的包名、存储权限、`allowBackup`、签名和实际数据路径。临时目录如果包含指向源码/依赖的 junction，必须先确认目标并安全断开链接；不要递归删除链接指向的真实仓库或数据。

## AINote 发版约定

每次发布新版本，默认将 Windows x64 安装版 EXE、Windows x64 免安装 ZIP 和 Android ARM64 APK 一起打包，上传到 `chuang-code/AINote` 同一 GitHub Release。使用 `ainote-v<版本>` 标签，三件齐全后再发布并返回三个下载链接。按 [AINote 发版步骤](ainote-windows-installer.md#三件套发布流程) 运行 `scripts/ainote-release.ps1`。本地构建和普通源码提交不自动发布。

## 自建云运行与部署

- 部署步骤、备份和恢复说明见 [自建云部署与维护](ainote-cloud-deployment.md)。默认服务只监听本机 `127.0.0.1:3100`；根路径是 Web 控制台，`/health` 是健康检查。3100 曾运行已有服务，按实际服务和数据目录确认用途。已指定的本地测试服务可复用和重置。
- 空库在 Web 首次设置管理员。管理员可创建和管理账号、重置密码、调整文件及历史配额、查看全局统计和管理跨账号设备。普通用户仅管理自己及自己的设备。登录支持记住状态，局域网可按部署说明启用 HTTP，公网使用 HTTPS。服务端兼容客户端的 `POST /v1/account/devices/:id/revoke` 和旧的 `DELETE /v1/account/devices/:id`。
- 独立 Web 预览曾运行在本机 3117、使用 D 盘下单独的虚构数据；不要假定进程仍在，或把 3117 的测试账号当成正式账号。3199 是旧模拟服务，不用于真实数据。
- 变更用户日常使用的服务前，先明确用户授权，执行完整 SQLite 在线备份并核验，保留旧运行文件和 systemd 配置，使用备份副本和虚构账号验证，检查无进行中的上传，然后尽量缩短重启时间。部署后检查账号、密钥信封、会话、文件和历史；不要自动用旧快照覆盖可能已有新写入的真实数据库。
- 定时备份不保留会话和未完成上传；部署前的完整在线快照可能包含这些数据和其他敏感信息。备份、环境文件、账号密码、密钥、数据库和用户日记均不应提交到 GitHub。公网部署尚未完成安全审计和实际公网验收。

## 2.3.1 历史回归命令

本次对 2.3.1 源码执行 52 项定向测试，全部通过。Windows 下服务端通过 14 项，跳过的 3 项安装测试在 Ubuntu-26.04 中单独通过。核心库 23 项，移动端 12 项。未对真实桶、正式服务或手机执行同步。混合模式没有验收结果。

从仓库根目录运行 PowerShell。WSL 命令中的挂载路径按实际仓库调整。

```powershell
node --test scripts/personal-cloud/test.mjs
wsl.exe -d Ubuntu-26.04 --cd /mnt/e/MyCode/AINote/BaiShou --exec /usr/bin/node --test scripts/personal-cloud/install.test.mjs
Push-Location packages/core
../../node_modules/.bin/vitest.cmd run src/sync/__tests__/incremental-baishou-cloud.client.test.ts src/sync/__tests__/three-way-sync.whitelist.test.ts src/sync/__tests__/self-hosted-s3-windows.test.ts
Pop-Location
Push-Location apps/mobile
../../node_modules/.bin/vitest.cmd run --config vitest.config.mts src/services/__tests__/mobile-baishou-e2ee-streaming.test.ts src/services/__tests__/mobile-baishou-cloud-versions-error.test.ts src/services/__tests__/mobile-baishou-upload-hash-reuse.test.ts
Pop-Location
```

## 早期验证与额外检查

- Windows 和 Android 清理测试版均完成首次启动、本地虚构日记保存和重启读回；Android 实机确认独立包名和私有存储。测试版 S3 配置默认关闭且凭据为空，自建云默认未配置服务器。
- 自建云 Web 在独立预览中验证了登录、概览和移除虚构设备。部署前在完整备份的隔离副本中，用虚构账号验证登录、上传和下载；部署后检查了服务健康、未登录保护和数据记录一致性。
- 没有使用现用 OSS 凭据或真实账号执行端到端同步。正式双端同步、真实网络条件、长期稳定性以及公网部署仍需用户在安全的隔离数据环境中验收；不要声称这些场景已通过。

下面命令从仓库根目录执行；请按当前系统的 Node、pnpm、WSL 和路径调整。测试使用独立临时数据，运行前核对测试目标：

```powershell
# 自建云服务端与安装脚本测试；Node 需支持 node:sqlite
wsl.exe -d Ubuntu-26.04 -- env TMPDIR=/mnt/d/AINote-Cloud-Test/BuildTools/temp node --test /mnt/e/MyCode/AINote/BaiShou/scripts/personal-cloud/install.test.mjs /mnt/e/MyCode/AINote/BaiShou/scripts/personal-cloud/test.mjs

# 桌面隔离身份与路径
node_modules/.bin/vitest.cmd run apps/desktop/src/main/__tests__/cleanup-test-identity.test.ts apps/desktop/src/main/services/__tests__/cleanup-test-storage-guard.test.ts

# 类型检查；桌面 web/node 项目需要关闭 composite 后执行 noEmit
node_modules/.bin/tsc.cmd --noEmit --composite false -p apps/desktop/tsconfig.web.json
node_modules/.bin/tsc.cmd --noEmit --composite false -p apps/desktop/tsconfig.node.json
node_modules/.bin/tsc.cmd --noEmit -p apps/mobile/tsconfig.json
```

移动端 Vitest 必须使用移动端配置和工作目录，否则 React Native 的测试全局变量不会初始化：

```powershell
Push-Location apps/mobile
node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts src/services/__tests__/mobile-personal-endpoint-gate.test.ts src/services/__tests__/mobile-personal-scope-isolation.test.ts src/screens/SettingsScreen/__tests__/settings-hub-personal-entries.test.ts
Pop-Location
```

## Git 与交接注意事项

- 本地开发分支的历史与 GitHub `ainote/main` 的早期源码快照历史是独立的；本轮开始时两者文件树相同，但不是祖先关系。不要对远端执行强推、重置，或将两条历史当作可以直接快进的同一条历史。先检查实际远端和分支，再选择安全的发布方式。
- `origin` 是上游仓库，`ainote` 是用户自己的 GitHub 仓库；没有明确授权时不要推送到上游。不要提交个人数据、密钥、设备配置、生成的安装包、数据库、备份或本机临时文件。
- 不要使用 `git reset --hard`、`git clean`、覆盖安装或清理用户设备数据。工作区中可能有用户尚未提交的文件；即使它们没有包含在某次提交里，也要保留。
