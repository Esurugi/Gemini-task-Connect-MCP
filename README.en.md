<div align="center">
  <img src="packages/web/public/favicon.svg" width="60" height="60" alt="Gemini-task-Connect-MCP logo" />
  <h1>Gemini-task-Connect-MCP</h1>
  <p>
    <a href="https://github.com/Esurugi/Gemini-task-Connect-MCP/actions/workflows/ci.yml"><img src="https://github.com/Esurugi/Gemini-task-Connect-MCP/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/Esurugi/Gemini-task-Connect-MCP/releases"><img src="https://img.shields.io/github/v/release/Esurugi/Gemini-task-Connect-MCP?include_prereleases" alt="Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-blue.svg" alt="License: GPL-3.0-only" /></a>
    <img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workers" />
    <img src="https://img.shields.io/badge/Client-Node.js%2022.12+-339933?logo=node.js&logoColor=white" alt="Node.js Client" />
  </p>
  <p>
    <a href="README.md">日本語</a> | <strong>English</strong> | <a href="README.zh-CN.md">中文</a>
  </p>
</div>

**Gemini-task-Connect-MCP** is a security-hardened remote MCP (Model Context Protocol) bridge that connects Gemini Web (`gemini.google.com` Task / Chat / SubAgents) and Gemini CLI to local machines behind NAT. It pairs a Cloudflare Workers (or self-hosted `workerd`) gateway with a scoped Node.js local client (`@gemini-mcp/client`) built around strict 3-layer physical isolation.

### At a Glance

- **Fail-Closed 3-Layer Physical Isolation**: Physically separates read-only roots (`--ro-roots`), isolated writable roots (`--rw-roots`), and protected files (`--protected-files`), while removing arbitrary shell execution (`run_command`, etc.) and `delete_file` on both Worker and client.
- **100% Official-Feature Clean Design**: Built exclusively around Gemini Web's official **Connect to MCP server** integration with manual prompt submission, manual interaction, and manual user approval. Contains no browser UI automation, auto-clicking, or auth-bypass scripts; completion notifications flow cleanly through the official `notify_task_done` MCP tool.
- **Cross-Platform Native Daemons (Windows / macOS / Linux)**: Ships as a single Node.js `>=22.12.0` bundle (`packages/client/dist/gemini-mcp.cjs`) with ready-to-use native daemon scripts for Windows Task Scheduler, macOS `launchd`, and Linux `systemd --user`.
- **Fastest Path to Setup (Agent-Ready Prompt)**: Pass [`docs/setup-prompt.md`](docs/setup-prompt.md) (in Japanese) directly to your local AI coding agent to walk through OS detection, builds, security tests, gateway deployment, OS-native daemonization, and E2E allow/deny verification step by step.

## Upstream Heritage & License (GPL-3.0-only)

This standalone project is built with deep appreciation on top of **[XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)** (GPL-3.0-only), which pioneered the Cloudflare Workers + Durable Objects (SQLite + WebSocket Hibernation) + OAuth 2.1 Discovery/PKCE + Web Console relay architecture.

> **GPL-3.0 Section 5 Attribution & Modification Notice**
> - **Upstream project**: [XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp) (GPL-3.0-only, based on upstream commit `90f12f0`)
> - **Modified by**: Esurugi on **2026-12-08**
> - **License**: Inherits and remains licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**; see [LICENSE](LICENSE).

While the upstream project focuses on a Go client and general-purpose shell execution, **Gemini-task-Connect-MCP** is re-architected around defense-in-depth physical boundaries for delegating real-world tasks from Gemini Web to a local workstation:

| Area | Key Security & Architecture Redesigns |
| --- | --- |
| **No Arbitrary Shell or Deletion** | Removed `run_command`, `start_background_command`, `reject_command`, `kill_command`, and `delete_file` on both the Worker MCP dispatcher (strictly derived from `MCP_TOOLS`) and the Node.js client. |
| **3-Layer Physical Isolation** | Enforced `--ro-roots`, `--rw-roots` (both fail-closed when empty), and `--protected-files` with dangling-symlink-safe realpath resolution (`lstat`/`readlink`), NTFS ADS / trailing-dot / reserved-name / case-insensitive `.git/HEAD` (`head`) bypass guards, `~/.gemini-mcp` self-protection, secret-file blocking, and safe `git_readonly` (`--no-ext-diff --no-textconv`). |
| **Hardened Auth & Config** | Removed hardcoded fallback signing secrets in the Worker (fail-closed `SESSION_SECRET`), unified deployment on a single root `wrangler.jsonc`, preserved partial config merges, and masked `Gateway Pass` in logs. |
| **Daemons & Completion Signals** | Added `notify_task_done` / `--webhook-url` (with backward-compatible `notify_orca_done` / `--orca-webhook-url` aliases and `redirect: "error"` SSRF protection), PID locking, cross-OS daemon scripts (`scripts/daemon/`), and [`docs/setup-prompt.md`](docs/setup-prompt.md). |
| **Supported Client** | Only the **Node.js client (`packages/client/dist/gemini-mcp.cjs`)** is officially supported. The legacy upstream Go client (`packages/client-go`) is deprecated/unmaintained, lacks `--ro-roots` / `--rw-roots` isolation, and has no release binaries distributed. |

## Architecture

```text
Gemini Web / CLI
   │  HTTPS (POST/GET /mcp/<deviceId>, OAuth 2.1 PKCE / Bearer / X-Gateway-Token)
   ▼
Gateway Server (Cloudflare Workers or self-hosted workerd)
   ├── RegistryHub (SQLite DO)  ── device list, clientToken, PBKDF2 admin password
   ├── RelayHub[deviceId] (SQLite DO + WebSocket Hibernation)
   │      ├── workspaces, diffs, device gatewayToken
   │      └── /ws/ui (live WebSocket updates to the web console)
   └── ASSETS (packages/web static bundle)
          ▲
          │  Outbound WSS (/ws/client, X-Client-Token + X-Device-Id)
          ▼
Local Node.js Client (packages/client/dist/gemini-mcp.cjs)
   └── ~/.gemini-mcp/config.json (0600) ── serverUrl, clientToken, deviceId, mcpUrl, gatewayToken, readOnlyRoots, writableRoots
```

Each connected machine receives its own `deviceId`, an isolated `/mcp/<deviceId>` endpoint, and a server-issued `gatewayToken`. Rotating or setting a custom device password in the web console automatically syncs to the connected client's local config file.

## Server Deployment

### Option A: Cloudflare Workers (Recommended)

#### One-Click Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Esurugi/Gemini-task-Connect-MCP)

During deployment, Cloudflare prompts for the three secrets defined in [.dev.vars.example](.dev.vars.example):

- `ADMIN_PASSWORD`: Initial administrator password for the web console (can be changed later inside the WebUI).
- `CLIENT_TOKEN`: Pre-shared registration token used by local clients to connect via WebSocket (a long random string prefixed with `gcli_` is recommended).
- `SESSION_SECRET`: HMAC-SHA256 key used to sign WebUI session cookies and OAuth tokens (required; the Worker fails closed if both `SESSION_SECRET` and `ADMIN_PASSWORD` are unset).

#### Manual Deploy via Wrangler

For a brand-new Worker, run `npm run deploy` first to create the Worker, then configure the three secrets (the Worker stays safely fail-closed until `SESSION_SECRET` is set):

```bash
npm ci
npm run build
npm run deploy

npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put CLIENT_TOKEN
npx wrangler secret put SESSION_SECRET
```

Both `npm run deploy` and `npx wrangler deploy` use the unified root [wrangler.jsonc](wrangler.jsonc), which automatically builds `@gemini-mcp/shared` and `@gemini-mcp/web` before packaging the Worker and static assets.

### Option B: Self-Hosted Outside Cloudflare (VPS / Docker)

The gateway runs on any Linux/macOS host or container using the open-source `workerd` runtime via Wrangler with local SQLite persistence, without requiring a Cloudflare account.

#### Run Directly on a VPS

```bash
npm ci
npm run build -w @gemini-mcp/shared && npm run build -w @gemini-mcp/web

cp .dev.vars.example .dev.vars
# Edit .dev.vars with your ADMIN_PASSWORD, CLIENT_TOKEN, and SESSION_SECRET

npm run start:server
```

This listens on `0.0.0.0:8787` and stores SQLite Durable Object state under `./data`.

#### Run with Docker

```bash
cp .dev.vars.example .dev.vars
# Edit .dev.vars with your secrets

docker build -t gemini-task-connect-mcp .
docker run -d \
  --name gemini-task-connect-mcp \
  --restart unless-stopped \
  -p 8787:8787 \
  -v "$(pwd)/data:/app/data" \
  -v "$(pwd)/.dev.vars:/app/.dev.vars:ro" \
  gemini-task-connect-mcp
```

#### Reverse Proxy Notes (HTTPS Required)

Gemini Web requires HTTPS for remote MCP endpoints. Place Caddy, Nginx, or Traefik in front of port `8787` with WebSocket upgrade enabled and `X-Forwarded-Proto` / `X-Forwarded-Host` headers forwarded so the gateway assigns public `https://` MCP URLs to connecting clients.

Example Caddyfile:

```caddyfile
mcp.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

## Client Usage (Node.js)

Requires **Node.js `>=22.12.0`** (LTS recommended).

### 1. Build or Download the Node.js Client Bundle

Build from source and run the security test suite:

```bash
npm ci
npm run build
npm test -w @gemini-mcp/client
```

This produces the single-file bundle at `packages/client/dist/gemini-mcp.cjs`. Prebuilt `gemini-mcp.cjs` bundles with `SHA256SUMS.txt` are also published on [GitHub Releases](https://github.com/Esurugi/Gemini-task-Connect-MCP/releases).

### 2. Save Scoped Config (`--save-only`) and Start the OS-Native Daemon

Follow this order on first setup: **Save config (`--save-only`) -> Start OS-native daemon (initial handshake syncs `mcpUrl` & `gatewayToken`) -> Register in Gemini Web**.

1. Save your scoped configuration without blocking the terminal:

```bash
node packages/client/dist/gemini-mcp.cjs \
  --url "https://your-gateway.example.com" \
  --token "<CLIENT_TOKEN>" \
  --name "workstation" \
  --ro-roots "/path/to/readonly-repo" \
  --rw-roots "/path/to/isolated-sandbox" \
  --save-only
```

2. Register and immediately start the OS-native daemon (`~/.gemini-mcp/config.json` is written with mode `0600` on POSIX, and `Gateway Pass` is masked in `daemon.log`):

- **Windows**: `powershell -ExecutionPolicy Bypass -File scripts/daemon/install-autostart.ps1` (registers and starts a Scheduled Task, with automatic Startup folder fallback for non-admin users)
- **Linux (`systemd --user`)**: `sh scripts/daemon/linux/install-autostart.sh`
- **macOS (`launchd`)**: `sh scripts/daemon/macos/install-autostart.sh`

Or run in the foreground, specify a custom config path, or update fields while preserving existing roots and webhook settings:

```bash
node packages/client/dist/gemini-mcp.cjs
node packages/client/dist/gemini-mcp.cjs --config "/path/to/config.json"
node packages/client/dist/gemini-mcp.cjs init --url "https://your-gateway.example.com" --token "<CLIENT_TOKEN>" --name "server-01"
```

## Gemini MCP Configuration

### Gemini Web (`gemini.google.com`)

The gateway exposes OAuth 2.1 discovery (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`) and PKCE authorization (`/oauth/authorize`, `/oauth/token`):

1. Open **Connect to MCP server** in Gemini Web.
2. Enter your **MCP Server URL**: `https://your-gateway.example.com/mcp/<deviceId>`.
3. Expand **Other settings** (optional if using dynamic client registration, or copy from the WebUI **Overview** tab / `~/.gemini-mcp/config.json`):
   - **Client ID (`OAuth Client ID`)**: `<deviceId>`
   - **Client Secret (`OAuth Client Secret`)**: `<DEVICE_GATEWAY_TOKEN>`
4. Click **Next** and approve access on the gateway authorization page using your device password (`<DEVICE_GATEWAY_TOKEN>`) or WebUI admin password.

> **Multi-device tip**: Each `/mcp/<deviceId>` endpoint advertises its own OAuth issuer (`/oauth/d/<deviceId>`). For clients that cache OAuth tokens per hostname (such as Gemini Web / App) across multiple devices on the same domain, authorize using your **WebUI admin password** (or active WebUI admin session) with **"Authorize all devices on this gateway"** checked so one OAuth token works across all devices (single-device `<DEVICE_GATEWAY_TOKEN>` passwords remain strictly isolated to that device).

> **Clean Operating Assumption (Official Features Only)**: This project relies solely on Gemini Web's official custom MCP integration and assumes that prompt submission, sending, and consent/approval prompts are always performed manually by a human user. No browser automation or UI auto-clicking code is included; completion signals are delivered strictly via the official `notify_task_done` MCP tool to local signal files and an optional `--webhook-url`.

### Gemini CLI / Gateway Clients

Clients that support custom HTTP headers can connect directly using static Bearer or gateway headers:

```json
{
  "mcpServers": {
    "workstation": {
      "httpUrl": "https://your-gateway.example.com/mcp/<deviceId>",
      "headers": {
        "Authorization": "Bearer <DEVICE_GATEWAY_TOKEN>",
        "X-Gateway-Token": "<DEVICE_GATEWAY_TOKEN>"
      }
    }
  }
}
```

## Security Model & Physical Boundaries

- **3-Layer Physical Isolation (Node.js Client)**: `readOnlyRoots` (`--ro-roots`, fail-closed when empty) and `writableRoots` (`--rw-roots`, fail-closed when empty) are physically separated via `lstat`/`readlink` dangling-symlink-safe realpath resolution (`resolveRealPathSafe`). Windows NTFS alternate data streams (`:`), trailing dots/spaces, reserved device names, and case-insensitive `.git/HEAD` (`head`) bypasses are rejected.
- **Self-Protection & Secret Blocking**: Client state directories (`~/.gemini-mcp`, `config.json`, `leases/`, `jobs/`, `fixed-jobs/`, `fixed-actions.mjs`) are off-limits to all tools. Secret files (`.env*`, `.dev.vars*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, SSH keys, `auth.json`, `.credentials.json`, `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`) are blocked from both reads and writes.
- **Protected Targets & `--protected-files`**: `.git`, `.githooks`, `.vscode`, `HEAD`/`head`, `soul.md`, `memory.md`, `.gitmodules`, package manifests (`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `.npmrc`, `.yarnrc.yml`), and any custom filenames passed via `--protected-files` / `GEMINI_MCP_PROTECTED_FILES` are double-blocked from writes.
- **No Arbitrary Shell Execution**: `run_command`, `start_background_command`, `reject_command`, `kill_command`, and `delete_file` are disabled on both Worker and client. `git_readonly` permits only `status`, `diff` (`--no-ext-diff --no-textconv` with secret pathspec exclusions), and `log` (`shell: false`).
- **Completion Signals & Fixed Jobs**: `notify_task_done` (alias `notify_orca_done`) writes atomic `.done.json` / `.ask.json` signal files under `~/.gemini-mcp/jobs` (overridable via `GEMINI_MCP_JOBS_DIR` / `ORCA_GEMINI_JOBS_DIR`), POSTs to `--webhook-url` when configured (with `redirect: "error"` SSRF protection), and invokes `orca orchestration send` only when `ORCA_TERMINAL_HANDLE` is present. Preset `start_fixed_job` is disabled by default unless `--enable-fixed-jobs` or an active lease is configured, and strips sensitive `GEMINI_MCP_*` / `ORCA_*` environment variables from child processes.
- **Credential Storage**: The WebUI administrator password is stored as a salted PBKDF2-SHA256 hash inside `RegistryHub` SQLite. Changing the password in WebUI Settings increments the password version and invalidates prior session cookies. Worker token signing fails closed if `SESSION_SECRET` and `ADMIN_PASSWORD` are unset.

## Repository Layout

```text
.github/workflows/   3-OS CI verification (Linux/Windows/macOS) and Node.js bundle release
docs/                ready-to-use agent setup prompt (docs/setup-prompt.md)
packages/
  shared/            shared TypeScript protocol types and MCP tool schemas
  worker/            gateway router, MCP Streamable HTTP handler, RelayHub & RegistryHub DOs
  web/               React + Vite + Tailwind CSS v4 web console
  client/            scoped Node.js/TypeScript client, security tests, and esbuild single-file bundle
  client-go/         legacy upstream Go client (deprecated/unmaintained; no release binaries distributed)
scripts/
  daemon/            OS-native daemon templates for Windows (.ps1/.vbs), Linux (systemd), macOS (launchd)
  e2e-test.mjs       end-to-end integration test against local wrangler dev
Dockerfile           self-hosted container image using workerd + local SQLite persistence
wrangler.jsonc       single unified Workers configuration for one-click, CLI, and self-hosted runs
```

## Development

Requirements: **Node.js `>=22.12.0`** (LTS).

```bash
npm ci
npm run build
npm run typecheck
npm test -w @gemini-mcp/client
```

## License

Source code is licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**; see [LICENSE](LICENSE).
Based on [XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp) (GPL-3.0-only, upstream commit `90f12f0`), modified and re-architected by Esurugi on 2026-12-08.
