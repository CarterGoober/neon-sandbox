# Starts the Neon Sandbox host at boot, as SYSTEM, so an unattended Windows
# reboot cannot leave the game server sitting at the login screen.
#
# Right-click this file and choose "Run with PowerShell", or open an
# Administrator PowerShell and run:
#     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-boot-task.ps1
#
# Administrator rights are required: only an elevated shell can register a task
# that runs as SYSTEM.
#
# Exit 0 means the boot task is installed and serving. Exit 1 means it is not:
# the script either changed nothing, or rolled back to the normal user host and
# tells you which.
#
# The order matters and is deliberate:
#   1. Node is resolved and the task registered before anything is stopped, so a
#      missing Node or a blocked policy changes nothing at all.
#   2. The bridge log position is taken BEFORE the task starts. The bridge logs
#      "room ... relaying to" in the same second the server answers /health, so
#      a mark taken afterwards would always be past it and every run would
#      think the bridge had failed.
#   3. The host that is running now is stopped only once the task exists, and
#      the script waits for /health to stop answering before starting the task,
#      so a lingering old server cannot be mistaken for the new one.
#   4. /health AND the bridge line must both appear, or the task is unregistered
#      and the normal user host is started again.
#
# Undo later:
#     Unregister-ScheduledTask -TaskName 'Neon Sandbox Host' -Confirm:$false
#     and rename the .lnk.old in the Startup folder back to .lnk
$ErrorActionPreference = 'Stop'
$taskName = 'Neon Sandbox Host'
$root = Split-Path -Parent $PSScriptRoot
# Derived from the host folder rather than $env:APPDATA/$env:LOCALAPPDATA, so
# running this as a different administrator still targets the right profile.
$ownerProfile = Split-Path -Parent $root
$startupShortcut = Join-Path $ownerProfile 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\Neon Sandbox Host.lnk'
$lockFile = Join-Path $ownerProfile 'AppData\Local\NeonSandbox\relay-host.pid'
$logFile = Join-Path $root 'logs\relay-host.log'
$healthUrl = 'http://127.0.0.1:8080/health'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Output 'This needs an Administrator PowerShell. Right-click Start, open Terminal (Admin), and run:'
  Write-Output ('    powershell -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"')
  exit 1
}

function Resolve-Node {
  # The Freebuff bundled binary is what this machine runs; there is no
  # system-wide Node here. Newest bundled version wins, so a Freebuff update
  # that ships a newer Node keeps working. $env:ProgramFiles covers an install.
  $bundled = @(
    Get-ChildItem (Join-Path $ownerProfile '.freebuff\tools') -Directory -Filter 'node-v*' -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' }
  )
  foreach ($candidate in ($bundled + (Join-Path $env:ProgramFiles 'nodejs\node.exe'))) {
    if ($candidate -and (Test-Path $candidate)) { return $candidate }
  }
  return $null
}

function Get-Health {
  try { return (Invoke-WebRequest -UseBasicParsing $healthUrl -TimeoutSec 4).Content }
  catch { return $null }
}

function Wait-Healthy([int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Get-Health) { return $true }
    Start-Sleep -Seconds 2
  }
  return $false
}

# After the old host is stopped, its port can answer for a moment. Starting the
# task before it goes quiet risks reading the old server's answer as success.
function Wait-Down([int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (-not (Get-Health)) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

function Get-LogMark {
  if (Test-Path $logFile) { return (Get-Item $logFile).Length }
  return 0
}

# Only the bridge logs this once its Supabase channel is joined, so it proves the
# SYSTEM-run process has real outbound network access; /health proves only that
# the local server started.
function Wait-Bridge([int]$mark, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Path $logFile) {
      $text = Get-Content $logFile -Raw
      # A rotated or recreated log is shorter than the mark; read it whole then.
      $tail = if ($text.Length -gt $mark) { $text.Substring($mark) } else { $text }
      if ($tail -match '\[bridge\] room \S+ on https?://\S+, relaying to') { return $true }
    }
    Start-Sleep -Seconds 2
  }
  return $false
}

function Hide-StartupShortcut {
  if (Test-Path $startupShortcut) {
    Move-Item $startupShortcut ($startupShortcut + '.old') -Force
    Write-Output 'renamed the login-only Startup shortcut to .old'
  }
}

function Stop-ListeningProcesses {
  if (Test-Path $lockFile) {
    $supervisor = (Get-Content $lockFile -Raw).Trim()
    if ($supervisor -match '^\d+$') {
      Write-Output "stopping the running host (pid $supervisor)"
      & taskkill /PID $supervisor /T /F 2>&1 | Out-Null
    }
  }
  Start-Sleep -Seconds 2
  foreach ($conn in (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue)) {
    Write-Output "port 8080 still held by pid $($conn.OwningProcess); stopping it"
    & taskkill /PID $conn.OwningProcess /T /F 2>&1 | Out-Null
  }
}

function Start-UserHost {
  Start-Process -FilePath 'cmd.exe' `
    -ArgumentList '/c', ('"' + (Join-Path $root 'start-online.cmd') + '"') `
    -WorkingDirectory $root -WindowStyle Minimized
}

$node = Resolve-Node
if (-not $node) {
  Write-Output 'No node.exe found in .freebuff\tools or Program Files\nodejs.'
  Write-Output 'Install Node.js 22, or point this at the binary you use, and run it again.'
  exit 1
}
Write-Output "node: $node"
Write-Output "host: $root"

$existingTask = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existingTask -and (Get-Health)) {
  # Already installed and serving: change nothing. This is the re-run case, and
  # stopping anything here would only risk the working host.
  Write-Output "already installed and serving: $(Get-Health)"
  Hide-StartupShortcut
  exit 0
}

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
Write-Output "registered '$taskName' (at startup, SYSTEM)"

# A task that is already registered but not serving has to stop first, or its
# own supervisor would restart the server behind our back.
if ($existingTask) {
  Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 3
}
Stop-ListeningProcesses
if (-not (Wait-Down 25)) {
  Write-Output 'something is still answering on 8080 and could not be stopped; the task was left registered but not started.'
  exit 1
}

# Taken before the task starts, because the bridge logs at the same moment the
# server starts answering.
$mark = Get-LogMark
Start-ScheduledTask -TaskName $taskName
Write-Output 'task started; waiting for /health...'
$healthy = Wait-Healthy 60
if ($healthy) { Write-Output "HEALTH: $(Get-Health)" }

Write-Output 'waiting for the bridge to join its channel...'
$bridged = if ($healthy) { Wait-Bridge $mark 45 } else { $false }
Write-Output "bridge joined: $bridged"

if ($healthy -and $bridged) {
  Hide-StartupShortcut
  Write-Output ''
  Write-Output 'Done. The host now starts at boot with no login. To undo:'
  Write-Output "    Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
  Write-Output '    rename Neon Sandbox Host.lnk.old back to .lnk in the Startup folder'
  exit 0
}

Write-Output ''
Write-Output 'the boot task did not come up cleanly; rolling back to the normal host'
Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
if (Test-Path ($startupShortcut + '.old')) {
  Move-Item ($startupShortcut + '.old') $startupShortcut -Force
  Write-Output 'restored the Startup shortcut'
}
Start-UserHost
if (Wait-Healthy 60) {
  Write-Output "rolled back: the normal host is serving again - $(Get-Health)"
  Write-Output 'The boot task is NOT installed, so a reboot still needs someone to log in.'
} else {
  Write-Output 'ROLLBACK FAILED: nothing is answering on 8080. Start start-online.cmd by hand and'
  Write-Output 'read logs\relay-host.log.'
}
exit 1
