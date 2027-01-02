# 下一阶段 · 自建云管理版本，客户端直连 S3

状态为设计交接，基线为 [2.3.2](https://github.com/chuang-code/AINote/releases/tag/ainote-v2.3.2)。尚未实现混合存储。先读 [AI 接手说明](AI-HANDOFF.md)。先复用本地 RustFS 跑通链路，再适配阿里云 OSS 专用测试桶。首期聚焦同步与版本管理，S3 配额和用量面板留作后续扩展。

## 用户目标和现有边界

自建云继续管理账号、设备、密钥信封、版本、冲突和变更通知。Windows 与 Android 直接向私有 S3 兼容存储上传和下载密文，包括历史版本。自建云只传递小型控制请求，大文件不经自建云中转。性能仍取决于客户端网络和对象存储。

保留独立 S3/OSS 同步、现有 SQLite 自建云两种使用方式。建议为自建云增加可选的对象存储后端。一个工作区仅运行一套同步引擎，沿用自建云的版本号与变更游标。独立 S3 的清单、桶前缀和密钥不能直接当成自建云的版本库。沿用所有已登记小窝的同步范围、本机配置排除规则与客户端加密。

## 从这些代码开始

以下路径相对仓库根目录。

| 入口 | 2.3.2 的行为和改造点 |
| --- | --- |
| [server.mjs](../scripts/personal-cloud/server.mjs) | 在同步事务中生成 5 分钟的本机 /blob/ 票据。PUT 接收密文并校验长度及 SHA-256，GET 返回版本内容。还负责会话、管理员统计、删号与 SSE 通知。 |
| [sync.mjs](../scripts/personal-cloud/sync.mjs) | upload-prepare 写 pending，upload-complete 校验基线并 publish。download-url、versions/download-url 分别读当前与历史。搜索 usage、length(bytes)、publish、prune 和重命名复制逻辑。 |
| [store.mjs](../scripts/personal-cloud/store.mjs) | cloud.sqlite 的 files 指向当前版本，versions.bytes 和 pending.bytes 存密文。备份剔除会话和未完成上传。现有备份只覆盖 SQLite。 |
| [共享 API](../packages/shared/src/sync/baishou-cloud-api.client.ts) · [桌面传输](../packages/core/src/sync/incremental-baishou-cloud-transfer.helper.ts) | 已使用 uploadUrl、requiredHeaders、downloadUrl。检查 URL 校验、重定向、超时、重试与历史恢复调用方。 |
| [安卓普通传输](../apps/mobile/src/services/mobile-incremental-cloud-baishou.ops.ts) · [安卓流式传输](../apps/mobile/src/services/mobile-incremental-cloud-baishou-stream.helper.ts) · [安卓版本](../apps/mobile/src/services/mobile-baishou-cloud-versions.service.ts) | 三条路径分别验收，关注原生上传实际发送的签名头、大文件内存与下载过期。 |
| [同步引擎](../packages/core/src/sync/three-way-sync.service.ts) · [扫描规则](../packages/shared/src/utils/incremental-sync-scan.util.ts) | 保留已有三方比对、注册表合并和范围限制。独立 S3 的 [自动同步](../packages/shared/src/sync/self-hosted-s3-run.ts) 只作回归对照。 |

## 建议先做一条可验证的完整链路

1. **确定兼容目标。** 服务端统一处理端点、地域、寻址和签名差异。本地验证通过后，用指定的阿里云 OSS 测试桶复测。两种环境都要先验证预签名 PUT/GET、必要请求头、服务端可验证的校验和与防覆盖能力。建议先由管理员配置私有桶，客户端只拿短时 URL。长期密钥留在服务端，日志隐藏签名参数，上传到对象存储时不附带云账号令牌。
2. **申请上传。** 客户端照旧加密后调用 POST /v1/sync/upload-prepare。服务端校验账号、设备、预期修订和大小，限制未完成上传总量，生成独立随机对象键并记录所属账号、基线、摘要、大小和过期时间。返回绑定对象和请求头的短时 PUT URL。客户端直接 PUT 到 S3。
3. **确认后发布。** POST /v1/sync/upload-complete 在数据库事务外向对象存储核实密文长度、可信校验和及不可替换的对象身份。ETag 和客户端自填的元数据不能代替 SHA-256。验证预签名 URL 重放不能改写已提交版本，可按供应商能力选条件写、固定对象版本或桶内复制到只读归档键。若无法满足先报告兼容问题，避免回传整文件校验。
4. **原子更新。** 当前 server.mjs 用同步 transaction 包裹 sync，不能直接把网络 await 放入事务。短事务内重查会话、归属、过期、基线，写版本引用并推进 head，提交后再发 SSE。重复确认应能识别已成功请求。处理并发冲突、过期和孤儿对象。
5. **读取。** 当前文件和历史文件都先按登录账号授权，再按该版本的存储位置返回旧 /blob/ 或短时签名 GET。客户端直取、验证并解密。过期重新鉴权取链接。强制下线阻止新签发和提交，已签出的 URL 可能在过期前仍有效，需明确有效期和风险。
6. **兼容与回滚。** 先让旧 BLOB 可读、新文件可写 S3，逐版本记录后端、对象标识和密文大小。默认保留本地后端。关闭 S3 新写入后仍需能读已有 S3 版本。迁移另做可恢复任务，逐个核对后切换引用。未经核验保留旧数据。数据库降级并不能恢复桶内文件。

## 上线前须覆盖

- 重命名或恢复共享对象时，清理历史、删文件、删号、清理失败上传均不得误删其他引用。考虑备份保留期，维护可重试的清理记录。
- 备份要覆盖数据库和对应的对象版本，实际演练空环境恢复。桶生命周期规则不得删除仍被引用的对象。生产账号、服务、旧 OSS 前缀和真实备份不参与试验。
- 两端互传多小窝日记、聊天和大附件，验证历史预览与恢复、离线并发、重复提交、上传中断、签名过期、校验失败、越权、禁用设备、S3 不可用。旧客户端单独验证，未证实兼容前不切换现网。
- **带宽验收** 用不同大小的随机附件，分别记录客户端目标主机、自建云收发字节、对象存储请求和恢复后文件摘要。S3 模式的正常上传、当前下载、历史下载均不访问自建云 /blob/，服务器传输量不随单文件大小线性增长。检查失败重试时也没有偷偷走中转。
- 先交付隔离环境的单文件上传、第二台设备下载、再覆盖并恢复旧版的证据。独立 S3 和本地自建云通过回归后再评估部署。
