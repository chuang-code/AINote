# AINote 自建云部署与维护

本文针对仓库中的 `scripts/personal-cloud` 同步服务，适用于 Linux 或启用了 systemd 的 WSL。服务提供同步 API、Web 控制台和本机命令行管理；桌面和 Android 客户端中的「自建云同步」是客户端配置界面。

现有环境中已运行服务时，先确认自己的实际安装路径、数据目录和备份情况，不要把下面的首次安装步骤直接用于覆盖线上部署。本文的部署说明不等同于公网安全审计结果。

## 代码和数据在哪里

| 路径 | 用途 |
| --- | --- |
| `scripts/personal-cloud/server.mjs` | HTTP API、会话和事件通知 |
| `scripts/personal-cloud/store.mjs` | SQLite、账号及备份 |
| `scripts/personal-cloud/sync.mjs` | 同步文件、修订和历史处理 |
| `scripts/personal-cloud/web/`、`web-server.mjs` | 同源 Web 控制台及静态文件处理 |
| `scripts/personal-cloud/install.sh` | 安装服务文件及 systemd 用户单元；会重启该用户的服务 |
| `scripts/personal-cloud/connect.ps1` | 此工作站上的 WSL/USB 连接辅助脚本 |
| `scripts/personal-cloud/test.mjs` | 使用临时数据库和虚构账号的服务端集成测试 |
| `~/.local/lib/ainote-cloud/` | 安装后的运行代码，不是源码仓库 |
| `~/.local/share/ainote-cloud/cloud.sqlite` | 默认数据库；可用 `AINOTE_DATA` 改变数据目录 |
| `~/.local/share/ainote-cloud/backups/` | 默认备份目录；自定义数据目录时位于其 `backups/` 下 |

默认 API 和 Web 控制台只监听 `127.0.0.1:3100`，不直接监听局域网或公网。`3199` 是旧模拟服务端口，不用于真实数据。客户端的测试数据应与正在使用的 OSS 数据和服务器账号隔离，不能让多个同步方案同时写同一个工作区。

## 新环境安装：Linux 或 WSL

1. 准备独立的普通用户和数据目录，确认系统提供启用 `systemd --user` 的用户会话、`curl`、`bash` 及 `/usr/bin/node`。当前 WSL 环境使用 Node 22.22.1，已通过服务端集成测试；Node 需要支持内置 `node:sqlite`。WSL 关闭或电脑休眠时，WSL 内服务也不可用。
2. 将仓库放到目标机器，进入**仓库根目录**。如需使用非默认端口、公开地址或数据目录，在首次安装前编辑 `~/.config/ainote-cloud.env`；已有文件先备份，不要直接覆盖。默认配置可不创建此文件。

   ```ini
   # ~/.config/ainote-cloud.env，示例；将路径替换为目标机器自己的绝对路径
   PORT=3100
   AINOTE_DATA=/home/user/ainote-cloud-data
   # 仅配置 HTTPS 反向代理时设置，例如：
   # PUBLIC_URL=https://sync.example.com
   ```

   环境文件应仅允许服务用户读取，例如 `chmod 600 ~/.config/ainote-cloud.env`。同一数据库不要由多个服务实例同时使用。公网域名使用根地址，不支持将服务安装到 URL 子路径。
3. 从仓库根目录执行安装：

   ```bash
   bash scripts/personal-cloud/install.sh
   systemctl --user status ainote-cloud --no-pager
   systemctl --user status ainote-backup.timer --no-pager
   ```

   脚本会安装运行文件、启用服务及每日备份定时器，并重启该服务。默认配置下会检查 `http://127.0.0.1:3100/health`；自定义 `PORT` 或 `PUBLIC_URL` 时按下方方式单独检查。要在用户未登录时自动启动 user service，需要由机器管理员按系统要求配置 systemd linger。
4. 打开控制台（默认 `http://127.0.0.1:3100/`，自定义部署使用配置的地址）。数据库为空时，填写邮箱格式的登录名、12–128 位登录密码（默认）并确认，点击「创建并登录」。邮箱无需验证，密码首尾不能有空格。已有账号时只显示登录页。首个账号自动成为管理员，之后创建的账号均为普通用户。每个账号只能访问自己的同步数据和设备。
5. 配置 HTTPS `PUBLIC_URL` 时，首次创建还需填写安装终端显示的初始化码。非交互安装可在服务用户的 `$XDG_RUNTIME_DIR/ainote-cloud-setup-code` 中查看，直接运行 Node 时默认在数据目录的 `setup-code` 中。空库服务重启会换码，建号后失效。不要分享初始化码。默认回环地址无需验证码，请仅在可信环境中初始化，不要把回环端口直接转发给其他人。

### 管理员概览

管理员的「概览」顶部显示服务数据目录所在文件系统的总容量、已用空间、剩余可用空间和系统保留空间。WSL 部署显示 Linux 文件系统容量，实际可写空间还受 Windows 宿主磁盘限制。磁盘已用包含其他程序、数据库和备份。全部账号用量只汇总已提交的当前文件和历史版本，包含已禁用账号。已授权设备按仍有有效刷新凭据的设备 ID 去重，包含网页端；同一设备登录多个账号计作多个会话。点击「刷新数据」更新统计。普通用户只能查看个人概览。

### 设备管理

管理员可查看所有账号的有效登录会话，普通用户只能查看和结束自己的会话。可以按账号、设备名或系统搜索。每条记录对应一次登录，同一设备登录不同账号会显示多条。点击「强制下线」并确认后，只撤销该条会话的访问令牌、刷新令牌和传输授权，并断开对应的同步连接。重新登录会创建新会话。

登录时间从本次登录开始计算，刷新令牌不会改变它。旧版会话的首次登录时间无法还原，页面标记为「旧会话未记录」。旧会话以最近一次令牌签发时间作为初始活跃记录。最后活跃以服务收到的认证请求、文件传输或刷新令牌为准，按秒记录，后台同步也计入，服务端心跳不计入。系统信息来自客户端上报。

登录 IP 以登录时服务器看到的来源地址为准，刷新令牌时保持不变。旧会话需重新登录后才有记录。本机或 USB 转发可能显示回环地址。客户端版本由客户端上报。在线状态根据有效访问令牌和持续连接、文件传输或近 2 分钟的请求判断，设备页在前台每 30 秒刷新。离线仍可能保留登录授权。

管理员可在设备页按账号筛选，再点「全部强制下线」。确认后撤销所选账号的所有会话（含搜索结果以外的设备），不禁用账号、不修改密码。选择管理员自己时，当前网页也会退出。若确认期间会话列表发生变化，请刷新列表重新确认。

### 登录密码策略

管理员可以展开「账号管理 → 登录密码策略」，设置最短长度（8–128 位，默认 12 位），也可分别要求英文字母、数字和特殊字符。密码最长 128 位，首尾不能有空格。设置保存在服务数据库中，适用于网页、客户端和命令行新设的登录密码。修改策略不影响已有密码登录，不撤销会话，也不修改同步主密码或恢复密钥。

### 账号管理与旧版升级

管理员登录后打开「账号管理」，点击「新增账号」设置普通用户邮箱和初始登录密码。点击用户旁的「重置密码」会撤销该用户的全部登录会话，保留同步文件。重置登录密码不能找回同步主密码或应急恢复密钥。修改自己的密码请到「账号设置」，需要验证当前密码。普通用户无权访问账号列表或管理其他用户。

「账号管理」按账号列出当前文件和历史版本的已用空间与配额，统计不含未提交上传、数据库开销和备份。管理员账号受保护，不能禁用或删除。

管理员可以在「新增账号」时填写文件和历史版本配额，或在任意账号（包括自己）旁点击「调整配额」。两项独立计算，默认各 10 GB，支持正数和小数，1 GB 等于 1024 MB。升级时现有账号沿用各 10 GB 的配额。保存后服务端立即执行新限制，刷新个人概览可查看最新数值。

调低配额不会自动删除文件或历史版本。达到或超过配额后，只限制会继续增加对应占用的操作。覆盖、删除或重命名文件可能增加历史用量，历史空间不足时需要先清理历史版本或上调配额。下载和清理历史版本仍可用。配额不会预留实际磁盘空间。

- 禁用立即撤销该账号全部会话和传输授权，断开同步连接，清理未提交上传。已同步数据保留。在线网页自动返回登录页，离线设备在下次联网请求时失去访问权限。
- 启用后需要重新登录，旧会话不会恢复。
- 删除前必须再次输入目标邮箱并点击「永久删除」。当前数据库中的账号、密钥信息、会话、云端文件与历史版本一起删除。设备本地副本及既有备份不会被清除。恢复旧备份可能恢复已删除账号或撤销禁用状态，请在允许客户端连接前核对。

旧版数据库首次升级时，默认将最早插入的账号设为管理员。如果最早的账号用于测试，升级前请在服务和备份共用的 `~/.config/ainote-cloud.env` 中指定 `AINOTE_INITIAL_ADMIN=已有账号邮箱`。请在任何新版命令首次打开数据库之前设置，手动运行 Node 时也要导出相同变量。指定账号不存在会中止迁移。迁移只执行一次，之后可移除此变量。升级前请按下文备份。

忘记管理员登录密码时，可在服务器上用以下命令重置。使用自定义数据目录时，先导出与服务相同的 `AINOTE_DATA`。将示例邮箱替换为实际账号。

```bash
read -rsp '新登录密码 ' pw
printf '%s' "$pw" | node "$HOME/.local/lib/ainote-cloud/server.mjs" reset owner@example.local
unset pw
```

## 验证和连接客户端

默认地址的健康检查应返回 `data.ok: true` 和 `data.service: "ainote-cloud"`：

```bash
curl -fsS http://127.0.0.1:3100/health
```

自定义 `PORT` 时把端口替换为配置值。设置 `PUBLIC_URL=https://sync.example.com` 后，服务会校验请求的 `Host`；在服务机器本地检查时，使用匹配该公开地址的 Host，例如：

```bash
curl -fsS -H 'Host: sync.example.com' http://127.0.0.1:3100/health
```

服务安装并启动后，在服务所在电脑打开 `http://127.0.0.1:3100/` 可进入 Web 控制台。使用本服务已有账号登录后，可以查看服务与当前账号的用量、修改当前账号的登录密码，以及查看或移除该账号的设备会话。移除设备会结束其会话；修改登录密码会使其他设备重新登录，不会修改同步主密码。首次设置完成后，只有管理员可以在网页上新增账号。

登录页默认不勾选「记住登录状态」。当前标签页刷新可恢复登录，未勾选时会话最长 12 小时。勾选后可在同一浏览器、同一服务地址保持登录最多 30 天，关闭浏览器后重新打开也可恢复。网页不保存密码，恢复需要浏览器存储和 HttpOnly Cookie，并由服务器验证。隐私浏览模式或清理浏览器数据会影响恢复。共用设备请勿勾选，使用后主动退出。管理员强制下线后会话立即失效，已关闭的页面下次访问时清除失效凭据。

已有部署需要先完成维护窗口和备份，再更新并重启服务，才能获得新界面；仅修改仓库文件不会改变正在运行的服务。

桌面客户端在「设置 → 自建云同步 → 高级连接设置」保存节点，再用独立测试账号登录。Windows 上的 WSL 本地服务可以使用 `http://127.0.0.1:3100`。USB 连接的 Android 若需要访问电脑上的同一服务，先确认连接到正确手机，再建立反向转发；断开 USB、重启电脑或手机后可能需要重新设置：

```powershell
& "$env:USERPROFILE\android-sdk\platform-tools\adb.exe" devices
& "$env:USERPROFILE\android-sdk\platform-tools\adb.exe" -s <设备序列号> reverse tcp:3100 tcp:3100
```

若有多台设备，必须用 `-s` 指定目标。手机端同样在自建云的高级连接设置中使用 `http://127.0.0.1:3100`。不要将现用 OSS 密钥或现用云账号填入测试版；真实双端同步前，先用独立测试工作区、账号和数据验证。

## 可信局域网 HTTP

以下 IP、子网和网卡名均为示例，请按实际网络替换。

客户端允许本机和私有 IPv4 字面地址（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16）使用 HTTP。保存新的局域网地址需要确认风险。密码和令牌可能被窃听，请勿将此端口映射到公网。其他地址使用 HTTPS。

- Linux 直接监听时，在服务环境文件中增加 `AINOTE_LAN_IP=192.168.1.20`，换成服务器实际私有 IPv4。重启服务后保留本机监听，并增加指定地址的监听。防火墙仅允许可信子网。
- WSL NAT 示例使用上述 Windows 地址，另设 `AINOTE_LAN_FORWARD=1`。服务只监听回环，由 Windows 的 portproxy 将 `192.168.1.20:3100` 转发到 `127.0.0.1:3100`。防火墙规则 `AINoteCloud-WLAN-3100` 仅允许专用 WLAN 的 `192.168.1.0/24`。转发后设备登录 IP 可能显示为回环地址。建议在路由器保留此 DHCP 地址，地址变更时需要同步更新环境文件、转发、规则和客户端。
- 启用局域网时，空库首次设置需要初始化码。已有账号照常登录。可在手机浏览器打开 `http://192.168.1.20:3100/health` 验证连通性。
- 关闭本次局域网入口时，在管理员 PowerShell 执行 `netsh interface portproxy delete v4tov4 listenaddress=192.168.1.20 listenport=3100` 和 `Remove-NetFirewallRule -Name AINoteCloud-WLAN-3100`。移除服务环境文件中的上述两个变量并重启服务。切换至下方 HTTPS 部署前也应完成这一步。

## 可选：通过 HTTPS 反向代理

仅当需要从其他设备访问，且已完成服务器、域名、证书与访问控制配置时，才考虑这一方式。后端仍绑定本机回环地址；不要直接把 3100 暴露到公网。服务要求 HTTPS 的 `PUBLIC_URL` 与请求 Host/Origin 相符，代理要保留原始 Host，并支持长连接事件流。例如，Caddy 的配置结构可以是：

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:3100 {
        flush_interval -1
    }
}
```

只有在 HTTPS 反向代理受信任，且代理会覆盖 `X-Forwarded-For` 或在其末尾追加实际连接地址时，才可在服务环境文件中设置 `AINOTE_TRUST_PROXY=1`。开启后使用最后一项有效格式的 IP，默认忽略转发头。

先在环境文件中设置 `PUBLIC_URL=https://sync.example.com`，再按实际服务器配置并验证 HTTPS 代理。示例未在本次任务中进行公网部署或公网安全审计；不要把它当作已验证的生产部署。若需要公网使用，还应结合自己的系统进行访问控制、监控、备份和恢复演练。

## 备份、恢复与更新

```bash
systemctl --user start ainote-backup.service
systemctl --user list-timers ainote-backup.timer
journalctl --user -u ainote-cloud.service -n 100 --no-pager
```

备份服务与同步服务读取同一份 `~/.config/ainote-cloud.env`。备份是 SQLite 快照，排除会话和未完成上传，执行完整性检查，保留最近 7 份；请另外复制到独立磁盘并保护访问权限。服务在 WSL 停止时不能实时运行备份。设置了自定义数据目录时，请确认实际生成的备份位于该目录的 `backups/` 中。

部署前若需要保留账号、会话和未完成上传的完整回滚快照，可使用 SQLite 的[在线备份接口](https://nodejs.org/download/release/v22.19.0/docs/api/sqlite.html)。不要直接复制正在运行的 `cloud.sqlite` 后忽略 WAL。以下示例使用默认数据路径；如果配置了 `AINOTE_DATA`，先将 `SOURCE_DB` 改为实际数据库位置。备份目录应只允许服务用户访问，目标文件必须不存在：

```bash
umask 077
install -d -m 700 "$HOME/.local/share/ainote-cloud/manual-backups"
export SOURCE_DB="$HOME/.local/share/ainote-cloud/cloud.sqlite"
export BACKUP_DB="$HOME/.local/share/ainote-cloud/manual-backups/pre-update-$(date +%Y%m%d-%H%M%S).sqlite"
node --input-type=module <<'NODE'
import { DatabaseSync, backup } from 'node:sqlite'
import { existsSync } from 'node:fs'
const { SOURCE_DB: source, BACKUP_DB: target } = process.env
if (!source || !target || !existsSync(source) || existsSync(target)) throw Error('检查源和目标路径')
const db = new DatabaseSync(source, { readOnly: true })
try { await backup(db, target) } finally { db.close() }
const copy = new DatabaseSync(target, { readOnly: true })
try {
  const result = copy.prepare('PRAGMA integrity_check').get().integrity_check
  if (result !== 'ok') throw Error('备份完整性检查失败')
  console.log('完整备份已校验:', target)
} finally { copy.close() }
NODE
```

完整快照包含账号、会话、路径等敏感信息，应限制本机访问并安全保存；它只反映备份时刻，之后发生的新同步不会自动进入该快照。恢复前应评估丢失后续变更的风险。

恢复前先停止各客户端自动同步并停止服务及备份定时器，在隔离副本上验证备份；保存原数据库及其同名 `-wal`、`-shm` 文件，不要在服务运行时覆盖数据库。恢复后在独立客户端检查文件和修订，确认无误后再恢复同步。定时备份不保留会话，使用它恢复后客户端需要重新登录；完整在线快照可能保留备份时的会话。

更新前先核对源码变更并备份数据库。`install.sh` 会替换安装目录内的运行代码并重启服务；在生产或正在使用的服务上，应选择合适时间执行。已经安装的旧版 systemd 备份单元不会因仅修改仓库代码而自动更新，需要在确认备份和维护窗口后重新安装单元。

## 本地回归

从仓库根目录执行，测试会建立临时数据库、使用虚构账号，并启动隔离端口：

```bash
node --test scripts/personal-cloud/install.test.mjs scripts/personal-cloud/test.mjs
```

实际设备、网络、防火墙和具体反向代理仍需要在隔离环境单独验证。
