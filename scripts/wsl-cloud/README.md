# 白守官方云协议本地联调

在 Ubuntu-26.04 的普通用户下运行仓库中的 mock-baishou-cloud.mjs。仅用于虚构数据。服务固定测试账号和可推导密钥，服务端也能解密，HTTP 仅监听 127.0.0.1。不要开放端口、接入私人库、输入正式凭据或当作备份。测试账号自带示例日记、设置和模型配置，必须使用隔离的开发版用户目录和空测试库。

## 连接

Windows 开发版打开「官方云同步 → 高级连接设置（服务器地址）」，手动保存 `http://127.0.0.1:3199`，确认地址后使用密码登录。内置本地快捷地址用的是 3100，端口不同。

- 测试邮箱 `bob@example.com`
- 登录密码 `TestPass123!`
- 同步主密码 `SyncPass123!`

Android 开发版可用 USB 调试执行 `adb reverse tcp:3199 tcp:3199` 后填相同地址，结束后用 `adb reverse --remove tcp:3199`。尚未做手机实测。两端正式包仍固定官方地址。

## 管理

在 Windows PowerShell 的 BaiShou 仓库根目录执行。首次部署需要 Ubuntu-26.04 启用 systemd、安装 /usr/bin/node 22 和 curl。安装命令会更新脚本并重启服务，保留快照。用户服务已设为随 WSL 用户服务管理器启动。Windows 重启后可用 start 唤起发行版，若 WSL 空闲退出，保持该发行版的终端打开。

```powershell
wsl.exe -d Ubuntu-26.04 -- bash scripts/wsl-cloud/install.sh
wsl.exe -d Ubuntu-26.04 -- systemctl --user start ainote-test-cloud
curl.exe --noproxy "*" -fsS http://127.0.0.1:3199/health
wsl.exe -d Ubuntu-26.04 -- journalctl --user -u ainote-test-cloud -n 20 --no-pager
wsl.exe -d Ubuntu-26.04 -- systemctl --user stop ainote-test-cloud
```

服务运行时执行 `./scripts/wsl-cloud/test.ps1`。需要本地已安装仓库依赖。脚本使用 Windows 上的两个核心客户端实例，测试未认证拒绝、调试接口禁用、登录和解锁、SSE、双向加密传输、过期写入及删除、历史版本、重启恢复、改名和删除。会重启服务并使现有会话失效，请避开其他联调。测试文件删除后仍保留历史数据。

设置 MOCK_CLOUD_STATE 时使用 WSL 用户目录 `~/.local/share/ainote-test-cloud/state.bin` 保存所有测试账号的文件、历史版本、密钥信封和修订号。每次写入都会重写整个快照，适合小规模测试，暂无自动清理。未设置时沿用原脚本内存模式。未实现生产账号体系、可靠备份或完整的官方后端功能。
