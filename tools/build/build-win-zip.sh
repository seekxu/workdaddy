#!/usr/bin/env bash
# WorkDaddy Windows 安装/便携包 staging（在 macOS/Linux/Windows Git Bash 上运行）。
# build-win-installer.ps1 使用 ZIP 编译 Setup.exe，成功后将 ZIP 发布为 Portable。
# 可选：内置 node_modules/ws（面板 DevTools 代理依赖；无则代理功能降级，其余功能不受影响）
set -euo pipefail

# Git Bash on a clean Windows machine may expose a Microsoft Store python3
# stub that exits without running Python.  Accept an explicit interpreter and
# otherwise select the first candidate that can execute a tiny import check.
PYTHON_BIN="${WORKDADDY_PYTHON:-}"
if [ -z "$PYTHON_BIN" ]; then
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys' >/dev/null 2>&1; then
      PYTHON_BIN="$candidate"
      break
    fi
  done
fi
if [ -z "$PYTHON_BIN" ]; then
  echo "错误：缺少可用 Python（可设置 WORKDADDY_PYTHON 指向 python.exe）" >&2
  exit 2
fi
# Windows 英文环境（如 GitHub Actions）的 Python stdout 默认是 cp1252，
# 打包脚本中的中文 print 会抛 UnicodeEncodeError；统一强制 UTF-8。
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8

DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$DIR"
mkdir -p release/windows

# 兼容 Windows Git Bash：原生 python3 需要 Windows 风格路径（/c/... → C:\...）
if command -v cygpath >/dev/null 2>&1; then
  winpath() { cygpath -w "$1"; }
else
  winpath() { printf '%s\n' "$1"; }
fi

VERSION="${WORKDADDY_BUILD_VERSION:-$(grep -o "DAEMON_VERSION = '[^']*'" scripts/daemon.js | head -1 | cut -d"'" -f2)}"
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]; then
  echo "错误：发布版本必须是 x.y.z 或 x.y.z.w，实际为 ${VERSION}" >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  echo "错误：缺少 Node.js，无法执行发布版本一致性检查" >&2
  exit 2
fi
VERSION_CHECK_ARGS=(--version "$VERSION")
if [ -n "${WORKDADDY_RELEASE_TAG:-}" ]; then
  VERSION_CHECK_ARGS+=(--tag "$WORKDADDY_RELEASE_TAG")
fi
node "$DIR/tools/ci/check-release-config.js" "${VERSION_CHECK_ARGS[@]}"
PROFILE="${WORKDADDY_BUILD_PROFILE:-}"
if [ -z "$PROFILE" ]; then
  # 全量构建：先把 release/ 下的旧产物永久清空（保留 .cache 构建缓存）。
  # 否则新旧 ZIP / 解压出来的旧便携版混在一起，会出现「测的是旧包」和
  # 「安装目录被占用」两类假故障。单产品构建由 build-win-release.ps1 统一清场。
  if ! node "$DIR/tools/release/clean-release.js"; then
    echo "错误：release/ 清场失败，已中止构建（见上方占用提示）" >&2
    exit 2
  fi
  PROFILE_IDS="$(node -p "Object.keys(require('./scripts/profiles.js').BUILD_PRODUCTS).join(' ')")"
  for profile in $PROFILE_IDS; do
    WORKDADDY_BUILD_PROFILE="$profile" bash "$0"
  done
  exit 0
fi
if [ "${WORKDADDY_CLEAN_RELEASE:-0}" = "1" ]; then
  if ! node "$DIR/tools/release/clean-release.js"; then
    echo "错误：release/ 清场失败，已中止构建（见上方占用提示）" >&2
    exit 2
  fi
  # 清场会连 release/windows 一起删掉，而脚本开头的 mkdir 早于这里；
  # 不重建的话后面写 ZIP 会因父目录不存在失败。
  mkdir -p "$DIR/release/windows"
fi
PRODUCT_FIELDS="$(node -e 'const { getBuildProduct } = require("./scripts/profiles.js"); const p = getBuildProduct(process.argv[1]); console.log([p.packageName, p.productName, p.fileBase || String(p.productName || "").replace(/\s+/g, "")].join("\t"));' "$PROFILE")"
IFS=$'\t' read -r PACKAGE_NAME PACKAGE_APP_NAME FILE_BASE <<< "$PRODUCT_FIELDS"
OUT="release/windows/${PACKAGE_NAME}-${VERSION}-win64.zip"
node -e "require('./scripts/profiles.js').validateBuildInputs(process.cwd(), 'windows')"

echo "==> profile: ${PROFILE}"
echo "==> 版本: ${VERSION}"
echo "==> 产物: ${OUT}"

# 发行包必须自带固定 Node 运行时；不能把 WorkBuddy 的私有运行时目录当成用户环境依赖。
# 版本、URL 和 SHA-256 必须来自同一个映射项，禁止独立覆盖其中任何一项造成错配。
# WORKDADDY_NODE_ARCHIVE 仅用于指定预下载压缩包，仍须通过同一 SHA-256 校验。
resolve_node_runtime() {
  case "$1" in
    22.23.1)
      printf '%s\n' 'https://npmmirror.com/mirrors/node/v22.23.1/node-v22.23.1-win-x64.zip'
      printf '%s\n' '7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29'
      ;;
    *) echo "错误：未配置 Node.js $1 的 URL/SHA-256 映射，拒绝构建" >&2; return 2 ;;
  esac
}
NODE_VERSION="${WORKDADDY_NODE_VERSION:-22.23.1}"
if ! [[ "$NODE_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "错误：Node.js 版本格式无效: ${NODE_VERSION}" >&2
  exit 2
fi
NODE_RUNTIME="$(resolve_node_runtime "$NODE_VERSION")"
NODE_URL="${NODE_RUNTIME%%$'\n'*}"
NODE_SHA256="${NODE_RUNTIME#*$'\n'}"
NODE_ARCHIVE="node-v${NODE_VERSION}-win-x64.zip"
NODE_CACHE="${WORKDADDY_NODE_CACHE:-$DIR/release/.cache}"
mkdir -p "$NODE_CACHE"

# 正式 Windows 入口是自包含原生 EXE。它负责标准权限、单实例、原生对话框和
# 精确进程检测；普通启动不再经过 cmd/vbs/PowerShell/CIM。
GO_BIN="${WORKDADDY_GO:-go}"
if ! command -v "$GO_BIN" >/dev/null 2>&1 && [ ! -x "$GO_BIN" ]; then
  echo "错误：缺少 Go 1.24+（可设置 WORKDADDY_GO 指向 go.exe）" >&2
  exit 2
fi
NATIVE_LAUNCHER="$(cd "$NODE_CACHE" && pwd)/WorkDaddyLauncher.exe"
echo "==> 编译原生 Windows 启动器"
# 必须用包目录模式编译，不能传 main.go：文件列表模式会静默忽略同目录的 rsrc.syso，
# 打出来的 EXE 就没有图标（Explorer/任务栏显示成白纸）。
# 依赖已 vendor 到 scripts/windows-native/vendor（WebView2 绑定），离线可构建。
if [ ! -s scripts/windows-native/rsrc.syso ]; then
  echo "错误：缺少 scripts/windows-native/rsrc.syso（启动器图标资源），便携版 EXE 会没有图标" >&2
  exit 2
fi
if [ ! -d scripts/windows-native/vendor ]; then
  echo "错误：缺少 scripts/windows-native/vendor（WebView2 依赖），无法离线构建启动器" >&2
  exit 2
fi
( cd scripts/windows-native && CGO_ENABLED=0 GO111MODULE=on GOOS=windows GOARCH=amd64 "$GO_BIN" build -mod=vendor -trimpath \
  -ldflags '-s -w -H=windowsgui' -o "$NATIVE_LAUNCHER" . )
test -s "$NATIVE_LAUNCHER"
# 独立面板只接受启动器带来的票据：启动器二进制必须内置票据读取与查询参数逻辑。
# 缓存目录里若残留旧产物或源码退化了票据支持，daemon 会把窗口挡在 403 提示页，这里先拦截。
if ! grep -aq '\.panel-ticket' "$NATIVE_LAUNCHER" || ! grep -aq '?ticket=' "$NATIVE_LAUNCHER"; then
  echo "错误：原生启动器缺少面板票据逻辑（.panel-ticket / ?ticket=）" >&2
  exit 2
fi
NODE_ARCHIVE_PATH="${WORKDADDY_NODE_ARCHIVE:-$NODE_CACHE/$NODE_ARCHIVE}"
if [ ! -f "$NODE_ARCHIVE_PATH" ]; then
  echo "==> 下载 Node.js v${NODE_VERSION} Windows x64 运行时"
  curl --fail --location --retry 3 --retry-delay 2 --silent --show-error "$NODE_URL" -o "$NODE_ARCHIVE_PATH"
fi
if command -v shasum >/dev/null 2>&1; then
  NODE_ACTUAL_SHA256="$(shasum -a 256 "$NODE_ARCHIVE_PATH" | awk '{print $1}')"
elif command -v sha256sum >/dev/null 2>&1; then
  NODE_ACTUAL_SHA256="$(sha256sum "$NODE_ARCHIVE_PATH" | awk '{print $1}')"
else
  echo "错误：缺少 shasum/sha256sum，无法验证 Node.js 运行时" >&2
  exit 2
fi
if [ "$NODE_ACTUAL_SHA256" != "$NODE_SHA256" ]; then
  echo "错误：Node.js 运行时 SHA-256 不匹配，期望 ${NODE_SHA256}，实际 ${NODE_ACTUAL_SHA256}" >&2
  exit 2
fi
echo "==> Node.js 运行时校验通过: ${NODE_ARCHIVE}"

# 1) 内置 ws（面板 DevTools 代理需要）；已存在则跳过
# 版本必须固定：ws 已被 vendored 在 scripts/node_modules/ws，构建时联网补装
# 若不带版本号，不同构建机会拿到不同实现，CDP 代理行为随之漂移。
WS_VERSION="8.21.3"
if [ ! -d scripts/node_modules/ws ]; then
  echo "==> 生成 node_modules/ws@${WS_VERSION}（DevTools 代理依赖）"
  TMPNODE="$(mktemp -d)"
  (cd "$TMPNODE" && npm init -y >/dev/null 2>&1 && npm install "ws@${WS_VERSION}" --no-audit --no-fund >/dev/null 2>&1)
  mkdir -p scripts/node_modules
  rm -rf scripts/node_modules/ws
  mv "$TMPNODE/node_modules/ws" scripts/node_modules/ws
  rm -rf "$TMPNODE"
fi
WS_ACTUAL="$(node -p "require('./scripts/node_modules/ws/package.json').version" 2>/dev/null || true)"
if [ "$WS_ACTUAL" != "$WS_VERSION" ]; then
  echo "错误：scripts/node_modules/ws 版本 ${WS_ACTUAL:-未知} 与固定版本 ${WS_VERSION} 不一致" >&2
  exit 2
fi

# 2) 内置资产（官方壁纸 + nebula 主题）。Windows 安装包必须自带这些文件，
#    否则首次启动无法初始化 themes/wallpapers，面板会永久显示「暂无官方壁纸」。
#    优先使用 staging/源码目录，其次使用仓库内的 macOS app 壳；显式工作目录
#    兼容从外部 app 产物构建。缺失或为空时硬失败，禁止生成坏包。
has_builtin_assets() {
  [ -f "$1/nebula/theme.json" ] && [ -d "$1/wallpapers" ]
}
BUILTIN_SRC="$DIR/scripts/builtin"
if ! has_builtin_assets "$BUILTIN_SRC"; then
  BUILTIN_SRC="$DIR/WorkDaddy.app/Contents/Resources/scripts/builtin"
fi
if ! has_builtin_assets "$BUILTIN_SRC" && [ -n "${WBSWITCH_DIR:-}" ]; then
  BUILTIN_SRC="$WBSWITCH_DIR/WorkDaddy.app/Contents/Resources/scripts/builtin"
fi
if ! has_builtin_assets "$BUILTIN_SRC"; then
  echo "错误：未找到内置资产（需要 builtin/nebula/theme.json 和 builtin/wallpapers）" >&2
  exit 2
fi
WALLPAPER_COUNT="$(find "$BUILTIN_SRC/wallpapers" -type f -name '*.webp' | wc -l | tr -d '[:space:]')"
if [ "${WALLPAPER_COUNT:-0}" -le 0 ]; then
  echo "错误：内置官方壁纸为空：$BUILTIN_SRC/wallpapers" >&2
  exit 2
fi
echo "==> 内置资产来源: ${BUILTIN_SRC}（${WALLPAPER_COUNT} 张壁纸 + 主题）"
WALLPAPER_SOURCE="$DIR/scripts/builtin/wallpapers/wallpaper-06.webp"

# 3) 打包：顶层只保留免安装启动入口和便携标记；安装请使用 Setup.exe。
#    注意 apply-update.ps1 复用本结构（需 zip 内存在 scripts\daemon.js 做 srcRoot 判定）
STAGE="$(mktemp -d)"
# 清理旧的同名输出（zip 打开 w 模式会覆盖，因此 rm 仅兜底已存在的旧文件；失败不再中断打包）
if [ -f "$OUT" ]; then
  rm -f "$OUT" || true
fi
# 3.1) 顶层入口与标记只存在于 ZIP，Inno Setup 只安装 scripts/ 和原生启动器。
cp scripts/Start-WorkDaddy.cmd "$STAGE/Start-WorkDaddy.cmd"
cp scripts/Stop-WorkDaddy.cmd "$STAGE/Stop-WorkDaddy.cmd"
printf 'portable\n' > "$STAGE/WorkDaddy.portable"
# 3.2) scripts\ 本体（含 node_modules/ws、builtin）
cp -R scripts "$STAGE/scripts"
# 3.2a) 剔除只服务于开发/构建的资产。旧实现整目录复制，59 个测试文件、Inno 脚本、
#      Go 源码、macOS 外壳和构建脚本全部随包分发；发布物只需要运行期文件。
for dev_dir in test win windows-native macos-app-shell; do
  rm -rf "$STAGE/scripts/$dev_dir"
done
# macOS 专属图标/布局不参与 Windows 运行；但运行期面板注入无条件读取
# assets/workdaddy-logo.svg、assets/workbuddy-buddy-mark.svg 与
# assets/workdaddy-app-icon-source.svg，必须保留这些品牌 SVG（与 Linux/macOS
# 打包清单一致），只能删除真正平台专属的资产。
rm -f "$STAGE/scripts/assets"/WorkDaddy.icns \
      "$STAGE/scripts/assets"/macos-dmg-background.svg
rm -rf "$STAGE/scripts/assets/dmg-layout"
rm -rf "$STAGE/scripts/builtin-overrides" 2>/dev/null || true
rm -f "$STAGE/scripts"/*.miora
rm -f "$STAGE/scripts"/build-* \
      "$STAGE/scripts"/check-* \
      "$STAGE/scripts"/clean-release.js \
      "$STAGE/scripts"/ci-annotate-log.js \
      "$STAGE/scripts"/release-plan.js \
      "$STAGE/scripts"/prepare-win-install.ps1 \
      "$STAGE/scripts"/smoke-portable.ps1 \
      "$STAGE/scripts"/make-icon.py \
      "$STAGE/scripts"/make-setup.cmd \
      "$STAGE/scripts"/WorkDaddyLauncher.exe 2>/dev/null || true
# 运行期入口一个都不能少：漏删/误删会比多打包更隐蔽，这里硬校验。
for runtime_file in daemon.js win-launcher.js watchdog.js inject.js profiles.js \
  standalone-app.js standalone-window.js \
  codebuddy-cli-bridge.js codebuddy-cli-plugin-install.js \
  codebuddy-cli-plugin/hooks/index.js codebuddy-cli-plugin/.codebuddy-plugin/plugin.json \
  apply-update.ps1 apply-update.vbs windows-process-boundary.ps1 launcher.cmd \
  assets/workdaddy-logo.svg assets/workbuddy-buddy-mark.svg \
  assets/workdaddy-app-icon-source.svg; do
  if [ ! -s "$STAGE/scripts/$runtime_file" ]; then
    echo "错误：打包剔除后缺少运行期文件 scripts/${runtime_file}" >&2
    exit 2
  fi
done
# 内置资产直接写入 staging，避免修改源码树，也确保最终 ZIP/Setup.exe 一定包含它们。
rm -rf "$STAGE/scripts/builtin"
mkdir -p "$STAGE/scripts/builtin"
cp -R "$BUILTIN_SRC/." "$STAGE/scripts/builtin/"
# The asset fallback may be an older app shell; always use current task presets.
mkdir -p "$STAGE/scripts/builtin/automations"
cp scripts/builtin/automations/*.json "$STAGE/scripts/builtin/automations/"
if [ -f "$WALLPAPER_SOURCE" ]; then
  mkdir -p "$STAGE/scripts/builtin/wallpapers" "$STAGE/scripts/builtin/nebula"
  cp "$WALLPAPER_SOURCE" "$STAGE/scripts/builtin/wallpapers/wallpaper-06.webp"
  cp "$WALLPAPER_SOURCE" "$STAGE/scripts/builtin/nebula/background.webp"
fi
STAGED_WALLPAPER_COUNT="$(find "$STAGE/scripts/builtin/wallpapers" -type f -name '*.webp' | wc -l | tr -d '[:space:]')"
if [ "${STAGED_WALLPAPER_COUNT:-0}" -le 0 ] || [ ! -s "$STAGE/scripts/builtin/nebula/theme.json" ]; then
  echo "错误：staging 内置资产不完整（wallpapers=${STAGED_WALLPAPER_COUNT:-0}，缺少 nebula/theme.json）" >&2
  exit 2
fi
cp "$NATIVE_LAUNCHER" "$STAGE/WorkDaddyLauncher.exe"
printf '%s\n' "$PROFILE" > "$STAGE/scripts/profile-id.txt"
# 3.2c) 许可与归属：NOTICE 里第三方 MIT 声明要求「must be included in every
#       distributed copy」，便携包与安装包都必须带，不能只放在源码仓库。
for license_file in NOTICE LICENSE LICENSE.AGPL-3.0.txt; do
  if [ ! -s "$license_file" ]; then
    echo "错误：缺少许可文件 ${license_file}（分发物必须携带）" >&2
    exit 2
  fi
  cp "$license_file" "$STAGE/$license_file"
  test -s "$STAGE/$license_file"
done
echo "==> 许可文件: NOTICE + LICENSE + LICENSE.AGPL-3.0.txt"
echo "==> 原生入口: WorkDaddyLauncher.exe (${PROFILE})"
# 仓库根目录的本地启动器同步为本次构建产物：直接双击根目录 EXE 的用户也应拿到
# 最新逻辑和图标。根目录 EXE 被 .gitignore 忽略，只作本地入口，不进入发布物。
if [ "$PROFILE" = "workbuddy-cn" ]; then
  cp "$NATIVE_LAUNCHER" "$DIR/WorkDaddyLauncher.exe" 2>/dev/null \
    || echo "==> 根目录启动器正在运行，跳过同步"
fi
# Windows cmd.exe expects CRLF in batch files.  Normalise every staged .cmd
# after copying so a source edit made on macOS cannot leave a mixed-ending
# launcher that silently stops before invoking Node.
"$PYTHON_BIN" - "$(winpath "$STAGE")" <<'PY'
import os
import sys

stage = sys.argv[1]
for root, _, files in os.walk(stage):
    for name in files:
        if not name.lower().endswith('.cmd'):
            continue
        path = os.path.join(root, name)
        with open(path, 'rb') as f:
            text = f.read().decode('utf-8-sig')
        text = text.replace('\r\n', '\n').replace('\r', '\n')
        with open(path, 'w', encoding='utf-8', newline='') as f:
            f.write(text.replace('\n', '\r\n'))
PY
# 3.2b) 只提取 Node 可执行文件和许可证，避免把完整开发压缩包放进用户包。
"$PYTHON_BIN" - "$(winpath "$NODE_ARCHIVE_PATH")" "$(winpath "$STAGE/scripts/runtime/node")" <<'PY'
import os
import sys
import zipfile

archive_path, destination = sys.argv[1:]
with zipfile.ZipFile(archive_path) as archive:
    names = archive.namelist()
    root = next((name.split('/')[0] for name in names if name.endswith('/node.exe')), None)
    if not root:
        raise SystemExit('Node.js archive missing node.exe')
    os.makedirs(destination, exist_ok=True)
    for entry_name, output_name in ((f'{root}/node.exe', 'node.exe'), (f'{root}/LICENSE', 'LICENSE')):
        try:
            info = archive.getinfo(entry_name)
        except KeyError:
            raise SystemExit(f'Node.js archive missing {entry_name}')
        if info.file_size <= 0:
            raise SystemExit(f'Node.js archive entry is empty: {entry_name}')
        with archive.open(info) as source, open(os.path.join(destination, output_name), 'wb') as target:
            target.write(source.read())
PY
test -s "$STAGE/scripts/runtime/node/node.exe"
test -s "$STAGE/scripts/runtime/node/LICENSE"
echo "==> 内置 Node.js: scripts/runtime/node/node.exe"
# 3.2a) 打包期 profile 替换（统一用 python3，mac/win 均可用）：
#       1) win-launcher.js 默认 profile
#       2) 三个 ps1 仅替换 param 默认值处的占位符（[string]$Profile = '...'），
#          绝不能全局替换 __WBS_DEFAULT_PROFILE__ —— 否则判断条件
#          $Profile -eq '__WBS_DEFAULT_PROFILE__' 会被替换成 $Profile -eq 'workbuddy-ai'，
#          让 AI 包默认 profile 自身触发"回退到 workbuddy-cn"，桌面快捷方式名/安装目录全部错乱。
PROFILE="$PROFILE" BUILD_VERSION="$VERSION" "$PYTHON_BIN" - "$(winpath "$STAGE/scripts")" <<'PY'
import os
import re
import sys

scripts = sys.argv[1]
profile = os.environ['PROFILE']
build_version = os.environ.get('BUILD_VERSION', '')

# win-launcher.js / watchdog.js：默认 profile。
# 必须锚定 `const PROFILE_ID = ...` 整行，不能只 replace 前半段：
# 文件里还有一处 `process.env.WBSWITCH_PROFILE || 'workbuddy-cn')`（提权探测兜底），
# 之前的写法会先命中那一行，导致 PROFILE_ID 仍是 workbuddy-cn——AI/CodeDaddy 包
# 更新完成后重启出来的还是 CN 客户端，数据目录与端口全错。
for target in ('win-launcher.js', 'watchdog.js'):
    path_target = os.path.join(scripts, target)
    with open(path_target, encoding='utf-8') as f:
        s = f.read()
    old = "const PROFILE_ID = process.env.WBSWITCH_PROFILE || 'workbuddy-cn';"
    new = "const PROFILE_ID = process.env.WBSWITCH_PROFILE || '%s';" % profile
    if old not in s:
        raise SystemExit('%s 缺少 PROFILE_ID 默认值行，无法按 profile 构建' % target)
    s = s.replace(old, new, 1)
    # 提权探测里的兜底同样要跟随 profile，否则无环境变量时仍按 CN 目录判断。
    s = s.replace(
        "process.env.WBSWITCH_PROFILE || 'workbuddy-cn')",
        "process.env.WBSWITCH_PROFILE || '%s')" % profile,
    )
    with open(path_target, 'w', encoding='utf-8', newline='') as f:
        f.write(s)

# 每个产物都强制同步 daemon 版本，避免 app 壳残留旧 daemon（例如 1.0.6）导致
# 文件名/Info.plist 是新版本但实际运行代码仍报告旧版本。
daemon = os.path.join(scripts, 'daemon.js')
with open(daemon, encoding='utf-8') as f:
    s = f.read()
s = re.sub(r"(const DAEMON_VERSION = ')[^']+(';)", r"\g<1>" + build_version + r"\g<2>", s, count=1)

# Build ID 也必须跟随发布版本。保留日期/功能后缀用于区分同版本构建，
# 只替换 release- 后面的版本段，避免旧源码残留例如 release-1.0.13。
build_id = re.search(r"const DAEMON_BUILD_ID = '([^']+)'", s)
if not build_id:
    raise SystemExit('daemon.js 缺少 DAEMON_BUILD_ID')
current_build_id = build_id.group(1)
if current_build_id.startswith('release-'):
    suffix = current_build_id[len('release-'):]
    suffix = re.sub(r'^\d+(?:\.\d+){2,3}(?=-|$)', build_version, suffix, count=1)
    next_build_id = 'release-' + suffix
else:
    raise SystemExit('DAEMON_BUILD_ID 格式必须为 release-x.y.z[.w]-...')
s = re.sub(r"(const DAEMON_BUILD_ID = ')[^']+(';)", r"\g<1>" + next_build_id + r"\g<2>", s, count=1)
with open(daemon, 'w', encoding='utf-8', newline='') as f:
    f.write(s)

if not re.search(r"const DAEMON_VERSION = '" + re.escape(build_version) + r"';", s):
    raise SystemExit('staged daemon.js DAEMON_VERSION 与包版本不一致')
if not re.search(r"const DAEMON_BUILD_ID = 'release-" + re.escape(build_version) + r"(?:-[^']*)?';", s):
    raise SystemExit('staged daemon.js DAEMON_BUILD_ID 与包版本不一致')

# 同步可选 package.json 的版本元数据，避免旧壳版本覆盖关于页展示。
package_json = os.path.join(scripts, 'package.json')
if build_version and os.path.exists(package_json):
    with open(package_json, encoding='utf-8') as f:
        s = f.read()
    s = re.sub(r'("version"\s*:\s*")[^"]+(")', r'\g<1>' + build_version + r'\g<2>', s, count=1)
    with open(package_json, 'w', encoding='utf-8', newline='') as f:
        f.write(s)

# 三个 ps1：只替换 param 默认值（[string]$Profile = '__WBS_DEFAULT_PROFILE__'）。
# 写回必须用 utf-8-sig（保留 UTF-8 BOM）：源 ps1 带 BOM，Windows PowerShell/ISE 依赖
# BOM 识别 UTF-8；一旦写成无 BOM 的 UTF-8，会被按 ANSI 代码页解析中文 → 乱码语法报错。
# 任一文件缺少占位符都硬失败，禁止静默生成带 CN 默认值的 AI/CodeDaddy 产物。
for name in ('install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1'):
    p = os.path.join(scripts, name)
    with open(p, encoding='utf-8-sig') as f:
        s = f.read()
    pat = "[string]$Profile = '__WBS_DEFAULT_PROFILE__'"
    if s.count(pat) != 1:
        raise SystemExit('%s 必须且只能包含一个 %s' % (name, pat))
    s = s.replace(pat, "[string]$Profile = '%s'" % profile, 1)
    if "__WBS_DEFAULT_PROFILE__'" not in s or s.count("[string]$Profile = '%s'" % profile) != 1:
        raise SystemExit('%s profile 默认值替换校验失败' % name)
    with open(p, 'w', encoding='utf-8-sig', newline='') as f:
        f.write(s)
PY
# 3.2a) Logo 图标：放入 scripts\（install-win.ps1 从 SrcDir 同名找并复制到安装目录根）
#      优先使用生成好的 release/WorkDaddy.ico；干净 clone / CI 没有生成步骤时
#      回退到仓库内置的通用 WorkDaddy.ico，否则 Setup 编译会因缺少 Source 文件而失败。
ICON_SRC="$DIR/release/WorkDaddy.ico"
if [ ! -f "$ICON_SRC" ]; then
  ICON_SRC="$DIR/scripts/WorkDaddy.ico"
fi
if [ -f "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$STAGE/scripts/WorkDaddy.ico"
  echo "==> 内置 logo 图标: ${ICON_SRC#"$DIR"/} -> scripts/WorkDaddy.ico"
else
  echo "==> 警告: 未找到 WorkDaddy.ico，桌面图标将回退为 cmd 默认"
fi
# 3.3) 排除开发/临时文件 + scripts\ 内旧版安装/卸载入口副本。
rm -rf "$STAGE/scripts/win/probe" "$STAGE/scripts/win/probe/"* 2>/dev/null || true
rm -f "$STAGE/scripts/Install-WorkDaddy.cmd" "$STAGE/scripts/Start-WorkDaddy.cmd" "$STAGE/scripts/Stop-WorkDaddy.cmd" "$STAGE/scripts/Uninstall-WorkDaddy.cmd" 2>/dev/null || true
find "$STAGE" -name '*.log' -delete 2>/dev/null || true
find "$STAGE" -name '*.DS_Store' -delete 2>/dev/null || true
# 3.3a) AI 包品牌化：cmd 描述/桌面图标/安装目录名跟随工包显示为 WorkDaddy AI。
if [ "$PROFILE" = "workbuddy-ai" ]; then
  echo "==> AI 包品牌化：cmd 描述 / 桌面图标 / 安装目录名 → WorkDaddy AI"
"$PYTHON_BIN" - "$(winpath "$STAGE")" <<'PY'
import os
import sys

stage = sys.argv[1]

def patch(path, pairs):
    p = os.path.join(stage, path)
    if not os.path.exists(p):
        return
    with open(p, 'rb') as f:
        raw = f.read()
    has_bom = raw.startswith(b'\xef\xbb\xbf')
    s = raw.decode('utf-8-sig')
    for old, new in pairs:
        if old in s:
            s = s.replace(old, new)
    encoded = s.encode('utf-8')
    with open(p, 'wb') as f:
        f.write((b'\xef\xbb\xbf' if has_bom else b'') + encoded)

# zip 根启动入口
patch('Start-WorkDaddy.cmd', [
    ('WorkDaddy 一键启动', 'WorkDaddy AI 一键启动'),
    ('「WorkDaddy」图标', '「WorkDaddy AI」图标'),
    ('WorkDaddy launcher starting', 'WorkDaddy AI launcher starting'),
])
patch('Stop-WorkDaddy.cmd', [
    ('WorkDaddy stopped.', 'WorkDaddy AI stopped.'),
])
patch('scripts/uninstall-win.cmd', [
    ('WorkDaddy Windows 卸载核心', 'WorkDaddy AI Windows 卸载核心'),
    (r'%LOCALAPPDATA%\Programs\WorkDaddy', r'%LOCALAPPDATA%\Programs\WorkDaddy AI'),
])
# scripts\ 内安装/启动/自检脚本（%LOCALAPPDATA%\Programs\WorkDaddy → WorkDaddy AI；数据目录不替换）
patch('scripts/install-win.cmd', [
    ('WorkDaddy Windows 安装核心', 'WorkDaddy AI Windows 安装核心'),
    # 成功提示 base64（WorkDaddy → WorkDaddy AI、WorkBuddy → WorkBuddy AI）
    ('5a6J6KOF5a6M5oiQ44CCV29ya0J1ZGR5IOWNs+WwhuS7peiwg+ivleaooeW8j+mHjeWQr++8jOivt+eojeetieeJh+WIu+OAgg==',
     '5a6J6KOF5a6M5oiQ44CCV29ya0J1ZGR5IEFJIOWNs+WwhuS7peiwg+ivleaooeW8j+mHjeWQr++8jOivt+eojeetieeJh+WIu+OAgg=='),
    ('6K+35omL5Yqo5YWz6Zet5b2T5YmN56qX5Y+j77yM5bm25YmN5b6A5qGM6Z2i5Y+z6ZSuIFdvcmtEYWRkeSDlv6vmjbfmlrnlvI/vvIzngrnlh7vku6XnrqHnkIblkZjouqvku73ov5DooYzvvIzmhJ/osKLkvb/nlKjvvZ4=',
     '6K+35omL5Yqo5YWz6Zet5b2T5YmN56qX5Y+j77yM5bm25YmN5b6A5qGM6Z2i5Y+z6ZSuIFdvcmtEYWRkeSBBSSDlv6vmjbfmlrnlvI/vvIzngrnlh7vku6XnrqHnkIblkZjouqvku73ov5DooYzvvIzmhJ/osKLkvb/nlKjvvZ4='),
])
patch('scripts/launcher.cmd', [
    ('WorkDaddy Windows 启动器', 'WorkDaddy AI Windows 启动器'),
    ('WorkDaddy launcher starting', 'WorkDaddy AI launcher starting'),
    ('Done: WorkDaddy is ready', 'Done: WorkDaddy AI is ready'),
])
print('==> branding patches applied (Start/Stop/install-win/launcher + base64 hints)')
PY
fi
# CodeDaddy keeps stable internal launcher filenames; visible labels follow the package.
if [[ "$PROFILE" == codebuddy-* ]]; then
  "$PYTHON_BIN" - "$(winpath "$STAGE")" "$PACKAGE_NAME" <<'PYCODE'
from pathlib import Path
import sys
stage, brand = Path(sys.argv[1]), sys.argv[2]
client = 'WorkBuddy Code CN' if brand == 'CodeDaddy CN' else 'WorkBuddy Code'
for name in ['Start-WorkDaddy.cmd', 'Stop-WorkDaddy.cmd', 'scripts/launcher.cmd']:
    file = stage / name
    if not file.exists(): continue
    raw = file.read_bytes()
    text = raw.decode('utf-8-sig')
    for old, new in [('WorkDaddy launcher', brand + ' launcher'), ('WorkDaddy stopped.', brand + ' stopped.'),
                     ('WorkDaddy lifecycle', brand + ' lifecycle'), ('WorkDaddy Windows', brand + ' Windows'),
                     ('WorkDaddy 安装包', brand + ' 安装包'), ('WorkDaddy is ready', brand + ' is ready'),
                     ('WorkDaddy Node runtime', brand + ' Node runtime'), ('Close WorkBuddy', 'Close ' + client),
                     ('%LOCALAPPDATA%\\Programs\\WorkDaddy', '%LOCALAPPDATA%\\Programs\\' + brand),
                     ('Desktop\\WorkDaddy.lnk', 'Desktop\\' + brand + '.lnk')]:
        text = text.replace(old, new)
    file.write_bytes((b'\xef\xbb\xbf' if raw.startswith(b'\xef\xbb\xbf') else b'') + text.encode('utf-8'))
PYCODE
fi
# 3.3.3) 包内文件名产品化：四个产品不能都叫 WorkDaddy*，否则用户解压 CodeDaddy 包
#        看到 WorkDaddyLauncher.exe / Start-WorkDaddy.cmd 根本分不清是哪个产品。
#        源文件仍统一用 WorkDaddy 命名（开发/测试只有一套），只在打包时按 fileBase
#        重命名根入口并替换安装/更新脚本里的引用；JS 侧（daemon/win-launcher）已经
#        按 PROFILE.fileBase 动态计算，不需要替换。
if [ "${FILE_BASE}" != "WorkDaddy" ]; then
  echo "==> 包内文件名产品化: *WorkDaddy* -> *${FILE_BASE}*"
  FILE_BASE="$FILE_BASE" PACKAGE_APP_NAME="$PACKAGE_APP_NAME" "$PYTHON_BIN" - "$(winpath "$STAGE")" <<'PY'
import os
import re
import sys

stage = sys.argv[1]
base = os.environ['FILE_BASE']
brand = os.environ.get('PACKAGE_APP_NAME') or base
renames = {
    'Start-WorkDaddy.cmd': 'Start-%s.cmd' % base,
    'Stop-WorkDaddy.cmd': 'Stop-%s.cmd' % base,
    'WorkDaddy.portable': '%s.portable' % base,
    'WorkDaddyLauncher.exe': '%sLauncher.exe' % base,
}
for old, new in renames.items():
    src = os.path.join(stage, old)
    if os.path.exists(src):
        os.replace(src, os.path.join(stage, new))

ico_old = os.path.join(stage, 'scripts', 'WorkDaddy.ico')
if os.path.exists(ico_old):
    os.replace(ico_old, os.path.join(stage, 'scripts', base + '.ico'))

pairs = [
    ('WorkDaddyLauncher.exe', base + 'Launcher.exe'),
    ('Start-WorkDaddy.cmd', 'Start-%s.cmd' % base),
    ('Stop-WorkDaddy.cmd', 'Stop-%s.cmd' % base),
    ('WorkDaddy.portable', '%s.portable' % base),
    ('WorkDaddy.ico', base + '.ico'),
]
touched = 0
for root, _dirs, files in os.walk(stage):
    for name in files:
        if not name.lower().endswith(('.cmd', '.ps1', '.iss', '.vbs')):
            continue
        path = os.path.join(root, name)
        try:
            raw = open(path, 'rb').read()
        except OSError:
            continue
        try:
            text = raw.decode('utf-8-sig')
        except UnicodeDecodeError:
            continue
        updated = text
        for old, new in pairs:
            updated = updated.replace(old, new)
        if updated != text:
            prefix = b'\xef\xbb\xbf' if raw.startswith(b'\xef\xbb\xbf') else b''
            open(path, 'wb').write(prefix + updated.encode('utf-8'))
            touched += 1
print('==> renamed entries + patched %d script files' % touched)
PY
fi
# 3.3.3b) 面板文案品牌化：只替换展示文案，协议标识（请求头名 / 仓库关键词）必须原样。
#         早先这里是整体 re.sub(r'WorkDaddy', brand)，结果 WorkDaddy AI 包里
#         'X-WorkDaddy-Token' 被换成 'X-WorkDaddy AI-Token'——HTTP 头名不允许空格，
#         浏览器直接抛 "TypeError: Failed to execute 'fetch' on 'Window': Invalid name"，
#         面板所有接口全挂（初始化设置点确定就报这个错）；CodeDaddy 包则是头名漂移成
#         'X-CodeDaddy-Token'，daemon 仍只认原头名，全部 401。改由 brand-panel.js
#         做「保护协议标识 + 校验头名」，失败即终止打包，不产出残包。
if [ "${FILE_BASE}" != "WorkDaddy" ]; then
  if ! node tools/build/brand-panel.js "$(winpath "$STAGE/scripts/inject.js")" "${FILE_BASE}" "${PACKAGE_APP_NAME:-$FILE_BASE}"; then
    echo "==> ERROR: 面板品牌化失败，已终止打包！" >&2
    find "$STAGE" -depth -delete 2>/dev/null || rm -rf "$STAGE" || true
    exit 4
  fi
fi
# 3.3.4) 安装器与便携版共用此暂存树；打包前强制执行同一份资源/版本/更新脚本契约。
STAGE_ROOT="$STAGE" BUILD_PROFILE="$PROFILE" BUILD_VERSION="$VERSION" node - <<'NODE'
const { validateStagedBuild } = require('./scripts/profiles.js');
validateStagedBuild(process.env.STAGE_ROOT, {
  platform: 'windows',
  profile: process.env.BUILD_PROFILE,
  version: process.env.BUILD_VERSION,
});
NODE
# 3.3.5) 非 ASCII 文件名守护：Windows 安装包路径必须保持 ASCII。
#        macOS 自带 Info-ZIP 会使用 UTF-8 条目写入；安装/更新脚本本身仍全部使用 ASCII 路径。
NON_ASCII_PATHS="$(find "$STAGE" -not -path '*/node_modules/*' 2>/dev/null | LC_ALL=C grep '[^ -~]' || true)"
if [ -n "$NON_ASCII_PATHS" ]; then
  echo "==> ERROR: 发布包包含非 ASCII 文件路径，已终止打包！"
  printf '%s\n' "$NON_ASCII_PATHS" | head -20
  rm -rf "$STAGE" 2>/dev/null || true
  exit 3
fi
echo "==> 非 ASCII 文件名守护通过"
# 3.3.6) 生成 scripts/package-manifest.json：记录本版完整包 scripts/ 下所有包管理文件（POSIX 相对路径）。
#        升级清理（apply-update.ps1 / 启动后兜底）据此计算「旧清单有、新清单没有」的差集，只清理包管理文件，
#        不碰用户自行放置的文件；runtime zip 也会带上它（内容基于完整包清单，保留文件同样受保护）。
#        同时写入 protected（Runtime 包不会携带的启动器/Node/更新脚本/图标哈希）：
#        发布清单用它判断轻量更新是否覆盖当前安装环境，保护文件有变化时客户端自动改用完整包。
node - "$(winpath "$STAGE")" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const stage = process.argv[2];
const scriptsDir = path.join(stage, 'scripts');
const manifestName = 'package-manifest.json';
const files = [];
function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, read));
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
  return hash.digest('hex');
}
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.isFile()) {
      const rel = path.relative(scriptsDir, full).replace(/\\/g, '/');
      if (rel !== manifestName) files.push(rel);
    }
  }
})(scriptsDir);
files.sort();
// protected 路径按安装后的目录布局记录（根目录启动器/许可证 + scripts 根保留文件 + Node 运行时）。
const protectedFiles = {};
const addProtected = (rel, full) => {
  if (fs.existsSync(full) && fs.statSync(full).isFile()) protectedFiles[rel] = sha256(full);
};
for (const name of fs.readdirSync(stage)) {
  const full = path.join(stage, name);
  if (!fs.statSync(full).isFile()) continue;
  if (/Launcher\.exe$/i.test(name) || /^(?:NOTICE|LICENSE|LICENSE\.AGPL-3\.0\.txt)$/i.test(name)) {
    addProtected(name, full);
  }
}
for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  // Windows 保留脚本位于 scripts/ 根；.ico 单独按内容比对（安装后文件名带版本号）。
  if (/\.(?:exe|ps1|cmd|vbs)$/i.test(entry.name)) addProtected('scripts/' + entry.name, path.join(scriptsDir, entry.name));
}
const nodeRuntimeDir = path.join(scriptsDir, 'runtime', 'node');
if (fs.existsSync(nodeRuntimeDir)) {
  (function walkNode(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkNode(full);
      else if (entry.isFile()) {
        const rel = path.relative(scriptsDir, full).replace(/\\/g, '/');
        addProtected('scripts/' + rel, full);
      }
    }
  })(nodeRuntimeDir);
}
let iconSha256 = null;
for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
  if (entry.isFile() && /\.ico$/i.test(entry.name)) { iconSha256 = sha256(path.join(scriptsDir, entry.name)); break; }
}
const protectedManifest = { schema: 1, files: protectedFiles, iconSha256 };
const out = path.join(scriptsDir, manifestName);
fs.writeFileSync(out, JSON.stringify({ schema: 1, files, protected: protectedManifest }, null, 2) + '\n', 'utf8');
if (!fs.statSync(out).size) throw new Error('package-manifest.json 写入为空');
if (!Object.keys(protectedFiles).length || !iconSha256) throw new Error('package-manifest.json 缺少 Runtime 保护文件哈希');
console.log('==> 包文件清单已生成: scripts/package-manifest.json (' + files.length + ' files, ' + Object.keys(protectedFiles).length + ' protected)');
NODE
# 3.4) 打包：优先使用 Python zipfile，确保 Windows 条目编码稳定。
#      macOS 自带 zip 会把非 ASCII 文件名按本地代码页写入，Windows/Python 解压后会出现乱码。
if [ -n "$PYTHON_BIN" ]; then
  "$PYTHON_BIN" - "$(winpath "$STAGE")" "$(winpath "$DIR/$OUT")" <<'PY'
import os
import sys
import zipfile

stage, output = sys.argv[1:]
with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        files.sort()
        for name in dirs:
            source = os.path.join(root, name)
            arcname = os.path.relpath(source, stage).replace(os.sep, '/') + '/'
            archive.write(source, arcname)
        for name in files:
            source = os.path.join(root, name)
            arcname = os.path.relpath(source, stage).replace(os.sep, '/')
            archive.write(source, arcname)
PY
    elif command -v zip >/dev/null 2>&1; then
  (cd "$STAGE" && zip -r -q "$DIR/$OUT" .)
else
  tar -a -cf "$DIR/$OUT" -C "$STAGE" .
fi
# 3.5) 清理 staging（Windows Git Bash 下 rm 可能触发安全删除钩子导致非零退出；改用 find -delete 兜底）
if [ -d "$STAGE" ]; then
  find "$STAGE" -depth -delete 2>/dev/null || rm -rf "$STAGE" || true
fi

echo "==> 便携包暂存完成: $(ls -lh "$OUT" | awk '{print $5}')"
echo "==> 下一步由 build-win-installer.ps1 生成 Setup.exe 并发布该 ZIP。"
