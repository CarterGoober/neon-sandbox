# Starts the Neon Sandbox host at boot, as SYSTEM, so an unattended Windows
# reboot cannot leave the game server sitting at the login screen.
#
# Right-click this file and choose "Run with PowerShell", or open an
# Administrator PowerShell and run:
#     powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-boot-task.ps1
#
# Administrator rights are required: only an elevated shell can register a task
# that runs as SYSTEM. The script is written to fail back, not to fail silent:
#
#   1. it resolves Node and registers the task BEFORE stopping anything, so a
#      missing Node or a blocked policy changes nothing;
#   2. it then stops the host that is running now, starts the task, and waits
#      for BOTH /health and the bridge's "room ... relaying to" log line, which
#      is the proof that SYSTEM really does have network access;
#   3. if either check fails it unregisters the task and restarts the normal
#      user host, so the machine does not end up with nothing running.
#
# Undo later:
#     Unregister-ScheduledTask -TaskName 'Neon Sandbox Host' -Confirm:$false
#     and rename the .lnk.old in the Startup folder back to .lnk
$ErrorActionPreference = 'Stop'
$taskName = 'Neon Sandbox Host'
$root = Split-Path -Parent $PSScriptRoot
# Derived from the host folder, not from $env:APPDATA/$env:LOCALAPPDATA, so
# running this as a different administrator still touches the right profile.
$ownerProfile = Split-Path -Parent $root
$startupShortcut = Join-Path $ownerProfile 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\Neon Sandbox Host.lnk'
$lockFile = Join-Path $ownerProfile 'AppData\Local\NeonSandbox\relay-host.pid'
$logFile = Join-Path $root 'logs\relay-host.log'

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator
)
if (-not $isAdmin) {
  Write-Output 'This needs an Administrator PowerShell. Right-click Start, open Terminal (Admin), and run:'
  Write-Output ('    powershell -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '"')
  exit 1
}

# --- Node, resolved before anything is stopped -----------------------------
# The Freebuff bundled binary is what this machine already runs (there is no
# system-wide Node here). Newest bundled version wins, so a Freebuff update that
# adds a newer Node keeps working.
$node = $null
$bundled = @(
  Get-ChildItem (Join-Path $ownerProfile '.freebuff\tools') -Directory -Filter 'node-v*' -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName 'node.exe' }
)
foreach ($candidate in ($bundled + (Join-Path $env:ProgramFiles 'nodejs\node.exe'))) {
  if ($candidate -and (Test-Path $candidate)) { $node = $candidate; break }
}
if (-not $node) {
  Write-Output 'No node.exe found in .freebuff\tools or Program Files\nodejs.'
  Write-Output 'Install Node.js 22, or point this at the binary you use, and run it again.'
  exit 1
}
Write-Output "node: $node"
Write-Output "host: $root"

function Get-Health {
  try { return (Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8080/health' -TimeoutSec 4).Content }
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

# The bridge only logs this once its Supabase channel is actually joined, so it
# proves the SYSTEM-run process has working outbound network access - /health
# alone would only prove the local server started.
function Wait-Bridge([int]$seconds) {
  $mark = 0
  if (Test-Path $logFile) { $mark = (Get-Item $logFile).Length }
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

function Start-UserHost {
  Start-Process -FilePath 'cmd.exe' `
    -ArgumentList '/c', ('"' + (Join-Path $root 'start-online.cmd') + '"') `
    -WorkingDirectory $root -WindowStyle Minimized
}

# --- 1. register (nothing stopped yet) -------------------------------------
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

# --- 2. hand the port over --------------------------------------------------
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
Start-Sleep -Seconds 2

# --- 3. start and prove it --------------------------------------------------
Start-ScheduledTask -TaskName $taskName
Write-Output 'task started; waiting for /health...'
$healthy = Wait-Healthy 60
if ($healthy) {
  Write-Output "HEALTH: $(Get-Health)"
  Write-Output 'waiting for the bridge to join its channel...'
} else {
  Write-Output 'the task never answered /health'
}
$bridged = if ($healthy) { Wait-Bridge 45 } else { $false }
Write-Output "bridge joined: $bridged"

if ($healthy -and $bridged) {
  # The boot task owns the host now. The Startup shortcut would start a second
  # copy at the next logon, and the single-instance lock lives in a per-user
  # path, so the SYSTEM copy would not be seen: keep the shortcut out of the way.
  if (Test-Path $startupShortcut) {
    Move-Item $startupShortcut ($startupShortcut + '.old') -Force
    Write-Output 'renamed the login-only Startup shortcut to .old'
  }
  Write-Output ''
  Write-Output 'Done. The host now starts at boot with no login. To undo:'
  Write-Output "    Unregister-ScheduledTask -TaskName '$taskName' -Confirm:`$false"
  Write-Output '    rename Neon Sandbox Host.lnk.old back to .lnk in the Startup folder'
  exit 0
}

# --- 4. roll back -----------------------------------------------------------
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
} else {
  Write-Output 'ROLLBACK FAILED: nothing is answering on 8080. Start start-online.cmd by hand and'
  Write-Output 'read logs\relay-host.log.'
}
exit 1
