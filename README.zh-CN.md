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
    <a href="README.md">日本語</a> | <a href="README.en.md">English</a> | <strong>中文</strong>
  </p>
</div>

**Gemini-task-Connect-MCP** 是一个面向安全边界加固的独立远程 MCP（Model Context Protocol）桥接项目，由 Cloudflare Workers（或自托管 `workerd`）网关与内置三层物理隔离的 Node.js 本地客户端（`@gemini-mcp/client`）组成，用于将 Gemini Web（`gemini.google.com` 的 Task / Chat / SubAgents）与 Gemini CLI 安全连接至 NAT 后的本地机器。

### 30 秒快速了解

- **Fail-Closed 三层物理隔离**：物理分离只读根目录（`--ro-roots`）、隔离可写根目录（`--rw-roots`）与保护文件（`--protected-files`），并在服务端与客户端双侧移除通用 Shell（`run_command` 等）和 `delete_file`。
- **100% 基于官方功能的纯净设计**：严格依托 Gemini Web 官方的“连接 MCP 服务器（Connect to MCP server）”功能，以人工手动输入提示词、手动交互和手动批准为前提。不包含任何浏览器 UI 自动操作、自动点击或绕过认证的代码，完成通知统一通过官方 MCP 工具（`notify_task_done`）安全回传。
- **Windows / macOS / Linux 原生常驻**：提供 Node.js `>=22.12.0` 单文件产物（`packages/client/dist/gemini-mcp.cjs`）及三大平台原生常驻脚本（任务计划程序 / `launchd` / `systemd --user`）。
- **AI 代理一键引导配置**：内置配置提示词 [`docs/setup-prompt.md`](docs/setup-prompt.md)（日文），可直接交给本地 AI 编程代理按步骤完成环境检查、构建、安全测试、网关部署、常驻化与端到端边界验证。

## 上游项目致敬与许可证（GPL-3.0-only）

本项目怀着诚挚的敬意，以 **[XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)**（GPL-3.0-only）开创的 Cloudflare Workers + Durable Objects（SQLite + WebSocket Hibernation）+ OAuth 2.1 Discovery/PKCE + Web 控制台架构为基础，面向安全运维与自动化任务场景重新设计并作为 **独立开源项目** 发布。

> **依据 GPL-3.0 第 5 条的修改声明与归属说明**
> - **上游项目**：[XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)（GPL-3.0-only，基于上游提交 `90f12f0`）
> - **修改者与日期**：Esurugi（2026-12-08）
> - **许可证继承**：本项目完整继承并保留 **GNU General Public License v3.0 only (`GPL-3.0-only`)**，详见 [LICENSE](LICENSE)。

| 领域 | 主要安全加固与架构重设计 |
| --- | --- |
| **移除高危工具** | 在 Worker 与客户端双侧移除 `run_command`、`start_background_command`、`reject_command`、`kill_command` 与 `delete_file`（严格基于 `MCP_TOOLS` 白名单分发）。 |
| **三层物理隔离** | 实现 `--ro-roots`、`--rw-roots`（未配置时 Fail-Closed）与 `--protected-files`，集成防悬空符号链接逃逸解析（`lstat`/`readlink`）、NTFS ADS / 末尾点空格 / 保留设备名 / 大小写不敏感环境 `.git/HEAD` 小写绕过（`head`）拦截、`~/.gemini-mcp` 自保护、敏感文件拦截及安全的 `git_readonly`（`--no-ext-diff --no-textconv`）。 |
| **鉴权与配置加固** | 移除 Worker 固定回退签名密钥（`SESSION_SECRET` Fail-Closed），统一至根目录 `wrangler.jsonc`，支持部分配置合并保留与 `Gateway Pass` 日志掩码脱敏。 |
| **常驻脚本与完成通知** | 新增 `notify_task_done` / `--webhook-url`（保留 `notify_orca_done` / `--orca-webhook-url` 兼容别名及 `redirect: "error"` 防 SSRF）、PID 锁、Windows / Linux / macOS 常驻脚本（`scripts/daemon/`）与 [`docs/setup-prompt.md`](docs/setup-prompt.md)。 |
| **受支持客户端** | 仅官方支持内置三层物理隔离的 **Node.js 客户端（`packages/client/dist/gemini-mcp.cjs`）**。上游遗留 Go 客户端（`packages/client-go`）已停止维护且不含物理隔离，不发布任何预编译二进制。 |

## 架构概览

```text
Gemini Web / CLI
   │  HTTPS (POST/GET /mcp/<deviceId>, OAuth 2.1 PKCE / Bearer / X-Gateway-Token)
   ▼
网关服务端 (Cloudflare Workers 或自托管 workerd)
   ├── RegistryHub (SQLite DO)  ── 设备注册表、clientToken、PBKDF2 管理员密码
   ├── RelayHub[deviceId] (SQLite DO + WebSocket Hibernation)
   │      ├── 工作区、Diff 记录、设备 gatewayToken
   │      └── /ws/ui (向 Web 控制台推送实时状态)
   └── ASSETS (packages/web 静态前端)
          ▲
          │  出站 WSS (/ws/client, X-Client-Token + X-Device-Id)
          ▼
本地 Node.js 客户端 (packages/client/dist/gemini-mcp.cjs)
   └── ~/.gemini-mcp/config.json (0600) ── serverUrl, clientToken, deviceId, mcpUrl, gatewayToken, readOnlyRoots, writableRoots
```

每台接入的设备都会获得独立的 `deviceId`、独立的 MCP 地址 `/mcp/<deviceId>` 以及服务端生成的设备访问密码（`gatewayToken`）。在 WebUI 中修改或轮换设备密码时，在线客户端会自动收到同步并更新本地配置文件。

## 服务端部署

### 方式一：部署到 Cloudflare Workers（推荐）

#### 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Esurugi/Gemini-task-Connect-MCP)

部署流程会依据根目录的 [.dev.vars.example](.dev.vars.example) 提示填写以下密钥：

- `ADMIN_PASSWORD`：Web 控制台初始管理员密码（部署后可在 WebUI 设置页修改）。
- `CLIENT_TOKEN`：本地客户端接入并注册设备时使用的预共享令牌（建议使用带 `gcli_` 前缀的长随机字符串）。
- `SESSION_SECRET`：用于签发 WebUI 会话 Cookie 与 OAuth 令牌的 HMAC-SHA256 密钥（必填；若未配置 `SESSION_SECRET` 与 `ADMIN_PASSWORD`，Worker 将 Fail-Closed 拒绝签发）。

#### 使用 Wrangler 手动部署

首次创建全新 Worker 时，请先执行 `npm run deploy` 创建 Worker，再写入 3 个密钥（在 `SESSION_SECRET` 配置完成前 Worker 默认处于安全的 Fail-Closed 拒绝状态）：

```bash
npm ci
npm run build
npm run deploy

npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put CLIENT_TOKEN
npx wrangler secret put SESSION_SECRET
```

`npm run deploy` 与 `npx wrangler deploy` 统一使用根目录的 [wrangler.jsonc](wrangler.jsonc)，会在打包发布 Worker 及静态前端前自动构建 `@gemini-mcp/shared` 与 `@gemini-mcp/web`。

### 方式二：自托管部署（VPS / Docker）

不依赖 Cloudflare 账号，可直接通过 Wrangler 内置开源 `workerd` 运行时与本地 SQLite 持久化部署在 Linux / macOS 服务器或容器中。

#### 在 VPS 上直接运行

```bash
npm ci
npm run build -w @gemini-mcp/shared && npm run build -w @gemini-mcp/web

cp .dev.vars.example .dev.vars
# 编辑 .dev.vars 填写 ADMIN_PASSWORD、CLIENT_TOKEN 与 SESSION_SECRET

npm run start:server
```

服务默认监听 `0.0.0.0:8787`，并将 SQLite Durable Object 状态持久化至 `./data`。

#### 使用 Docker 运行

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars 填写密钥

docker build -t gemini-task-connect-mcp .
docker run -d \
  --name gemini-task-connect-mcp \
  --restart unless-stopped \
  -p 8787:8787 \
  -v "$(pwd)/data:/app/data" \
  -v "$(pwd)/.dev.vars:/app/.dev.vars:ro" \
  gemini-task-connect-mcp
```

#### 反向代理说明（必须使用 HTTPS）

Gemini Web 要求远程 MCP 服务必须通过 HTTPS 访问。请在 `8787` 端口前配置 Caddy、Nginx 或 Traefik，启用 WebSocket Upgrade 并透传 `X-Forwarded-Proto` / `X-Forwarded-Host`。

Caddyfile 示例：

```caddyfile
mcp.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

## 客户端使用（Node.js）

需要 **Node.js `>=22.12.0`**（推荐 LTS）。

### 1. 构建或下载 Node.js 客户端单文件

从源码构建并运行安全单元测试：

```bash
npm ci
npm run build
npm test -w @gemini-mcp/client
```

构建后会在 `packages/client/dist/gemini-mcp.cjs` 生成单文件产物。[GitHub Releases](https://github.com/Esurugi/Gemini-task-Connect-MCP/releases) 同样发布预打包的 `gemini-mcp.cjs` 及 `SHA256SUMS.txt`。

### 2. 首次配置（`--save-only`）与系统原生常驻启动

推荐顺序：**保存配置（`--save-only`）→ 启动系统原生常驻服务（完成首次握手并同步 `mcpUrl` 与 `gatewayToken`）→ 在 Gemini Web 注册**。

1. 写入作用域配置并立即退出：

```bash
node packages/client/dist/gemini-mcp.cjs \
  --url "https://your-gateway.example.com" \
  --token "<CLIENT_TOKEN>" \
  --name "workstation" \
  --ro-roots "/path/to/readonly-repo" \
  --rw-roots "/path/to/isolated-sandbox" \
  --save-only
```

2. 使用仓库内置脚本注册并立即启动系统原生常驻服务（POSIX 下 `~/.gemini-mcp/config.json` 权限为 `0600`，`daemon.log` 中 `Gateway Pass` 自动脱敏）：

- **Windows**：`powershell -ExecutionPolicy Bypass -File scripts/daemon/install-autostart.ps1`（注册并立即启动计划任务，非管理员权限自动回退至启动文件夹）
- **Linux（`systemd --user`）**：`sh scripts/daemon/linux/install-autostart.sh`
- **macOS（`launchd`）**：`sh scripts/daemon/macos/install-autostart.sh`

也可以前台直接运行、指定自定义配置文件或部分更新配置：

```bash
node packages/client/dist/gemini-mcp.cjs
node packages/client/dist/gemini-mcp.cjs --config "/path/to/config.json"
node packages/client/dist/gemini-mcp.cjs init --url "https://your-gateway.example.com" --token "<CLIENT_TOKEN>" --name "server-01"
```

## Gemini MCP 连接配置

### Gemini Web（`gemini.google.com`）

网关内置 OAuth 2.1 发现端点（`/.well-known/oauth-protected-resource`、`/.well-known/oauth-authorization-server`）与 PKCE 授权流程（`/oauth/authorize`、`/oauth/token`）：

1. 在 Gemini Web 中打开 **Connect to MCP server**。
2. 填写 **MCP Server URL**：`https://your-gateway.example.com/mcp/<deviceId>`。
3. 展开 **Other settings**（若使用动态注册可留空，或从 WebUI **Overview** / `~/.gemini-mcp/config.json` 复制）：
   - **Client ID（`OAuth Client ID`）**：`<deviceId>`
   - **Client Secret（`OAuth Client Secret`）**：`<DEVICE_GATEWAY_TOKEN>`
4. 点击 **Next**，在授权页使用设备密码（`<DEVICE_GATEWAY_TOKEN>`）或 WebUI 管理员密码完成授权。

> **多设备提示**：每个 `/mcp/<deviceId>` 均暴露独立的 OAuth Issuer（`/oauth/d/<deviceId>`）。若客户端按域名缓存 OAuth 令牌（如 Gemini Web / App），可使用 **WebUI 管理员密码** 并勾选 **"Authorize all devices on this gateway"**，使单一 OAuth 令牌覆盖同网关下的全部设备（单设备 `<DEVICE_GATEWAY_TOKEN>` 仍严格隔离）。

> **纯净运行前提（仅使用官方功能）**：本项目完全基于 Gemini Web 官方自定义 MCP 连接功能，提示词粘贴、发送与授权确认均由用户手动完成；仓库内不包含任何浏览器自动化或界面自动点击脚本。任务完成通知仅通过官方 MCP 工具 `notify_task_done` 写入本地信号文件或投递至已配置的 `--webhook-url`。

### Gemini CLI / 自定义请求头客户端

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

## 安全模型与物理边界

- **三层物理隔离（Node.js 客户端）**：通过 `lstat`/`readlink` 防悬空符号链接逃逸解析（`resolveRealPathSafe`）严格隔离 `readOnlyRoots`（`--ro-roots`，空时 Fail-Closed）与 `writableRoots`（`--rw-roots`，空时 Fail-Closed）；拒绝 Windows NTFS ADS（`:`）、末尾点/空格、保留设备名及大小写不敏感环境下的 `.git/HEAD`（`head`）绕过。
- **自保护与敏感文件拦截**：客户端状态目录（`~/.gemini-mcp`、`config.json`、`leases/`、`jobs/`、`fixed-jobs/`、`fixed-actions.mjs`）对所有工具完全不可访问；`.env*`、`.dev.vars*`、`*.pem`、`*.key`、`*.pfx`、`*.p12`、SSH 密钥、`auth.json`、`.credentials.json`、`.npmrc`、`.netrc`、`.git-credentials`、`.pypirc` 读写全拦截。
- **写入保护目标与 `--protected-files`**：`.git`、`.githooks`、`.vscode`、`HEAD`/`head`、`soul.md`、`memory.md`、`.gitmodules`、包清单（`package.json`、`package-lock.json`、`pnpm-lock.yaml`、`yarn.lock`、`bun.lock`、`bun.lockb`、`.npmrc`、`.yarnrc.yml`）及 `--protected-files` / `GEMINI_MCP_PROTECTED_FILES` 指定的自定义文件在可写目录内亦双重禁止写入。
- **禁用任意 Shell 执行**：`run_command`、`start_background_command`、`reject_command`、`kill_command`、`delete_file` 在服务端与客户端均已禁用；`git_readonly` 仅允许 `status`、`diff`（`--no-ext-diff --no-textconv` 并排除敏感文件）与 `log`（`shell: false`）。
- **完成通知与固定预设任务**：`notify_task_done`（别名 `notify_orca_done`）向 `~/.gemini-mcp/jobs` 原子写入 `.done.json` / `.ask.json`，配置 `--webhook-url` 时附带 `redirect: "error"` 防 SSRF 投递；`start_fixed_job` 默认关闭，仅在启用 `--enable-fixed-jobs` 或存在有效临时租约时剥离敏感环境变量运行。
- **凭据存储**：WebUI 管理员密码以加盐 PBKDF2-SHA256 哈希保存于 `RegistryHub` SQLite；修改密码会递增版本号并立即失效旧会话 Cookie。

## 仓库目录结构

```text
.github/workflows/   三平台 CI 验证（Linux/Windows/macOS）与 Node.js 单文件发布流程
docs/                AI 代理配置提示词（docs/setup-prompt.md）
packages/
  shared/            共享 TypeScript 协议类型与 MCP 工具 Schema
  worker/            网关路由、MCP Streamable HTTP 处理、RelayHub & RegistryHub DO
  web/               React + Vite + Tailwind CSS v4 Web 控制台
  client/            三层物理隔离 Node.js/TypeScript 客户端、安全测试与 esbuild 打包
  client-go/         上游遗留 Go 客户端（已停止维护，不发布预编译二进制）
scripts/
  daemon/            三大平台原生常驻脚本（Windows .ps1/.vbs、Linux systemd、macOS launchd）
  e2e-test.mjs       本地 wrangler dev 端到端集成测试
Dockerfile           基于 workerd 与本地 SQLite 持久化的自托管容器镜像
wrangler.jsonc       一键部署、CLI 与自托管统一的根目录 Workers 配置
```

## 开发与测试

环境要求：**Node.js `>=22.12.0`**（LTS）。

```bash
npm ci
npm run build
npm run typecheck
npm test -w @gemini-mcp/client
```

## 许可证

本项目源代码采用 **GNU General Public License v3.0 only (`GPL-3.0-only`)** 开源，详见 [LICENSE](LICENSE)。
基于上游项目 [XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)（GPL-3.0-only，上游提交 `90f12f0`），由 Esurugi 于 2026-12-08 进行安全边界特化与架构重设计。
