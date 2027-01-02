# AINote 正式版安装包

从 2.3.2 起，正式版身份为 `com.ainote.stable`。Windows 安装版与免安装版共用 `%APPDATA%\AINote-Stable`，默认笔记放在其 Vaults 子目录。首次使用按引导选择目录。升级沿用正式版设置。旧 S3 版和清理测试版可并存，各自保留数据。请先退出免安装版（包括托盘），再启动安装向导。卸载时保留数据。

## 构建

1. 从仓库根目录以正式身份生成 Windows 目录。清理测试版继续使用 `AINOTE_ISOLATED_TEST=1` 且关闭 `AINOTE_STABLE`，两者使用不同输出目录。

```powershell
$env:AINOTE_STABLE = '1'
$env:AINOTE_ISOLATED_TEST = '0'
$env:AINOTE_PACK_OUT = 'D:\path\to\release\Windows'
node apps/desktop/scripts/build-personal.mjs
```

Android 在独立的临时工程中预构建，保留以上两个身份开关，并设置 `AINOTE_PERSONAL_BUILD=1`、`EXPO_PUBLIC_AINOTE_PERSONAL=1` 和 `BAISHOU_RELEASE_BUILD=1`。Gradle 通过 `AINOTE_SIGNING_PROPERTIES` 指向仓库外长期保留的正式签名属性文件，使用同一证书和递增的版本码。应用启动屏补丁见 [plain-splash-patch.mjs](../apps/mobile/scripts/plain-splash-patch.mjs)。
2. 在仓库根目录运行以下命令，参数为包含 `win-unpacked` 的父目录。

```powershell
node apps/desktop/scripts/build-personal-installer.mjs "D:\path\to\Windows"
```

也可以从 `apps/desktop` 执行 `pnpm run build:personal:installer`，它会读取 `AINOTE_PACK_OUT`。首次构建需要 electron-builder 的 NSIS 工具和资源。离线构建可将 `ELECTRON_BUILDER_NSIS_DIR` 及 `ELECTRON_BUILDER_NSIS_RESOURCES_DIR` 指向相应的解压目录。

脚本检查应用身份、版本、程序依赖和禁入文件，输出 `installer/AINote-<版本>-Windows-x64-Setup.exe`。已有同名安装包时会停止。构建不会上传文件，也不启用在线更新。无代码签名证书时 Windows 可能提示未知发布者。

## 三件套发布流程

每次 AINote 正式发版使用同一个版本号、同一个 GitHub Release。发布目标固定为 `chuang-code/AINote`，不使用上游的分平台发版标签。以下命令在仓库根目录的 Windows PowerShell 7.3+ 环境执行。

1. 更新两个 `src/version.json`，递增 Android 版本码，执行 `node scripts/sync-app-version.mjs`。确认代码已提交，GitHub 上的 `ainote-v<版本>` 标签与本地构建源码一致。
2. 使用 [隔离构建说明](AI-HANDOFF.md#本机工作区与构建) 为本次发布新建目录。Windows 构建到 `Windows/win-unpacked`，Android 使用独立工程和正式版签名重新构建，放到 `Android/AINote-<版本>-Android-arm64.apk`。设置好 JAVA_HOME、ANDROID_HOME 和 Node 环境。若 Android 构建工具版本不同，给脚本传入 `-BuildTools` 目录。
3. 运行 Prepare，从同一 Windows 成品生成安装版和免安装版。它已调用上面的安装包命令，无需重复执行。Check 只检查现有产物。三个文件分别为：

   - `Windows/installer/AINote-<版本>-Windows-x64-Setup.exe`
   - `Windows/AINote-<版本>-Windows-x64.zip`
   - `Android/AINote-<版本>-Android-arm64.apk`

```powershell
$dir = 'D:\path\to\release'
./scripts/ainote-release.ps1 -BuildDir $dir -Mode Prepare
./scripts/ainote-release.ps1 -BuildDir $dir -Mode Check
```

4. 正式发版时，使用仅对该仓库有 Contents 写权限的 GitHub 令牌。密钥保存在本机，勿写进仓库、命令参数明文或发布说明中。

```powershell
$token = Read-Host 'GitHub token' -AsSecureString
./scripts/ainote-release.ps1 -BuildDir $dir -Mode Publish -Token $token -Notes '本版更新说明'
```

Publish 先检查本地三个文件和标签源码，再新建或续传同版本草稿。远端三个文件的大小与 SHA-256 均匹配后才公开。网络中断后可重试，同名文件不一致会停止，不覆盖已发布版本。发布后自动匿名验证三个下载链接，也可单独执行只读检查。

```powershell
./scripts/ainote-release.ps1 -BuildDir $dir -Mode VerifyPublished
```
