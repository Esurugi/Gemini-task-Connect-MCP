#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
set -eu

SERVICE_NAME="gemini-mcp-daemon.service"
PID_FILE="${GEMINI_MCP_CONFIG_DIR:-$HOME/.gemini-mcp}/gemini-mcp.pid"
LOG_FILE="${GEMINI_MCP_CONFIG_DIR:-$HOME/.gemini-mcp}/daemon.log"

systemctl --user status "$SERVICE_NAME" --no-pager || true

if [ -f "$PID_FILE" ]; then
  PID_VAL="$(tr -d '[:space:]' < "$PID_FILE")"
  if kill -0 "$PID_VAL" 2>/dev/null; then
    echo "PID Lock: $PID_VAL | Alive=true"
  else
    echo "PID Lock: $PID_VAL | Alive=false"
  fi
else
  echo "PID Lock: none"
fi

if [ -f "$LOG_FILE" ]; then
  echo "--- daemon.log (tail 15) ---"
  tail -n 15 "$LOG_FILE" | sed -E 's/(Gateway Pass[[:space:]]*:[[:space:]]*)[^[:space:]]+/\1[REDACTED]/g'
fi
