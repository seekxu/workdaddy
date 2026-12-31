# WorkDaddy

**给 WorkDaddy / CodeDaddy 的独立桌面面板**：多账号切换、会话同步、签到与自动化、主题外观和电脑管理都在一个窗口里。四个产品共用一套面板，分别适配 WorkBuddy、WorkBuddy AI、WorkBuddy Code CN（原 CodeBuddy CN）与 WorkBuddy Code（原 CodeBuddy）。

![version](https://img.shields.io/badge/version-1.8.0-2f6feb) ![license](https://img.shields.io/badge/license-AGPL--3.0--or--later-3fb950) ![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

> **非官方开源项目**：本项目基于 [M87shaonv/workdaddy-M87](https://github.com/M87shaonv/workdaddy-M87) 的代码改造而来，从 v1.8.0 开始作为独立项目维护，后续不再跟随原仓库更新。与 WorkBuddy、WorkBuddy Code 官方及其团队无隶属关系，也未经其背书或赞助。项目以独立桌面应用运行面板，不向官方客户端注入脚本，不修改官方安装包；账号、会话与配置全部保存在本机。WorkBuddy、CodeBuddy 及相关名称、标识与资源归其权利人所有。

[**下载最新版**](https://github.com/seekxu/workdaddy/releases) · [CNB 发行版](https://cnb.cool/iseekxu/workdaddy/-/releases) · [CLI 插件](#官方-codebuddy-cli-插件) · [常见问题](#常见问题) · [开发与构建](#开发与构建)

- 仓库 [seekxu/workdaddy](https://github.com/seekxu/workdaddy) · CNB [iseekxu/workdaddy](https://cnb.cool/iseekxu/workdaddy)
- 改造来源：[M87shaonv/workdaddy-M87](https://github.com/M87shaonv/workdaddy-M87)（仅保留来源说明，当前项目独立维护）
- 当前版本：`1.8.0`，`DAEMON_BUILD_ID = release-1.8.0-standalone-app`
- 支持平台：Windows 10/11、macOS 11+、Linux amd64 / arm64
- 支持产品：WorkBuddy、WorkBuddy AI、WorkBuddy Code CN、WorkBuddy Code

| 账号面板 | 会话连接图 |
| --- | --- |
| ![账号面板](docs/screenshots/panel-accounts.png) | ![会话连接图](docs/screenshots/connection-graph.png) |

## 版本说明

当前仓库基于 [M87shaonv/workdaddy-M87](https://github.com/M87shaonv/workdaddy-M87) 的代码改造，从 v1.8.0 开始独立维护并重置 Git 历史，不再跟随原仓库更新。v1.8.0 是本仓库的首个发布版本。

相对改造来源代码，本版本主要完成了：

- 重新整理仓库目录、工具链、测试目录和源码分片，保留发布运行时路径兼容
- 将 CI 拆分为公共校验、日常 CI 和跨平台 Release 工作流，减少重复发布步骤
- 移除匿名使用统计服务端、客户端上报、固定 CA 与相关开关
- 清理旧增强功能和无引用模块，收敛重复 helper，拆分加密兼容与共享池配置模块
- 发布资产自动镜像到 CNB 发行版，源码与开发记录以 GitHub 仓库为准

## 能做什么

| 方向 | 能力 |
| --- | --- |
| **主题与外观** | 浅色 / 深色 / 毛玻璃；WorkDaddy 另提供经典与六套配色；毛玻璃主题支持壁纸、文件夹随机轮换、背景蒙版与背景模糊；自定义图标、低负载模式、中英文切换 |
| **账号面板** | 面板内直接切换、无需重启；扫码登录、加密备份与迁移导入、账号健康与签到状态、积分汇总、排序、备注与账号脱敏 |
| **会话同步** | 关闭 / 同步会话 / 共享会话池；连接图、自动同步、删除同步、跨账号复制、会话搜索与加密导出导入 |
| **自动化** | 静默签到、连续登录奖励、派猫猫旅行模板，按产品能力提供；定时调度、全局账号范围、纯 HTTP 与本地状态任务、公开任务发现与导入导出（[示例仓库](https://github.com/seekxu/workdaddy-automations)） |
| **电脑与更新** | 允许 / 持续禁止 / 会话结束后自动睡眠；存储占用统计与预览清理；GitHub 与 CNB 双源更新、SHA-256 校验、Windows 轻量运行时更新 |

## 独立应用

面板由本机守护进程直接提供，以独立应用窗口运行，启动器在后台拉起对应官方客户端。

Windows 使用原生启动器内嵌 WebView2；macOS 与 Linux 使用系统 Chromium 内核浏览器的应用窗口模式，没有可用浏览器时回退默认浏览器。

数据目录按产品独立保存，位于系统应用数据根目录下：WorkDaddy 为 `WorkDaddy/`，WorkDaddy AI 为 `WorkDaddy/profiles/workbuddy-ai/`，CodeDaddy CN 为 `WorkDaddy/profiles/codebuddy-cn/`，CodeDaddy 为 `WorkDaddy/profiles/codebuddy-intl/`；环境变量 `WBSWITCH_DATA_DIR` 可指定自定义目录。

## 下载与安装

- **GitHub Releases**：[下载安装包](https://github.com/seekxu/workdaddy/releases)
- **CNB 发行版**：[下载安装包](https://cnb.cool/iseekxu/workdaddy/-/releases)

| 平台 | 安装包 |
| --- | --- |
| Windows 10/11 | Setup 安装版与 Portable 便携版，4 个产品共 8 个文件；另附 4 个 Runtime 轻量更新包 |
| macOS 11+ | dmg，4 个产品 |
| Linux amd64 / arm64 | deb，仅 GitHub 发布，4 个产品 |

安装包按「产品 + 区域」命名：`WorkDaddy-CN-*`、`WorkDaddy-AI-*`、`CodeDaddy-CN-*`、`CodeDaddy-AI-*`，macOS 与 Linux 使用对应小写名称，每个产品只有一套文件。

下载后先核对 `SHA256SUMS.txt`：Windows 用 `(Get-FileHash .\安装包文件名 -Algorithm SHA256).Hash`，macOS / Linux 用 `sha256sum 安装包文件名`。**Windows 与 macOS 安装包未签名**，首次运行可能被 SmartScreen 或系统拦截，确认来自发布页并核对摘要后继续；macOS 提示应用已损坏时可执行 `xattr -dr com.apple.quarantine /Applications/WorkDaddy.app`。

Windows 安装包提供轻量运行时更新：清单提供 `runtime` 包时只替换运行文件并重启服务，失败会自动回滚并改用完整安装包。

## 快速上手

1. **安装并启动**：安装并启动 WorkDaddy，确保对应官方客户端已安装
2. **登录账号**：首次使用在官方客户端内正常登录
3. **添加账号**：在面板账号页点击`登录新账号`，按提示在客户端登录页扫码，完成后自动加入并切换
4. **打开面板**：启动 WorkDaddy 即打开独立应用窗口，账号、主题、会话、自动化、电脑与关于页签在窗口中直接使用

## 官方 CodeBuddy CLI 插件

在官方 `codebuddy` 命令行里使用 `/check` `/switch` `/limits` `/history`，自带每日自动签到，无需打开 CodeDaddy 客户端；**仅支持国内版官方 CLI**。需要 Node.js 18+，并已安装且登录过 WorkDaddy 或 CodeDaddy CN。下载 Release 安装包或便携包即可一键安装，无需克隆仓库。

| 命令 | 说明 |
| --- | --- |
| `/check` | 为全部账号一键签到，或只签指定账号，输出签到报告与汇总，含今日消耗与限流状态 |
| `/switch` | 列出账号并切换，也可直接指定账号 |
| `/limits` | 查看各账号限流模型、解除时间与剩余倒计时 |
| `/history` | 查看近 7、30、90 天积分消耗图表 |
| `/wdd` | 查看插件命令用法 |

**Windows PowerShell**：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/seekxu/workdaddy/master/scripts/install-codebuddy-cli-plugin.ps1 | iex"
```

**macOS / Linux**：

```bash
curl -fsSL https://raw.githubusercontent.com/seekxu/workdaddy/master/scripts/install-codebuddy-cli-plugin.sh | bash
```

源码与插件安装脚本以 GitHub 仓库为准。

在便携包或客户端安装目录内运行命令时会自动使用包内桥接脚本，也可设置环境变量 `WDD_BRIDGE` 指定 `scripts/codebuddy-cli-bridge.js` 路径。卸载时设置 `WDD_UNINSTALL=1`，重新执行安装命令或运行 `bash scripts/install-codebuddy-cli-plugin.sh --uninstall`。插件随客户端更新自动升级，`WDD_AUTO_UPDATE=0` 可关闭。源码用户可双击根目录 `Install-CodeBuddy-Plugin.cmd`，或执行 `node scripts/codebuddy-cli-plugin-install.js`。

## 安全与隐私

- **本机通信**：面板由本机守护进程通过回环地址提供，在独立应用窗口中显示，不修改官方安装包
- **本地存储**：账号、会话、配置与备份仅保存在本机数据目录，不上传云端
- **无匿名统计**：不包含匿名使用统计或远程遥测上报
- **加密备份**：账号导出文件包含登录凭据，请妥善保存
- **使用风险**：自动签到、自动化任务与账号切换会代替用户执行部分操作，请自行评估使用风险并遵守相关服务条款

## 常见问题

- **同步会话与共享会话池模式**：推荐使用共享会话池，一份物理副本便捷极速切换账号，同步会话适合多种特殊需求用户，可用可视化会话连接图进行复杂同步操作

- **账号显示身份过期、凭据已吊销或 401 Authentication required 3004**：当前凭据已失效，请重新登录该账号；旧版无感登录签发的无设备绑定凭据会直接提示失效，重新登录换新链后自动恢复。同一账号在每个产品分别登录一次，两台设备不要共用同一份导出，否则可能整条登录链被吊销

- **导出账号怎么选、换电脑如何迁移**：迁移导出包含登录凭据，用于换电脑或重装，导入后请在旧设备停用这些账号；导出设置不含登录凭据，可同步账号备注、排序、主账号、签到自动化开关、自动续期、语言与外观偏好到多台设备，并可附带本机自建自动化任务，导入后默认停用、相同 ID 跳过；导入前会显示变更预览并确认。换电脑也可退出客户端与 WorkDaddy 后复制对应产品数据目录

- **两台电脑如何同时使用同一批账号**：每台设备各自官方登录，不要共用迁移导出；自动签到与自动化任务只在一台设备开启，积分与云端会话跟随账号共享

- **四个产品可以同时安装吗**：可以，数据目录相互独立；国内版与国际版登录互不通用，各产品账号池独立，同一官方账号需在每个产品分别登录一次

- **WorkBuddy AI 国际版能自动领每日积分吗**：可以，国际版已上线每日签到领积分

- **命令行如何使用账号积分**：全局安装的 `codebuddy` 可直接运行；复用 CodeDaddy 登录态时，设置 `CODEBUDDY_AUTH_FILE_PATH=%APPDATA%\WorkDaddy\profiles\codebuddy-cn\native-current.info` 后再启动 `codebuddy`；需要长期并行使用时请在 CLI 内执行 `/login` 独立登录

## 反馈与贡献

- **问题反馈**：[GitHub Issues](https://github.com/seekxu/workdaddy/issues)
- **问题信息**：请附版本号、系统版本、问题现象与复现步骤，日志与截图请先去除账号、token、cookie 等敏感信息
- **参与贡献**：欢迎提交 Pull Request；如果这个项目对你有帮助，欢迎 Star 支持

## 许可与声明

项目沿用 **GNU Affero General Public License v3.0 or later** 许可，AGPL 全文见 [LICENSE](LICENSE) 与 [LICENSE.AGPL-3.0.txt](LICENSE.AGPL-3.0.txt)，原上游许可声明与第三方归属见 [NOTICE](NOTICE)。

本项目为非商业开源项目，安装包与源码免费提供，不销售安装包或商业授权。与官方无隶属关系，相关商标与资源归其权利人所有，请自行评估使用风险并遵守服务条款。

## 开发与构建

要求 **Node.js 22 或更高版本**，四个产品对应构建 profile：`workbuddy-cn`、`workbuddy-ai`、`codebuddy-cn`、`codebuddy-intl`。目录分类、模块边界与整理约定见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

<details>
<summary>门禁检查、测试与构建命令</summary>

**语法与门禁检查**：

```powershell
node --check scripts/daemon.js
node --check scripts/inject.js
node --check scripts/win-launcher.js
node tools/ci/check-release-config.js
node tools/ci/check-build-matrix.js
node tools/ci/check-test-inventory.js
powershell -NoProfile -ExecutionPolicy Bypass -File tools/ci/check-powershell.ps1
```

**运行测试**：

```bash
node --test --test-timeout=120000 scripts/test/*/*.test.js
```

**构建 Windows 发布包**：

```powershell
powershell -File tools/build/build-windows-native.ps1
powershell -File tools/build/build-win-release.ps1 -Version 1.8.0
```

**单产品与其它平台构建**：

```bash
WORKDADDY_BUILD_PROFILE=codebuddy-cn bash tools/build/build-win-zip.sh
bash tools/build/build-linux-deb.sh
bash tools/build/build-mac-dmg.sh
```

发布说明写在 `docs/releases/v<版本>.md`，包含更新与修复两节。

GitHub Release 由 `.github/workflows/release.yml` 在 push `master` 或 `v*` tag 时自动构建三平台 24 个发布资产；CNB 发行版由 `cnb-mirror.yml` 在 Release 完成后自动同步（缺少 `CNB_TOKEN` 时跳过），也可在 Actions 中手动触发 `CNB mirror` 重新镜像指定 tag；CNB 仓库仅镜像 Release 资产并保留 README 说明，源码仍以 GitHub 仓库为准。

</details>
