#!/usr/bin/env bash
# WorkDaddy macOS 自动更新辅助脚本。
# 这个脚本必须是独立进程：daemon 会在它启动后退出，脚本负责停服、替换、校验和重启。
set -Eeuo pipefail

SRC_APP="${1:?缺少源 app 路径}"
APP_PATH="${2:?缺少目标 app 路径}"
UI_PORT="${3:-47832}"
LOG="${4:-$HOME/Library/Application Support/WorkDaddy/update/apply.log}"
ATTEMPT_ID="${5:-unknown}"
PROFILE="${6:-workbuddy-cn}"
LABEL="com.workbuddy.workdaddy.${PROFILE}"

mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1

timestamp() { date -u '+%FT%TZ'; }
log() { printf '[apply] %s %s\n' "$(timestamp)" "$*"; }
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}
CURRENT_STAGE="precheck"
ROLLBACK_ATTEMPTED="false"
ROLLBACK_SUCCEEDED="false"
write_attempt_receipt() {
  local status="$1" stage="$2" error_text="${3:-}" error_code="${4:-}"
  local error_json="null" code_json="null" retryable="true" manual="false"
  if [ -n "$error_text" ]; then error_json="\"$(json_escape "$error_text")\""; fi
  if [ -n "$error_code" ]; then code_json="\"$(json_escape "$error_code")\""; fi
  if [ "$status" = "error" ] && [ "$manual" = "false" ] && [ "$ROLLBACK_ATTEMPTED" = "true" ] && [ "$ROLLBACK_SUCCEEDED" != "true" ]; then
    manual="true"; retryable="false"
  fi
  if [ "$status" = "done" ]; then retryable="false"; fi
  local now
  now="$(timestamp)"
  printf '[apply] ATTEMPT {"attemptId":"%s","status":"%s","stage":"%s","stageStartedAt":"%s","pid":%s,"error":%s,"errorCode":%s,"retryable":%s,"manualRequired":%s,"rollbackAttempted":%s,"rollbackSucceeded":%s,"finishedAt":"%s"}\n' \
    "$(json_escape "$ATTEMPT_ID")" "$status" "$stage" "$now" "$$" "$error_json" "$code_json" "$retryable" "$manual" "$ROLLBACK_ATTEMPTED" "$ROLLBACK_SUCCEEDED" "$now"
}
set_stage() {
  CURRENT_STAGE="$1"
  printf '[apply] STAGE %s attempt=%s\n' "$1" "$ATTEMPT_ID"
  write_attempt_receipt "installing" "$1"
}
fail() {
  local code="${2:-1}"
  log "FAILED code=$code message=$1"
  write_attempt_receipt "error" "$CURRENT_STAGE" "$1" "${3:-install-failed}"
  exit "$code"
}
on_unhandled_error() {
  local code="$?"
  log "FAILED code=$code command=${BASH_COMMAND:-unknown}"
  write_attempt_receipt "error" "$CURRENT_STAGE" "command failed: ${BASH_COMMAND:-unknown}" "install-failed"
  exit "$code"
}
trap on_unhandled_error ERR

write_attempt_receipt "installing" "$CURRENT_STAGE"
log "start attempt=$ATTEMPT_ID src=$SRC_APP dst=$APP_PATH port=$UI_PORT pid=$$"
[ -d "$SRC_APP" ] || fail "源应用不存在: $SRC_APP" 10
[ -f "$SRC_APP/Contents/Info.plist" ] || fail "源应用缺少 Contents/Info.plist" 11
[ -f "$SRC_APP/Contents/Resources/scripts/daemon.js" ] || fail "源应用缺少 daemon.js" 12
[ -x "$SRC_APP/Contents/MacOS/launcher" ] || fail "源应用 launcher 不可执行" 13
SRC_DAEMON_VERSION="$(grep -o "const DAEMON_VERSION = '[^']*'" "$SRC_APP/Contents/Resources/scripts/daemon.js" | head -1 || true)"
log "source daemon version=$SRC_DAEMON_VERSION profile=$PROFILE"

set_stage "stop"
# KeepAlive/launchd 是异步的；先停服务，再只终止当前 WorkDaddy app 的 daemon。
UID_NUM="$(id -u)"
launchctl bootout "gui/$UID_NUM/$LABEL" 2>&1 || log "launchctl bootout 返回非零（可能本来未注册）"
launchctl remove "$LABEL" 2>&1 || log "launchctl remove 返回非零（可能本来未注册）"

daemon_pids() {
  ps -axo pid=,command= | awk -v app="$APP_PATH/Contents/Resources/scripts/daemon.js" -v self="$$" \
    '$1 != self && index($0, app) { print $1 }'
}
stop_daemons() {
  local pids pid
  pids="$(daemon_pids || true)"
  if [ -z "$pids" ]; then
    log "未发现当前 app 的 daemon 进程"
    return 0
  fi
  log "发现 daemon pid(s): $(printf '%s' "$pids" | tr '\n' ' ')"
  while read -r pid; do
    [ -n "$pid" ] || continue
    log "发送 TERM 到 daemon pid=$pid"
    kill -TERM "$pid" 2>&1 || log "TERM 失败 pid=${pid}（可能已退出）"
  done <<EOF
$pids
EOF
  for _ in $(seq 1 10); do
    [ -z "$(daemon_pids || true)" ] && return 0
    sleep 1
  done
  pids="$(daemon_pids || true)"
  while read -r pid; do
    [ -n "$pid" ] || continue
    log "TERM 后仍存活，发送 KILL 到 daemon pid=$pid"
    kill -KILL "$pid" 2>&1 || true
  done <<EOF
$pids
EOF
}
stop_daemons

PORT_READY=0
for i in $(seq 1 30); do
  if ! lsof -nP -ti tcp:"$UI_PORT" -sTCP:LISTEN >/dev/null 2>&1; then PORT_READY=1; break; fi
  sleep 1
done
if [ "$PORT_READY" != "1" ]; then
  log "端口 $UI_PORT 在 30 秒后仍被占用，拒绝覆盖应用"
  fail "旧 daemon 未退出" 20
fi

set_stage "backup"
OLD_PATH="${APP_PATH}.old"
rm -rf "$OLD_PATH"
if [ -e "$APP_PATH" ]; then
  mv "$APP_PATH" "$OLD_PATH" || fail "无法备份旧应用: $APP_PATH" 21
fi

rollback() {
  local code="${1:-30}"
  ROLLBACK_ATTEMPTED="true"
  CURRENT_STAGE="rollback"
  printf '[apply] STAGE rollback attempt=%s\n' "$ATTEMPT_ID"
  write_attempt_receipt "installing" "rollback"
  log "开始回滚 code=$code"
  stop_daemons
  local restored="false"
  rm -rf "$APP_PATH" || true
  if [ -e "$OLD_PATH" ]; then
    if mv "$OLD_PATH" "$APP_PATH"; then restored="true"; else log "回滚失败: $OLD_PATH -> $APP_PATH"; fi
  fi
  if [ "$restored" = "true" ] && [ -x "$APP_PATH/Contents/MacOS/launcher" ]; then
    if open -n "$APP_PATH"; then
      ROLLBACK_SUCCEEDED="true"
    else
      log "回滚后启动旧应用失败"
    fi
  fi
  write_attempt_receipt "error" "rollback" "更新失败，已回滚旧版本 (code=$code)" "install-failed"
  log "FAILED code=$code message=更新失败，已回滚旧版本"
  exit "$code"
}

set_stage "copy"
mkdir -p "$(dirname "$APP_PATH")"
cp -R "$SRC_APP" "$APP_PATH" || rollback 22
chmod -R u+rwX "$APP_PATH" || rollback 23
xattr -cr "$APP_PATH" 2>&1 || log "清除隔离属性失败（继续，可能已无隔离属性）"

# 覆盖 bundle 之后必须让 LaunchServices 重新注册。壳的 CFBundleExecutable 是 bash 脚本、
# bundle 也未签名，旧注册里可能带着 macOS 伪造的 LSArchitecturePriority=(x86_64, arm64)
# 缓存；只替换文件不会刷新该缓存，下一次启动仍按 Rosetta 拉起并弹「需要安装 Rosetta」。
# 必须先注销再注册才会真正重读 Info.plist 的 arm64 声明，并顺带清掉已挂载 dmg 卷里
# 同名副本的旧注册（用户可能曾直接从 dmg 双击启动过）。
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [ -x "$LSREGISTER" ]; then
  for stale in /Volumes/*/WorkDaddy*.app; do
    [ -d "$stale" ] || continue
    "$LSREGISTER" -u "$stale" >/dev/null 2>&1 || log "注销挂载卷残留注册失败: $stale"
  done
  "$LSREGISTER" -u "$APP_PATH" >/dev/null 2>&1 || log "注销旧注册失败（继续）"
  "$LSREGISTER" -f "$APP_PATH" >/dev/null 2>&1 || log "重新注册失败（继续）"
  log "LaunchServices 注册已刷新: $APP_PATH"
else
  log "未找到 lsregister，跳过注册刷新"
fi
TARGET_DAEMON_VERSION="$(grep -o "const DAEMON_VERSION = '[^']*'" "$APP_PATH/Contents/Resources/scripts/daemon.js" | head -1 || true)"
log "target daemon version=$TARGET_DAEMON_VERSION"

[ -f "$APP_PATH/Contents/Info.plist" ] || rollback 24
[ -f "$APP_PATH/Contents/Resources/scripts/daemon.js" ] || rollback 25
[ -x "$APP_PATH/Contents/MacOS/launcher" ] || rollback 26

set_stage "restart"
# open 只负责派发应用，随后必须验证新的 daemon 真的回来了；不能把 open 返回 0 当作更新成功。
open -n "$APP_PATH" || rollback 27
log "已派发新版应用，等待 daemon 端口恢复"
set_stage "verify"
READY=0
TARGET_VERSION_VALUE="$(printf '%s' "$TARGET_DAEMON_VERSION" | sed -n "s/.*'\([^']*\)'.*/\1/p" || true)"
for i in $(seq 1 45); do
  STATUS_JSON="$(curl -fsS --max-time 1 "http://127.0.0.1:${UI_PORT}/api/status" 2>/dev/null || true)"
  if [ -n "$STATUS_JSON" ]; then
    # 端口上必须真的是目标版本，而不是残留旧 daemon 或其它进程；旧版仍在跑时
    # 不能误报成功，否则面板会一直等不到版本变化。
    if [ -z "$TARGET_VERSION_VALUE" ] ||
       printf '%s' "$STATUS_JSON" | grep -q "\"version\"[[:space:]]*:[[:space:]]*\"${TARGET_VERSION_VALUE}\""; then
      READY=1
      break
    fi
  fi
  sleep 1
done
if [ "$READY" != "1" ]; then
  log "新版 daemon 在 45 秒内未恢复，保留日志与旧版备份: $OLD_PATH"
  rollback 28
fi

CURRENT_STAGE="done"
printf '[apply] STAGE done attempt=%s\n' "$ATTEMPT_ID"
write_attempt_receipt "done" "done"
log "done attempt=$ATTEMPT_ID app=$APP_PATH"
exit 0
