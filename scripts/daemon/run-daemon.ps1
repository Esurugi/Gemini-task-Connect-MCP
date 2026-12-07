# Modified by Esurugi on 2026-12-08 based on XTxiaoting14332/gemini-agent-mcp (GPL-3.0-only).
# Changes: Prioritized PATH lookup (Get-Command node) before fixed Node installation paths.
$ErrorActionPreference = "Stop"
$configDir = Join-Path $HOME ".gemini-mcp"
New-Item -ItemType Directory -Force -Path $configDir | Out-Null
$logFile = Join-Path $configDir "daemon.log"
$prevLog = Join-Path $configDir "daemon.log.1"

if ((Test-Path $logFile) -and ((Get-Item $logFile).Length -gt 1048576)) {
  Move-Item -Path $logFile -Destination $prevLog -Force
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
  throw "node.exe not found in PATH or standard installation directories"
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$entry = Join-Path $repoRoot "packages\client\dist\gemini-mcp.cjs"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
[System.IO.File]::AppendAllText($logFile, "[$ts] Starting gemini-mcp daemon via $nodeExe`r`n", $utf8NoBom)

# Run via ProcessStartInfo + cmd.exe redirection so PowerShell 5.1 does not turn
# Node stderr (console.warn / console.error) into a terminating NativeCommandError
# under $ErrorActionPreference = "Stop" or mix UTF-16LE into daemon.log.
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = if ($env:ComSpec) { $env:ComSpec } else { "cmd.exe" }
$psi.Arguments = "/d /s /c `"`"$nodeExe`" `"$entry`" >> `"$logFile`" 2>&1`""
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$proc = [System.Diagnostics.Process]::Start($psi)
$proc.WaitForExit()
$code = $proc.ExitCode

$tsEnd = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
[System.IO.File]::AppendAllText($logFile, "[$tsEnd] Exited with code $code`r`n", $utf8NoBom)
exit $code
