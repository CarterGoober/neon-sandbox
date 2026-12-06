# Starts the Neon Sandbox host at boot, as SYSTEM, so an unattended Windows
# reboot cannot leave the game server sitting at the login screen.
#
# Right-click this file and choose "Run with PowerShell" - or, if that closes
# before you can read it, open an Administrator PowerShell and run:
#     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-boot-task.ps1
#
# It needs administrator rights because only an elevated shell can register a
# task that runs as SYSTEM. Everything it changes is listed at the end so it can
# be undone:
#     Unregister-ScheduledTask -TaskName 'Neon Sandbox Host' -Confirm:$false
#     and rename the Startup shortcut back from .old if you ever want the old way.
$ErrorActionPreference = 'Stop'
$taskName = 'Neon Sandbox Host'
$root = Split-Path -Parent $PSScriptRoot

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Output 'This needs an Administrator PowerShell. Right-click Start, open Terminal (Admin), and run:'
  Write-Output ('    powershell -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"')
  exit 1
}

# Node the host will run under. The Freebuff bundled binary is the one this
# machine already uses; a system-wide install is the fallback.
$node = $null
foreach ($candidate in @(
  (Join-Path $env:USERPROFILE '.freebuff\tools\node-v22.23.5-win-x64\node.exe'),
  'C:\Program Files\nodejs\node.exe'
)) {
  if (Test-Path $candidate) { $node = $candidate; break }
}
if (-not $node) {
  Write-Output 'No node.exe found. Install Node.js 22 and run this again.'
  exit 1
}
Write-Output "node: $node"
Write-Output "host: $root"

# One host only: stop the supervisor that is running now, so the port is free
# and the task becomes the single owner of 8080.
$lock = Join-Path $env:LOCALAPPDATA 'NeonSandbox\relay-host.pid'
if (Test-Path $lock) {
  $supervisor = (Get-Content $lock -Raw).Trim()
  if ($supervisor -match '^\d+$') {
    Write-Output "stopping the running host (pid $supervisor)"
    & taskkill /PID $supervisor /T /F 2>&1 | Out-Null
  }
}
Start-Sleep -Seconds 2
foreach ($conn in (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue)) {
  & taskkill /PID $conn.OwningProcess /T /F 2>&1 | Out-Null
}
Start-Sleep -Seconds 2

# The task itself: at boot, as SYSTEM (a normal user task cannot start before
# someone logs in, and "do not store password" tasks have no network access for
# the relay bridge). No execution time limit, restart on failure.
$action = New-ScheduledTaskAction -Execute $node `
  -Argument ('"' + (Join-Path $root 'scripts\relay-host.mjs') + '"') `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
  -Principal $principal -Settings $settings -Force | Out-Null
Write-Output "registered task '$taskName' (at startup, SYSTEM)"

# The Startup-folder shortcut only runs after an interactive logon, and a second
# copy of the host would fight this one for port 8080. Keep it as .old.
$shortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\Neon Sandbox Host.lnk'
if (Test-Path $shortcut) {
  Move-Item $shortcut ($shortcut + '.old') -Force
  Write-Output 'renamed the login-only Startup shortcut to .old'
}

Start-ScheduledTask -TaskName $taskName
Write-Output 'started; waiting for /health...'
$healthy = $false
foreach ($attempt in 1..20) {
  Start-Sleep -Seconds 2
  try {
    $health = (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8080/health' -TimeoutSec 5).Content
    Write-Output "HEALTH: $health"
    $healthy = $true
    break
  } catch {
    # still starting
  }
}
if (-not $healthy) {
  Write-Output 'The task started but /health never answered. Check logs\relay-host.log.'
  exit 1
}

Write-Output ''
Write-Output 'Done. To undo:'
Write-Output "    Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
Write-Output '    rename the .lnk.old file in your Startup folder back to .lnk'
