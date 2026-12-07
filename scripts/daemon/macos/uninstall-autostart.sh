#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
LABEL="com.gemini-task-connect-mcp.daemon"
PLIST_FILE="$HOME/Library/LaunchAgents/$LABEL.plist"

"$SCRIPT_DIR/stop-daemon.sh" || true
rm -f "$PLIST_FILE"
echo "Uninstalled $LABEL."
