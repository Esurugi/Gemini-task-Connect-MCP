& (Join-Path $PSScriptRoot "stop-daemon.ps1")
Unregister-ScheduledTask -TaskName "GeminiAgentMcpDaemon" -Confirm:$false -ErrorAction SilentlyContinue
Write-Host "Uninstalled GeminiAgentMcpDaemon."
