# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
param(
  [Parameter(Mandatory = $false)]
  [string]$WebhookUrl
)
$ErrorActionPreference = "Stop"

if (-not $WebhookUrl) {
  $WebhookUrl = Read-Host "Paste Webhook URL (from Copy URL)"
}
$WebhookUrl = $WebhookUrl.Trim()
if (-not $WebhookUrl) {
  throw "Webhook URL cannot be empty."
}

$nodeExe = $null
$cmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
  $nodeExe = $cmd.Source
}
if (-not $nodeExe) {
  $nodeCandidates = @(
    (Join-Path $env:APPDATA "fnm\aliases\default\node.exe"),
    (Join-Path $env:LOCALAPPDATA "Volta\bin\node.exe"),
    "C:\Program Files\nodejs\node.exe"
  )
  $nodeExe = $nodeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
}
if (-not $nodeExe) {
  throw "node.exe not found"
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$entry = Join-Path $repoRoot "packages\client\dist\gemini-mcp.cjs"
& $nodeExe $entry --webhook-url $WebhookUrl --save-only
if ($LASTEXITCODE -ne 0) {
  throw "Failed to save webhookUrl (exit $LASTEXITCODE)"
}

& (Join-Path $PSScriptRoot "stop-daemon.ps1")
$task = Get-ScheduledTask -TaskName "GeminiAgentMcpDaemon" -ErrorAction SilentlyContinue
if ($task) {
  Start-ScheduledTask -TaskName "GeminiAgentMcpDaemon"
} else {
  $vbsPath = Join-Path $PSScriptRoot "run-daemon.vbs"
  Start-Process -FilePath "wscript.exe" -ArgumentList @("//B", "//Nologo", "`"$vbsPath`"") -WindowStyle Hidden
}
Start-Sleep -Seconds 3
& (Join-Path $PSScriptRoot "status-autostart.ps1")

$cfgPath = Join-Path $HOME ".gemini-mcp\config.json"
$cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$whUrl = if ($cfg.webhookUrl) { $cfg.webhookUrl } else { $cfg.orcaWebhookUrl }
$whHost = if ($whUrl) { ([uri]$whUrl).Host } else { "none" }
Write-Host "Config Check: has_clientToken=$([bool]$cfg.clientToken) has_webhookUrl=$([bool]$whUrl) webhookHost=$whHost roCount=$($cfg.readOnlyRoots.Count) rwCount=$($cfg.writableRoots.Count)"
