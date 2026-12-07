#!/usr/bin/env sh
# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
# Installs and immediately starts a systemd --user service with explicit PATH (including node and git).
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../../.." && pwd)"
RUN_SCRIPT="$SCRIPT_DIR/run-daemon.sh"
SERVICE_NAME="gemini-mcp-daemon.service"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_FILE="$UNIT_DIR/$SERVICE_NAME"

NODE_BIN="$(node -p "require('node:fs').realpathSync(process.execPath)" 2>/dev/null || command -v node || true)"
GIT_BIN="$(command -v git || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: node not found in PATH." >&2
  exit 1
fi

NODE_DIR="$(dirname -- "$NODE_BIN")"
GIT_DIR="$( [ -n "$GIT_BIN" ] && dirname -- "$GIT_BIN" || echo "/usr/bin" )"
RUNTIME_PATH="$NODE_DIR:$GIT_DIR:/usr/local/bin:/usr/bin:/bin"

chmod +x "$RUN_SCRIPT" "$SCRIPT_DIR/status-autostart.sh" "$SCRIPT_DIR/stop-daemon.sh" "$SCRIPT_DIR/uninstall-autostart.sh" 2>/dev/null || true
mkdir -p "$UNIT_DIR"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Gemini Task Connect MCP Scoped Client Daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_ROOT
Environment="PATH=$RUNTIME_PATH"
ExecStart=$RUN_SCRIPT
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now "$SERVICE_NAME"
echo "Installed and started systemd user service: $UNIT_FILE"
echo "Tip: Run 'loginctl enable-linger $USER' if you want the daemon to stay active after logout."
