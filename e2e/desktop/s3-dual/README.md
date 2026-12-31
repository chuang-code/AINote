# 双实例真实界面自动化（S3 自建同步）

用 Playwright 驱动**真实打包测试 EXE**（`AINote-S3-Test.exe`）的两个实例，通过可见控件与真实鼠标/键盘完成同步相关操作，产出可复现证据。

## 硬约束

- 只允许测试包与测试根目录：启动器仅接受 `AINote-S3-Test.exe`，其余一律拒绝启动。
- 不触碰正式版程序、正式版数据与正式桶；S3 端点为本地 RustFS。
- 自动化 A/B 与长期 A/B 严格分离：自动化每次生成独立 `runId` 目录与**专属对象前缀** `baishou-sync/e2e/<runId>/`；长期 A/B（`E:\MyCode\AINoteBuild\dual-test`）只读不写。
- 业务动作全部走可见控件：禁止强制点击、DOM 注入、直接 IPC、直接写数据库、直接调用合并函数。

## 目录与产物

| 路径                                                            | 用途                                  |
| --------------------------------------------------------------- | ------------------------------------- |
| `E:\MyCode\AINoteBuild\e2e-runs\<runId>\instance-a\|instance-b` | 本次运行的独立实例数据目录            |
| `E:\MyCode\AINoteBuild\test-reports\<runId>\`                   | `results.json` + 截图证据             |
| `e2e/desktop/s3-dual/reports/`                                  | GPT 复审交接单（按需求文档 7.3 模板） |

## 用法

```bash
corepack pnpm install --store-dir "E:/MyCode/AINote/.cache/pnpm"   # 首次
node apps/desktop/scripts/update-sandbox-build.mjs                  # 构建并替换测试包（暂存→核验→备份→替换）

corepack pnpm test:e2e:s3                       # 基线用例（默认 --case baseline）
corepack pnpm test:e2e:s3 -- --case diary       # 日记自动同步用例
node e2e/desktop/s3-dual/run-s3-e2e.mjs --case diary --run-id my-run
```

环境变量可覆盖路径与 S3 端点：`AINOTE_SANDBOX_EXE`、`AINOTE_E2E_ROOT`、`AINOTE_E2E_REPORT_ROOT`、`AINOTE_E2E_S3_ENDPOINT`、`AINOTE_E2E_S3_BUCKET`、`AINOTE_E2E_S3_PREFIX`、`AINOTE_E2E_S3_AK`、`AINOTE_E2E_S3_SK`。

## 文件职责

| 文件                              | 职责                                                                  |
| --------------------------------- | --------------------------------------------------------------------- | -------- |
| `paths.mjs`                       | 路径常量、目标白名单校验、打包构建信息读取                            |
| `launch-packaged-dual.mjs`        | Playwright 启动打包 EXE 双实例（cwd 指向 exe 目录，保证迁移目录解析） |
| `helpers/onboarding.mjs`          | 首次引导全流程                                                        |
| `helpers/navigation.mjs`          | 按可见文本点击导航项                                                  |
| `helpers/s3-config.mjs`           | S3 目标/配置/测试连接/开关/手动同步（含计划确认弹窗）                 |
| `helpers/overlay.mjs`             | 处理会拦截指针事件的全局浮层                                          |
| `helpers/diary.mjs`               | 新建日记、可见性观察                                                  |
| `helpers/inspect.mjs`             | 只读数据层核查、S3 状态文本、滚动日志                                 |
| `run-s3-e2e.mjs`                  | 统一入口（`--case baseline                                            | diary`） |
| `dump-page.mjs` / `explore-*.mjs` | 元素清单与 DOM 探测工具（只读）                                       |

## 已知实现例外

1. 系统目录选择对话框属 OS 交互，由主进程 mock 返回受控目录。
2. `packages/ui` 的 `Switch` 把真实 `input` 隐藏（`pointer-events:none`），可点的只有外层 `label`，因此以真实鼠标点击 `label` 坐标，不直接改 `checked`。
