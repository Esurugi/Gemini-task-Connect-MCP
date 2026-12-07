#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
# Runs the scoped Node.js gemini-mcp client on macOS with 1MB single-generation log rotation.
set -eu
umask 077

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)"
ENTRY="$REPO_ROOT/packages/client/dist/gemini-mcp.cjs"
CONFIG_DIR="${GEMINI_MCP_CONFIG_DIR:-$HOME/.gemini-mcp}"
CONFIG_FILE="${GEMINI_MCP_CONFIG:-$CONFIG_DIR/config.json}"
LOG_FILE="$CONFIG_DIR/daemon.log"
PREV_LOG="$CONFIG_DIR/daemon.log.1"

mkdir -p "$CONFIG_DIR"
chmod 700 "$CONFIG_DIR" 2>/dev/null || true

if [ -f "$LOG_FILE" ]; then
  LOG_SIZE="$(wc -c < "$LOG_FILE" | tr -d ' ')"
  if [ "${LOG_SIZE:-0}" -gt 1048576 ]; then
    mv -f "$LOG_FILE" "$PREV_LOG"
  fi
fi

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ]; then
  echo "node binary not found in PATH=$PATH" >&2
  exit 1
fi

touch "$LOG_FILE"
chmod 600 "$LOG_FILE" 2>/dev/null || true
printf '[%s] Starting gemini-mcp daemon via %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$NODE_BIN" >> "$LOG_FILE"
exec "$NODE_BIN" "$ENTRY" --config "$CONFIG_FILE" >> "$LOG_FILE" 2>&1
