# ensure-server.ps1 - idempotent "llama-server must be up" helper for the qwen bridge.
#
# Called before each task. The loopback health URL uses the configured port.
#   1. /health ok already            -> ready, exit 0 (fast path, no lock taken)
#   2. wrapper start-server.ps1 live -> do not start a second one, wait for /health
#   3. otherwise                     -> launch start-server.ps1 detached via
#                                       Win32_Process.Create (survives the caller's
#                                       process tree / job object)
# Concurrent calls are serialized by a named mutex for the selected port.
#
# stdout: exactly one line, "ready|started|failed mode=GPU|PARTIAL|CPU wait=N.Ns"
#   ready   - health was already ok, or another call started it while we waited
#   started - this call launched start-server.ps1 and health became ok
#   failed  - health did not become ok before -TimeoutSec (exit 1)
# stderr: on failure, the reason and the last 20 lines of server.log.
#
# No autostart, no scheduled task, no service.

param(
    [int]$TimeoutSec = 300,
    [string]$Root = 'E:\local-llm',
    [ValidateRange(1, 65535)][int]$Port = 8091,
    [string]$LlamaServer = (Join-Path $Root 'llama.cpp\b13171\llama-server.exe'),
    [string]$ModelPath = (Join-Path $Root 'models\ThinkingCap-Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf'),
    [switch]$CpuOnly,
    [switch]$DisableMtp
)

$ErrorActionPreference = 'Stop'
$Root      = [System.IO.Path]::GetFullPath($Root)
$LlamaServer = [System.IO.Path]::GetFullPath($LlamaServer)
$ModelPath = [System.IO.Path]::GetFullPath($ModelPath)
$Log       = Join-Path $Root 'server.log'
$StartPs1  = Join-Path $PSScriptRoot 'start-server.ps1'
$HealthUrl = 'http://127.0.0.1:{0}/health' -f $Port
$MutexName = 'Local\ThinkingCapEnsureServer' + $Port
$LastUsed  = Join-Path $Root 'last-used.txt'
$ServerInfoFile = Join-Path $Root 'server-info.json'
$UpgradeFile = Join-Path $Root ('upgrade-gpu-{0}.txt' -f $Port)
$StartArg  = '(?:^|\s)-File\s+"?' + [regex]::Escape($StartPs1) + '"?(?=\s|$)'
$PortArg   = '(?:^|\s)-Port\s+' + $Port + '(?=\s|$)'
$Launch = 'powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Root "{1}" -Port {2} -LlamaServer "{3}" -ModelPath "{4}"' -f $StartPs1, (Join-Path $Root '.'), $Port, $LlamaServer, $ModelPath
if ($CpuOnly) { $Launch += ' -CpuOnly' }
if ($DisableMtp) { $Launch += ' -DisableMtp' }

if ($TimeoutSec -lt 1) { $TimeoutSec = 1 }

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$deadline = (Get-Date).AddSeconds($TimeoutSec)
$status = 'failed'
$failureReason = ''
$startedByUs = $false
$acquired = $false
$mutex = $null

function Test-Health {
    try {
        $h = Invoke-RestMethod -Uri $HealthUrl -TimeoutSec 2
        return ($h.status -eq 'ok')
    } catch {
        return $false
    }
}

function Get-ServerMode {
    try {
        $m = Select-String -LiteralPath $Log -Pattern 'wrapper: mode=(GPU|PARTIAL|CPU)' -ErrorAction SilentlyContinue | Select-Object -Last 1
        if ($m) { return $m.Matches[0].Groups[1].Value }
    } catch { }
    return 'unknown'
}

function Read-ServerInfo {
    try { return (Get-Content -LiteralPath $ServerInfoFile -Raw | ConvertFrom-Json) } catch { return $null }
}

function Wait-GpuUpgrade {
    if ($CpuOnly) { return $true }
    $info = Read-ServerInfo
    if (-not $info -or $info.mode -ne 'CPU' -or -not $info.can_upgrade -or -not (Find-Wrapper)) { return $true }
    try {
        $free = @(& nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>$null)
        $mib = 0
        if (-not $free.Count -or -not [int]::TryParse(([string]$free[0]).Trim(), [ref]$mib) -or $mib -lt $info.min_offload_mib) {
            return $true
        }
    } catch { return $true }

    Set-Content -LiteralPath $UpgradeFile -Value $info.pid -Encoding ASCII
    while ((Get-Date) -lt $deadline) {
        $current = Read-ServerInfo
        if (($current -and $current.pid -ne $info.pid -or -not (Test-Path -LiteralPath $UpgradeFile)) -and (Test-Health)) {
            return $true
        }
        Start-Sleep -Milliseconds 250
    }
    return $false
}

function Find-Wrapper {
    param([switch]$IncludeWatchOnly)
    return (Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        ($_.Name -eq 'powershell.exe' -or $_.Name -eq 'pwsh.exe') -and
        $_.ProcessId -ne $PID -and
        $_.CommandLine -and
        $_.CommandLine -match $StartArg -and
        ($_.CommandLine -match $PortArg -or ($Port -eq 8091 -and $_.CommandLine -notmatch '(?:^|\s)-Port\s')) -and
        ($IncludeWatchOnly -or $_.CommandLine -notlike '*-WatchOnly*')
    } | Select-Object -First 1)
}

# Every ensure-server call is activity: touch last-used.txt (mtime is what matters).
function Touch-Activity {
    try {
        if (Test-Path -LiteralPath $LastUsed) {
            [System.IO.File]::SetLastWriteTime($LastUsed, (Get-Date))
        } else {
            [System.IO.File]::WriteAllText($LastUsed, (Get-Date).ToString('o'))
        }
    } catch { }
}

Touch-Activity

try {
    if (Test-Health) {
        $wrapper = Find-Wrapper -IncludeWatchOnly
        if ($wrapper) {
            if (Wait-GpuUpgrade) { $status = 'ready' }
            else { $failureReason = 'server did not become ready after GPU upgrade' }
        } else {
            # Healthy server but no watchdog: start a watch-only wrapper.
            $mutex = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, $MutexName)
            $remaining = [int][Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds)
            try {
                $acquired = $mutex.WaitOne($remaining)
            } catch [System.Threading.AbandonedMutexException] {
                $acquired = $true
            }

            if (-not $acquired) {
                $status = 'ready'
            } elseif (Test-Health) {
                $wrapper = Find-Wrapper -IncludeWatchOnly
                if (-not $wrapper) {
                    try {
                        $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
                            CommandLine      = $Launch + ' -WatchOnly'
                            CurrentDirectory = $Root
                        }
                        if ($r.ReturnValue -ne 0) {
                            [Console]::Error.WriteLine(('ensure-server: watch-only launch failed, ReturnValue={0}' -f $r.ReturnValue))
                        } else {
                            Start-Sleep -Milliseconds 1000
                            if (-not (Find-Wrapper -IncludeWatchOnly)) {
                                [Console]::Error.WriteLine('ensure-server: watch-only process is not visible after launch')
                            }
                        }
                    } catch {
                        [Console]::Error.WriteLine(('ensure-server: watch-only launch error: {0}' -f $_.Exception.Message))
                    }
                }
                $status = 'ready'
            } else {
                $status = 'failed'
                $failureReason = '/health dropped before watch-only launch'
            }
        }
    } else {
        $mutex = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, $MutexName)
        $remaining = [int][Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds)
        try {
            $acquired = $mutex.WaitOne($remaining)
        } catch [System.Threading.AbandonedMutexException] {
            # Previous holder died; we now own the mutex.
            $acquired = $true
        }

        if (-not $acquired) {
            if (Test-Health) { $status = 'ready' }
        } elseif (Test-Health) {
            $status = 'ready'
        } else {
            $wrapper = Find-Wrapper
            if (-not $wrapper) {
                $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
                    CommandLine      = $Launch
                    CurrentDirectory = $Root
                }
                if ($r.ReturnValue -ne 0) {
                    throw ("Win32_Process.Create failed, ReturnValue={0}" -f $r.ReturnValue)
                }
                $startedByUs = $true
            }

            while ((Get-Date) -lt $deadline) {
                if (Test-Health) {
                    if ($startedByUs) { $status = 'started' } else { $status = 'ready' }
                    break
                }
                Start-Sleep -Milliseconds 500
            }
        }
    }
} catch {
    $failureReason = $_.Exception.Message
} finally {
    if ($acquired -and $mutex) {
        try { $mutex.ReleaseMutex() } catch { }
    }
    if ($mutex) {
        try { $mutex.Dispose() } catch { }
    }
}

if ($status -eq 'failed') {
    if ($failureReason) {
        [Console]::Error.WriteLine(('ensure-server: {0}' -f $failureReason))
    } else {
        [Console]::Error.WriteLine(('ensure-server: /health not ok within {0}s' -f $TimeoutSec))
    }
    try {
        Get-Content -LiteralPath $Log,(Join-Path $Root 'server-stderr.log') -Tail 20 -ErrorAction SilentlyContinue | ForEach-Object {
            [Console]::Error.WriteLine($_)
        }
    } catch { }
}

$mode = Get-ServerMode
$wait = $sw.Elapsed.TotalSeconds.ToString('0.0', [System.Globalization.CultureInfo]::InvariantCulture)
[Console]::Out.WriteLine(('{0} mode={1} wait={2}s' -f $status, $mode, $wait))
if ($status -eq 'failed') { exit 1 }
exit 0
