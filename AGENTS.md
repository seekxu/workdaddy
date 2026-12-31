# AGENTS.md

给在本仓库工作的编码代理的约定与发布流程。

## 项目约定

- `scripts/daemon.js`、`scripts/inject.js` 等打包产物由 `src/` 源模块生成，**不要直接手改**。修改源文件后运行 `npm run build:bundles` 重新生成并一起提交；CI 的 `check-bundles` 会逐字节校验，生成物与源码不一致会直接失败。
- 版本号源文件是 `src/daemon/codebuddy-paths.js`（其中的 `DAEMON_VERSION` 与 `DAEMON_BUILD_ID` 会进入生成的 `scripts/daemon.js`）。
- `.gitignore` 默认忽略 `*.md` 与 `.*`；新增需要入库的文档或点目录时，补上对应白名单（例如 `!AGENTS.md`）。
- 新增测试文件放在 `scripts/test/<领域>/*.test.js`，`tools/ci/check-test-inventory.js` 会校验测试清单。
- 发布说明只放在 `docs/releases/v<版本>.md`，历史发布说明不修改。
- 工作流里的示例标签（如 `.github/workflows/cnb-mirror.yml` 的 `(e.g. v1.8.0)`）只是占位提示，发版时不需要改。

## 本地调试启动（看界面）

**仅在用户明确要求“本地启动/启动本地看看界面”时才执行本节流程；改完代码默认只做构建和测试，不要自动启动窗口。** 启动前先 `npm run build:bundles`，再按下面步骤启动本地源码版窗口；不要直接用真实数据目录跑第二个 daemon（会和已安装实例抢端口/锁/token）。

```powershell
# 1) 准备隔离的临时数据目录（复制账号与基础配置，不动真实 %APPDATA%\WorkDaddy）
$root = Join-Path $env:TEMP 'opencode\workdaddy-local-test'
$data = Join-Path $root 'data'
if (Test-Path $root) { Remove-Item $root -Recurse -Force }
New-Item -ItemType Directory -Force -Path $data | Out-Null
$src = Join-Path $env:APPDATA 'WorkDaddy'
foreach ($name in @('meta.json','workbuddy-target.json','current-theme.json','mask.json','background-blur.json','window-size.json')) {
  $p = Join-Path $src $name
  if (Test-Path $p) { Copy-Item $p (Join-Path $data $name) -Force }
}
foreach ($dir in @('accounts','themes')) {
  $p = Join-Path $src $dir
  if (Test-Path $p) { Copy-Item $p (Join-Path $data $dir) -Recurse -Force }
}

# 2) 启动源码 daemon（默认端口 47840，避开已安装版本的 47832）
$repo = 'D:\LB\LbProject\workdaddy'
$env:WBSWITCH_DATA_DIR = $data
$env:WBSWITCH_PORT = '47840'
$env:WBSWITCH_PROFILE = 'workbuddy-cn'
$env:WBSWITCH_APP_DIR = $repo
$daemon = Start-Process -FilePath 'node' -ArgumentList 'scripts/daemon.js' -WorkingDirectory $repo -WindowStyle Hidden -PassThru
Set-Content (Join-Path $root 'daemon.pid') $daemon.Id
# 轮询直到 /api/about 返回 ok（首次启动约 3~6 秒）
$deadline = (Get-Date).AddSeconds(25)
$about = $null
while (-not $about -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 300
  try {
    $token = (Get-Content (Join-Path $data '.api-token') -Raw -ErrorAction Stop).Trim()
    $about = Invoke-RestMethod -Uri 'http://127.0.0.1:47840/api/about' -Headers @{ 'X-WorkDaddy-Token' = $token } -TimeoutSec 2
  } catch { $about = $null }
}
if (-not $about) { throw '本地 daemon 在规定时间内未就绪，请查看临时数据目录 daemon.log' }

# 3) 打开独立应用窗口
node scripts/standalone-window.js --port 47840 --data-dir $data --icon scripts/WorkDaddy.ico --profile workbuddy-cn
```

- 需要看特定产品时改 `$env:WBSWITCH_PROFILE` 和 `--profile`（`workbuddy-cn` / `workbuddy-ai` / `codebuddy-cn` / `codebuddy-intl`）。
- 调试时频繁改 `src/` 可另开终端运行 `npm run build:bundles:watch`，保存后自动重建 `scripts/daemon.js` / `scripts/inject.js`，无需反复手动执行；重建本身约 0.2 秒。
- 临时目录只隔离 WorkDaddy 账号/配置；官方 `workbuddy.db` 仍直接读取，测试中删除分组、会话等操作会真实修改本机官方数据。
- 结束调试：关闭应用窗口后，执行 `Stop-Process -Id (Get-Content (Join-Path $root 'daemon.pid')) -Force`，再删除临时目录 `Remove-Item $root -Recurse -Force`；不要关闭已安装的 WorkDaddy 实例。
- 如果 `scripts/standalone-window.js` 一直占着当前终端（它需要等待置顶窗口辅助脚本），可另开终端做其他操作；关闭窗口后该辅助进程会退出。

## 发布新版本步骤

以把版本从 `A.B.C` 升级到 `X.Y.Z` 为例：

1. **改版本源文件**：编辑 `src/daemon/codebuddy-paths.js`
   - `const DAEMON_VERSION = 'X.Y.Z';`
   - `const DAEMON_BUILD_ID = 'release-X.Y.Z-standalone-app';`

2. **重建打包产物**：运行 `npm run build:bundles`，会同步更新 `scripts/daemon.js`（以及 `tools/build/bundles-config.js` 中定义的其他产物）。

3. **更新 README**：`README.md` 中同步修改
   - 顶部 version badge：`version-X.Y.Z`
   - “当前版本”一行的版本号与 `DAEMON_BUILD_ID`
   - Windows 构建示例：`powershell -File tools/build/build-win-release.ps1 -Version X.Y.Z`
   - 其它 `v1.8.0` 历史/来源说明不要改。

4. **更新面板冒烟测试断言**：`scripts/test/ui/panel-smoke.test.js` 中的标题断言改为
   `<title>WorkDaddy vX.Y.Z</title>`（注意正则中的转义点 `\.`）。

5. **写发布说明**：新增 `docs/releases/vX.Y.Z.md`（UTF-8 无 BOM），格式要求：
   - 唯一一级标题 `# vX.Y.Z`
   - 二级标题依次为 `## 更新`、`## 修复`，可选最后追加 `## 安全警告`
   - 不能出现三级及以上标题；不要在标题里加日期/链接
   - 建议测试项写入 `## 修复`，新功能写入 `## 更新`

6. **按需更新架构文档**：如本次改动影响架构、模块划分、持久化数据或已完成的里程碑，更新 `docs/ARCHITECTURE.md` 的对应表格与“当前整理状态”；只做与本次发布相关的最小改动，不重写历史。发布链路的文件/模块说明保持与代码一致。

7. **本地校验**（全部通过再提交）：

   ```powershell
   node tools/release/release-notes.js --version X.Y.Z
   node tools/ci/check-release-config.js --version X.Y.Z --tag vX.Y.Z
   npm run check
   npm run check:powershell
   npm test
   npm run test:native
   node tools/ci/check-test-inventory.js
   ```

8. **提交并发布**（仅在明确需要发布时）：
   - 提交以上版本准备改动并推送到 `master`
   - 创建并推送 tag `vX.Y.Z`，触发 `.github/workflows/release.yml`
   - Release 流水线会从 `scripts/daemon.js` 读取版本，校验 tag 与 `check-release-config`，构建 24 个平台包 + `SHA256SUMS.txt` + `update-manifest.json`（共 26 个资产），发布后自动运行 CNB 镜像工作流（需 `release` 环境配置 `CNB_TOKEN`，未配置时自动跳过）
   - 需要本地 Windows 包验证时可运行：`powershell -File tools/build/build-win-release.ps1 -Version X.Y.Z`

## 常见坑

- 只改 `src/` 不重建 `scripts/daemon.js`：`npm run check` / CI 失败。
- 漏改 `README.md` 的版本、buildId 或构建示例：`check-release-config.js` 失败。
- `docs/releases/vX.Y.Z.md` 使用三级标题或缺少 `## 更新`/`## 修复`：`release-notes.js` / Release 流水线失败。
- tag 名必须是 `vX.Y.Z`，且与 `DAEMON_VERSION` 完全一致。
- 面板标题断言硬编码了版本号，发版时必须同步更新 `panel-smoke.test.js`。
- Windows Runtime 轻量包不包含启动器/内置 Node/更新脚本/图标；构建会把这些保护文件的 SHA-256 写入 `package-manifest.json`，发布流水线汇总到 `update-manifest.json`，客户端发现与本地不一致会自动改用完整 Setup 包，发版时不要手工绕过这一步。
