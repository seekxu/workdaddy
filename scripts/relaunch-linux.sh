#!/usr/bin/env bash
# WorkDaddy Linux 一键启动独立应用（不再向宿主注入面板）
#
# 流程：
#   1) 确保守护进程在运行（脱离会话后台启动）
#   2) WorkBuddy 未运行时后台拉起（不再传调试端口，也不重启已有窗口）
#   3) 打开独立应用窗口（Chromium 应用窗口，缺失时退回默认浏览器）
#
# 用法:
#   bash scripts/relaunch-linux.sh            # 交互式菜单
#   bash scripts/relaunch-linux.sh --yes      # 非交互，直接启动
#   bash scripts/relaunch-linux.sh --restore  # 从备份恢复某账号后启动
#
# 环境变量：
#   WBSWITCH_PROFILE            profile（默认 workbuddy-cn）
#   WBSWITCH_DATA_DIR           备份目录
#   WBSWITCH_WORKBUDDY_BIN      指定可执行文件（覆盖 workbuddy-target.json）
#   WBSWITCH_WORKBUDDY_LAUNCHER 指定启动器（如 ~/.local/bin/workbuddy-noproxy）
set -uo pipefail

# HOME 兜底：部分沙箱/服务化环境不导出 HOME，配合 set -u 会直接报 unbound variable
if [ -z "${HOME:-}" ]; then
  HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)"
  [ -n "$HOME" ] || HOME="$PWD"
  export HOME
fi

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${WBSWITCH_PROFILE:-workbuddy-cn}"
NATIVE_ARGS=()
case "$PROFILE" in
  codebuddy-cn) NATIVE_ARGS=(--inspect=127.0.0.1:9244) ;;
  codebuddy-intl) NATIVE_ARGS=(--inspect=127.0.0.1:9245) ;;
esac
XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"

case "$PROFILE" in
  workbuddy-ai)   DEFAULT_DATA_DIR="$XDG_CONFIG_HOME/WorkDaddy/profiles/workbuddy-ai"; DEFAULT_UI_PORT=47833 ;;
  codebuddy-cn)   DEFAULT_DATA_DIR="$XDG_CONFIG_HOME/WorkDaddy/profiles/codebuddy-cn"; DEFAULT_UI_PORT=47834 ;;
  codebuddy-intl) DEFAULT_DATA_DIR="$XDG_CONFIG_HOME/WorkDaddy/profiles/codebuddy-intl"; DEFAULT_UI_PORT=47835 ;;
  *)              PROFILE="workbuddy-cn"; DEFAULT_DATA_DIR="$XDG_CONFIG_HOME/WorkDaddy"; DEFAULT_UI_PORT=47832 ;;
esac
export WBSWITCH_PROFILE="$PROFILE"

DATA_DIR="${WBSWITCH_DATA_DIR:-$DEFAULT_DATA_DIR}"
UI_PORT="${WBSWITCH_PORT:-$DEFAULT_UI_PORT}"
TARGET_FILE="$DATA_DIR/workbuddy-target.json"

mkdir -p "$DATA_DIR" 2>/dev/null || true

NODE=""
# 海外版以隔离 HOME 运行，该 HOME 下没有托管 runtime，需回退到登录用户的真实家目录
REAL_HOME="${WBSWITCH_LAUNCH_HOME:-}"
if [ -z "$REAL_HOME" ]; then
  REAL_HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)"
fi
# 容器/沙箱里 uid 可能是 0 而家目录是 /root，真实工作目录在 /home/<user>；
# 以「存在海外版应用副本或 .workbuddy」为准再兜底一次。
if [ -z "$REAL_HOME" ] || { [ ! -d "$REAL_HOME/.local/share/workbuddy-ai" ] && [ ! -d "$REAL_HOME/.workbuddy" ]; }; then
  for c in "$HOME" /home/*; do
    [ -d "$c/.local/share/workbuddy-ai" ] || [ -d "$c/.workbuddy" ] || continue
    REAL_HOME="$c"; break
  done
fi
[ -n "$REAL_HOME" ] || REAL_HOME="$HOME"
export WBSWITCH_LAUNCH_HOME="$REAL_HOME"
for c in \
  "$DIR/scripts/runtime/node/node" \
  "$REAL_HOME/.workbuddy/binaries/node/versions/22.22.2/bin/node" \
  "$HOME/.workbuddy/binaries/node/versions/22.22.2/bin/node" \
  "$REAL_HOME/.workbuddy/binaries/node/current/bin/node" \
  "$HOME/.workbuddy/binaries/node/current/bin/node" \
  "$(command -v node 2>/dev/null || true)"; do
  [ -n "$c" ] && [ -x "$c" ] && { NODE="$c"; break; }
done
if [ -z "$NODE" ]; then
  for c in "$REAL_HOME"/.workbuddy/binaries/node/versions/*/bin/node "$HOME"/.workbuddy/binaries/node/versions/*/bin/node; do
    [ -x "$c" ] && { NODE="$c"; break; }
  done
fi
if [ -z "$NODE" ]; then echo "错误: 未找到 node" >&2; exit 1; fi

# 回环请求绕过代理（系统 http_proxy 会让 127.0.0.1 的健康检查被劫持）
curl_local() { curl -s --noproxy '*' -m 2 "$@"; }
REPORTER="$DIR/scripts/sentry-report.js"

# ---------------- 解析 WorkBuddy 可执行文件 ----------------
resolve_binary() {
  if [ -n "${WBSWITCH_WORKBUDDY_BIN:-}" ]; then printf '%s' "$WBSWITCH_WORKBUDDY_BIN"; return 0; fi
  if [ -f "$TARGET_FILE" ]; then
    local bin
    bin="$("$NODE" -e "
      try { const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); process.stdout.write(String(j.binary||'')); } catch(_){}
    " "$TARGET_FILE")"
    [ -n "$bin" ] && { printf '%s' "$bin"; return 0; }
  fi
  "$NODE" -e "
    const p = require(process.argv[1]);
    process.stdout.write(p.getProfile(process.argv[2], { platform: 'linux' }).appPath || '');
  " "$DIR/scripts/profiles.js" "$PROFILE"
}
APP_BIN="$(resolve_binary)"

# ---------------- 选择启动器 ----------------
# 优先使用用户自己的启动器（例如 workbuddy-noproxy 会 unset 代理并设 NO_PROXY）。
# WorkBuddy 的登录网关 copilot.tencent.com 走代理时会出现 502/certificate expired，
# 直接 exec 真实二进制会丢掉这层配置，所以启动器存在就用它。
resolve_launcher() {
  if [ -n "${WBSWITCH_WORKBUDDY_LAUNCHER:-}" ]; then printf '%s' "$WBSWITCH_WORKBUDDY_LAUNCHER"; return 0; fi
  # 隔离 HOME 下 $HOME/.local/bin 通常没有东西（海外版就是这种情形），
  # 因此同时搜索登录用户的真实家目录。
  local dirs="$HOME/.local/bin $REAL_HOME/.local/bin"
  case "$PROFILE" in
    workbuddy-cn)   _names="workbuddy-noproxy workbuddy" ;;
    workbuddy-ai)   _names="workbuddy-ai workbuddy-ai-noproxy" ;;
    codebuddy-cn)   _names="codebuddy-cn codebuddy" ;;
    codebuddy-intl) _names="codebuddy" ;;
    *)              _names="" ;;
  esac
  local d n
  for d in $dirs; do
    for n in $_names; do
      if [ -x "$d/$n" ]; then printf '%s' "$d/$n"; return 0; fi
    done
  done
}
LAUNCHER="$(resolve_launcher || true)"
LAUNCH_TARGET="${LAUNCHER:-$APP_BIN}"
# 必须导出给守护进程：切换账号时守护进程要自己重启应用，
# 它靠这个变量才能走启动器（保留 --user-data-dir / MIME 关联 / 免代理环境）。
if [ -n "$LAUNCHER" ]; then export WBSWITCH_WORKBUDDY_LAUNCHER="$LAUNCHER"; fi

# ---------------- 进程识别 ----------------
pids_matching() {
  local binary="$1"
  [ -n "$binary" ] || return 0
  "$NODE" -e '
    const fs = require("fs");
    const target = process.argv[1];
    let canonical = target;
    try { canonical = fs.realpathSync(target); } catch (_) {}
    let entries = [];
    try { entries = fs.readdirSync("/proc"); } catch (_) { process.exit(0); }
    const pids = [];
    for (const e of entries) {
      if (!/^\d+$/.test(e)) continue;
      let raw = "";
      try { raw = fs.readFileSync(`/proc/${e}/cmdline`, "utf8"); } catch (_) { continue; }
      const argv0 = raw.split("\0")[0];
      if (!argv0) continue;
      if (argv0 === target) { pids.push(e); continue; }
      try { if (fs.realpathSync(argv0) === canonical) pids.push(e); } catch (_) {}
    }
    if (pids.length) process.stdout.write(pids.join(" "));
  ' "$APP_BIN"
}

stop_daemon() {
  local lock="$DATA_DIR/.daemon.lock" pid
  [ -f "$lock" ] || return 0
  pid="$("$NODE" -e "
    try { const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); process.stdout.write(String(j.pid||'')); } catch(_){}
  " "$lock" 2>/dev/null)"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  echo "==> 停止旧守护进程 pid=$pid"
  "$NODE" "$DIR/scripts/linux-daemon-process.js" --stop "$pid" "$NODE" \
    "$DIR/scripts/daemon.js" "$PROFILE" "$DATA_DIR" || return 1
  rm -f "$lock" 2>/dev/null || true
}

# 独立应用面板由守护进程直接提供 只需保证面板端口一致。
ensure_daemon() {
  if curl_local "http://127.0.0.1:${UI_PORT}/api/status" >/dev/null 2>&1; then
    echo "==> 守护进程已运行"
    return 0
  fi
  stop_daemon || return 1
  echo "==> 启动守护进程（面板端口 ${UI_PORT}）"
  mkdir -p "$DATA_DIR/accounts"
  WBSWITCH_PROFILE="$PROFILE" WBSWITCH_DATA_DIR="$DATA_DIR" WBSWITCH_PORT="$UI_PORT" \
    setsid nohup "$NODE" "$DIR/scripts/daemon.js" >> "$DATA_DIR/daemon.log" 2>&1 < /dev/null &
  for _ in $(seq 1 15); do
    curl_local "http://127.0.0.1:${UI_PORT}/api/status" >/dev/null 2>&1 && { echo "==> 守护进程就绪"; return 0; }
    sleep 1
  done
  echo "   警告: 守护进程未就绪，日志: $DATA_DIR/daemon.log"
  return 1
}

restore_login() {
  local accounts_dir="$DATA_DIR/accounts"
  echo ""
  echo "==> 扫描本地账号备份 ..."
  if [ ! -d "$accounts_dir" ]; then echo "   未找到备份目录: $accounts_dir"; exit 1; fi
  local map
  map="$("$NODE" -e '
    const fs=require("fs"), path=require("path");
    const dir=process.argv[1];
    const files=fs.readdirSync(dir).filter(f=>f.endsWith(".info")&&!f.endsWith(".tmp"));
    if(!files.length){console.error("NO_ACCOUNTS");process.exit(1);}
    files.forEach((f,i)=>{
      const uid=f.replace(/\.info$/,""); let nickname="",phone="";
      try{const j=JSON.parse(fs.readFileSync(path.join(dir,f),"utf8"));
        const a=j.account||(Array.isArray(j.accounts)&&j.accounts[0]);
        if(a){nickname=a.nickname||"";phone=a.phoneNumber||"";}}catch(_){}
      console.log(`${i+1}|${uid}|${nickname}|${phone}`);
    });
  ' "$accounts_dir")"
  local auth_file
  auth_file="$("$NODE" -e "
    const p=require(process.argv[1]);
    const prof=p.getProfile(process.argv[2],{platform:'linux'});
    process.stdout.write(prof.authFile||'');
  " "$DIR/scripts/profiles.js" "$PROFILE")"
  if [ -z "$auth_file" ]; then echo "   当前 profile 不支持账号切换"; exit 1; fi

  echo ""
  echo "可选账号："
  echo "$map" | while IFS='|' read -r idx uid nickname phone; do
    printf '  %s) %-14s %-13s UID:%s\n' "$idx" "${nickname:-(未命名)}" "${phone:-(-)}" "$uid"
  done
  echo ""
  read -r -p "选择要恢复的账号编号: " n
  local line uid src
  line="$(echo "$map" | grep "^${n}|" || true)"
  [ -z "$line" ] && { echo "   无效编号"; exit 1; }
  uid="$(echo "$line" | cut -d'|' -f2)"
  src="$accounts_dir/${uid}.info"
  [ -f "$src" ] || { echo "   备份文件不存在: $src"; exit 1; }
  mkdir -p "$(dirname "$auth_file")"
  # 先写临时文件再原子替换，避免 WorkBuddy 读到半截 JSON
  cp "$src" "${auth_file}.wbswitch.tmp"
  chmod 600 "${auth_file}.wbswitch.tmp"
  mv -f "${auth_file}.wbswitch.tmp" "$auth_file"
  echo "   已恢复账号 $uid → $auth_file"
  RETRY_AFTER_RESTORE=1
  launch_plugin
}

print_status() {
  local daemon app
  if curl_local "http://127.0.0.1:${UI_PORT}/api/status" >/dev/null 2>&1; then daemon=up; else daemon=down; fi
  if [ -n "$(pids_matching "$APP_BIN")" ]; then app=running; else app=stopped; fi
  echo "profile=${PROFILE}"
  echo "ui_port=${UI_PORT}"
  echo "daemon=${daemon}"
  echo "app=${app}"
  # 面板由守护进程直接提供 只要守护进程在线面板就可用。
  echo "panel=$([ "$daemon" = up ] && echo ready || echo closed)"
}

launch_plugin() {
  ensure_daemon || return 1

  # 宿主客户端未运行时后台拉起（不传调试端口，也不重启已有窗口）
  if [ -n "$APP_BIN" ] && [ -x "$APP_BIN" ] && [ -z "$(pids_matching "$APP_BIN")" ]; then
    echo "==> 启动 WorkBuddy"
    LAUNCH_ARGS=()
    if [ "${#NATIVE_ARGS[@]}" -gt 0 ]; then LAUNCH_ARGS+=("${NATIVE_ARGS[@]}"); fi
    # CodeBuddy 空窗口会自动新建 ~/CodeBuddy/<时间戳>-<随机码> 工作区；
    # 带上上次真正打开过的项目文件夹，避免每次启动都多一个空工作区。
    case "$PROFILE" in
      codebuddy-cn|codebuddy-intl)
        local user_data_name="CodeBuddy"
        [ "$PROFILE" = "codebuddy-cn" ] && user_data_name="CodeBuddy CN"
        if [ -f "$DIR/scripts/codebuddy-launch-workspace.js" ]; then
          local launch_workspace=""
          launch_workspace="$("$NODE" "$DIR/scripts/codebuddy-launch-workspace.js" \
            --resolve --platform=linux --user-data-root="${XDG_CONFIG_HOME}/${user_data_name}" 2>/dev/null || true)"
          [ -n "$launch_workspace" ] && LAUNCH_ARGS+=("$launch_workspace")
        fi
        ;;
    esac
    local launch_home="$HOME"
    if [ -n "$LAUNCHER" ]; then launch_home="$REAL_HOME"; fi
    if [ "${#LAUNCH_ARGS[@]}" -gt 0 ]; then
      setsid nohup env HOME="$launch_home" "$LAUNCH_TARGET" "${LAUNCH_ARGS[@]}" >/dev/null 2>&1 < /dev/null &
    else
      setsid nohup env HOME="$launch_home" "$LAUNCH_TARGET" >/dev/null 2>&1 < /dev/null &
    fi
    disown 2>/dev/null || true
  else
    echo "==> WorkBuddy 已在运行"
  fi

  # 打开独立应用窗口
  if ! "$NODE" "$DIR/scripts/standalone-window.js" --port "$UI_PORT" --data-dir "$DATA_DIR" --profile "$PROFILE"; then
    PANEL_TICKET="$(cat "${DATA_DIR}/.panel-ticket" 2>/dev/null | tr -d '\r\n')"
    xdg-open "http://127.0.0.1:${UI_PORT}/panel?window=1${PANEL_TICKET:+&ticket=$PANEL_TICKET}" >/dev/null 2>&1 || true
  fi
  echo ""
  echo "✅ 已就绪: http://127.0.0.1:${UI_PORT}"
  echo "   面板已在独立应用窗口打开"
}

# ---------------- 入口 ----------------
ASSUME_YES=0
ENSURE_ONLY=0
ACTION=""
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --restore) ACTION="restore" ;;
    --status) ACTION="status" ;;
    --ensure) ENSURE_ONLY=1; ASSUME_YES=1 ;;   # 仅确保守护进程与独立应用窗口就绪 不重启应用 且不再交互提问
    --help|-h)
      echo "用法: bash scripts/relaunch-linux.sh [选项]"
      echo "  (无参数)   交互式菜单"
      echo "  --yes      非交互，直接启动"
      echo "  --ensure   确保守护进程与独立应用窗口就绪（不重启应用）"
      echo "  --restore  从本地备份恢复某个账号后启动"
      echo "  --status   只读输出当前状态（profile/ui_port/daemon/app）"
      exit 0 ;;
  esac
done

if [ "$ACTION" = "status" ]; then
  print_status
  exit 0
fi

if [ "$ACTION" = "restore" ]; then
  restore_login
  exit 0
fi

if [ "$ASSUME_YES" = "1" ]; then
  launch_plugin
  exit $?
fi

echo ""
echo "WorkBuddy 多账号切换器（Linux）"
echo "  1) 启动守护进程并打开独立应用（默认）"
echo "  2) 恢复登录：从本地备份选择一个账号写入登录文件，再启动 WorkBuddy"
echo "  3) 退出"
read -r -p "请输入选项 [1]: " CHOICE
CHOICE="${CHOICE:-1}"
case "$CHOICE" in
  2) restore_login ;;
  3) echo "已取消"; exit 0 ;;
  *) launch_plugin ;;
esac
