# restart-server.ps1 - soft restart of OUR llama-server only, then start-server.ps1.
# No autostart, no scheduled task, no service. Touches only:
#   - the sibling PowerShell wrapper for the selected port
#   - llama-server.exe, verified by executable path and port
# The new wrapper is created through Win32_Process.Create so it is detached from the
# calling shell/job and keeps running after this script exits.

param(
    [string]$Root = 'E:\local-llm',
    [ValidateRange(1, 65535)][int]$Port = 8091,
    [string]$LlamaServer = (Join-Path $Root 'llama.cpp\b13171\llama-server.exe'),
    [string]$ModelPath = (Join-Path $Root 'models\ThinkingCap-Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf'),
    [switch]$CpuOnly,
    [switch]$DisableMtp
)

$ErrorActionPreference = 'Stop'
$Root    = [System.IO.Path]::GetFullPath($Root)
$Exe     = [System.IO.Path]::GetFullPath($LlamaServer)
$Model   = [System.IO.Path]::GetFullPath($ModelPath)
$StartPs1 = Join-Path $PSScriptRoot 'start-server.ps1'
$Log     = Join-Path $Root 'server.log'
$PidFile = Join-Path $Root 'server.pid'
$Health  = 'http://127.0.0.1:{0}/health' -f $Port
$StartArg = '(?:^|\s)-File\s+"?' + [regex]::Escape($StartPs1) + '"?(?=\s|$)'
$WrapperPortArg = '(?:^|\s)-Port\s+' + $Port + '(?=\s|$)'
$ServerPortArg = '(?:^|\s)--port(?:=|\s+)"?' + $Port + '"?(?=\s|$)'

function Test-ServerProcess($Process) {
    return ($Process -and $Process.ExecutablePath -ieq $Exe -and $Process.CommandLine -match $ServerPortArg)
}

function Write-Log {
    param([string]$Text)
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
    $payload = $line + [Environment]::NewLine
    $enc = New-Object System.Text.UTF8Encoding($false)
    # Retry if a wrapper is writing the log.
    for ($i = 0; $i -lt 40; $i++) {
        try { [System.IO.File]::AppendAllText($Log, $payload, $enc); return }
        catch { Start-Sleep -Milliseconds 250 }
    }
    try { [System.IO.File]::AppendAllText((Join-Path $Root 'restart-fallback.log'), $payload, $enc) } catch { }
}

Write-Host ("restart: stopping wrapper(s) for {0}, port {1} ..." -f $StartPs1, $Port)
$wrappers = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -eq 'powershell.exe' -or $_.Name -eq 'pwsh.exe') -and
    $_.ProcessId -ne $PID -and
    $_.CommandLine -and
    $_.CommandLine -match $StartArg -and
    ($_.CommandLine -match $WrapperPortArg -or ($Port -eq 8091 -and $_.CommandLine -notmatch '(?:^|\s)-Port\s'))
}
foreach ($w in $wrappers) {
    Write-Host ("restart: stop wrapper PID {0}" -f $w.ProcessId)
    Stop-Process -Id $w.ProcessId -Force -ErrorAction SilentlyContinue
}
if (-not $wrappers) { Write-Host 'restart: no wrapper found' }
Start-Sleep -Seconds 1

# Locate our llama-server: PID file first, then a strict command-line fallback.
$serverPid = $null
if (Test-Path -LiteralPath $PidFile) {
    $raw = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($raw -match '^\d+$') { $serverPid = [int]$raw }
}
$serverProc = $null
if ($serverPid) {
    $serverProc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $serverPid) -ErrorAction SilentlyContinue
    if (-not $serverProc) {
        Write-Host ("restart: stale pid file, PID {0} is not running" -f $serverPid)
        $serverPid = $null
    } elseif (-not (Test-ServerProcess $serverProc)) {
        Write-Host ("restart: PID {0} is not our llama-server, ignoring pid file" -f $serverPid)
        $serverProc = $null
        $serverPid = $null
    }
}
if (-not $serverPid) {
    $serverProc = Get-CimInstance Win32_Process -Filter "Name='llama-server.exe'" -ErrorAction SilentlyContinue | Where-Object {
        Test-ServerProcess $_
    } | Select-Object -First 1
    if ($serverProc) { $serverPid = [int]$serverProc.ProcessId }
}

if ($serverPid) {
    Write-Host ("restart: graceful Ctrl+C to llama-server PID {0}" -f $serverPid)
    $helper = Join-Path $PSScriptRoot 'stop-llama-graceful.ps1'
    if (Test-Path -LiteralPath $helper) {
        $hp = Start-Process -FilePath 'powershell.exe' `
                            -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $helper + '"'), '-TargetPid', ([string]$serverPid) `
                            -WindowStyle Hidden -PassThru
        $hp.WaitForExit(20000) | Out-Null
    } else {
        Write-Host 'restart: helper stop-llama-graceful.ps1 missing, will force'
    }
    $exited = $false
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 1
        if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) { $exited = $true; break }
    }
    if (-not $exited) {
        $current = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $serverPid) -ErrorAction SilentlyContinue
        if ((Test-ServerProcess $current) -and $current.CreationDate -eq $serverProc.CreationDate) {
            Write-Host ("restart: PID {0} did not exit on Ctrl+C, forcing" -f $serverPid)
            Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 2
        }
    } else {
        Write-Host 'restart: llama-server exited on Ctrl+C'
    }
    Write-Log ("restart: stopped llama-server PID {0}" -f $serverPid)
} else {
    Write-Host 'restart: no running llama-server found'
    Write-Log 'restart: no running llama-server found'
}

Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue

# Wait for the configured port to be released.
for ($i = 0; $i -lt 20; $i++) {
    $busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if (-not $busy) { break }
    Start-Sleep -Seconds 1
}
if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    throw ("restart: port {0} is still in use" -f $Port)
}

Write-Log 'restart: launching start-server.ps1 detached (Win32_Process.Create)'
$launch = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Root "{1}" -Port {2} -LlamaServer "{3}" -ModelPath "{4}"' -f $StartPs1, (Join-Path $Root '.'), $Port, $Exe, $Model
if ($CpuOnly) { $launch += ' -CpuOnly' }
if ($DisableMtp) { $launch += ' -DisableMtp' }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
    CommandLine      = $launch
    CurrentDirectory = $Root
}
if ($r.ReturnValue -ne 0) {
    Write-Log ("restart: Win32_Process.Create failed, ReturnValue={0}" -f $r.ReturnValue)
    throw ("Win32_Process.Create failed, ReturnValue={0}" -f $r.ReturnValue)
}
Write-Host ("restart: wrapper created, PID {0}" -f $r.ProcessId)

$ok = $false
$deadline = (Get-Date).AddSeconds(300)
while ((Get-Date) -lt $deadline) {
    try {
        $h = Invoke-RestMethod -Uri $Health -TimeoutSec 5
        if ($h.status -eq 'ok') { $ok = $true; break }
    } catch { }
    if (-not (Get-Process -Id $r.ProcessId -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Seconds 2
}

if (-not $ok) {
    Write-Host 'restart: FAILED, last log lines:'
    Get-Content -LiteralPath $Log,(Join-Path $Root 'server-stderr.log') -Tail 25 -ErrorAction SilentlyContinue | ForEach-Object { Write-Host $_ }
    exit 1
}

$newPid = ''
if (Test-Path -LiteralPath $PidFile) { $newPid = (Get-Content -LiteralPath $PidFile | Select-Object -First 1) }
$modeLine = Select-String -Path $Log -Pattern 'wrapper: mode=' -ErrorAction SilentlyContinue | Select-Object -Last 1
Write-Host 'restart: OK'
Write-Host ("restart: health=ok server PID={0} wrapper PID={1}" -f $newPid, $r.ProcessId)
if ($modeLine) { Write-Host ("restart: {0}" -f $modeLine.Line) }
exit 0
