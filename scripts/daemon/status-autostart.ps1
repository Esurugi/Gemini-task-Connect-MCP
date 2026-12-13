$taskName = "GeminiAgentMcpDaemon"
$pidFile = Join-Path $HOME ".gemini-mcp\gemini-mcp.pid"
$logFile = Join-Path $HOME ".gemini-mcp\daemon.log"

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
  $info = Get-ScheduledTaskInfo -TaskName $taskName
  Write-Host "ScheduledTask: $taskName | State=$($task.State) | LastResult=$($info.LastTaskResult) | LastRun=$($info.LastRunTime)"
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
  Get-Content $logFile -Tail 15
}
