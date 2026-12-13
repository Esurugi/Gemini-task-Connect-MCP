param(
  [Parameter(Mandatory = $false)]
  [string]$WebhookUrl
)
$ErrorActionPreference = "Stop"

if (-not $WebhookUrl) {
  $WebhookUrl = Read-Host "Paste Orca Webhook URL (from Copy URL)"
}
$WebhookUrl = $WebhookUrl.Trim()
if (-not $WebhookUrl) {
  throw "Webhook URL cannot be empty."
}

$nodeCandidates = @(
  (Join-Path $env:APPDATA "fnm\aliases\default\node.exe"),
  "C:\Program Files\nodejs\node.exe"
)
$nodeExe = $nodeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $nodeExe) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $nodeExe = $cmd.Source }
}
if (-not $nodeExe) {
  throw "node.exe not found"
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$entry = Join-Path $repoRoot "packages\client\dist\gemini-mcp.cjs"
& $nodeExe $entry --orca-webhook-url $WebhookUrl --save-only
if ($LASTEXITCODE -ne 0) {
  throw "Failed to save orcaWebhookUrl (exit $LASTEXITCODE)"
}

& (Join-Path $PSScriptRoot "stop-daemon.ps1")
Start-ScheduledTask -TaskName "GeminiAgentMcpDaemon"
Start-Sleep -Seconds 3
& (Join-Path $PSScriptRoot "status-autostart.ps1")

$cfgPath = Join-Path $HOME ".gemini-mcp\config.json"
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$whHost = if ($cfg.orcaWebhookUrl) { ([uri]$cfg.orcaWebhookUrl).Host } else { "none" }
Write-Host "Config Check: has_clientToken=$([bool]$cfg.clientToken) has_orcaWebhookUrl=$([bool]$cfg.orcaWebhookUrl) webhookHost=$whHost roCount=$($cfg.readOnlyRoots.Count) rwCount=$($cfg.writableRoots.Count)"
