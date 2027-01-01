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
4. 管理员在服务所在机器上创建独立测试账号。账号名是本地标识，不要求真实邮箱；密码为 16–128 位。不要把密码放进脚本、命令历史、文档或聊天中。

   ```bash
   read -rsp '测试账号登录密码：' pw; echo
   printf '%s' "$pw" | node "$HOME/.local/lib/ainote-cloud/server.mjs" create test@example.local
   unset pw
   ```

   `reset` 可替代 `create` 重置已有账号的登录密码并撤销其会话，但不能找回客户端的同步主密码或应急恢复密钥。

## 验证和连接客户端

默认地址的健康检查应返回 `data.ok: true` 和 `data.service: "ainote-cloud"`：

```bash
curl -fsS http://127.0.0.1:3100/health
```

自定义 `PORT` 时把端口替换为配置值。设置 `PUBLIC_URL=https://sync.example.com` 后，服务会校验请求的 `Host`；在服务机器本地检查时，使用匹配该公开地址的 Host，例如：

```bash
curl -fsS -H 'Host: sync.example.com' http://127.0.0.1:3100/health
```

服务安装并启动后，在服务所在电脑打开 `http://127.0.0.1:3100/` 可进入 Web 控制台。使用本服务已有账号登录后，可以查看服务与当前账号的用量、修改当前账号的登录密码，以及查看或移除该账号的设备会话。移除设备会结束其会话；修改登录密码会使其他设备重新登录，不会修改同步主密码。Web 端不提供服务器多账号的创建或删除，这些操作仍使用服务器命令行。

控制台的登录令牌只保存在当前页面内存中，刷新页面后需要重新登录；在共用电脑上使用完请点击「退出登录」。已有部署需要先完成维护窗口和备份，再更新并重启服务，才能获得新界面；仅修改仓库文件不会改变正在运行的服务。

桌面客户端在「设置 → 自建云同步 → 高级连接设置」保存节点，再用独立测试账号登录。Windows 上的 WSL 本地服务可以使用 `http://127.0.0.1:3100`。USB 连接的 Android 若需要访问电脑上的同一服务，先确认连接到正确手机，再建立反向转发；断开 USB、重启电脑或手机后可能需要重新设置：

```powershell
& "$env:USERPROFILE\android-sdk\platform-tools\adb.exe" devices
& "$env:USERPROFILE\android-sdk\platform-tools\adb.exe" -s <设备序列号> reverse tcp:3100 tcp:3100
```

若有多台设备，必须用 `-s` 指定目标。手机端同样在自建云的高级连接设置中使用 `http://127.0.0.1:3100`。不要将现用 OSS 密钥或现用云账号填入测试版；真实双端同步前，先用独立测试工作区、账号和数据验证。

## 可选：通过 HTTPS 反向代理

仅当需要从其他设备访问，且已完成服务器、域名、证书与访问控制配置时，才考虑这一方式。后端仍绑定本机回环地址；不要直接把 3100 暴露到公网。服务要求 HTTPS 的 `PUBLIC_URL` 与请求 Host/Origin 相符，代理要保留原始 Host，并支持长连接事件流。例如，Caddy 的配置结构可以是：

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:3100 {
        flush_interval -1
    }
}
```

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
