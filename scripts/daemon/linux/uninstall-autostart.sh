#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
SERVICE_NAME="gemini-mcp-daemon.service"
UNIT_FILE="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$SERVICE_NAME"

"$SCRIPT_DIR/stop-daemon.sh" || true
systemctl --user disable "$SERVICE_NAME" 2>/dev/null || true
rm -f "$UNIT_FILE"
systemctl --user daemon-reload 2>/dev/null || true
echo "Uninstalled $SERVICE_NAME."
