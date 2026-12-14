# stop-llama-graceful.ps1 - send Ctrl+C to the console of OUR llama-server.
# Attaches to the target console (the server runs hidden with a console), sends
# CTRL_C_EVENT to the whole console, then exits. The target is expected to shut
# down gracefully; this script itself may be terminated by the same Ctrl+C.
param([Parameter(Mandatory=$true)][int]$TargetPid)

Add-Type -Namespace Win32 -Name ConsoleCtl -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint dwProcessId);
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
'@

[Win32.ConsoleCtl]::FreeConsole() | Out-Null
if (-not [Win32.ConsoleCtl]::AttachConsole([uint32]$TargetPid)) { exit 2 }
[Win32.ConsoleCtl]::GenerateConsoleCtrlEvent(0, 0) | Out-Null
Start-Sleep -Milliseconds 500
exit 0
