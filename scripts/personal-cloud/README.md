# 白守自建云 · WSL 自用版

> 新环境部署、Web 控制台、备份恢复和代码入口请先看 [自建云部署与维护](../../docs/ainote-cloud-deployment.md)。
>
> 下文记录了早期联调环境，`Cloud-Preview` 路径、客户端名称和账号说明可能已过时，不应直接用来覆盖现用 OSS 客户端或数据。当前部署和独立测试请以新文档为准。

本次环境为 Windows + Ubuntu-26.04 WSL2 + 一台 USB 连接的 Android 手机。自建服务监听 `127.0.0.1:3100`。3199 是旧模拟服务，绝不能给真实库使用。下面的 PowerShell 命令从 `E:\MyCode\AINote` 运行。

## 从源码首次部署

在仓库根目录使用 PowerShell。以下命令适用于全新的测试环境，已有部署无需重复建号。WSL 需启用 systemd，提供 /usr/bin/node 和 curl。本次验证使用 Node 22.22.1。

```powershell
wsl.exe -d Ubuntu-26.04 -- bash scripts/personal-cloud/install.sh
```

在浏览器打开 `http://127.0.0.1:3100/`。首次设置时填写邮箱格式的登录名，输入并确认 12–128 位密码（默认），点击「创建并登录」。配置 HTTPS 或局域网访问时还需填写安装终端显示的初始化码。已有账号直接登录。首个账号自动成为管理员，在「账号管理」中可以新增普通用户和重置其登录密码。旧版升级前请先查看部署文档中的管理员指定方法，尤其是最早建号的用户为测试账号时。

在仓库根目录执行 `./scripts/personal-cloud/connect.ps1 -Android`，然后在两端选择自建地址，使用刚设置的账号密码。网页建号不会生成 owner.dpapi。

## 已有开发环境

本阶段使用独立测试版。Windows 运行 BaiShou-Cloud-Test.exe，Android 包名为 com.ainote.cloudlab。先看 [独立构建和验收范围](../../docs/ainote-cloud-phase1.md)。以下 Cloud-Preview 和 owner.ps1 说明只适用于此前已生成对应本地文件的环境，独立验收无需安装覆盖自用版。

1. 先做好两端本地库的独立备份，确认原 OSS 已完成同步。保留原安装目录和 OSS 配置。不要让 OSS 和新服务同时自动写同一库。建议先在空测试库试用，迁移时选资料完整的一端作为首次上传端，核对首次同步清单，再接另一端。不要把首次同步中的删除或冲突直接当成正常结果。
2. Windows 运行 `Cloud-Preview\Windows\win-unpacked\BaiShou-Personal.exe`，保留同目录全部文件。Android 自用版为 `Cloud-Preview\BaiShou-Personal-Cloud.apk`，沿用 com.ainote.personal 和 2.2.0 的签名、版本号及数据目录。请勿卸载原应用清数据。手机已装的 com.ainote.cloudlab 是独立联调版，只用于虚构账号，目录互不相同。
3. 以下命令唤起 WSL 并建立 USB 反向转发。手机需保持 USB 调试已授权，拔插、手机或电脑重启后重新执行。仅 Windows 使用时省略 -Android。电脑休眠、WSL 退出或手机断开 USB 后无法联机。启用局域网访问后，同一可信 Wi-Fi 下也可以直接使用电脑的内网地址（例如 http://192.168.1.20:3100），无需 USB 转发，详见部署文档。

```powershell
.\BaiShou\scripts\personal-cloud\connect.ps1 -Android
```

4. 自用账号为 `owner@ainote.local`，仅作为本地账号名，无需收邮件。只在自己的电脑上运行以下命令查看初始密码。密文在 Cloud-Preview/owner.dpapi，依赖创建它的 Windows 用户。不要分享终端输出。改密后此文件不会更新。

```powershell
.\BaiShou\scripts\personal-cloud\owner.ps1
```

5. 在两端「设置 → 官方云同步 → 高级连接设置」点「本地联调 (3100)」，或填 `http://127.0.0.1:3100` 保存节点。确认当前节点后才输入自建凭据。不要向自建服务提交官方账号密码。首次登录后另设同步主密码，离线保存应急恢复密钥。另一端使用相同账号与同步主密码解锁。正式自用账号初始没有文件和密钥信封，首次上传前请确认库选择正确。试验用 lab@example.com 有独立的样本库，不用于个人资料。
6. 离开自建服务可先停止自动同步，退出账号，恢复原存储选项。原有 OSS 仍可选择。断开手机映射可执行 `& "$env:USERPROFILE/android-sdk/platform-tools/adb.exe" reverse --remove tcp:3100`。

## 服务、账号和备份

服务使用 Ubuntu 自带 Node 22.22.1 的 node:sqlite，运行时会有实验性模块提示。SQLite 使用 WAL 和完整同步写入。每个账号的文件、历史、密钥信封、设备会话分开存储。客户端加密正文和附件，服务端仍可见账号、设备、文件路径、大小和修改时间。登录密码用 scrypt 保存，令牌仅保存摘要。上传完成前检查大小、SHA-256 和目标修订。下载链接有效期 5 分钟，设备会话失效后不能继续使用。历史默认按文件保留 10 版含当前版，可调整。单文件密文上限 100 MiB，在线文件和历史各 10 GiB。以本机磁盘可用空间为准。

仅支持管理员本地建号、密码登录、密码验证、修改密码、密钥信封、设备管理和同步相关接口。界面沿用上游，一些套餐、月流量和历史天数展示不适用。未提供短信邮件验证码、在线注册、支付、订阅和官方客服等服务。联网模型和插件仍遵循各自配置，自建同步不改变它们的请求去向。客户端还支持 HTTPS 域名根地址，不支持子路径。本部署支持本机、USB 和已配置的专用 WLAN，未做公网安全审计、大库压力或长期稳定性验证。

```powershell
wsl.exe -d Ubuntu-26.04 -- systemctl --user status ainote-cloud --no-pager
wsl.exe -d Ubuntu-26.04 -- systemctl --user restart ainote-cloud
wsl.exe -d Ubuntu-26.04 -- systemctl --user start ainote-backup
wsl.exe -d Ubuntu-26.04 -- systemctl --user list-timers ainote-backup.timer
wsl.exe -d Ubuntu-26.04 -- bash BaiShou/scripts/personal-cloud/install.sh
```

最后一条用于更新服务代码并重启，现有部署无需重复执行。运行文件在 `~/.local/lib/ainote-cloud`，数据库为 `~/.local/share/ainote-cloud/cloud.sqlite`。每日定时备份保留最近 7 份，含手工备份。备份路径为同目录 backups，移除会话和未完成上传，并执行 integrity_check。WSL 不运行时无法实时备份。请定期将完整 .sqlite 备份复制到另一块磁盘并保护访问权限，留意空间占用。联调专用 lab-login、lab-sync 文件仅包含随机测试凭据，不属于自用账号。

在 Ubuntu 终端添加账号时用以下命令，密码遵循「账号管理 → 登录密码策略」中的设置，默认 12 至 128 位。管理员需要重置登录密码时把 create 改为 reset，此操作撤销该账号所有会话，不能恢复同步主密码。

```bash
read -rsp '登录密码 ' pw
printf '%s' "$pw" | node ~/.local/lib/ainote-cloud/server.mjs create another@ainote.local
unset pw
```

## 恢复和复测

先在隔离副本验证备份。在仓库上级目录的一个 PowerShell 窗口运行第一条，看到 ready 后于 80 秒内在另一个窗口运行后两条。此检查使用内置联调账号的第 3 版及之后测试日记，不动在线库。结束按回车退出。

```powershell
wsl.exe -d Ubuntu-26.04 -- bash BaiShou/scripts/personal-cloud/restore-check.sh
Set-Location BaiShou
node_modules/.bin/tsx.cmd scripts/personal-cloud/windows.ts restore
```

真实恢复前先断开两端自动同步、停止 ainote-backup.timer 与 ainote-cloud，将 cloud.sqlite 及同名 -wal、-shm 一并移到单独保留目录，复制已核验快照到原 cloud.sqlite 位置并设置权限 600。启动服务和定时器。恢复后会话需重新登录。先用独立客户端核对文件与修订，避免旧客户端自动写回。不要在运行中覆盖数据库。

从工作区根目录执行下列测试。第一个使用临时库，第二个用打包 Windows 自用版和新的临时用户目录跑登录、解锁与历史版本查询，最后一个读取当前 lab 测试库。

```powershell
wsl.exe -d Ubuntu-26.04 -- node --test BaiShou/scripts/personal-cloud/test.mjs
node .\BaiShou\scripts\personal-cloud\desktop.mjs
Set-Location BaiShou
node_modules/.bin/tsx.cmd scripts/personal-cloud/windows.ts verify
```
