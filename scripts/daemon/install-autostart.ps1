# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
# Changes: Added immediate Start-ScheduledTask after registration and automatic Startup folder fallback
# when non-administrator users encounter Access Denied (0x80070005) on AtLogOn task registration.
$ErrorActionPreference = "Stop"
$taskName = "GeminiAgentMcpDaemon"
$vbsPath = Join-Path $PSScriptRoot "run-daemon.vbs"

$registered = $false
try {
  $action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "//B //Nologo `"$vbsPath`""
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -StartWhenAvailable

  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  $registered = $true
} catch {
  Write-Warning "Scheduled Task registration failed (likely non-admin 0x80070005): $($_.Exception.Message)"
  Write-Host "Falling back to per-user Startup folder shortcut..."
  $startupDir = [Environment]::GetFolderPath("Startup")
  $lnkPath = Join-Path $startupDir "$taskName.lnk"
  $wsh = New-Object -ComObject WScript.Shell
  $shortcut = $wsh.CreateShortcut($lnkPath)
  $shortcut.TargetPath = "wscript.exe"
  $shortcut.Arguments = "//B //Nologo `"$vbsPath`""
  $shortcut.WorkingDirectory = $PSScriptRoot
  $shortcut.WindowStyle = 7
  $shortcut.Save()
  Start-Process -FilePath "wscript.exe" -ArgumentList @("//B", "//Nologo", "`"$vbsPath`"") -WindowStyle Hidden
  Write-Host "Installed Startup shortcut '$lnkPath' and started daemon immediately."
  Write-Host "Note: For automatic restart-on-failure via Task Scheduler, re-run this script in an elevated PowerShell."
}

if ($registered) {
  Start-ScheduledTask -TaskName $taskName
  Write-Host "Registered and started scheduled task '$taskName' (wscript hidden, AtLogOn, RestartCount=3, MultipleInstances=IgnoreNew)."
}
