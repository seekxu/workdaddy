#!/usr/bin/env bash
# 一键启动独立应用（仅手动启动 daemon，不注册登录自启）：
#   1) 清理旧的 launchd 注册并手动启动守护进程
#   2) WorkBuddy 未运行时后台拉起（不再传调试端口，也不重启已有窗口）
#   3) 打开独立应用窗口（Chromium 应用窗口，缺失时退回默认浏览器）
#
# 交互式菜单：
#   1) 启动守护进程并打开独立应用（默认）
#   2) 恢复登录：从本地备份选择一个账号写入登录文件，再启动 WorkBuddy
#   3) 退出
#
# 用法: bash scripts/relaunch.sh
set -uo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${WBSWITCH_PROFILE:-workbuddy-cn}"
NATIVE_ARGS=()
case "$PROFILE" in
  codebuddy-cn) NATIVE_ARGS=(--inspect=127.0.0.1:9244) ;;
  codebuddy-intl) NATIVE_ARGS=(--inspect=127.0.0.1:9245) ;;
esac
# WorkBuddy 5.13 起凭据迁到数据根 auth/（迁移时留 .migrated 标记）。存在新位置时
# 恢复账号必须写新文件，否则面板显示切换成功但客户端账号不变。
workbuddy_default_auth() {
  local data_root="$1" name="$2" legacy="$3" candidate="$1/auth/$2"
  if [ -e "$candidate" ] || [ -e "$candidate.migrated" ]; then printf '%s' "$candidate"; else printf '%s' "$legacy"; fi
}
case "$PROFILE" in
  workbuddy-ai) APP_NAME="WorkBuddy AI"; APP_BIN="/Applications/WorkBuddy AI.app/Contents/MacOS/Electron"; DEFAULT_DATA_DIR="$HOME/Library/Application Support/WorkDaddy/profiles/workbuddy-ai"; DEFAULT_UI_PORT=47833; AUTH_DEFAULT="$(workbuddy_default_auth "$HOME/.workbuddy-ai" workbuddy-desktop-ai.info "$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop-ai.info")" ;;
  codebuddy-cn)
    APP_NAME="WorkBuddy Code CN"
    APP_BIN="/Applications/WorkBuddy Code CN.app/Contents/MacOS/Electron"
    if [ ! -x "$APP_BIN" ] && [ -x "/Applications/CodeBuddy CN.app/Contents/MacOS/Electron" ]; then
      APP_NAME="CodeBuddy CN"
      APP_BIN="/Applications/CodeBuddy CN.app/Contents/MacOS/Electron"
    fi
    DEFAULT_DATA_DIR="$HOME/Library/Application Support/WorkDaddy/profiles/codebuddy-cn"; DEFAULT_UI_PORT=47834; AUTH_DEFAULT="" ;;
  codebuddy-intl)
    APP_NAME="WorkBuddy Code"
    APP_BIN="/Applications/WorkBuddy Code.app/Contents/MacOS/Electron"
    if [ ! -x "$APP_BIN" ] && [ -x "/Applications/CodeBuddy.app/Contents/MacOS/Electron" ]; then
      APP_NAME="CodeBuddy"
      APP_BIN="/Applications/CodeBuddy.app/Contents/MacOS/Electron"
    fi
    DEFAULT_DATA_DIR="$HOME/Library/Application Support/WorkDaddy/profiles/codebuddy-intl"; DEFAULT_UI_PORT=47835; AUTH_DEFAULT="" ;;
  *) PROFILE="workbuddy-cn"; APP_NAME="WorkBuddy"; APP_BIN="/Applications/WorkBuddy.app/Contents/MacOS/Electron"; DEFAULT_DATA_DIR="$HOME/Library/Application Support/WorkDaddy"; DEFAULT_UI_PORT=47832; AUTH_DEFAULT="$(workbuddy_default_auth "$HOME/.workbuddy" workbuddy-desktop.info "$HOME/Library/Application Support/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info")" ;;
esac

# 企业版可能在 /Applications 下使用不同的 .app 名称。官方路径优先，
# 其次按 profile 过滤候选，避免 CN 误选 WorkBuddy AI 的单实例。
discover_workbuddy_app() {
  local preferred="" candidate name
  local -a matches=()
  case "$PROFILE" in
    workbuddy-ai)
      preferred="/Applications/WorkBuddy AI.app"
      ;;
    workbuddy-cn)
      preferred="/Applications/WorkBuddy.app"
      ;;
    *)
      return 0
      ;;
  esac
  if [ -x "$preferred/Contents/MacOS/Electron" ]; then matches+=("$preferred"); fi
  for candidate in /Applications/WorkBuddy*.app; do
    [ -x "$candidate/Contents/MacOS/Electron" ] || continue
    [ "$candidate" = "$preferred" ] && continue
    name="$(basename "$candidate" .app)"
    case "$PROFILE:$name" in
      workbuddy-ai:WorkBuddy|workbuddy-ai:WorkBuddy\ CN|workbuddy-ai:CodeBuddy*) continue ;;
      workbuddy-ai:*) printf '%s' "$name" | grep -qi 'ai' || continue ;;
      workbuddy-cn:WorkBuddy\ AI*|workbuddy-cn:WorkBuddyAI*|workbuddy-cn:CodeBuddy*) continue ;;
    esac
    matches+=("$candidate")
  done
  if [ "${#matches[@]}" -eq 1 ]; then
    APP_BIN="${matches[0]}/Contents/MacOS/Electron"
    APP_NAME="$(basename "${matches[0]}" .app)"
    return 0
  fi
  APP_BIN=""
  APP_NAME=""
  if [ "${#matches[@]}" -gt 1 ]; then
    APP_DISCOVERY_MULTIPLE=1
    APP_DISCOVERY_ERROR="检测到多个 ${PROFILE} 客户端，将通过系统选择窗口确认：$(printf '%s, ' "${matches[@]}" | sed 's/, $//')"
  else
    APP_DISCOVERY_MULTIPLE=0
    APP_DISCOVERY_ERROR="未找到 ${PROFILE} 客户端（搜索 /Applications/WorkBuddy*.app）"
  fi
  return 1
}
APP_DISCOVERY_ERROR=""
APP_DISCOVERY_MULTIPLE=0
discover_workbuddy_app || true
export WBSWITCH_PROFILE="$PROFILE"
LABEL="com.workbuddy.workdaddy.${PROFILE}"
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
LEGACY_LABEL="com.workbuddy.hellobuddy"
LEGACY_PLIST="$HOME/Library/LaunchAgents/${LEGACY_LABEL}.plist"
LEGACY_DATA_DIR="$HOME/Library/Application Support/HelloBuddy"
if [ "${WBSWITCH_DATA_DIR:-}" = "$LEGACY_DATA_DIR" ]; then
  DATA_DIR="$DEFAULT_DATA_DIR"
else
  DATA_DIR="${WBSWITCH_DATA_DIR:-$DEFAULT_DATA_DIR}"
fi
UI_PORT="${WBSWITCH_PORT:-$DEFAULT_UI_PORT}"
AUTH_FILE="${WBSWITCH_AUTH_FILE:-$AUTH_DEFAULT}"

# 统一使用的 node 路径（优先系统 PATH，兜底用 managed runtime）
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  for c in "$HOME/.workbuddy/binaries/node/current/bin/node" "$HOME"/.workbuddy/binaries/node/versions/*/bin/node; do
    [ -x "$c" ] && { NODE_BIN="$c"; break; }
  done
fi
if [ -z "$NODE_BIN" ]; then
  echo "错误: 未找到 node，请先安装 Node.js" >&2
  exit 1
fi
REPORTER="$DIR/scripts/sentry-report.js"
report_relaunch_failure() {
  local code="$1"
  if [ -f "$REPORTER" ] && [ -x "$NODE_BIN" ]; then
    "$NODE_BIN" "$REPORTER" --stage macos-relaunch --message "relaunch.sh 失败 (exit=${code})" --extra-json "{\"exitCode\":${code}}" >/dev/null 2>&1 || true
  fi
}
on_relaunch_exit() {
  local code="$?"
  if [ "$code" -ne 0 ]; then report_relaunch_failure "$code"; fi
  return "$code"
}
trap on_relaunch_exit EXIT

# 若用户通过 workbuddy-target.json 指定了企业客户端，配置优先于自动发现。
if [ -f "$DIR/scripts/workbuddy-target.js" ]; then
  TARGET_ERR="/tmp/workdaddy-target-$$.err"
  TARGET_BIN="$("$NODE_BIN" "$DIR/scripts/workbuddy-target.js" --resolve --profile="$PROFILE" --data-dir="$DATA_DIR" 2>"$TARGET_ERR")" || {
    echo "错误：WorkBuddy 目标配置无效: $(tr '\n' ' ' <"$TARGET_ERR")"
    rm -f "$TARGET_ERR"
    exit 1
  }
  rm -f "$TARGET_ERR"
  if [ -n "$TARGET_BIN" ]; then
    APP_BIN="$TARGET_BIN"
    APP_NAME="$(basename "$(dirname "$(dirname "$(dirname "$APP_BIN")")")" .app)"
  fi
fi

# 单个企业客户端自动发现时也要持久化目标；否则启动路径虽然指向企业
# .app，daemon 仍会按官方 profile 读取 workbuddy-desktop.info。
if [ -z "${TARGET_BIN:-}" ] && [ -n "$APP_BIN" ]; then
  official_name="WorkBuddy"
  [ "$PROFILE" = workbuddy-ai ] && official_name="WorkBuddy AI"
  if [ "$APP_NAME" != "$official_name" ]; then
    if ! "$NODE_BIN" "$DIR/scripts/workbuddy-target.js" --configure --platform darwin \
        --profile="$PROFILE" --binary="$APP_BIN" --data-dir="$DATA_DIR" >/dev/null 2>"$TARGET_ERR"; then
      echo "错误：无法保存自动发现的 WorkBuddy 客户端: $(tr '\n' ' ' <"$TARGET_ERR")"
      rm -f "$TARGET_ERR"
      exit 1
    fi
    rm -f "$TARGET_ERR"
    TARGET_BIN="$APP_BIN"
  fi
fi

# 候选不唯一或自动扫描不到时交给 macOS 原生应用选择器，由用户明确选择并自动记住结果。
if [ -z "${TARGET_BIN:-}" ] && [ -z "$APP_BIN" ]; then
  SELECTED_APP="$(osascript <<'APPLESCRIPT' 2>/dev/null
try
  set chosen to choose application with prompt "请选择要使用的 WorkBuddy 客户端"
  POSIX path of (chosen as alias)
on error number -128
  return ""
on error
  return ""
end try
APPLESCRIPT
)"
  SELECTED_APP="${SELECTED_APP%/}"
  if [ -z "$SELECTED_APP" ]; then
    echo "已取消客户端选择"
    exit 0
  fi
  APP_BIN="$SELECTED_APP/Contents/MacOS/Electron"
  APP_NAME="$(basename "$SELECTED_APP" .app)"
  if [ ! -x "$APP_BIN" ]; then
    echo "错误：所选应用不是可用的 WorkBuddy 客户端: $SELECTED_APP"
    exit 1
  fi
  if ! "$NODE_BIN" "$DIR/scripts/workbuddy-target.js" --configure --platform darwin \
      --profile="$PROFILE" --binary="$APP_BIN" --data-dir="$DATA_DIR" >/dev/null 2>"$TARGET_ERR"; then
    echo "错误：无法保存所选 WorkBuddy 客户端: $(tr '\n' ' ' <"$TARGET_ERR")"
    rm -f "$TARGET_ERR"
    exit 1
  fi
  rm -f "$TARGET_ERR"
fi

# 清理旧版常驻服务和旧 profile 自启项，但保留账号数据；daemon 仅由本次手动执行启动。
for old_profile in "$PROFILE"; do
  old_label="com.workbuddy.workdaddy.${old_profile}"
  old_plist="$HOME/Library/LaunchAgents/${old_label}.plist"
  launchctl bootout "gui/$(id -u)" "$old_plist" 2>/dev/null || true
  launchctl remove "$old_label" 2>/dev/null || true
  rm -f "$old_plist"
done
if [ "$PROFILE" = workbuddy-cn ]; then
launchctl bootout "gui/$(id -u)" "$LEGACY_PLIST" 2>/dev/null || true
launchctl remove "$LEGACY_LABEL" 2>/dev/null || true
rm -f "$LEGACY_PLIST"
fi
"$NODE_BIN" -e "const lib = require(process.argv[1]); const r = lib.migrateLegacyDataDir(process.argv[2]); if (r.migrated) console.log('已迁移 ' + r.migrated + ' 个旧版账号备份');" "$DIR/scripts/lib.js" "$DATA_DIR" 2>/dev/null || true

# ---------- 功能函数（必须先于调用定义） ----------

restore_login() {
  local accounts_dir="$DATA_DIR/accounts"
  echo ""
  echo "==> 扫描本地账号备份 ..."
  if [ ! -d "$accounts_dir" ]; then
    echo "   未找到备份目录: $accounts_dir"
    exit 1
  fi

  local map
  map=$("$NODE_BIN" -e "
    const fs = require('fs'), path = require('path');
    const dir = process.argv[1];
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.info') && !f.endsWith('.tmp'));
    if (!files.length) { console.error('NO_ACCOUNTS'); process.exit(1); }
    files.forEach((f, i) => {
      const uid = f.replace(/\\.info$/, '');
      let nickname = '', phone = '';
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const acct = j.account || (Array.isArray(j.accounts) && j.accounts[0]);
        if (acct) { nickname = acct.nickname || ''; phone = acct.phoneNumber || ''; }
      } catch (_) {}
      console.log(\`\${i + 1}|\${uid}|\${nickname}|\${phone}\`);
    });
  " "$accounts_dir")

  if [ -z "$map" ]; then
    echo "   没有可用的账号备份"
    exit 1
  fi

  echo ""
  echo "可选账号："
  echo "$map" | while IFS='|' read -r idx uid nickname phone; do
    printf '  %s) %-12s  %-13s  UID:%s\n' "$idx" "${nickname:-(未命名)}" "${phone:-(-)}" "$uid"
  done
  echo ""

  read -r -p "选择要恢复的账号编号: " n
  local line
  line=$(echo "$map" | grep "^${n}|" || true)
  if [ -z "$line" ]; then
    echo "   无效编号"
    exit 1
  fi

  local uid
  uid=$(echo "$line" | cut -d'|' -f2)
  local src="$accounts_dir/${uid}.info"
  if [ ! -f "$src" ]; then
    echo "   备份文件不存在: $src"
    exit 1
  fi

  mkdir -p "$(dirname "$AUTH_FILE")"
  cp "$src" "$AUTH_FILE"
  chmod 600 "$AUTH_FILE"
  echo "   已恢复账号 $uid 到登录文件"

  launch_plugin
}

launch_plugin() {
  # ---------- 1. 手动启动 daemon（不注册 launchd，避免多个 profile 登录自启） ----------
  if ! curl -s -m 1 "http://127.0.0.1:${UI_PORT}/api/status" >/dev/null 2>&1; then
    echo "==> 手动启动 WorkDaddy 守护进程"
    mkdir -p "$DATA_DIR/accounts"
    WBSWITCH_PROFILE="$PROFILE" WBSWITCH_DATA_DIR="$DATA_DIR" WBSWITCH_PORT="$UI_PORT" nohup "$NODE_BIN" "$DIR/scripts/daemon.js" >> "$DATA_DIR/daemon.log" 2>&1 &
    disown 2>/dev/null || true
  else
    echo "==> WorkDaddy 守护进程已运行，跳过启动"
  fi

  for i in $(seq 1 30); do
    curl -s -m 1 "http://127.0.0.1:${UI_PORT}/api/status" >/dev/null 2>&1 && { echo "==> 守护进程运行中"; break; }
    sleep 1
  done

  # ---------- 2. 宿主客户端未运行时后台拉起（不传调试端口 也不重启已有窗口） ----------
  if [ -z "$APP_BIN" ] || [ ! -x "$APP_BIN" ]; then
    echo "错误：${APP_DISCOVERY_ERROR:-未找到 WorkBuddy 应用}: APP_NAME=${APP_NAME:-} APP_BIN=${APP_BIN:-}"
    exit 1
  fi
  if ! pgrep -f "$APP_BIN" >/dev/null 2>&1; then
    echo "==> 启动 WorkBuddy"
    LAUNCH_ARGS=()
    if [ "${#NATIVE_ARGS[@]}" -gt 0 ]; then LAUNCH_ARGS+=("${NATIVE_ARGS[@]}"); fi
    if [ -f "$DIR/scripts/codebuddy-launch-workspace.js" ]; then
      USER_DATA_NAME=""
      case "$PROFILE" in
        codebuddy-cn) USER_DATA_NAME="CodeBuddy CN" ;;
        codebuddy-intl) USER_DATA_NAME="CodeBuddy" ;;
      esac
      if [ -n "$USER_DATA_NAME" ]; then
        LAUNCH_WORKSPACE="$("$NODE_BIN" "$DIR/scripts/codebuddy-launch-workspace.js" \
          --resolve --platform=darwin --user-data-root="$HOME/Library/Application Support/$USER_DATA_NAME" 2>/dev/null || true)"
        [ -n "$LAUNCH_WORKSPACE" ] && LAUNCH_ARGS+=("$LAUNCH_WORKSPACE")
      fi
    fi
    if [ "${#LAUNCH_ARGS[@]}" -gt 0 ]; then
      nohup "$APP_BIN" "${LAUNCH_ARGS[@]}" >/dev/null 2>&1 &
    else
      nohup "$APP_BIN" >/dev/null 2>&1 &
    fi
    disown 2>/dev/null || true
  else
    echo "==> WorkBuddy 已在运行"
  fi

  # ---------- 3. 打开独立应用窗口 ----------
  if ! "$NODE_BIN" "$DIR/scripts/standalone-window.js" --port "$UI_PORT" --data-dir "$DATA_DIR" --profile "$PROFILE"; then
    PANEL_TICKET="$(cat "${DATA_DIR}/.panel-ticket" 2>/dev/null | tr -d '\r\n')"
    open "http://127.0.0.1:${UI_PORT}/panel?window=1${PANEL_TICKET:+&ticket=$PANEL_TICKET}" 2>/dev/null || true
  fi
  echo ""
  echo "✅ 已就绪: http://127.0.0.1:${UI_PORT}"
  echo "   面板已在独立应用窗口打开"
}

# ---------- 交互式菜单（函数已定义，可安全调用） ----------

echo ""
echo "WorkBuddy 多账号切换器"
echo "  1) 启动守护进程并打开独立应用（默认）"
echo "  2) 恢复登录：从本地备份选择一个账号写入登录文件，再启动 WorkBuddy"
echo "  3) 退出"
read -r -p "请输入选项 [1]: " CHOICE
CHOICE="${CHOICE:-1}"

case "$CHOICE" in
  2)
    restore_login
    ;;
  3)
    echo "已取消"
    exit 0
    ;;
  *)
    launch_plugin
    ;;
esac
