#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
set -eu

LABEL="com.gemini-task-connect-mcp.daemon"
GUI_DOMAIN="gui/$(id -u)"
PLIST_FILE="$HOME/Library/LaunchAgents/$LABEL.plist"
PID_FILE="${GEMINI_MCP_CONFIG_DIR:-$HOME/.gemini-mcp}/gemini-mcp.pid"

launchctl bootout "$GUI_DOMAIN/$LABEL" 2>/dev/null || launchctl unload "$PLIST_FILE" 2>/dev/null || true
if [ -f "$PID_FILE" ]; then
  PID_VAL="$(tr -d '[:space:]' < "$PID_FILE")"
  if [ -n "$PID_VAL" ] && kill -0 "$PID_VAL" 2>/dev/null; then
    kill "$PID_VAL" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
echo "Stopped $LABEL."
