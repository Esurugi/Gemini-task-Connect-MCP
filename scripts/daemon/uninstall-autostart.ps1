# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
& (Join-Path $PSScriptRoot "stop-daemon.ps1")
Unregister-ScheduledTask -TaskName "GeminiAgentMcpDaemon" -Confirm:$false -ErrorAction SilentlyContinue
$startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "GeminiAgentMcpDaemon.lnk"
if (Test-Path $startupLnk) {
  Remove-Item $startupLnk -Force -ErrorAction SilentlyContinue
}
Write-Host "Uninstalled GeminiAgentMcpDaemon."
