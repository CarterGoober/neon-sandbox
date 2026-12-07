# Holds a Windows power request for as long as the host keeps this process alive.
#
# ES_SYSTEM_REQUIRED stops the idle sleep timer and automatic hibernation;
# ES_CONTINUOUS keeps the request in force for the life of this thread. The
# display may still turn off, and Start > Sleep still sleeps - this only stops
# the machine going to sleep on its own while nobody is around.
#
# The server starts this and keeps its stdin open. When the server stops (or
# dies) the pipe closes, ReadLine returns null, and Windows drops the request
# with the process. Nothing has to clean up after a crash.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;

public static class NeonSandboxPower
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
'@

$hold = [System.Convert]::ToUInt32('80000001', 16)  # ES_CONTINUOUS | ES_SYSTEM_REQUIRED
$release = [System.Convert]::ToUInt32('80000000', 16)  # ES_CONTINUOUS

if ([NeonSandboxPower]::SetThreadExecutionState($hold) -eq 0) {
  [Console]::Error.WriteLine('SetThreadExecutionState failed')
  exit 1
}

Write-Output 'holding'

# Blocks until the server closes our stdin (about to stop, or gone).
while ($null -ne [Console]::In.ReadLine()) { }

[void][NeonSandboxPower]::SetThreadExecutionState($release)
