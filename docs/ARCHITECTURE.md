# 仓库架构与目录说明

本文档说明 WorkDaddy 的代码分布、运行时边界和目录约定，避免整理目录时破坏发布、更新与多产品打包。

## 1. 顶层目录

| 目录 / 文件 | 作用 |
| --- | --- |
| `scripts/` | 发布运行时根目录，随安装包、便携包、dmg、deb 一起分发 |
| `tools/build/` | 构建、打包、图标与安装包生成脚本 |
| `tools/ci/` | 版本/构建矩阵/测试清单检查、CI 辅助与便携包验证脚本 |
| `tools/release/` | 发布计划、发布说明校验、CNB 镜像发布、清场脚本 |
| `docs/` | 架构说明、发布说明、文档截图 |
| `.github/workflows/` | 公共校验（`verify.yml`）、日常 CI（`ci.yml`）、跨平台发布流水线（`release.yml`，含独立 Windows 构建、macOS 轻量重试与 CNB 镜像）及 CNB 手动镜像工作流（`cnb-mirror.yml`） |
| `.githooks/` | 本地门禁脚本（`pre-push`：版本、语法、构建矩阵、测试） |

## 2. 源码模块与生成入口

`scripts/daemon.js` 与 `scripts/inject.js` 是发布用生成产物，源码按领域拆分在：

| 源码目录 | 生成产物 | 内容 |
| --- | --- | --- |
| `src/daemon/` | `scripts/daemon.js` | 守护进程基础模块、更新、自动化运行时、会话/主题/模型辅助、API 路由片段、服务生命周期 |
| `src/panel/` | `scripts/inject.js` | 用量计算、侧栏分组、面板辅助、i18n、面板构建各功能片段、入口与样式 |

修改源码模块后运行：

```bash
npm run build:bundles
```

`*.part.js` 是拼接片段（位于 IIFE / `handleApi` 闭包内部），不能单独 `node --check`。分片顺序由 `tools/build/bundles-config.js` 的 `chunks` 显式声明，不再依赖文件名数字前缀；`tools/build/bundle-utils.js` 校验缺文件、重复登记和未登记分片。CI 与 pre-push 会运行 `node tools/ci/check-bundles.js`，确保两个生成入口与源码模块完全一致。

## 3. `scripts/` 运行时目录

`scripts/` 顶层运行时模块保持扁平，这是发布路径、升级清单和启动器路径的兼容要求。非运行时 CLI 与发布辅助已归类到 `tools/cli/`、`tools/release/`。按职责可分为：

### 入口与面板

- `daemon.js`：本机守护进程入口、HTTP 服务与 `/api/*` 路由
- `inject.js`：独立应用窗口与注入模式共用的面板脚本
- `standalone-app.js`、`standalone-window.js`、`win-launcher.js`：独立应用窗口与启动器
- `daddy-ui.css`：面板样式
- `markdown-preview.js`、`toast-runtime.js`：已生成的前端运行库

### 基础模块（core）

- `profiles.js`：四产品 profile、能力矩阵与打包文件白名单
- `platform.js`、`ui-port.js`、`atomic-file-write.js`、`api-host.js`
- `daemon-exit.js`、`sentry-report.js`、`workbuddy-target.js`

### 业务功能

| 领域 | 代表文件 |
| --- | --- |
| 账号 | `account-*.js`、`token-*.js`、`persona.js`、`primary-account.js`、`growth-*.js` |
| 会话 | `session-*.js`、`shared-*.js`、`transcript-file-index.js`、`auto-copy-audit.js`、`ownership-migration.js`、`search-request.js` |
| 自动化 | `automation-*.js`、`official-automation-sync.js`、`checkin-result.js` |
| 积分与用量 | `credit-*.js`、`token-stats.js`、`usage-*.js` |
| 客户端适配 | `codebuddy-*.js`、`workbuddy-*.js`、`client-*.js`、`windows-process-boundary.*`、`storage-usage.js` |
| 主题与外观 | `theme-text-shadow.js`、`avatar-icon.js`、`wallpaper-rotation.js`、`builtin/` |
| 更新 | `update-*.js`、`apply-update.*`（更新任务持久化在数据目录 `update/job.json`，daemon 启动时对账阶段/回滚结果） |

### 安装、启动与升级

- 安装/卸载/启动：`install*`、`uninstall*`、`launch*`、`relaunch*`、`Start-*`、`Stop-*`
- 升级入口：`apply-update.ps1`、`apply-update.vbs`、`apply-update.sh`、`apply-update-linux.sh`
- CLI 插件：`codebuddy-cli-plugin/` 与 `codebuddy-cli-plugin-install.js` 作为随包运行时组件保留在 `scripts/`，同时承担远程安装路径契约，不移动

### 资源与原生组件

- `scripts/WorkDaddy.ico`：通用程序图标（源码运行与各平台构建回退使用）
- `scripts/assets/`：品牌 SVG、图标、证书等
- `scripts/builtin/`：内置壁纸、主题与自动化任务 JSON
- `scripts/windows-native/`：Windows 原生启动器（Go，含 `vendor/`）
- `scripts/macos-app-shell/`：macOS 应用壳
- `scripts/win/`：Inno Setup 安装脚本与语言文件
- `scripts/node_modules/ws/`：随仓库携带的 WebSocket 依赖（不通过 npm 安装）

## 4. 工具链目录（`tools/`）

### `tools/build/`

- 构建：`build-win-zip.sh`、`build-mac-dmg.sh`、`build-linux-deb.sh`
- Windows 发布/安装包：`build-win-release.ps1`、`build-win-release.cmd`、`build-win-installer.ps1`
- 原生启动器与图标：`build-windows-native.ps1`、`make-icon.py`
- 其他安装包辅助：`make-setup.cmd`、`prepare-win-install.ps1`、`brand-panel.js`
- 配置与检查入口：`bundles-config.js`、`build-bundles.js`

### `tools/cli/`

- CLI 入口：`list.js`、`switch.js`

### `tools/ci/`

- 门禁检查：`check-release-config.js`、`check-package-files.js`、`check-build-matrix.js`、`check-test-inventory.js`、`check-bundles.js`、`check-i18n.js`、`check-powershell.ps1`、`run-native-tests.js`
- CI 辅助：`ci-annotate-log.js`、`ci-rerun-macos.js`
- 产物验证：`verify-win.cmd`、`smoke-portable.ps1`

### `tools/release/`

- 发布流程：`release-plan.js`、`release-notes.js`、`update-manifest.js`
- CNB 镜像：`cnb-mirror.js`
- 清场：`clean-release.js`

## 5. 测试目录（`scripts/test/`）

测试按领域分类，单文件不超过 400 行：

| 目录 | 范围 |
| --- | --- |
| `scripts/test/accounts/` | 账号、凭据、切换、登录与产品目标识别 |
| `scripts/test/sessions/` | 会话同步、共享池、删除、连接图与存储 |
| `scripts/test/automation/` | 自动化任务、官方任务同步、签到 |
| `scripts/test/usage/` | 积分、模型配额、用量展示与指标 |
| `scripts/test/ui/` | 面板、主题、独立应用与界面交互 |
| `scripts/test/platform/` | 守护进程、API 安全、客户端与进程生命周期 |
| `scripts/test/build/` | 构建矩阵、发布、更新与打包校验 |
| `scripts/test/fixtures/` | 固定测试数据（仅数据，不放测试） |

`tools/ci/check-test-inventory.js` 校验领域目录、命名、行数上限与 `.gitignore` 规则；CI 与 pre-push 递归收集 `scripts/test/**/*.test.js`。

部分测试通过源码片段匹配 `daemon.js` / `inject.js`，重构单体文件时需要同步调整这些测试。`scripts/test/ui/panel-smoke.test.js` 会启动真实源码 daemon，并使用 headless Chrome/Chromium 执行面板脚本校验首屏渲染与启动错误。

## 6. 目录调整约束

以下路径属于发布/升级契约，移动或重命名前需要同步更新所有引用方：

1. `scripts/daemon.js`、`scripts/inject.js`、`scripts/win-launcher.js`
2. `scripts/apply-update.*`、`scripts/install*`、`scripts/uninstall*`、`scripts/launch*`
3. `scripts/profiles.js` 中的 `BUILD_RUNTIME_FILES`、插件与资源白名单
4. `tools/build/build-win-zip.sh`、`tools/build/build-mac-dmg.sh`、`tools/build/build-linux-deb.sh`、`scripts/win/workdaddy.iss`
5. `.github/workflows/verify.yml`、`ci.yml`、`release.yml` 的校验与发布步骤
6. `scripts/package-cleanup.js` 的升级残留清理逻辑（依赖新旧 `package-manifest.json` 差集）

移动文件时的推荐顺序：

1. 先移动不随包分发的内容（文档、服务端、工具链），并更新测试/CI 路径
2. 保持 `scripts/` 运行时入口与随包路径不变
3. 按功能拆分 `daemon.js` 与 `inject.js`，保留入口文件作为薄壳，并逐批改造源码切片测试

## 7. 常用命令

```bash
npm test                    # 先校验生成入口一致性，再运行全部测试
npm run test:native         # Windows 原生启动器 Go 单元测试
npm run check               # 版本、生成入口、打包分类、构建矩阵、测试清单、i18n 检查
npm run check:powershell    # PowerShell 语法检查
npm run verify              # check + PowerShell + 全量 JS 测试 + Go 测试
npm run build:win           # Windows 完整发布包
```

没有 Node.js 包管理依赖，`scripts/node_modules/ws` 是刻意提交到仓库的运行依赖。

## 8. 当前整理状态与后续项

已完成：

- 移除未引用的旧功能截图与 macOS `.DS_Store` 文件
- 合并重复的内置壁纸源文件，构建时统一从 `builtin/wallpapers/wallpaper-06.webp` 复制
- 删除已无运行时加载的旧主题注入模块 `theme-patches.js`、`theme-vars.js`
- 移除匿名使用统计服务端 `services/usage-collector/` 与客户端上报链路（含关于页开关、统计接口、固定 CA 与打包清单）
- 将 GitHub Actions 拆分为可复用校验 `verify.yml`、日常 CI `ci.yml` 与仅处理 master/tag/手动发布的 `Release` 工作流，并移除发布作业内重复的发布判定步骤
- 移除守护进程侧已下线的旧增强功能接口与存储逻辑：灵感暂存、快捷短语、免打扰、决策弹窗、自动续话、会话模块
- 移除独立应用启动时对这些旧接口的调用，并删除仅覆盖已移除后端逻辑的旧测试
- 从 `inject.js` 移除旧 `enhance` 页签/面板模板、构建器与事件绑定，并删除快捷短语/会话模块的前端残余逻辑
- 移除 `inject.js` 中免打扰与决策弹窗的客户端状态、开关绑定、自动批准观察器及后台轮询，避免继续请求已删除接口
- 将构建、发布、检查脚本迁入 `tools/build/`、`tools/ci/`、`tools/release/`
- 将测试按领域迁入 `scripts/test/` 子目录，并同步更新清单检查、CI、pre-push 与文档
- 移除 `inject.js` 中旧灵感暂存、暂存按钮、自动续话 UI 的客户端逻辑，代码中不再调用已删除的旧接口
- 清理构建脚本中已迁移的 `verify-win.cmd` 旧路径引用，并修复 Windows 下 WSL Bash 误判导致的测试环境问题
- 将 `daemon.js` / `inject.js` 拆分为 `src/daemon/`、`src/panel/` 源码模块，生成入口保持原发布路径不变
- 新增 `tools/build/build-bundles.js` 与 `tools/ci/check-bundles.js`，CI 与 pre-push 校验生成产物和源码模块一致性
- 将 `list.js` / `switch.js` 归入 `tools/cli/`，将 `update-manifest.js` 归入 `tools/release/`

- 清理 `inject.js` 中旧增强功能 CSS 残留，并为 Windows 临时文件替换接入统一重命名重试
- 移除 `stashPrompt` / `enhance` 能力声明及旧暂存提示词队列桥接、旧增强文案与重复 i18n key
- 新增 i18n 重复 key/旧文案校验、打包文件分类校验、`pretest` 生成物校验、Go 测试脚本与 `npm run verify`
- 原生启动器 `dataDir` 与 JS 启动器统一支持 `WBSWITCH_DATA_DIR`，源码目录可回退查找 `scripts/WorkDaddyLauncher.exe`
- 将自动化配置、账号同步设置、临时扫描缓存、积分历史缓存、退出标记、CodeBuddy 迁移索引与日志等状态写入接入 `replaceFileWithRetry`/`renameWithRetry`
- 移除 `src/panel` 中旧自动续话/多会话监控/弹窗自动点允许/监控日志弹窗代码，仅保留当前模型限流、会话 ID 与休眠看门狗需要的辅助函数
- 将原 `50-build-shell`、`52-build-usage-metrics`、`54-build-host-compat`、`56-build-panes`、`58-build-theme-pane` 按领域拆分为 `build-shell`/`usage-*`/`host-compat`/`sessions-*`/`theme-*` 等语义化片段，生成入口字节保持一致
- 将 `src/daemon` 的更新、自动化运行时、会话/共享池按领域拆分为语义化片段，生成入口字节保持一致（日志常量归入 `logging-auth`）
- 移除 `src/daemon`、`src/panel` 分片文件的数字前缀，改由 `bundles-config.js` 显式声明顺序
- 新增 `scripts/account-preferences.js`，通过依赖注入从 `lib.js` 拆出账号顺序/备注/设置导入暂存逻辑，保持 `lib.js` 导出 API 不变
- 新增 `scripts/auto-copy-config.js`，从 `lib.js` 拆出共享池配置、工作区索引与自动复制台账（约 1600 行），保持 `lib.js` 导出 API 不变
- 新增 `scripts/wd-compat-core.js`，从 `lib.js` 拆出 WorkBuddy 加密信封与 Windows 客户端定位适配层，保持 `lib.js` 导出 API 与取钥 CLI 兼容
- 新增 `scripts/shared-pool-config.js`，从 `auto-copy-config.js` 拆出共享会话池配置与工作区索引，保持 `lib.js` 导出 API 不变
- macOS/Linux 构建脚本补充生成 `scripts/package-manifest.json`
- CodeBuddy CLI 插件安装器的 JSON 写入接入 `replaceFileWithRetry`，修复 Windows 并发测试中的偶发 rename EPERM
- 登录弹窗新增“导入本机已登录”快速入口，登录前预判客户端状态以跳过无意义重启
- 存储占用拆分 WorkDaddy 管理数据与官方客户端数据，补充磁盘百分比与日志/旧备份每日自动清理开关
- 存储占用明确区分可清理与保留项：临时文件单列客户端更新缓存与未满保留期占用，运行日志手动清理可清空当前日志，备份与模型单列待恢复备份/模型保留占用，客户端数据展示会话转录、程序与缓存及主要占用目录并支持打开官方数据目录
- 发布工作流拆分独立 `build-windows` job，`release` 仅收集制品并发布；macOS 未获取 runner 时仅重建 macOS 并复用上次 Linux/Windows 制品
- 新增真实面板 headless 冒烟测试 `scripts/test/ui/panel-smoke.test.js`
- 统一程序图标为 `scripts/WorkDaddy.ico`，去掉文件名中的版本号
- 发布镜像统一为 CNB：移除 Gitee 本地发布脚本和客户端 Gitee 更新源，更新检查以 GitHub Release 为元数据源并以 CNB 镜像作为优先下载源
- 新增 CNB Release 镜像工作流（`cnb-mirror.yml` / `cnb-mirror.js`），仅同步全部 26 个 Release 资产，不推送源码分支与 tag（CNB 仓库只保留说明 README，源码仍在 GitHub），先安装包、再校验文件、最后上传更新清单，并保留最新 10 个版本；`CNB_TOKEN` 使用 `release` 环境密钥，缺少时自动跳过
- 更新链路改为持久化 Update Job（`update/job.json`）与 daemon 启动对账，三端安装脚本统一 `ATTEMPT`/`STAGE` 结构化回执，面板按服务端 `phase` 恢复状态，更新成功自动收起更新步骤卡片并同步关于页版本；删除不可达的 Windows 可见安装器旧分支及 `scripts/windows-installer-launch.js`
- Windows 轻量更新增加保护文件校验：发布清单携带启动器/内置 Node/更新脚本/图标（及许可证）的 SHA-256，daemon 更新前与本地安装目录比对，任一变化自动改用完整 Setup 包
- 自动化任务支持上游云端新建会话发送与逐账号例行发送，新增云会话账本和运行结果展示；移除已下架的首页弹窗内置任务及 hy3 旧命名的迁移逻辑

后续可继续清理：

- 继续拆分 `scripts/lib.js` 中认证兼容、自动复制、共享池等剩余大领域，并逐步改造为可独立测试的真实模块，替换源码切片测试
- 后续把 Windows 构建的整目录复制改为统一白名单 staging，并补齐 macOS/Linux 的 package-manifest 生成
