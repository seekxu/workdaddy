# WorkDaddy-M87（社区维护分支）

WorkBuddy / CodeBuddy 桌面端增强工具。一套源码构建 WorkDaddy、WorkDaddy AI、CodeDaddy CN、CodeDaddy 四个产品，提供多账号管理、账号池互通、会话迁移与恢复、快捷提示词、主题与界面增强。数据保存在本机，通过本机回环 CDP 注入。

基于本机安装版 1.2.23 源码重建，原上游已停止维护。

- 仓库：<https://github.com/M87shaonv/workdaddy-M87>
- 镜像：<https://gitee.com/M87monster/workdaddy-M87>
- 当前版本：`5.2.0.11`（`DAEMON_BUILD_ID = release-5.2.0.11-official-space-groups`）
- 产品：`workbuddy-cn`（WorkDaddy）、`workbuddy-ai`（WorkDaddy AI）、`codebuddy-cn`（CodeDaddy CN）、`codebuddy-intl`（CodeDaddy）
- 源码：`scripts/`，纯 Node.js 与浏览器 JavaScript
- 平台：Windows 10/11、macOS 11+、Linux x64/arm64
- macOS 安装包未公证：首次右键打开；若提示已损坏，执行 `xattr -dr com.apple.quarantine /Applications/WorkDaddy.app`

## 本次更新

### 界面预览

| 主题样式与上下文面板（深色）                                     | 主题样式与上下文面板（浅色）                                      |
| -------------------------------------------------- | --------------------------------------------------- |
| ![主题样式与上下文面板（深色）](docs/screenshots/theme-dark.png) | ![主题样式与上下文面板（浅色）](docs/screenshots/theme-light.png) |

| 会话指标（深色）                                       | 会话指标（浅色）                                        |
| ---------------------------------------------- | ----------------------------------------------- |
| ![会话指标（深色）](docs/screenshots/metrics-dark.png) | ![会话指标（浅色）](docs/screenshots/metrics-light.png) |

### 界面

- 主题样式：Codex 紫、Gemini 蓝紫、Claude 暖橙、DeepSeek 蓝、Kimi 黑五套配色，切换后小窗、滑条、图钉与强调色一起变化
- 上下文与思考强度：两条滑条，档位常驻，拖动预览，松手提交，支持模块隐藏与位置记忆
- 会话指标：每条回答显示本轮 Token、积分、速度、耗时；最后一条回答追加会话汇总和模型明细，支持夜间折扣倒计时与深浅色
- 账号健康：健康、积分不足、模型限流、身份过期四种状态，限流可查看模型与预计解封时间

### 功能

- 四产品同源：同一份源码构建四个产品，面板能力共用
- 账号池互通：只读扫描其它产品的已登录账号，可一键导入，不覆盖已有账号
- 低负载模式：关闭毛玻璃、注入层动画与视频壁纸，降低后台轮询
- 性能：侧边栏分组缓存 15 秒，写操作立即失效，页面隐藏时暂停轮询
- 会话：所有账号共用一套会话，切换只转移归属；积分低于 100 时自动切到积分最高的账号
- 会话工具：跨账号复制与迁移、自动同步、Fork、全局搜索、置顶同步、导入导出
- 客户端发现：支持非系统盘与新电脑，可恢复丢失的调试端口
- 自动更新：Windows Setup/Portable、macOS dmg、Linux deb，按安装形态与架构匹配，校验 SHA-256
- 内置自动化：五个任务默认启用，包括派猫猫旅行、循环账号静默签到、每日领取连续登录奖励、首页弹窗关闭和逐账号手动保活；成长任务按账号每日去重并带失败冷却，保活任务仅手动运行
- 官方定时任务：官方 App 的定时任务按同步组跨账号对齐，定义改动同步到所有副本，改名与副本重建不丢设置；执行范围可选每账号各跑一次或只跑一次，后者任一账号执行过就全组跳过并在切号前对齐水位，避免重复补跑
- 会话任务列表：会话页按组查看官方定时任务的下次执行时间与各账号槽位，行内切换执行范围、按组删除；新建任务显示未读红点，打开列表后清除，红点跨刷新保留
- 实时刷新：消息完成或限流记录变化后，立即更新账号积分与健康状态

## daddy 小窗

入口是输入工具条中的机器人图标，位于上下文按钮左侧，不接管官方控件。

- 默认悬浮展开，可在主题页改为点击展开；按 Esc 或点空白处关闭
- 浮层默认停在正文右侧的空白带（宽度按留白收口，留白多宽就停多宽），放不下最小宽度才退回右下角（只占最小宽度），不压住正文也不推动会话滚动；按住标题可拖动，双击回到原位
- 图钉只控制固定状态；钉住后点外部不收起，未钉住时点图标会钉住
- 钉住状态、位置与宽度（默认 300，范围 140 至 520）保存在本地，刷新与更新后保持；窄到 160 以下时标题、模型行与滑条逐级收口，140 时让出复制按钮，都不会溢出
- 显示内容里把指标全部隐藏后，小窗自动收起；主动点开图标时给出可操作说明，告诉你回主题页加回来
- 位置按视口比例记忆，窗口缩放或更换 DPI 后跟到相对位置
- 模型选择来自宿主模型列表，切换走官方 onChange；支持删除与恢复，记录使用次数和排序
- 上下文明细读取宿主 contextUsage，与官方上下文用量面板同源，包含系统提示词、工具与子智能体、对话消息、连接器与 MCP、技能五类
- 进行中状态由机器人图标和呼吸环表示，悬浮提示固定为 daddy小窗，耗时只在本轮指标中显示
- 切换 English 后，小窗、消息卡、模型下拉与主题面板一起切换，包括折扣倒计时和时长单位

## 与其它注入插件共存

- agy-capsule 面向 Antigravity，数据层与 WorkBuddy 没有交集，可以同时安装。
- 不建议与 wb-capsule 同装：它会接管 `.cr-model-selector`，导致本项目的自动选模型操作失效。

## 开发与构建

要求 Node.js 22 或更高版本。

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js

# 构建矩阵 / 测试清单 / PowerShell 语法守卫
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/check-powershell.ps1

# Windows 原生启动器（需要 Go 1.24+）
powershell -File scripts/build-windows-native.ps1

# 四个产品全量构建（需要 Git Bash、Inno Setup 6、Python、Go）
powershell -File scripts/build-win-release.ps1 -Version 5.2.0.11

# 只打一个产品的便携包（不清理 release/）
WORKDADDY_BUILD_PROFILE=codebuddy-cn bash scripts/build-win-zip.sh

# Linux 全量 deb（4 产品 × amd64/arm64，需在 Linux 上运行）
bash scripts/build-linux-deb.sh

# macOS 全量 dmg（4 产品，需在 macOS 上运行）
bash scripts/build-mac-dmg.sh
```

`release/` 是产物目录，修改必须落在 `scripts/` 后重新构建。全量构建会先清理旧产物，单产品打包默认不清场。

界面文案只写状态、数值和操作，不写机制解释；`scripts/test/build-and-bridge.test.js` 会检查新增文案。

运行数据默认在 `%APPDATA%\WorkDaddy`，账号备份在 `accounts/` 子目录；CodeDaddy CN 使用 `%APPDATA%\WorkDaddy\profiles\codebuddy-cn`。

`scripts/node_modules/ws` 是唯一内置依赖。新增依赖时同时提交 `package.json` 和锁文件。

测试文件位于 `scripts/test/*.test.js`。推送与 PR 会执行语法、版本、构建矩阵、测试清单、PowerShell 解析和单元测试：

```bash
node scripts/check-release-config.js
node scripts/check-build-matrix.js
node scripts/check-test-inventory.js
node --test --test-timeout=120000 scripts/test/*.test.js
```

当前基线：746 项测试、65 个测试文件。只有 `scripts/test/` 顶层的 `*.test.js` 会被收集。

推送前可在本地启用门禁：

```bash
git config core.hooksPath .githooks
```

### 发布流程

- 推送任意分支或 PR：只校验，不发布。
- 推送到 `master` 且版本标签不存在时，构建三平台安装包并发布 GitHub Release。
- 发布前校验安装包哈希、便携包文件和 `SHA256SUMS.txt`；Linux 与 macOS 额外校验包信息。
- 同版本重复推送时跳过构建，只跑校验；需要重建时手动运行 Release 工作流并勾选 `force_release`。
- 版本号必须与 README 和 `DAEMON_BUILD_ID` 一致。

## 许可

项目沿用 GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）。原始许可与版权声明见 `LICENSE`，AGPL 全文见 `LICENSE.AGPL-3.0.txt`，修改说明见 `NOTICE`。

分发修改版或安装包时需要以 AGPL-3.0-or-later 发布、提供完整对应源码、保留版权与许可声明；通过网络提供服务时按第 13 条提供源码获取方式。仅在本机使用通常不触发分发义务。

第三方组件：Node.js 22.23.1、ws 8.18.3、React、react-hot-toast、goober、DOMPurify、marked、shadcn/ui、Element Plus、Lucide 等，许可全文随源码与安装包分发。

界面参考：会话用量指标的语义与视觉参考并改写了 Lumidarin/agy-capsule 与 xsh-su/wb-capsule（MIT）；胶囊滑条来源为 LLYSH-HANNARI/antigravity-Codex-Claude-effort-slider（MIT）。版权与许可见 `NOTICE`。

## 声明

本项目为非商业开源项目，安装包与源码免费提供，不销售安装包或商业授权。与 WorkBuddy / CodeBuddy 官方无隶属关系，相关商标与资源归其权利人所有。请自行评估使用风险并遵守服务条款。
