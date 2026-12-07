# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
$taskName = "GeminiAgentMcpDaemon"
$pidFile = Join-Path $HOME ".gemini-mcp\gemini-mcp.pid"
$logFile = Join-Path $HOME ".gemini-mcp\daemon.log"
$startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "$taskName.lnk"

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  $info = Get-ScheduledTaskInfo -TaskName $taskName
  Write-Host "ScheduledTask: $taskName | State=$($task.State) | LastResult=$($info.LastTaskResult) | LastRun=$($info.LastRunTime)"
} elseif (Test-Path $startupLnk) {
  Write-Host "Autostart: Startup folder shortcut ($startupLnk)"
} else {
  Write-Host "ScheduledTask: $taskName (NOT REGISTERED)"
}

if (Test-Path $pidFile) {
  $pidVal = (Get-Content $pidFile -Raw).Trim()
  $proc = Get-Process -Id ([int]$pidVal) -ErrorAction SilentlyContinue
  Write-Host "PID Lock: $pidVal | Alive=$([bool]$proc)"
} else {
  Write-Host "PID Lock: none"
}

if (Test-Path $logFile) {
  Write-Host "--- daemon.log (tail 15) ---"
  Get-Content $logFile -Tail 15 | ForEach-Object { $_ -replace '(Gateway Pass\s*:\s*)\S+', '$1[REDACTED]' }
}
