#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
# Installs and immediately loads a macOS launchd LaunchAgent with explicit PATH (including node and git).
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)"
RUN_SCRIPT="$SCRIPT_DIR/run-daemon.sh"
LABEL="com.gemini-task-connect-mcp.daemon"
AGENTS_DIR="$HOME/Library/LaunchAgents"
PLIST_FILE="$AGENTS_DIR/$LABEL.plist"
GUI_DOMAIN="gui/$(id -u)"

NODE_BIN="$(node -p "require('node:fs').realpathSync(process.execPath)" 2>/dev/null || command -v node || true)"
GIT_BIN="$(command -v git || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: node not found in PATH." >&2
  exit 1
fi

NODE_DIR="$(dirname -- "$NODE_BIN")"
GIT_DIR="$( [ -n "$GIT_BIN" ] && dirname -- "$GIT_BIN" || echo "/usr/bin" )"
RUNTIME_PATH="$NODE_DIR:$GIT_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

chmod +x "$RUN_SCRIPT" "$SCRIPT_DIR/status-autostart.sh" "$SCRIPT_DIR/stop-daemon.sh" "$SCRIPT_DIR/uninstall-autostart.sh" 2>/dev/null || true
mkdir -p "$AGENTS_DIR"

cat > "$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$RUN_SCRIPT</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$REPO_ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$RUNTIME_PATH</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
EOF

launchctl bootout "$GUI_DOMAIN/$LABEL" 2>/dev/null || true
if ! launchctl bootstrap "$GUI_DOMAIN" "$PLIST_FILE" 2>/dev/null; then
  launchctl load -w "$PLIST_FILE"
fi
echo "Installed and started macOS LaunchAgent: $PLIST_FILE"
