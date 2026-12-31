#!/usr/bin/env bash
# WorkDaddy Linux 自动更新辅助脚本。
# 这个脚本必须是独立进程：daemon 启动它后会退出，由它负责用系统授权安装已
# 校验的 .deb、停旧服务，再启动新版 daemon；授权取消时旧 daemon 保持运行。
#
# 用法（由 daemon 调用，参数顺序固定）:
#   bash apply-update-linux.sh <deb> <profile> <data_dir> <ui_port> <log> <attempt_id> <scripts_dir> <sha256>
#
# 安全前提：$DEB 与 $SCRIPTS_DIR 都在用户可写目录，daemon 的哈希校验发生在
# 提权之前，校验通过到 dpkg 执行之间仍可被同用户进程替换。因此提权后的第一
# 件事是把 deb 复制到 root 私有目录并在 root 侧重新复核 SHA-256；拿不到摘要
# 就拒绝安装（fail closed）。回滚包在创建时记录摘要，解包前复核，避免被替换
# 的 tar 以 root 身份写出任意文件。
#
# 提权侧代码不再从磁盘重新读取本脚本：install_deb/restore_previous_install
# 用 declare -f 把函数从当前进程内存导出，经 bash -c 交给 pkexec/sudo 执行。
# 同用户进程即使替换了本脚本文件，也无法改变提权后实际执行的代码。
set -uo pipefail

# 以固定系统目录解析提权用的可执行文件，避免用户 PATH 中的同名文件被 root 执行。
SAFE_PATH="/usr/sbin:/usr/bin:/sbin:/bin"
resolve_system_bin() {
  local name="$1" candidate
  for candidate in "/usr/bin/$name" "/bin/$name" "/usr/sbin/$name" "/sbin/$name"; do
    if [ -x "$candidate" ]; then
      printf '%s' "$candidate"
      return 0
    fi
  done
  PATH="$SAFE_PATH" command -v "$name" 2>/dev/null || true
}

# ── 提权侧逻辑 ────────────────────────────────────────────────────────────
# 通过 bash -c 交给 pkexec/sudo 执行，只做「复制到 root 私有目录 → 复核摘要
# → dpkg」或「复核回滚包摘要 → 校验条目 → 解包」，不接受其它参数。
root_install() {
  local deb="$1" expect="$2" dpkg_bin="$3" actual
  set -eu
  PATH=/usr/sbin:/usr/bin:/sbin:/bin
  [ -f "$deb" ] || { echo "安装包不存在" >&2; exit 10; }
  [ -n "$dpkg_bin" ] && [ -x "$dpkg_bin" ] || { echo "dpkg 不可执行" >&2; exit 11; }
  # 提权后必须拿到期望摘要：没有摘要就不具备复核条件，按失败处理（fail closed）。
  [ -n "$expect" ] || { echo "缺少 SHA-256 校验值，拒绝安装" >&2; exit 12; }
  # stage 故意不用 local：EXIT trap 在 shell 退出时执行，那时函数作用域已销毁，
  # local 变量为空会让清理变成 rm -rf ""，暂存目录残留在 /var/tmp。
  stage="$(mktemp -d /var/tmp/workdaddy-update.XXXXXX)" || exit 13
  trap 'rm -rf "$stage"' EXIT HUP INT TERM
  chmod 700 "$stage"
  cp -- "$deb" "$stage/package.deb" || exit 14
  chmod 600 "$stage/package.deb"
  if [ -n "$expect" ]; then
    command -v sha256sum >/dev/null 2>&1 || { echo "缺少 sha256sum，无法复核安装包" >&2; exit 12; }
    actual="$(sha256sum -- "$stage/package.deb" | cut -d' ' -f1 | tr 'A-F' 'a-f')" || exit 12
    if [ "$actual" != "$expect" ]; then
      echo "SHA-256 不匹配，拒绝安装" >&2
      exit 12
    fi
  fi
  "$dpkg_bin" -i "$stage/package.deb"
}

root_restore() {
  local archive="$1" target="$2" expect="$3" actual line first
  set -eu
  PATH=/usr/sbin:/usr/bin:/sbin:/bin
  [ -f "$archive" ] || { echo "回滚包不存在" >&2; exit 10; }
  [ -d "$target" ] || { echo "安装目录不存在" >&2; exit 15; }
  [ -n "$expect" ] || { echo "缺少回滚包 SHA-256，拒绝解包" >&2; exit 12; }
  if [ -n "$expect" ]; then
    command -v sha256sum >/dev/null 2>&1 || { echo "缺少 sha256sum，无法复核回滚包" >&2; exit 12; }
    actual="$(sha256sum -- "$archive" | cut -d' ' -f1 | tr 'A-F' 'a-f')" || exit 12
    if [ "$actual" != "$expect" ]; then
      echo "回滚包 SHA-256 不匹配，拒绝解包" >&2
      exit 12
    fi
  fi
  # 条目校验：拒绝绝对路径、上级目录与非普通文件/目录，避免被替换的 tar
  # 以 root 身份写出安装目录之外的文件。tar -tv 每行首字符是文件类型位：
  # '-' 普通文件、'd' 目录；'l'、'b'、'c'、'p' 等一律拒绝。
  while IFS= read -r line; do
    first="${line%"${line#?}"}"
    case "$first" in
      -|d) ;;
      *) echo "非法条目类型: $line" >&2; exit 17 ;;
    esac
  done < <(tar -tvzf "$archive")
  while IFS= read -r line; do
    case "$line" in
      /*) echo "非法绝对路径条目: $line" >&2; exit 17 ;;
      *..*) echo "非法上级目录条目: $line" >&2; exit 17 ;;
    esac
  done < <(tar -tzf "$archive")
  tar -C "$target" --no-same-owner -xzf "$archive"
}

DEB="${1:?缺少 deb 路径}"
PROFILE="${2:-workbuddy-cn}"
DATA_DIR="${3:-$HOME/.config/WorkDaddy}"
UI_PORT="${4:-47832}"
LOG="${5:-$DATA_DIR/update/apply.log}"
ATTEMPT_ID="${6:-unknown}"
SCRIPTS_DIR="${7:-$(cd "$(dirname "$0")" && pwd)}"
EXPECTED_SHA256="$(printf '%s' "${8:-}" | tr 'A-F' 'a-f')"
BASH_BIN="$(resolve_system_bin bash)"

mkdir -p "$(dirname "$LOG")"
exec >>"$LOG" 2>&1

timestamp() { date -u '+%FT%TZ'; }
log() { printf '[apply-linux] %s %s\n' "$(timestamp)" "$*"; }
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
  if [ "$status" = "error" ] && [ "$ROLLBACK_ATTEMPTED" = "true" ] && [ "$ROLLBACK_SUCCEEDED" != "true" ]; then
    manual="true"; retryable="false"
  fi
  if [ "$status" = "done" ]; then retryable="false"; fi
  local now
  now="$(timestamp)"
  printf '[apply-linux] ATTEMPT {"attemptId":"%s","status":"%s","stage":"%s","stageStartedAt":"%s","pid":%s,"error":%s,"errorCode":%s,"retryable":%s,"manualRequired":%s,"rollbackAttempted":%s,"rollbackSucceeded":%s,"finishedAt":"%s"}\n' \
    "$(json_escape "$ATTEMPT_ID")" "$status" "$stage" "$now" "$$" "$error_json" "$code_json" "$retryable" "$manual" "$ROLLBACK_ATTEMPTED" "$ROLLBACK_SUCCEEDED" "$now"
}
set_stage() {
  CURRENT_STAGE="$1"
  printf '[apply-linux] STAGE %s attempt=%s\n' "$1" "$ATTEMPT_ID"
  write_attempt_receipt "installing" "$1"
}
fail() {
  local code="${2:-1}"
  log "FAILED code=$code message=$1"
  write_attempt_receipt "error" "$CURRENT_STAGE" "$1" "${3:-install-failed}"
  exit "$code"
}

# SHA-256 工具不可用时返回空串：调用方在有期望摘要时必须按失败处理。
sha256_of_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -- "$1" 2>/dev/null | cut -d' ' -f1 | tr 'A-F' 'a-f'
    return 0
  fi
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -- "$1" 2>/dev/null | cut -d' ' -f1 | tr 'A-F' 'a-f'
    return 0
  fi
  return 1
}

# 提权前的快速复核：尽早发现下载包被替换，减少无谓的授权弹窗。
verify_deb_digest() {
  [ -n "$EXPECTED_SHA256" ] || return 0
  local actual
  actual="$(sha256_of_file "$DEB" || true)"
  if [ -z "$actual" ]; then
    log "WARN 没有可用的 SHA-256 工具，改由 root 侧复核"
    return 0
  fi
  if [ "$actual" != "$EXPECTED_SHA256" ]; then
    log "SHA-256 不匹配: actual=$actual expected=$EXPECTED_SHA256"
    return 1
  fi
  return 0
}

write_attempt_receipt "installing" "$CURRENT_STAGE"
log "start attempt=$ATTEMPT_ID deb=$DEB profile=$PROFILE data=$DATA_DIR port=$UI_PORT scripts=$SCRIPTS_DIR"
[ -f "$DEB" ] || fail "安装包不存在: $DEB" 10
DPKG_BIN="$(resolve_system_bin dpkg)"
[ -n "$DPKG_BIN" ] && [ -x "$DPKG_BIN" ] || fail "缺少 dpkg，无法安装 .deb" 11

NODE="$SCRIPTS_DIR/runtime/node/node"
if [ ! -x "$NODE" ]; then
  NODE="$(command -v node 2>/dev/null || true)"
fi
log "node=$NODE"

stop_daemon() {
  local lock="$DATA_DIR/.daemon.lock" pid=""
  [ -f "$lock" ] || return 0
  if [ -n "$NODE" ] && [ -x "$NODE" ]; then
    pid="$("$NODE" -e "try{const j=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'));process.stdout.write(String(j.pid||''));}catch(_){}" "$lock" 2>/dev/null)"
  fi
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  log "停止旧 daemon pid=$pid"
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.5
  done
  log "旧 daemon 10 秒内未退出，发送 KILL"
  kill -KILL "$pid" 2>/dev/null || true
  sleep 1
}

# 安装权限：桌面会话优先用 pkexec（PolicyKit 图形授权），无交互环境再试
# 免密 sudo。必须先在旧 daemon 仍在运行时完成安装：用户在授权窗口点「取消」
# 时 daemon 不能先被杀掉，否则面板会失去连接且无法自动恢复。dpkg 替换文件
# 不会影响已加载的旧进程，安装成功后再停旧服务、起新服务。
install_deb() {
  local rc=0 code
  [ -n "$BASH_BIN" ] || BASH_BIN="/bin/bash"
  # root 侧代码取自当前进程内存（declare -f），不再让 root 读取磁盘上的脚本，
  # 这样替换用户可写目录中的脚本副本无法影响提权后实际执行的逻辑。
  code="$(declare -f root_install)"$'\n''root_install "$@"'
  if command -v pkexec >/dev/null 2>&1; then
    log "通过 pkexec 安装（root 侧复制并复核摘要）: $DEB"
    pkexec "$BASH_BIN" -c "$code" bash "$DEB" "$EXPECTED_SHA256" "$DPKG_BIN" && return 0
    rc=$?
    # 10/11/12/13/14 是提权后自身校验失败，换 sudo 重试也不会成功。
    if [ "$rc" -ge 10 ] && [ "$rc" -le 14 ]; then
      log "pkexec 安装前校验失败 rc=$rc"
      return 2
    fi
    log "pkexec 安装失败 rc=$rc"
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    log "通过免密 sudo 安装（root 侧复制并复核摘要）: $DEB"
    sudo -n "$BASH_BIN" -c "$code" bash "$DEB" "$EXPECTED_SHA256" "$DPKG_BIN" && return 0
    rc=$?
    if [ "$rc" -ge 10 ] && [ "$rc" -le 14 ]; then
      log "sudo 安装前校验失败 rc=$rc"
      return 2
    fi
    log "sudo 安装失败 rc=$rc"
  fi
  return 1
}

# 安装前先备份当前安装目录（运行时除外）：新版启动失败时用它恢复旧文件。
# 只备份脚本与资源，node 运行时通常不随小版本变化，避免每次更新复制上百 MB。
INSTALL_DIR="$(cd "$SCRIPTS_DIR/.." 2>/dev/null && pwd || true)"
ROLLBACK_TAR="$DATA_DIR/update/rollback-${ATTEMPT_ID}.tar.gz"
ROLLBACK_SHA256=""
ROLLBACK_READY=0
backup_current_install() {
  [ -n "$INSTALL_DIR" ] || return 1
  command -v tar >/dev/null 2>&1 || return 1
  mkdir -p "$(dirname "$ROLLBACK_TAR")"
  if tar -C "$INSTALL_DIR" --exclude='./scripts/runtime' -czf "$ROLLBACK_TAR" . 2>/dev/null; then
    # 创建时记下摘要：回滚包同样在用户可写目录，解包前按这个内存中的摘要
    # 复核，被替换过的归档不会被 root 解开。
    ROLLBACK_SHA256="$(sha256_of_file "$ROLLBACK_TAR" || true)"
    ROLLBACK_READY=1
    log "已备份当前安装到 $ROLLBACK_TAR sha256=${ROLLBACK_SHA256:-unknown}"
    return 0
  fi
  log "备份当前安装失败，本次更新不可回滚"
  return 1
}
restore_previous_install() {
  [ "$ROLLBACK_READY" = "1" ] || return 1
  [ -n "$BASH_BIN" ] || BASH_BIN="/bin/bash"
  local code
  code="$(declare -f root_restore)"$'\n''root_restore "$@"'
  log "尝试用 $ROLLBACK_TAR 恢复旧版本文件"
  if command -v pkexec >/dev/null 2>&1; then
    if pkexec "$BASH_BIN" -c "$code" bash "$ROLLBACK_TAR" "$INSTALL_DIR" "$ROLLBACK_SHA256"; then return 0; fi
  fi
  if command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
    if sudo -n "$BASH_BIN" -c "$code" bash "$ROLLBACK_TAR" "$INSTALL_DIR" "$ROLLBACK_SHA256"; then return 0; fi
  fi
  log "自动恢复失败，请手动执行: sudo tar -C '$INSTALL_DIR' -xzf '$ROLLBACK_TAR'"
  return 1
}

# 安装前读取旧版本号：回滚后必须确认端口上运行的确实是旧版本，而不是残留新版。
DEB_PACKAGE="$(dpkg-deb --field "$DEB" Package 2>/dev/null || true)"
PREVIOUS_VERSION=""
if [ -n "$DEB_PACKAGE" ] && command -v dpkg-query >/dev/null 2>&1; then
  PREVIOUS_VERSION="$(dpkg-query --showformat='${Version}' --show "$DEB_PACKAGE" 2>/dev/null || true)"
fi
[ -n "$PREVIOUS_VERSION" ] && log "当前已安装版本=$PREVIOUS_VERSION"
verify_deb_digest || fail "安装包 SHA-256 与下载校验值不一致，已停止安装" 12 integrity-error
set_stage "backup"
backup_current_install || true

set_stage "install"
install_deb
INSTALL_RC=$?
if [ "$INSTALL_RC" = "2" ]; then
  fail "安装包在提权后复核失败（可能已被替换），已停止安装；请重新下载更新" 12
fi
if [ "$INSTALL_RC" != "0" ]; then
  fail "无法获得安装权限（已尝试 pkexec / sudo -n）。请手动执行: sudo dpkg -i '$DEB'" 20
fi

# 安装已成功，旧 daemon 仍在用旧文件运行；现在才停止它并切换到新版本。
set_stage "restart"
stop_daemon

DEB_VERSION="$(dpkg-deb --field "$DEB" Version 2>/dev/null || true)"
log "deb package=$DEB_PACKAGE version=$DEB_VERSION"
if [ -n "$DEB_PACKAGE" ] && command -v dpkg-query >/dev/null 2>&1; then
  INSTALLED_VERSION="$(dpkg-query --showformat='${Version}' --show "$DEB_PACKAGE" 2>/dev/null || true)"
  log "installed version=$INSTALLED_VERSION"
  [ -n "$INSTALLED_VERSION" ] || fail "安装后未能读取软件包版本: $DEB_PACKAGE" 21
fi

[ -n "$NODE" ] && [ -x "$NODE" ] || fail "安装后未找到内置 Node 运行时: $SCRIPTS_DIR/runtime/node/node" 22
[ -f "$SCRIPTS_DIR/daemon.js" ] || fail "安装后未找到 daemon.js: $SCRIPTS_DIR/daemon.js" 23

mkdir -p "$DATA_DIR/accounts"

start_daemon() {
  STARTED_BY_SYSTEMD=0
  UNIT="workdaddy-${PROFILE}.service"
  # 如果用户装过 systemd 用户服务，必须交给 systemd 重启；直接 setsid 会和
  # 已启用的 unit 抢同一个 UI 端口。
  if command -v systemctl >/dev/null 2>&1 &&
     systemctl --user list-unit-files "$UNIT" --no-legend 2>/dev/null | grep -q "$UNIT"; then
    log "通过 systemd 用户服务重启: $UNIT"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
    if systemctl --user restart "$UNIT" >/dev/null 2>&1; then
      STARTED_BY_SYSTEMD=1
      log "systemd restart 完成"
    else
      log "systemctl restart 失败，回退为直接启动"
    fi
  fi
  if [ "$STARTED_BY_SYSTEMD" != "1" ]; then
    log "启动 daemon: $NODE $SCRIPTS_DIR/daemon.js"
    setsid nohup env \
      WBSWITCH_PROFILE="$PROFILE" \
      WBSWITCH_DATA_DIR="$DATA_DIR" \
      WBSWITCH_PORT="$UI_PORT" \
      NO_PROXY=localhost,127.0.0.1,::1 \
      no_proxy=localhost,127.0.0.1,::1 \
      "$NODE" "$SCRIPTS_DIR/daemon.js" >> "$DATA_DIR/daemon.log" 2>&1 < /dev/null &
    log "daemon pid=$!"
  fi
}

# 等待端口上出现指定版本；空版本只要求有响应，但仍会被调用方用于“新版/旧版”判断。
wait_daemon_version() {
  local expected="$1" label="$2" tries="${3:-45}"
  local status_json=""
  for _ in $(seq 1 "$tries"); do
    status_json="$(curl -fsS --noproxy '*' -m 1 "http://127.0.0.1:${UI_PORT}/api/status" 2>/dev/null || true)"
    if [ -n "$status_json" ]; then
      # 必须确认端口上响应的是目标版本，而不是没被杀掉的旧 daemon；
      # 只有旧版本在跑时不能误报成功，否则面板会一直等不到版本变化。
      if [ -z "$expected" ] ||
         printf '%s' "$status_json" | grep -q "\"version\"[[:space:]]*:[[:space:]]*\"${expected}\""; then
        log "$label 就绪 version=$expected"
        return 0
      fi
    fi
    sleep 1
  done
  return 1
}

set_stage "verify"
start_daemon
if wait_daemon_version "${DEB_VERSION:-}" "新版 daemon" 45; then
  CURRENT_STAGE="done"
  printf '[apply-linux] STAGE done attempt=%s\n' "$ATTEMPT_ID"
  write_attempt_receipt "done" "done"
  # 更新成功，回滚包不再需要，避免每次升级在 update/ 目录累积一份 tar.gz。
  try_remove_rollback_tar() { rm -f -- "$ROLLBACK_TAR" 2>/dev/null || true; }
  try_remove_rollback_tar
  log "done attempt=$ATTEMPT_ID version=$DEB_VERSION"
  exit 0
fi

# 新版 45 秒未就绪：恢复旧文件并重新拉起旧 daemon，避免客户端停留在不可用状态。
log "新版 daemon 45 秒内未就绪，开始回滚"
ROLLBACK_ATTEMPTED="true"
CURRENT_STAGE="rollback"
printf '[apply-linux] STAGE rollback attempt=%s\n' "$ATTEMPT_ID"
write_attempt_receipt "installing" "rollback"
if restore_previous_install; then
  stop_daemon
  start_daemon
  if wait_daemon_version "$PREVIOUS_VERSION" "旧版 daemon" 45; then
    ROLLBACK_SUCCEEDED="true"
    write_attempt_receipt "error" "rollback" "更新失败，已回滚到版本 $PREVIOUS_VERSION" "install-failed"
    log "已回滚到版本 $PREVIOUS_VERSION 并恢复运行"
    exit 25
  fi
  fail "回滚后旧版 daemon 仍未就绪，请查看 $DATA_DIR/daemon.log；备份保留在 $ROLLBACK_TAR" 26 rollback-failed
fi
fail "新版 daemon 45 秒内未就绪，且回滚失败/不可用，请查看 $DATA_DIR/daemon.log" 24 rollback-failed
