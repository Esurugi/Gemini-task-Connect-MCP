# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
$taskName = "GeminiAgentMcpDaemon"
$pidFile = Join-Path $HOME ".gemini-mcp\gemini-mcp.pid"

Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (Test-Path $pidFile) {
  $pidVal = (Get-Content $pidFile -Raw).Trim()
  if ($pidVal -match '^\d+$') {
    Stop-Process -Id ([int]$pidVal) -Force -ErrorAction SilentlyContinue
  }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
Write-Host "Stopped $taskName."
