#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
set -eu

SERVICE_NAME="gemini-mcp-daemon.service"
PID_FILE="${GEMINI_MCP_CONFIG_DIR:-$HOME/.gemini-mcp}/gemini-mcp.pid"

systemctl --user stop "$SERVICE_NAME" 2>/dev/null || true
if [ -f "$PID_FILE" ]; then
  PID_VAL="$(tr -d '[:space:]' < "$PID_FILE")"
  if [ -n "$PID_VAL" ] && kill -0 "$PID_VAL" 2>/dev/null; then
    kill "$PID_VAL" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
echo "Stopped $SERVICE_NAME."
