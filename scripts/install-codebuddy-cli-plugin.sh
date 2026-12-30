#!/usr/bin/env bash
# WorkDaddy CodeBuddy CLI plugin one-click installer (macOS / Linux).
# Local use (from a cloned repo):
#   bash scripts/install-codebuddy-cli-plugin.sh
# Remote one-liner (GitHub):
#   curl -fsSL https://raw.githubusercontent.com/seekxu/workdaddy/master/scripts/install-codebuddy-cli-plugin.sh | bash
# Only supports the domestic official CLI (codebuddy / codebuddy-cn).
# Options:
#   --config-dir <dir>  --data-dir <dir>  --bridge <path>
#   --no-auto-checkin  --uninstall  --repo <owner/repo>  --raw-base <url>
set -euo pipefail

CONFIG_DIR="${WDD_CONFIG_DIR:-}"
DATA_DIR="${WDD_DATA_DIR:-}"
BRIDGE="${WDD_BRIDGE:-}"
REPO="${WDD_REPO:-seekxu/workdaddy}"
RAW_BASE="${WDD_RAW_BASE:-}"
UNINSTALL=0
NO_AUTO=0
if [ "${WDD_UNINSTALL:-0}" = "1" ]; then UNINSTALL=1; fi
if [ "${WDD_NO_AUTO_CHECKIN:-0}" = "1" ]; then NO_AUTO=1; fi

while [ $# -gt 0 ]; do
  case "$1" in
    --config-dir) CONFIG_DIR="${2:-}"; shift 2 ;;
    --config-dir=*) CONFIG_DIR="${1#*=}"; shift ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --bridge) BRIDGE="${2:-}"; shift 2 ;;
    --bridge=*) BRIDGE="${1#*=}"; shift ;;
    --repo) REPO="${2:-}"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --raw-base) RAW_BASE="${2:-}"; shift 2 ;;
    --raw-base=*) RAW_BASE="${1#*=}"; shift ;;
    --no-auto-checkin) NO_AUTO=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    -h|--help)
      echo "Usage: install-codebuddy-cli-plugin.sh [--config-dir DIR] [--bridge PATH] [--no-auto-checkin] [--uninstall]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TEMP_DIR=""
cleanup() {
  if [ -n "$TEMP_DIR" ] && [ -d "$TEMP_DIR" ]; then rm -rf "$TEMP_DIR"; fi
}
trap cleanup EXIT

find_node() {
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  local candidates=(
    "/Applications/WorkDaddy.app/Contents/Resources/scripts/runtime/node-arm64/node"
    "/Applications/WorkDaddy.app/Contents/Resources/scripts/runtime/node-x64/node"
    "/Applications/CodeDaddy CN.app/Contents/Resources/scripts/runtime/node-arm64/node"
    "/Applications/CodeDaddy CN.app/Contents/Resources/scripts/runtime/node-x64/node"
    "/opt/workdaddy/scripts/runtime/node/node"
    "/opt/workdaddy-ai/scripts/runtime/node/node"
    "/opt/codedaddy-cn/scripts/runtime/node/node"
    "/opt/codedaddy/scripts/runtime/node/node"
    "/opt/WorkDaddy/scripts/runtime/node/node"
    "/opt/CodeDaddy-CN/scripts/runtime/node/node"
  )
  local candidate
  for candidate in "${candidates[@]}"; do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}

download_file() {
  local relative="$1" destination="$2"
  mkdir -p "$(dirname "$destination")"
  local base
  for base in $RAW_BASES; do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsSL --connect-timeout 15 --max-time 60 "$base/$relative" -o "$destination" && [ -s "$destination" ]; then return 0; fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q -T 30 -O "$destination" "$base/$relative" && [ -s "$destination" ]; then return 0; fi
    fi
  done
  echo "Failed to download $relative" >&2
  return 1
}

# Portable package / extracted folder: use the bridge inside the current directory when present.
if [ -z "$BRIDGE" ]; then
  for candidate in "$PWD/scripts/codebuddy-cli-bridge.js" "$PWD/codebuddy-cli-bridge.js"; do
    if [ -f "$candidate" ]; then BRIDGE="$candidate"; break; fi
  done
fi

NODE_BIN="$(find_node || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Node.js not found. Install WorkDaddy (bundled runtime) or Node.js 18+ first." >&2
  exit 1
fi

RAW_BASES="${RAW_BASE:-}"
RAW_BASES="$RAW_BASES https://raw.githubusercontent.com/$REPO/master"

INSTALLER=""
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/codebuddy-cli-plugin-install.js" ] && [ -d "$SCRIPT_DIR/codebuddy-cli-plugin" ]; then
  INSTALLER="$SCRIPT_DIR/codebuddy-cli-plugin-install.js"
  if [ -z "$BRIDGE" ] && [ -f "$SCRIPT_DIR/codebuddy-cli-bridge.js" ]; then BRIDGE="$SCRIPT_DIR/codebuddy-cli-bridge.js"; fi
else
  TEMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wdd-cli-plugin-XXXXXX")"
  FILES="codebuddy-cli-plugin-install.js"
  if [ "$UNINSTALL" != "1" ]; then
    FILES="$FILES codebuddy-cli-plugin/package.json codebuddy-cli-plugin/.codebuddy-plugin/plugin.json codebuddy-cli-plugin/hooks/hooks.json codebuddy-cli-plugin/hooks/index.js"
  fi
  for file in $FILES; do
    download_file "$file" "$TEMP_DIR/$file"
  done
  INSTALLER="$TEMP_DIR/codebuddy-cli-plugin-install.js"
fi

ARGS=("$INSTALLER")
if [ -n "$CONFIG_DIR" ]; then ARGS+=(--config-dir "$CONFIG_DIR"); fi
if [ -n "$DATA_DIR" ]; then ARGS+=(--data-dir "$DATA_DIR"); fi
if [ -n "$BRIDGE" ]; then ARGS+=(--bridge "$BRIDGE"); fi
if [ "$NO_AUTO" = "1" ]; then ARGS+=(--no-auto-checkin); fi
if [ "$UNINSTALL" = "1" ]; then ARGS+=(--uninstall); fi

"$NODE_BIN" "${ARGS[@]}"
