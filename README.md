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
    <strong>日本語</strong> | <a href="README.en.md">English</a> | <a href="README.zh-CN.md">中文</a>
  </p>
</div>

**Gemini-task-Connect-MCP** は、Web 版 Gemini（`gemini.google.com` の Task / Chat / SubAgents）や Gemini CLI から、NAT 配下のローカル PC へ安全にアクセスするための **安全境界特化型リモート MCP（Model Context Protocol）ブリッジ** です。Cloudflare Workers（または自己ホスト `workerd`）上のゲートウェイと、3 層物理分離を組み込んだローカル Node.js クライアント（`@gemini-mcp/client`）で構成されます。

### 30 秒でわかる特徴

- **Fail-Closed の 3 層物理分離**：読み取り専用ルート（`--ro-roots`）・隔離書き込みルート（`--rw-roots`）・保護ファイル（`--protected-files`）を物理分離。汎用シェル実行（`run_command` 等）と `delete_file` をサーバー・クライアント双方で撤去しています。
- **100% 公式機能ベースの完全クリーン設計**：Web 版 Gemini の公式「カスタム MCP サーバー接続（Connect to MCP server）」と、人間による手動プロンプト投入・手動操作・手動承認を前提としています。ブラウザ UI の自動操作・自動クリック・認証回避は一切行わず、完了通知は公式 MCP ツール（`notify_task_done`）経由で安全に受け取ります。
- **Windows / macOS / Linux ネイティブ常駐対応**：Node.js `>=22.12.0` の単一バンドル（`packages/client/dist/gemini-mcp.cjs`）と、各 OS 向け常駐スクリプト（タスクスケジューラ / `launchd` / `systemd --user`）を標準同梱しています。
- **AI エージェント向け最短セットアップ**：[`docs/setup-prompt.md`](docs/setup-prompt.md) を手元の AI 開発エージェントへそのまま渡すだけで、OS 判定・ビルド・単体テスト・ゲートウェイ配備・常駐化・E2E 疎通＆拒否テストまで順を追って構築できます。

## 上流プロジェクトへの敬意とライセンス（GPL-3.0-only）

本プロジェクトは、**[XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)**（GPL-3.0-only）の優れたリモート MCP リレー基盤（Cloudflare Workers + Durable Objects SQLite + WebSocket Hibernation + OAuth 2.1 Discovery / PKCE + Web コンソール）に深い敬意を表し、その基盤を出発点として安全運用・自律タスク連携向けに全面再設計した **独立公開プロジェクト** です。

> **GPL-3.0 第 5 条に基づく改変明示・帰属表示**
> - **ベースとした上流プロジェクト**：[XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)（GPL-3.0-only、ベース時点コミット `90f12f0`）
> - **改変者・改変日**：Esurugi（2026-12-08）
> - **ライセンス継承**：本リポジトリは上流の **GNU General Public License v3.0 only (`GPL-3.0-only`)** をそのまま継承・同梱しています（[LICENSE](LICENSE)）。

上流プロジェクトは汎用シェル実行と Go クライアントを中心とした設計ですが、本プロジェクトでは「Web 版 Gemini に安心してローカル作業を任せられる物理境界」を最優先に思想ごと再構築しています。主な再設計ポイントは以下のとおりです。

| 領域 | 主な安全特化・再設計内容 |
| --- | --- |
| **危険ツールの撤去** | `run_command`・`start_background_command`・`reject_command`・`kill_command`・`delete_file` を Worker・クライアント双方から撤去（`MCP_TOOLS` 厳格ホワイトリスト駆動）。 |
| **3 層物理分離** | `--ro-roots` / `--rw-roots`（未指定時は Fail-Closed）・`--protected-files` を導入。`lstat`/`readlink` によるダングリング symlink 脱出防止、NTFS ADS / 末尾ドット空白 / 予約デバイス名 / 大文字小文字を区別しない環境での `.git/HEAD` 小文字バイパス（`head`）遮断、`~/.gemini-mcp` 自己保護、秘密ファイル遮断、安全な `git_readonly`（`--no-ext-diff --no-textconv`）を実装。 |
| **認証と設定の堅牢化** | Worker 側の固定フォールバック署名鍵を廃止し `SESSION_SECRET` を Fail-Closed 化。`wrangler.jsonc` をリポジトリルートへ一本化。部分設定マージ保持と `Gateway Pass` ログマスクを実装。 |
| **運用・常駐・完了通知** | `notify_task_done` / `--webhook-url`（後方互換エイリアス `notify_orca_done` / `--orca-webhook-url`、リダイレクト SSRF 防止付き）、PID ロック、Windows / Linux / macOS 常駐スクリプト（`scripts/daemon/`）、セットアッププロンプト（[`docs/setup-prompt.md`](docs/setup-prompt.md)）を同梱。 |
| **サポート対象クライアント** | 3 層物理分離を備えた **Node.js クライアント（`packages/client/dist/gemini-mcp.cjs`）のみ** を公式サポート。上流由来の Go クライアント（`packages/client-go`）は物理分離を持たないため非推奨・未保守であり、リリースバイナリの配布は行っていません。 |

## アーキテクチャ

```text
Gemini Web / CLI
   │  HTTPS (POST/GET /mcp/<deviceId>, OAuth 2.1 PKCE / Bearer / X-Gateway-Token)
   ▼
Gateway Server (Cloudflare Workers または自己ホスト workerd)
   ├── RegistryHub (SQLite DO)  ── デバイス一覧、clientToken、PBKDF2 管理者パスワード
   ├── RelayHub[deviceId] (SQLite DO + WebSocket Hibernation)
   │      ├── ワークスペース、Diff 履歴、デバイス別 gatewayToken
   │      └── /ws/ui (Web コンソールへのリアルタイム配信)
   └── ASSETS (packages/web 静的バンドル)
          ▲
          │  アウトバウンド WSS (/ws/client, X-Client-Token + X-Device-Id)
          ▼
Local Node.js Client (packages/client/dist/gemini-mcp.cjs)
   └── ~/.gemini-mcp/config.json (0600) ── serverUrl, clientToken, deviceId, mcpUrl, gatewayToken, readOnlyRoots, writableRoots
```

接続されたマシンごとに独立した `deviceId`、専用の `/mcp/<deviceId>` エンドポイント、およびサーバー発行の `gatewayToken` が割り当てられます。Web コンソール側でデバイスパスクードをローテーションすると、接続中のローカルクライアント設定ファイルへ自動同期されます。

## サーバーデプロイ

### 方式 A: Cloudflare Workers（推奨）

#### ワンクリックデプロイ

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Esurugi/Gemini-task-Connect-MCP)

デプロイ時に [.dev.vars.example](.dev.vars.example) で定義された 3 つのシークレット入力を求められます。

- `ADMIN_PASSWORD`：Web コンソールの初期管理者パスワード（デプロイ後に WebUI 内で変更可能）。
- `CLIENT_TOKEN`：ローカルクライアントが WebSocket 登録時に使用する事前共有トークン（`gcli_` プレフィックス付きの長いランダム英数字を推奨）。
- `SESSION_SECRET`：WebUI セッション Cookie および OAuth トークン署名用の HMAC-SHA256 鍵（必須。`SESSION_SECRET` と `ADMIN_PASSWORD` が両方未設定の場合は Fail-Closed で認証を拒否）。

#### Wrangler CLI による手動デプロイ

新規 Worker の初回構築では、先に `npm run deploy` で Worker を作成してから 3 シークレットを投入します（初回デプロイ直後は `SESSION_SECRET` 未設定のため Fail-Closed で安全に待機し、シークレット投入後に認証が有効化されます）：

```bash
npm ci
npm run build
npm run deploy

npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put CLIENT_TOKEN
npx wrangler secret put SESSION_SECRET
```

`npm run deploy` および `npx wrangler deploy` は、リポジトリルートに一本化された [wrangler.jsonc](wrangler.jsonc) を使用し、`@gemini-mcp/shared` と `@gemini-mcp/web` を自動ビルドしたうえで Worker と静的アセットをデプロイします。

### 方式 B: 自己ホスト（VPS / Docker）

Cloudflare アカウントを使わず、オープンソースの `workerd` ランタイム（Wrangler 経由）とローカル SQLite 永続化で Linux / macOS サーバーやコンテナ上に直接ホストすることもできます。

#### VPS 上で直接実行

```bash
npm ci
npm run build -w @gemini-mcp/shared && npm run build -w @gemini-mcp/web

cp .dev.vars.example .dev.vars
# .dev.vars に ADMIN_PASSWORD / CLIENT_TOKEN / SESSION_SECRET を設定

npm run start:server
```

`0.0.0.0:8787` で待ち受け、SQLite Durable Object の状態を `./data` 配下に永続化します。

#### Docker で実行

```bash
cp .dev.vars.example .dev.vars
# .dev.vars にシークレットを設定

docker build -t gemini-task-connect-mcp .
docker run -d \
  --name gemini-task-connect-mcp \
  --restart unless-stopped \
  -p 8787:8787 \
  -v "$(pwd)/data:/app/data" \
  -v "$(pwd)/.dev.vars:/app/.dev.vars:ro" \
  gemini-task-connect-mcp
```

#### リバースプロキシ設定（HTTPS 必須）

Web 版 Gemini はリモート MCP 接続に有効な HTTPS を要求します。ポート `8787` の前段に Caddy / Nginx / Traefik 等を配置し、WebSocket Upgrade と `X-Forwarded-Proto` / `X-Forwarded-Host` ヘッダの転送を有効にしてください。

Caddyfile の最小例：

```caddyfile
mcp.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

## ローカルクライアントのセットアップ（Node.js）

動作要件：**Node.js `>=22.12.0`**（LTS 推奨）。

### 1. クライアントのビルド（またはリリース取得）

ソースからビルドして単体セキュリティテストを実行します：

```bash
npm ci
npm run build
npm test -w @gemini-mcp/client
```

ビルドが成功すると、単一ファイルバンドル `packages/client/dist/gemini-mcp.cjs` が生成されます。ビルド済みの `gemini-mcp.cjs` と `SHA256SUMS.txt` は [GitHub Releases](https://github.com/Esurugi/Gemini-task-Connect-MCP/releases) からも取得できます。

### 2. 初期設定保存（`--save-only`）→ OS ネイティブ常駐起動

初回は **「設定保存（`--save-only`）→ OS 常駐デーモン起動で初回握手・`config.json` 同期 → Gemini Web 登録」** の順で進めると安全です。

1. スコープ境界付きで設定を `~/.gemini-mcp/config.json`（POSIX `0600`）へ保存して即時終了します：

```bash
node packages/client/dist/gemini-mcp.cjs \
  --url "https://your-gateway.example.com" \
  --token "<CLIENT_TOKEN>" \
  --name "workstation" \
  --ro-roots "/path/to/readonly-repo" \
  --rw-roots "/path/to/isolated-sandbox" \
  --save-only
```

2. OS に合わせた同梱スクリプトで常駐登録・即時起動します（初回 WebSocket 接続で `mcpUrl` と `gatewayToken` が `~/.gemini-mcp/config.json` へ自動同期され、`daemon.log` 上の `Gateway Pass` はマスク表示されます）：

- **Windows**：`powershell -ExecutionPolicy Bypass -File scripts/daemon/install-autostart.ps1`（タスクスケジューラ登録＆即時起動。非管理者権限時はスタートアップフォルダへ自動フォールバック）
- **Linux（`systemd --user`）**：`sh scripts/daemon/linux/install-autostart.sh`
- **macOS（`launchd`）**：`sh scripts/daemon/macos/install-autostart.sh`

フォアグラウンドで直接起動したい場合や、カスタム設定ファイル／既存設定の部分更新を行う場合：

```bash
node packages/client/dist/gemini-mcp.cjs
node packages/client/dist/gemini-mcp.cjs --config "/path/to/config.json"
node packages/client/dist/gemini-mcp.cjs init --url "https://your-gateway.example.com" --token "<CLIENT_TOKEN>" --name "server-01"
```

## Gemini 側の接続設定

### Web 版 Gemini（`gemini.google.com`）

ゲートウェイは OAuth 2.1 Discovery（`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`）と PKCE 認可（`/oauth/authorize`, `/oauth/token`）を標準提供しています。

1. Gemini Web のカスタム MCP 接続メニュー（**Connect to MCP server**）を開く。
2. **MCP Server URL** に `https://your-gateway.example.com/mcp/<deviceId>` を入力する。
3. 必要に応じて **Other settings** を開き、WebUI の **Overview** タブ（または `~/.gemini-mcp/config.json`）から以下を入力する：
   - **Client ID（`OAuth Client ID`）**：`<deviceId>`
   - **Client Secret（`OAuth Client Secret`）**：`<DEVICE_GATEWAY_TOKEN>`
4. **Next** を押し、認可画面でデバイスパスクード（`<DEVICE_GATEWAY_TOKEN>`）または WebUI 管理者パスワードを入力して承認する。

> **複数デバイス運用のヒント**：各 `/mcp/<deviceId>` は独立した OAuth Issuer（`/oauth/d/<deviceId>`）を公開しています。同一ドメイン配下の複数デバイスで OAuth トークンをホスト名単位でキャッシュするクライアント（Gemini Web / App 等）を利用する場合は、**WebUI 管理者パスワード**で **"Authorize all devices on this gateway"** にチェックを入れて認可すると、1 つの OAuth トークンで全デバイスへ接続できます（デバイス単位の `<DEVICE_GATEWAY_TOKEN>` は引き続きそのデバイスのみに隔離されます）。

> **運用上の前提（完全ホワイト運用）**：本プロジェクトは Web 版 Gemini の公式カスタム MCP 接続機能のみを前提としており、プロンプト投入・送信・確認承認はすべて人間が手動で行う設計です。ブラウザ自動操作や UI 自動クリックに関するコードは同梱していません。完了通知は公式 MCP ツール `notify_task_done` からローカルのシグナルファイルおよび設定済み Webhook URL へ送信されます。

### Gemini CLI / ゲートウェイ対応クライアント

カスタム HTTP ヘッダを送れるクライアントからは、Bearer または `X-Gateway-Token` で直接接続できます：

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

## セキュリティ設計と物理境界

- **3 層物理分離（Node.js クライアント）**：`readOnlyRoots`（`--ro-roots`・空時は Fail-Closed）と `writableRoots`（`--rw-roots`・空時は Fail-Closed）を物理分離し、`lstat`/`readlink` ベースの安全なパス解決（`resolveRealPathSafe`）でダングリング symlink・親ディレクトリ symlink 脱出を遮断します。Windows NTFS 代替データストリーム（`:`）、末尾ドット・空白、予約デバイス名、大文字小文字を区別しない環境での `.git/HEAD` 小文字バイパス（`head`）も拒否します。
- **自己保護と秘密ファイル遮断**：クライアント自身の状態ディレクトリ（`~/.gemini-mcp`, `config.json`, `leases/`, `jobs/`, `fixed-jobs/`, `fixed-actions.mjs`）は全ツールからアクセス不可です。`.env*`, `.dev.vars*`, `*.pem`, `*.key`, `*.pfx`, `*.p12`, SSH 鍵, `auth.json`, `.credentials.json`, `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc` などの秘密ファイルは読み書きともに遮断されます。
- **保護対象と `--protected-files`**：`.git`, `.githooks`, `.vscode`, `HEAD`/`head`, `soul.md`, `memory.md`, `.gitmodules`, パッケージマニフェスト（`package.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`, `.npmrc`, `.yarnrc.yml`）、および `--protected-files` / `GEMINI_MCP_PROTECTED_FILES` で追加指定したファイルは書き込み領域内であっても二重に保護されます。
- **任意シェル実行の撤去**：`run_command`, `start_background_command`, `reject_command`, `kill_command`, `delete_file` は Worker・クライアント双方で無効化されています。`git_readonly` は `status`・`diff`（`--no-ext-diff --no-textconv`＋秘密ファイル除外）・`log` のみを `shell: false` で実行します。
- **完了通知とプリセット固定実行**：`notify_task_done`（後方互換エイリアス `notify_orca_done`）は `~/.gemini-mcp/jobs` 配下へ原子的に `.done.json` / `.ask.json` を出力し、`--webhook-url` 指定時はリダイレクト SSRF 防止付き（`redirect: "error"`）で POST します。プリセット実行 `start_fixed_job` は既定で無効であり、`--enable-fixed-jobs` または有効な一時リースがある場合にのみ、機密環境変数（`GEMINI_MCP_*` / `ORCA_*`）を除去した子プロセスとして動作します。
- **認証情報保護**：WebUI 管理者パスワードは `RegistryHub` SQLite 内にソルト付き PBKDF2-SHA256 ハッシュとして保存され、パスワード変更時にセッションバージョンを更新して既存 Cookie を無効化します。

## リポジトリ構成

```text
.github/workflows/   3 OS マトリクス CI（Linux/Windows/macOS）および Node.js バンドルリリース
docs/                AI エージェント向けセットアッププロンプト（docs/setup-prompt.md）
packages/
  shared/            共通 TypeScript プロトコル型および MCP ツールスキーマ
  worker/            ゲートウェイルータ、MCP Streamable HTTP、RelayHub & RegistryHub DO
  web/               React + Vite + Tailwind CSS v4 製 Web コンソール
  client/            3 層物理分離付き Node.js/TypeScript クライアント、セキュリティテスト、esbuild バンドル
  client-go/         上流由来の旧 Go クライアント（非推奨・未保守。リリースバイナリ未配布）
scripts/
  daemon/            OS ネイティブ常駐スクリプト（Windows .ps1/.vbs、Linux systemd、macOS launchd）
  e2e-test.mjs       ローカル wrangler dev を用いた E2E 結合テスト
Dockerfile           workerd + ローカル SQLite 永続化による自己ホスト用コンテナ定義
wrangler.jsonc       ワンクリック・CLI・自己ホスト共通の統一 Workers 設定
```

## 開発・テスト

動作要件：**Node.js `>=22.12.0`**（LTS）。

```bash
npm ci
npm run build
npm run typecheck
npm test -w @gemini-mcp/client
```

## ライセンス

本リポジトリのソースコードは **GNU General Public License v3.0 only (`GPL-3.0-only`)** の下で公開されています。詳細は [LICENSE](LICENSE) を参照してください。
上流プロジェクト [XTxiaoting14332/gemini-agent-mcp](https://github.com/XTxiaoting14332/gemini-agent-mcp)（GPL-3.0-only、ベースコミット `90f12f0`）をベースに、Esurugi が 2026-12-08 に安全境界特化・再設計を行いました。
