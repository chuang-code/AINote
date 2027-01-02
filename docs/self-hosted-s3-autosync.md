# 自建 S3 / WebDAV 自动同步 —— 交付说明

> 历史交付记录。当前基线见 [AI 接手说明](AI-HANDOFF.md)，新方案见 [自建云与 S3 直传](ainote-cloud-s3-next.md)。

> 对应需求文档：`E:\chuang\下载\AINote-S3-AutoSync.md`
> 交付分支：`feat/self-hosted-s3-autosync`（基线：白守 v2.0.20，commit `5b8cd17`）

---

## 1. 交付范围

| 需求项                                       | 状态                                            |
| -------------------------------------------- | ----------------------------------------------- |
| 自建 S3 自动同步（Windows 优先）             | 已实现、已打包、已冒烟启动                      |
| 自建 S3 自动同步（Android）                  | 已实现、JS 产物已导出；APK 未构建（环境缺 SDK） |
| 手动同步 / 现有文件格式 / 备份 / WebDAV 行为 | 未改动，手动与自动互斥                          |
| 官方云订阅校验 / 实时通知 / 加密             | 未改动                                          |
| 思源导入、AI 日记分析                        | 未纳入（需求文档明确排除）                      |

---

## 2. 变更清单

### 2.1 新增文件（核心实现）

| 文件                                                                                 | 作用                                                                                                             |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `packages/shared/src/sync/self-hosted-s3-scheduler.ts`                               | 触发调度器：防抖、轮询、退避重试、状态机（off/idle/pending/running/offline/retry/review/auth/failed）            |
| `packages/shared/src/sync/self-hosted-s3-transport.ts`                               | S3 传输层：复用项目内 SigV4 签名、条件写（`If-Match`/`If-None-Match`）、ListBucketResult 解析、鉴权/网络错误分类 |
| `packages/shared/src/sync/self-hosted-s3-run.ts`                                     | 自动同步执行器：双向比对、计划复核、危险计划拦截                                                                 |
| `packages/core/src/sync/self-hosted-s3-file.ts`                                      | 下载落盘：临时文件 + 改名 + md5 校验 + 失败回滚                                                                  |
| `apps/desktop/src/main/ipc/self-hosted-s3.ipc.ts`                                    | 桌面端主进程：与手动同步共享互斥锁、退出前限时同步、目录监听                                                     |
| `apps/desktop/src/renderer/src/hooks/useSelfHostedS3.ts`                             | 桌面端渲染进程调度器与 UI 状态桥接                                                                               |
| `apps/desktop/src/renderer/src/features/settings/components/sync/S3AutoSettings.tsx` | 桌面端「此设备自动同步 S3」设置面板                                                                              |
| `apps/mobile/src/providers/useMobileS3Auto.ts`                                       | Android 端调度器（前台 / 后台 / 触发源）                                                                         |
| `apps/mobile/src/services/mobile-s3-background.ts`                                   | Android 后台任务注册与冷启动检查                                                                                 |
| `apps/mobile/src/services/mobile-s3-events.ts`                                       | 移动端事件总线（编辑器 flush 等）                                                                                |
| `apps/mobile/src/services/mobile-s3-auto.ts`                                         | 移动端自动同步适配                                                                                               |
| `apps/mobile/src/screens/components/IncrementalSyncS3AutoPanel.tsx`                  | 移动端自动同步面板（仅 Android 显示，独立文件避免超行数）                                                        |
| `packages/shared/src/sync/__tests__/self-hosted-s3.test.ts`                          | 调度器与双客户端（mock fetch）单元测试                                                                           |
| `packages/core/src/sync/__tests__/self-hosted-s3-windows.test.ts`                    | 真实 HTTP 伪 S3 服务 + 两个隔离工作区的双客户端集成测试                                                          |
| `apps/mobile/src/services/__tests__/mobile-s3-background.test.ts`                    | Android 后台任务单测                                                                                             |
| `apps/desktop/scripts/build-sandbox-pack.mjs`                                        | 沙箱测试包打包脚本（不改正式发布配置）                                                                           |
| `packages/shared/src/sync/session-json-merge.util.ts`                                | 会话（聊天）文件按消息 id 求并集的合并纯函数                                                                     |
| `packages/core/src/sync/three-way-sync.session.ts`                                   | 桌面端会话文件冲突合并执行器（落盘 + 回传）                                                                      |
| `apps/mobile/src/services/mobile-incremental-engine-session.helpers.ts`              | 移动端会话文件冲突合并执行器                                                                                     |
| `apps/desktop/scripts/launch-dual-sync-instances.mjs`                                | 双实例自测启动器：同机开两个隔离实例，共用一个自建 S3 桶                                                         |

### 2.2 侵入式改动（尽量小）

- `packages/shared/src/index.sync.ts`：导出新增的调度器 / 执行器 / 远端校验函数。
- `packages/core/src/sync/three-way-sync.service.ts`：新增 `autoSyncS3()`，复用既有三方合并与清单落盘逻辑。
- `apps/desktop/src/main/ipc/incremental-sync-plan.ipc.ts`：手动同步成功且「零变更、无警告、非首次对齐」时回抛 `s3Auto:event('aligned')`，作为自动同步的解锁信号。
- `apps/desktop/src/main/ipc/incremental-sync.ipc.ts`：手动同步与自动同步共用同一把互斥锁。
- `apps/desktop/src/preload/sync.api.ts` + `global.d.ts`：新增 `s3Auto:*` IPC 桥。
- `apps/desktop/src/renderer/src/App.tsx`：在应用外壳挂载 `useSelfHostedS3`（引导页不挂载），使自动同步在任意页面都可用。
- `apps/desktop/src/main/index.ts`、`app-identity.ts`：`AINOTE_SANDBOX=1` 时切换到独立 appId / 独立 userData（沙箱隔离）。
- `apps/desktop/electron.vite.config.ts`：把 sandbox 开关内联进主进程产物。
- `apps/desktop/src/main/ipc/__tests__/incremental-sync.ipc.test.ts`：上游用例的 electron mock 补齐 `ipcMain.on/once/removeListener`（新增的 `s3Auto:watch` 需要）。
- `apps/mobile/src/providers/IncrementalSyncProvider.tsx`、`useRunMobileIncrementalSync.ts`：与自动同步共用服务实例与互斥。
- `apps/mobile/src/screens/IncrementalSyncConfigSheet.tsx`：挂载自动同步面板（仅 Android 显示），面板本体已抽到 `components/IncrementalSyncS3AutoPanel.tsx`。
- `packages/shared/src/i18n/locales/{zh,en,ja,zh-TW}/data-sync.json`：新增自动同步面板 / 触发源 / 状态机 / 异常提示的四种语言文案（`data_sync.s3_*`）。
- `apps/mobile/app.json` / `app.config.js`：注册 `expo-background-task` 插件并申请 `RECEIVE_BOOT_COMPLETED` 权限（否则后台任务不会被调度）。
- `apps/mobile/modules/expo-baishou-server/*`：补齐 Android 端读取同步清单所需的文件接口。
- `apps/mobile/src/services/mobile-http-transfer.ts`：`downloadAsync` 统一把目标磁盘路径补齐为 `file://` URI。
  legacy `downloadAsync` 只对带 scheme 的 URI 授予写权限，传入无 scheme 的绝对路径
  （如 `/data/user/0/<pkg>/files/...`）会抛 `Location '...' isn't writable.`，导致移动端首次同步下载失败。

---

## 3. 安全边界实现对照（需求文档「必须暂停并人工确认」清单）

| 场景                                   | 实现位置                                                                                      |
| -------------------------------------- | --------------------------------------------------------------------------------------------- |
| 任何删除动作                           | `safeSelfHostedPlan()` 直接拒绝含 delete 动作的计划                                           |
| 冲突                                   | 拒绝含 `conflict-resolved` 项的计划；**绝不按 mtime newest 决胜**                             |
| 大差异（超过阈值 / 超过 50 项变更）    | 超过阈值拒绝执行                                                                              |
| 异常空桶                               | `view()` 必须解析出完整 `ListBucketResult` 且 `IsTruncated` 一致并含清单，**列举失败 ≠ 空桶** |
| 目录缺失                               | 计划校验阶段拦截                                                                              |
| 首次对齐未完成                         | 拒绝执行                                                                                      |
| 未知警告                               | 计划含 warning 即拒绝                                                                         |
| 存储端不支持条件写                     | `verifyConditions()` 探测失败则**整体拒写**                                                   |
| 执行前二次确认目标与工作区             | `current()` 复核 scope / service / 窗口一致性                                                 |
| 执行前复核实际操作集与预览一致         | 执行器 `prepare()` 两次比对指纹，不一致即作废                                                 |
| 失败不更新「上次成功时间」             | `lastSuccess` 仅在 `outcome==='ok'` 时写入                                                    |
| 鉴权错误                               | 暂停并提示检查配置（auth 状态）                                                               |
| 网络失败                               | 有限退避重试 `[5s, 15s, 60s]`                                                                 |
| 日志不含密钥 / 日记正文 / 完整私有路径 | 新增日志与 `detail` 文案只含状态与相对路径片段                                                |

---

## 4. 实际执行的构建与测试命令及结果

### 4.1 单元 / 集成测试（全部通过）

```
cd packages/shared && node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts
cd packages/core   && node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts
cd apps/desktop    && node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts
cd apps/mobile     && node ../../node_modules/vitest/vitest.mjs run --config vitest.config.mts
```

完整输出见 `E:\MyCode\AINote\regression-final.log`（本次交付前重跑），桌面端修复后另行复跑结果见
`E:\MyCode\AINote\desktop-tests-fix.log`，实际结果：

| 套件              | 文件                    | 用例                      | 结果 |
| ----------------- | ----------------------- | ------------------------- | ---- |
| `packages/shared` | 277 passed              | 1899 passed               | ✅   |
| `packages/core`   | 175 passed（4 skipped） | 1157 passed（13 skipped） | ✅   |
| `apps/desktop`    | 176 passed（1 skipped） | 898 passed（2 skipped）   | ✅   |
| `apps/mobile`     | 260 passed              | 1235 passed               | ✅   |

其中新增用例覆盖：

- `packages/shared/src/sync/__tests__/self-hosted-s3.test.ts`：防抖/退避/状态机、双向收发、
  空轮次不写盘、冲突双方保留、预览后变更中止、条件写失败不覆盖用户对象、空桶 / 403 / 500 / 列举失败 / 目标切换均不写盘。
- `packages/core/src/sync/__tests__/self-hosted-s3-windows.test.ts`：真实 `node:http` 伪 S3 服务 +
  两个隔离临时工作区的双客户端联调（双向同步、空轮次无重复 PUT、下载漂移拒绝、删除转人工且远端对象保留）。
- `apps/mobile/src/services/__tests__/mobile-s3-background.test.ts`：Android 后台任务注册与冷启动检查。

### 4.2 类型检查

```
cd packages/shared && npm run typecheck
cd packages/core   && npm run typecheck
cd apps/desktop && npm run typecheck   # node + web 两套 tsconfig
cd apps/mobile  && npm run typecheck
```

结果：四个包的类型检查全部通过（`typecheck exit=0`）。

### 4.3 代码规范门禁（ESLint warning 预算）

```
cd packages/shared && npm run lint
cd apps/desktop   && npm run lint
cd apps/mobile    && npm run lint
```

结果：均在预算内通过 —— shared 3 warnings、desktop 2 warnings、mobile 1 warning，
全部为上游既有文件的 `max-lines` 提示，本次新增/修改文件无告警（自动同步相关文案已全部
改为 `t('data_sync.s3_*')` 四语言文案，详见 2.2）。

### 4.4 Windows 沙箱测试包

```
cd apps/desktop
# 1) 以沙箱开关构建（把 sandbox 开关内联进主进程产物）
set AINOTE_SANDBOX=1 && npm run build:bundle
# 2) 打包 + 校验 + 写入 exe 图标/版本
set AINOTE_PACK_OUT=E:\MyCode\AINoteBuild\desktop-sandbox
set ELECTRON_BUILDER_RCEDIT_PATH=E:\MyCode\AINote\build-tools\winCodeSign
node scripts/build-sandbox-pack.mjs
```

产物：`E:\MyCode\AINoteBuild\desktop-sandbox\win-unpacked\AINote-S3-Test.exe`

`verify-desktop-pack.mjs` 校验结果：

```
[verify-desktop-pack] 全部运行时依赖已在 app.asar / app.asar.unpacked 中就位
[verify-desktop-pack] 产物隐私与禁入文件审计通过（零 .env / 本地数据库 / 私钥 / 用户数据混入）
[verify-desktop-pack] 内置 Git 已就位
[verify-desktop-pack] sqlite-vec 原生扩展已就位
```

冒烟启动（`--user-data-dir` 指向独立目录）：

```
E:\MyCode\AINoteBuild\desktop-sandbox\win-unpacked\AINote-S3-Test.exe --user-data-dir=E:\MyCode\AINote\smoke-userdata
```

> **必须以安装目录（`win-unpacked`）作为工作目录启动**：`packages/database/src/drivers/node-sqlite.driver.ts`
> 在解析迁移目录时用 `process.env.NODE_ENV !== 'production'` 区分开发/生产。打包后的主进程未定义
> `NODE_ENV`，会走开发分支按 `process.cwd()` 解析迁移目录；若从别处启动，会去找
> `<cwd>/resources/database/drizzle` 而报 "no such table"。因此请使用
> `E:\MyCode\AINoteBuild\desktop-sandbox\start-sandbox-test.cmd`（已内置 `cd /d %~dp0win-unpacked`）。

日志显示主进程正常启动、`agentDb` 在隔离目录初始化成功（`E:/MyCode/AINote/smoke-userdata/Vaults/baishou_agent.db`），随后手动结束进程；
正式版的 `BaiShou.exe` 进程全程未被触碰。

> 说明：本机无签名证书且无法创建符号链接（需管理员/开发者模式），因此沙箱包 `win.signAndEditExecutable=false`，
> 不做代码签名；图标与版本信息由 `rcedit` 补写（ProductName `AINote S3 Test`、FileVersion `2.0.20.0`）。
> **该包仅供本机测试，不可分发、不可上传。**

### 4.5 Android 产物

```
cd apps/mobile
set EXPO_PUBLIC_AINOTE_SANDBOX=1 && npx expo export --platform android --max-workers 3
set EXPO_PUBLIC_AINOTE_SANDBOX=1 && npx expo prebuild --platform android --no-install
```

- `expo export` 成功：`_expo/static/js/android/entry-*.hbc (26MB)`，输出在 `apps/mobile/dist`
  （最终一次导出产物：`entry-bca7033dcf1ed5cdfecbbb3dbf614b14.hbc`）。
- `expo prebuild` 成功，生成的 `android/app/src/main/AndroidManifest.xml` 中已包含本次新增的
  `android.permission.RECEIVE_BOOT_COMPLETED`（证明 `app.json` 的权限与 `expo-background-task` 插件生效）。
- **APK 已构建**（本机已装 Temurin JDK 17 + Android SDK 35/36、build-tools 35.0.0、NDK 27.0/27.1、CMake 3.22.1）：

```
cd apps/mobile/android
set JAVA_HOME=%USERPROFILE%\tools\jdk-17.0.21.1+2
set ANDROID_HOME=%USERPROFILE%\android-sdk
set EXPO_PUBLIC_AINOTE_SANDBOX=1
gradlew.bat assembleRelease -PreactNativeArchitectures=arm64-v8a
```

- 产物：`app/build/outputs/apk/release/app-release.apk`（75MB），已复制到
  `E:\MyCode\AINoteBuild\android\AINote-S3-Test-arm64-v8a.apk`。
- 校验：`package=com.ainote.s3test`、`versionName=2.0.20`、label `AINote S3 Test`、
  仅 `arm64-v8a` 原生库、含 `RECEIVE_BOOT_COMPLETED` 权限、release 使用 debug keystore 签名（可直接安装）。
- 构建期需注意：`expo prebuild` 生成的 `res/values/styles.xml` 引用了 `@drawable/splashscreen_logo`，
  而仓库的 `scripts/plain-splash-patch.mjs` 补丁未落到生成目录，会导致 `processReleaseResources`
  报 `resource drawable/splashscreen_logo not found`。已通过对该目录重新执行
  `applyAndroidPlainSplashPatch(apps/mobile/android)` 修复（补丁逻辑见
  `apps/mobile/plugins/withAndroidPlainSplash.js`）。
- 测试版沙箱变体由 `EXPO_PUBLIC_AINOTE_SANDBOX=1` 开启（`apps/mobile/app.config.js`）：
  应用名 `AINote S3 Test`、包名 `com.ainote.s3test`、独立 scheme，并屏蔽存储权限与正式签名插件，
  与正式版安装包互不覆盖。

---

## 5. 独立测试包与启用方法

### 5.1 Windows（沙箱测试包，与正式版完全隔离）

1. 运行 `E:\MyCode\AINoteBuild\desktop-sandbox\start-sandbox-test.cmd`
   （或直接运行 `E:\MyCode\AINoteBuild\desktop-sandbox\win-unpacked\AINote-S3-Test.exe`；
   **必须以 `win-unpacked` 为工作目录**，否则数据库迁移目录解析失败，见 4.4 说明）。
   - 应用名 `AINote S3 Test`，appId `com.ainote.s3test`。
   - userData 目录：`%APPDATA%\AINote S3 Test`（与正式版 `%APPDATA%\白守` 完全分开）。
2. 在「设置 → 数据同步」中选择 **自建 S3**，填写 Endpoint / Region / Bucket / 前缀 / AccessKey / SecretKey。
3. 先执行一次 **手动同步** 完成首次对齐；手动同步成功且零变更、无警告后，自动同步开关才会解锁。
4. 打开「此设备自动同步 S3」开关，可再单独开关触发源：保存后 / 启动 / 回到前台 / 网络恢复 / 定时检查 / 退出前。
5. 退出前会做一次限时（6 秒）同步，未完成的部分保留为 pending，下次启动补齐。

> 不要连接生产 S3 桶：请使用自建测试桶或本地 RustFS/MinIO，并使用合成数据。

### 5.1.1 本地测试端点（RustFS，已在本机运行）

| 字段                                 | 值                          |
| ------------------------------------ | --------------------------- |
| Endpoint（本机）                     | `http://127.0.0.1:9000`     |
| Endpoint（手机，需与电脑同一局域网） | `http://192.0.2.20:9000` |
| Region                               | `us-east-1`                 |
| Bucket                               | `ainote-test`               |
| 前缀                                 | `/baishou-sync/`            |
| AccessKey                            | `ainotetest`                |
| SecretKey                            | `ainotetestsecret`          |

- 启动脚本：`E:\MyCode\AINoteBuild\s3-test\start-s3-test.cmd`（数据目录 `E:\MyCode\AINoteBuild\s3-test\data`）。
- 桶内数据均为合成测试数据，禁止指向生产桶。

### 5.2 Android

1. 安装 `E:\MyCode\AINoteBuild\android\AINote-S3-Test-arm64-v8a.apk`
   （`com.ainote.s3test`，仅 arm64-v8a；debug keystore 签名，允许「未知来源」安装即可）。
2. 同一套自建 S3 配置；手机端 Endpoint 必须填电脑的局域网 IP（`http://192.0.2.20:9000`），
   在「数据同步 → 增量同步」面板中，Android 才会显示自动同步开关。
3. 建议先在桌面端与手机端完成一次手动对齐，再开启自动同步。
4. 后台检查依赖系统调度（`expo-background-task`）：省电模式、休眠、强制停止应用会延迟或中断后台检查，回到前台时会补查。

---

## 6. 回退方法

### 6.1 功能回退（保留代码）

- 关闭「此设备自动同步 S3」开关 → 调度器停止，自动同步不再触发；手动同步不受影响。
- 删除自建 S3 配置或把「目标」切回官方云 → scope 变化会自动清空定时器与队列并重置对齐状态。

### 6.2 代码回退

特性全部集中在 `feat/self-hosted-s3-autosync` 分支，回退不需要改动上游代码：

```
git switch main                       # 回到主线（白守 v2.0.20 基线）
git branch -D feat/self-hosted-s3-autosync   # 如需删除特性分支（会丢弃分支上的提交，先确认已备份）
```

若只想在保留分支的前提下停用功能，直接关闭「此设备自动同步 S3」开关即可（见 6.1）。
注意不要在有未提交改动的工作区执行 `git reset --hard`，会丢失本地修改。

回退后重新安装正式版即可；沙箱测试包使用独立 appId 与独立 userData，卸载时直接删除
`E:\MyCode\AINoteBuild\desktop-sandbox` 与 `%APPDATA%\AINote S3 Test` 即可，不影响正式版数据。

---

## 7. 测试覆盖分层（请按此理解交付边界）

| 层级               | 覆盖内容                                                                                                                     | 状态                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 单元测试           | 防抖与退避时序、状态机、计划拦截规则、远端条件写探测、错误分类（鉴权 / 网络 / 列举失败）                                     | ✅ 已通过                                |
| 双客户端集成测试   | 真实 `node:http` 伪 S3 服务 + 两个隔离工作区：双向同步、空轮次不写入、冲突双方保留、预览后变更中止、条件写失败不覆盖用户对象 | ✅ 已通过                                |
| 端到端 UI 手工验证 | 桌面端打包产物可启动、设置面板可见、手动对齐后开关解锁                                                                       | ⚠️ 仅完成启动冒烟，UI 交互未逐项人工走查 |
| 真实设备测试       | Android 真机后台调度、息屏/省电/强制停止下的行为、跨设备双向同步                                                             | ❌ 未验证（无 SDK / 无真机）             |
| 真实 S3 服务       | MinIO / AWS S3 / 阿里云 OSS 等真实实现的兼容性                                                                               | ❌ 未验证（仅用本地伪服务）              |

---

## 8. 本轮变更（2026-12-23 晚）

### 8.1 聊天不再互相覆盖（核心）

会话文件是「每会话一个 JSON 快照」，此前冲突时按整文件 LWW 覆盖，
因此电脑与手机并发发言时只会保留最后一条。现在改为：

| 环节         | 实现                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 合并规则     | `packages/shared/src/sync/session-json-merge.util.ts`：按消息 `id` 求并集；同 id 取 `createdAt` 较新者；冷分片按 `part` 求并集；压缩快照按 `createdAt` 求并集 |
| 桌面端执行器 | `packages/core/src/sync/three-way-sync.session.ts`：下载远端 → 合并 → 备份本地 → 落盘 → 回传                                                                  |
| 移动端执行器 | `apps/mobile/src/services/mobile-incremental-engine-session.helpers.ts`：同上，移动端文件接口实现                                                             |
| 冲突分支挂钩 | `applyJsonlConflictResolved()` 新增可选 `sessionMerge`，会话文件优先合并，合并失败才回退整文件覆盖                                                            |
| 单测         | shared 11 例 + core 2 例 + mobile 2 例                                                                                                                        |

行为边界（与「冲突必须人工确认」的安全要求一致）：

- **只有一端发言**（另一端文件未变）→ 自动同步直接下载/上传，不需要人工介入，属于准实时。
- **两端在同一个同步窗口内都发言** → 该文件构成冲突，自动同步按安全要求**暂停并提示人工确认**；
  手动同步时走合并分支，**两条消息都会保留**，不会只剩最后一条。
- 冷分片 `<sessionId>.part-NNNN.json` 不参与合并，仍按整文件处理（冷分片只读、不会被并发写入）。

### 8.2 确认等待可配置

「确认同步前等待」支持 `不等待 / 1 / 3 / 5 / 10 秒`（桌面端与移动端各一处设置），默认仍为 3 秒。
桌面端「同步配置」板块的「保存配置 / 测试连接 / 同步」按钮已下移到该板块底部。

### 8.3 移动端自动同步网络异常

移动端自动同步改用 Expo 原生网络栈（`expo/fetch`）发起 S3 请求，
并对响应体读取做降级（`arrayBuffer()` 失败时退回文本读取）；
失败原因不再吞掉，会直接显示在自动同步面板（去 URL、去密钥、截断 120 字）。

### 8.4 双实例自测（不用装 APK 也能测）

```bash
cd apps/desktop
node scripts/launch-dual-sync-instances.mjs
```

会启动两个互相隔离的白守实例（独立 `--user-data-dir`，默认工作区为各自的 `<userData>/Vaults`），
两端连同一个自建 S3 桶即可模拟「电脑 + 手机」。
启动器会按顺序寻找可执行文件：`--exe` 参数 → `AINOTE_SANDBOX_EXE` 环境变量 →
`apps/desktop/dist-sandbox/win-unpacked/AINote-S3-Test.exe` →
`E:\MyCode\AINoteBuild\desktop-sandbox\win-unpacked\AINote-S3-Test.exe` →
正式版 `release/win-unpacked/白守.exe`。
数据目录可用 `AINOTE_DUAL_ROOT` 指定（默认 `apps/desktop/.sandbox-dual`），测完直接删。

> 双实例共用一个桶时，建议给实例 B 配不同的**前缀**（如 `baishou-sync/b/`）做对照实验；
> 要验证「互相拉到变更」则必须用同一前缀。

### 8.5 本机已完成的验证（2026-12-23 深夜）

| 验证项                         | 方式                                                                                        | 结果                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 双实例隔离启动                 | `node scripts/launch-dual-sync-instances.mjs`（根目录 `E:\MyCode\AINoteBuild\dual-test`）   | 两实例各 4 个进程同时运行，`Vaults`/日志/DB 目录完全独立            |
| 打包后数据库迁移               | 查看两端 `baishou_logs/baishou_diagnostic.log`                                              | 迁移成功，无 `no such table`（cwd 修复生效）                        |
| 会话并发合并（真实 S3 端到端） | 临时脚本对本地 RustFS 真实 PUT/GET，调用 `mergeDesktopSessionJsonConflict`                  | A 端消息与远端 B 端消息合并后，本地与云端对象**都同时保留两条消息** |
| 单元 / 集成测试                | shared + core + mobile + desktop 四包 vitest                                                | 全部通过                                                            |
| 类型检查 / ESLint 预算门禁     | 四包 typecheck、lint 预算（desktop≤2、mobile≤1、shared≤3、ui≤0）                            | 全部通过                                                            |
| Windows 沙箱包                 | `AINOTE_PACK_OUT=E:\MyCode\AINoteBuild\desktop-sandbox node scripts/build-sandbox-pack.mjs` | 产物校验（含隐私审计）通过，2026-12-23 23:55                        |
| Android release APK            | `gradlew assembleRelease -PreactNativeArchitectures=arm64-v8a`                              | BUILD SUCCESSFUL（4m26s），2026-12-23 23:55                         |

> 真实 S3 端到端验证用的是一次性临时脚本（已删除、不入库），
> 因为它依赖本机 RustFS 端点，放进仓库会让 CI 无端点时失败。
> 覆盖该链路的常驻回归用例见 `packages/core/src/sync/__tests__/three-way-sync.session.test.ts`。

---

## 9. 已知限制

1. **APK 产物**：已在本机用 Temurin JDK 17 + Android SDK 35/36 构建出沙箱版
   （`E:\MyCode\AINoteBuild\android\AINote-S3-Test-arm64-v8a.apk`），仅为 arm64-v8a、debug keystore 签名。
2. **未签名**：沙箱 Windows 包无代码签名，Windows SmartScreen 可能提示；仅供本机测试。
3. **Metro worklets 缓存敏感**：`react-native-worklets` 的 bundle 模式在 Windows 上首次导出可能报
   `.worklets/*.js` 找不到，重跑一次 `expo export` 即可通过（本次已复现并解决）。
4. **自动同步与手动同步互斥**：同步过程中发起手动同步会被拒绝并提示，稍后重试。
5. **冲突不自动裁决**：任何冲突都会暂停等待人工在同步预览里选择，不会按最新修改时间自动合并；
   会话文件的冲突例外是「按消息并集合并」，属于无损合并，不做取舍裁决。
6. **聊天准实时而非真正实时**：两端同时发言会触发一次人工确认（见 8.1），单端发言在防抖窗口后自动同步。
