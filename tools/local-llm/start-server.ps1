# start-server.ps1 - llama-server for ThinkingCap-Qwen4 (manual launch only)
# No autostart, no scheduled task, no service. The wrapper logs to server.log.
#
# Layout is chosen BEFORE EVERY launch from nvidia-smi free VRAM (NOT from CUDA:
# under WDDM cudaMemGetInfo reports evictable memory as "free" and lies by many GB).
#   free >= 9216 MiB (9 GiB)  -> GPU:    -ngl 99 + --n-cpu-moe N (N from the table)
#   free >= 3072 MiB (3 GiB)  -> PARTIAL: same, but N is larger (more experts on CPU)
#   otherwise                 -> CPU:    -ngl 0 --no-op-offload
# If even the all-experts-on-CPU estimate does not fit "free - 1 GiB", CPU is used.
#
# N is the smallest value whose estimated CUDA need fits the budget. The table was
# measured on this model/context/build with:
#   llama-fit-params.exe -m <00001-of-00003.gguf> -c 32768 -fa on -t 16 \
#       -ngl 99 --n-cpu-moe N --fit off --fit-print on
# Values below are "CUDA0 model + context + compute" in MiB for N = 0..41.
# 160 MiB is reserved on top for the CUDA context itself (observed ~138 MiB).
# The 1024 MiB margin is the required headroom for other processes.
# FitCorrectionMiB is an extra reserve: llama-fit-params underestimates real
# CUDA usage by about 1 GiB (measured 9485 MiB actual vs 8319 MiB estimate at
# --n-cpu-moe 32), so the real free VRAM after start must still be >= 1 GiB.

param(
    [string]$Root = 'E:\local-llm',
    [ValidateRange(1, 65535)][int]$Port = 8091,
    [string]$LlamaServer = (Join-Path $Root 'llama.cpp\b13171\llama-server.exe'),
    [string]$ModelPath = (Join-Path $Root 'models\ThinkingCap-Qwen4-35B-A3B-Q4_K_M-00001-of-00003.gguf'),
    [switch]$WatchOnly,
    [switch]$CpuOnly,
    [switch]$DisableMtp
)

$ErrorActionPreference = 'Stop'
$Root    = [System.IO.Path]::GetFullPath($Root)
$Exe     = [System.IO.Path]::GetFullPath($LlamaServer)
$WorkDir = Split-Path -LiteralPath $Exe
$Log     = Join-Path $Root 'server.log'
$PidFile = Join-Path $Root 'server.pid'
$Model   = [System.IO.Path]::GetFullPath($ModelPath)
$Http    = 'http://127.0.0.1:{0}' -f $Port
$PortArg = '(?:^|\s)--port(?:=|\s+)"?' + $Port + '"?(?=\s|$)'

# Idle watchdog: stop the server after N minutes without activity.
# Activity = max(mtime of last-used.txt, server process start time).
# The bridge touches last-used.txt before every request; ensure-server.ps1 also
# touches it on every call. Threshold: 30 by default, overridable by idle-minutes.txt.
$LastUsedFile = Join-Path $Root 'last-used.txt'
$IdleFile     = Join-Path $Root 'idle-minutes.txt'
$IdleMinutes  = 30
if (Test-Path -LiteralPath $IdleFile) {
    $rawIdle = ''
    try { $rawIdle = (Get-Content -LiteralPath $IdleFile -Raw -ErrorAction Stop).Trim() } catch { }
    $parsedIdle = 0
    if ([int]::TryParse($rawIdle, [ref]$parsedIdle) -and $parsedIdle -gt 0) { $IdleMinutes = $parsedIdle }
}

$FitTotal = @(
    23036, 22591, 22143, 21695, 21247, 20799, 20351, 19903, 19455, 18991,
    18527, 18063, 17599, 17135, 16671, 16207, 15743, 15279, 14815, 14351,
    13887, 13423, 12959, 12495, 12031, 11567, 11103, 10639, 10175,  9711,
     9247,  8783,  8319,  7757,  7195,  6633,  6071,  5509,  4947,  4385,
     3823,  3823
)
$MarginMiB     = 1024   # required free headroom (free - this = server budget)
$CudaCtxMiB    = 160    # CUDA context overhead not counted by llama-fit-params
$FitCorrectionMiB = 1200 # measured underestimate incl. larger KV, plus a small buffer
$GpuModeMiB    = 9216   # >= 9 GiB free: GPU mode
$PartialModeMiB= 3072   # 3..9 GiB free: partial mode

$WatchLog       = Join-Path $Root 'watchdog.log'
$WatchMutexName = 'Local\ThinkingCapWatchOnly' + $Port
$ServerInfoFile = Join-Path $Root 'server-info.json'
$UpgradeFile    = Join-Path $Root ('upgrade-gpu-{0}.txt' -f $Port)
$MinOffloadMiB  = [Math]::Max($PartialModeMiB, ($FitTotal[40] + $MarginMiB + $CudaCtxMiB + $FitCorrectionMiB))

# One slot in every mode. GPU and PARTIAL use a 65536-token window. CPU keeps 131072.
# q8 KV and the fit correction above cover the GPU and PARTIAL layouts.
$ModeCtx = @{ 'GPU' = 65536; 'PARTIAL' = 65536; 'CPU' = 131072 }
$Parallel = 1
$KvArgs = @('-ctk', 'q8_0', '-ctv', 'q8_0')

$BaseArgs = @(
    '--host', '127.0.0.1',
    '--port', [string]$Port,
    '--alias', 'thinkingcap-qwen4',
    '-m', $Model,
    '-fa', 'on',
    '--jinja',
    '--temp', '1.0',
    '--top-p', '0.95',
    '--top-k', '20',
    '-t', '16',
    '--fit', 'off',
    '--lazy-mode', 'auto',
    '--cache-reuse', '256'
)
if (-not $DisableMtp) { $BaseArgs += @('--spec-type', 'draft-mtp', '--spec-draft-n-max', '3') }

function Test-ServerProcess($Process) {
    return ($Process -and $Process.ExecutablePath -ieq $Exe -and $Process.CommandLine -match $PortArg)
}

function Write-Log {
    param([string]$Text)
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
    $payload = $line + [Environment]::NewLine
    $enc = New-Object System.Text.UTF8Encoding($false)
    # Retry if another wrapper or the restart helper is writing the log.
    for ($i = 0; $i -lt 40; $i++) {
        try { [System.IO.File]::AppendAllText($Log, $payload, $enc); return }
        catch { Start-Sleep -Milliseconds 250 }
    }
    try { [System.IO.File]::AppendAllText((Join-Path $Root 'server-wrapper.log'), $payload, $enc) } catch { }
}

function Write-WatchLog {
    param([string]$Text)
    $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text
    try {
        [System.IO.File]::AppendAllText($WatchLog, $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

function Get-FreeVramMiB {
    if ($CpuOnly) { return -1 }
    try {
        $raw = & nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits 2>$null | Select-Object -First 1
        if ($null -eq $raw) { return -1 }
        return [int]([string]$raw).Trim()
    } catch {
        return -1
    }
}

function Select-NCpuMoe {
    param([int]$FreeMiB)
    $budget = $FreeMiB - $MarginMiB - $CudaCtxMiB - $FitCorrectionMiB
    for ($n = 0; $n -le 40; $n++) {
        if ($FitTotal[$n] -le $budget) { return $n }
    }
    return -1
}

function Get-IdleAnchor {
    param([datetime]$ServerStart)
    $anchor = $ServerStart
    try {
        if (Test-Path -LiteralPath $LastUsedFile) {
            $m = (Get-Item -LiteralPath $LastUsedFile).LastWriteTime
            if ($m -gt $anchor) { $anchor = $m }
        }
    } catch { }
    return $anchor
}

# $true = busy or unknown (do not stop); $false = all slots idle.
function Test-ServerBusy {
    try {
        $slots = Invoke-RestMethod -Uri "$Http/slots" -TimeoutSec 3
        $list = @($slots)
        if ($list.Count -gt 0) {
            $hasFlag = $false
            foreach ($s in $list) {
                if ($s.PSObject.Properties.Name -contains 'is_processing') {
                    $hasFlag = $true
                    if ($s.is_processing) { return $true }
                }
            }
            if ($hasFlag) { return $false }
        }
    } catch { }
    try {
        $resp = Invoke-WebRequest -Uri "$Http/metrics" -TimeoutSec 3 -UseBasicParsing
        $text = [string]$resp.Content
        $m = [regex]::Match($text, '(?m)^llama_requests_processing(?:\{[^}]*\})?\s+([0-9.]+)')
        if (-not $m.Success) { $m = [regex]::Match($text, '(?m)^requests_processing(?:\{[^}]*\})?\s+([0-9.]+)') }
        if ($m.Success) { return ([double]$m.Groups[1].Value -gt 0) }
    } catch { }
    return $true
}

# Write the actual per-mode window for the bridge. Prefers live /slots and /props;
# if the server is still loading, falls back to the configured ctx/parallel.
function Write-ServerInfo {
    param(
        [string]$Mode,
        [int]$ServerPid,
        [datetime]$ServerStart,
        [int]$FreeAtLaunch,
        [string[]]$Flags,
        [int]$Parallel,
        [int]$Ctx
    )
    $nCtxSlot = [int]($Ctx / $Parallel)
    $total = $Parallel
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        try {
            $h = Invoke-RestMethod -Uri "$Http/health" -TimeoutSec 2
            if ($h.status -eq 'ok') {
                try {
                    $p = Invoke-RestMethod -Uri "$Http/props" -TimeoutSec 5
                    if ([int]$p.total_slots -gt 0) { $total = [int]$p.total_slots }
                } catch { }
                try {
                    $slots = @(Invoke-RestMethod -Uri "$Http/slots" -TimeoutSec 5)
                    if ($slots.Count -gt 0) {
                        $first = $slots[0]
                        if ($first.n_ctx -is [array]) { $nCtxSlot = [int]$first.n_ctx[0] }
                        else { $nCtxSlot = [int]$first.n_ctx }
                    }
                } catch { }
                break
            }
        } catch { }
        if (-not (Get-Process -Id $ServerPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Seconds 1
    }
    $info = [ordered]@{
        mode              = $Mode
        n_ctx_slot        = $nCtxSlot
        n_ctx_total       = $nCtxSlot * $total
        parallel          = $total
        flags             = $Flags
        started_at        = $ServerStart.ToString('o')
        pid               = $ServerPid
        free_at_launch_mib = $FreeAtLaunch
        min_offload_mib    = $MinOffloadMiB
        can_upgrade        = (-not $CpuOnly)
        written_at        = (Get-Date).ToString('o')
    }
    try {
        $json = $info | ConvertTo-Json -Depth 6
        [System.IO.File]::WriteAllText($ServerInfoFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

# ---------------------------------------------------------------------------
# Watch-only mode: do not launch anything; watch an already running server and
# stop it after idle. If the server dies, just exit (the next ensure-server will
# start a fresh normal wrapper). One watch-only per session via its own mutex.
# ---------------------------------------------------------------------------
if ($WatchOnly) {
    $wdMutex = $null
    $wdAcquired = $false
    try {
        $wdMutex = New-Object -TypeName System.Threading.Mutex -ArgumentList @($false, $WatchMutexName)
        try {
            $wdAcquired = $wdMutex.WaitOne(0)
        } catch [System.Threading.AbandonedMutexException] {
            $wdAcquired = $true
        }
        if (-not $wdAcquired) {
            Write-WatchLog 'watch-only: another watch-only is already running, exit'
            exit 0
        }

        $serverPid = $null
        if (Test-Path -LiteralPath $PidFile) {
            $raw = (Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
            if ($raw -match '^\d+$') { $serverPid = [int]$raw }
        }
        $serverProc = $null
        if ($serverPid) {
            $serverProc = Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $serverPid) -ErrorAction SilentlyContinue
            if (-not (Test-ServerProcess $serverProc)) {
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
        if (-not $serverPid) {
            Write-WatchLog 'watch-only: our llama-server not found, exit'
            exit 0
        }

        $serverStart = Get-Date
        try { $serverStart = (Get-Process -Id $serverPid -ErrorAction Stop).StartTime } catch { }
        Write-WatchLog ("watch-only: start; server PID={0}; threshold={1} min; activity={2}" -f $serverPid, $IdleMinutes, $LastUsedFile)

        $lastIdleCheck = Get-Date
        while ($true) {
            Start-Sleep -Seconds 2
            if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
                Write-WatchLog ("watch-only: server PID {0} gone, exit" -f $serverPid)
                exit 0
            }
            if (((Get-Date) - $lastIdleCheck).TotalSeconds -lt 60) { continue }
            $lastIdleCheck = Get-Date

            $anchor = Get-IdleAnchor -ServerStart $serverStart
            if (((Get-Date) - $anchor).TotalMinutes -lt $IdleMinutes) { continue }
            if (Test-ServerBusy) { continue }

            Start-Sleep -Seconds 2
            if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) {
                Write-WatchLog ("watch-only: server PID {0} gone, exit" -f $serverPid)
                exit 0
            }
            $anchor = Get-IdleAnchor -ServerStart $serverStart
            if (((Get-Date) - $anchor).TotalMinutes -lt $IdleMinutes) { continue }
            if (Test-ServerBusy) { continue }

            $helper = Join-Path $PSScriptRoot 'stop-llama-graceful.ps1'
            if (Test-Path -LiteralPath $helper) {
                $hp = Start-Process -FilePath 'powershell.exe' `
                                    -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $helper + '"'), '-TargetPid', ([string]$serverPid) `
                                    -WindowStyle Hidden -PassThru
                $hp.WaitForExit(20000) | Out-Null
            }
            for ($i = 0; $i -lt 25; $i++) {
                Start-Sleep -Seconds 1
                if (-not (Get-Process -Id $serverPid -ErrorAction SilentlyContinue)) { break }
            }
            if (Get-Process -Id $serverPid -ErrorAction SilentlyContinue) {
                Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
                Start-Sleep -Seconds 2
            }
            $secs = [int]((Get-Date) - $serverStart).TotalSeconds
            Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
            Write-WatchLog ("watch-only: idle stop after {0} min (uptime {1}s, PID {2})" -f $IdleMinutes, $secs, $serverPid)
            Write-Log ("wrapper: idle stop after {0} min (watch-only, uptime {1}s, PID {2})" -f $IdleMinutes, $secs, $serverPid)
            exit 0
        }
    } finally {
        if ($wdAcquired -and $wdMutex) { try { $wdMutex.ReleaseMutex() } catch { } }
        if ($wdMutex) { try { $wdMutex.Dispose() } catch { } }
    }
}

if (-not (Test-Path -LiteralPath $Exe))   { throw "llama-server.exe not found: $Exe" }
if (-not (Test-Path -LiteralPath $Model)) { throw "model not found: $Model" }

$listen = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listen) {
    $owner = ($listen | Select-Object -First 1).OwningProcess
    Write-Log ("wrapper: port {0} is already listening (PID {1}), exit" -f $Port, $owner)
    exit 0
}

Write-Log ("wrapper: start; exe={0}" -f $Exe)
Write-Log ("wrapper: model={0}" -f $Model)
Write-Log ("wrapper: idle threshold = {0} min; activity file = {1}" -f $IdleMinutes, $LastUsedFile)

$delay = 10
while ($true) {
    $started = Get-Date
    $free = Get-FreeVramMiB

    if ($free -lt 0) {
        $mode = 'CPU'
        $reason = if ($CpuOnly) { 'CPU requested' } else { 'nvidia-smi failed' }
        $n = -1
    } elseif ($free -ge $GpuModeMiB) {
        $mode = 'GPU'
        $reason = ''
    } elseif ($free -ge $PartialModeMiB) {
        $mode = 'PARTIAL'
        $reason = ''
    } else {
        $mode = 'CPU'
        $reason = ('free {0} MiB < {1} MiB' -f $free, $PartialModeMiB)
    }

    $budget = $free - $MarginMiB - $CudaCtxMiB - $FitCorrectionMiB
    if ($mode -ne 'CPU') {
        $n = Select-NCpuMoe -FreeMiB $free
        if ($n -lt 0) {
            $mode = 'CPU'
            $reason = ('no fit: all-experts-CPU needs {0} MiB > budget {1} MiB' -f $FitTotal[40], $budget)
        }
    }

    $ctx = [int]$ModeCtx[$mode]
    $slotCtx = [int]($ctx / $Parallel)
    $layoutArgs = @()
    if ($mode -eq 'CPU') {
        $layoutArgs = @('-ngl', '0', '--no-op-offload')
        $layoutArgs += @('-c', [string]$ctx, '--parallel', [string]$Parallel) + $KvArgs
        Write-Log ("wrapper: mode=CPU free={0}MiB ctx={1} slot_ctx={2} parallel={3} kv=q8_0 layout='-ngl 0 --no-op-offload' reason={4}" -f $free, $ctx, $slotCtx, $Parallel, $reason)
    } else {
        $layoutArgs = @('-ngl', '99', '--n-cpu-moe', [string]$n)
        $layoutArgs += @('-c', [string]$ctx, '--parallel', [string]$Parallel) + $KvArgs
        Write-Log ("wrapper: mode={0} free={1}MiB n_cpu_moe={2} est_cuda={3}MiB budget={4}MiB fit_corr={5}MiB ctx={6} slot_ctx={7} parallel={8} kv=q8_0" -f $mode, $free, $n, $FitTotal[$n], $budget, $FitCorrectionMiB, $ctx, $slotCtx, $Parallel)
    }

    Write-Log ("wrapper: launching llama-server (restart delay was {0}s)" -f $delay)

    $ServerArgs = $BaseArgs + $layoutArgs

    $quoted = ($ServerArgs | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }) -join ' '
    $proc = Start-Process -FilePath $Exe `
                          -ArgumentList $quoted `
                          -WorkingDirectory $WorkDir `
                          -RedirectStandardOutput (Join-Path $Root 'server-stdout.log') `
                          -RedirectStandardError (Join-Path $Root 'server-stderr.log') `
                          -WindowStyle Hidden `
                          -PassThru

    $serverPid = $proc.Id
    Set-Content -LiteralPath $PidFile -Value $serverPid -Encoding ASCII

    $idleStop = $false
    $upgrade = $false
    if ($serverPid) {
        $serverStart = $started
        try { $serverStart = (Get-Process -Id $serverPid -ErrorAction Stop).StartTime } catch { }

        Write-ServerInfo -Mode $mode -ServerPid $serverPid -ServerStart $serverStart -FreeAtLaunch $free -Flags $ServerArgs -Parallel $Parallel -Ctx $ctx

        $lastIdleCheck = Get-Date
        while (-not $proc.HasExited) {
            Start-Sleep -Seconds 2
            if ($proc.HasExited) { break }
            if ($mode -eq 'CPU' -and -not $CpuOnly -and (Test-Path -LiteralPath $UpgradeFile)) {
                $requestedPid = (Get-Content -LiteralPath $UpgradeFile -ErrorAction SilentlyContinue | Select-Object -First 1)
                if ($requestedPid -eq [string]$serverPid -and (Get-FreeVramMiB) -ge $MinOffloadMiB -and -not (Test-ServerBusy)) {
                    $helper = Join-Path $PSScriptRoot 'stop-llama-graceful.ps1'
                    if (Test-Path -LiteralPath $helper) {
                        & $helper -TargetPid $serverPid
                    }
                    if (-not $proc.HasExited -and -not (Test-ServerBusy)) {
                        Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
                    }
                    if ($proc.WaitForExit(5000)) { $upgrade = $true; break }
                }
                Remove-Item -LiteralPath $UpgradeFile -ErrorAction SilentlyContinue
            }
            if (((Get-Date) - $lastIdleCheck).TotalSeconds -lt 60) { continue }
            $lastIdleCheck = Get-Date

            $anchor = Get-IdleAnchor -ServerStart $serverStart
            $idleMin = ((Get-Date) - $anchor).TotalMinutes
            if ($idleMin -lt $IdleMinutes) { continue }
            if (Test-ServerBusy) { continue }

            # Short grace, then re-check activity and slots to avoid stopping a
            # request that has just arrived.
            Start-Sleep -Seconds 2
            if ($proc.HasExited) { break }
            $anchor = Get-IdleAnchor -ServerStart $serverStart
            if (((Get-Date) - $anchor).TotalMinutes -lt $IdleMinutes) { continue }
            if (Test-ServerBusy) { continue }

            $helper = Join-Path $PSScriptRoot 'stop-llama-graceful.ps1'
            if (Test-Path -LiteralPath $helper) {
                $hp = Start-Process -FilePath 'powershell.exe' `
                                    -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $helper + '"'), '-TargetPid', ([string]$serverPid) `
                                    -WindowStyle Hidden -PassThru
                $hp.WaitForExit(20000) | Out-Null
            }
            for ($i = 0; $i -lt 25; $i++) {
                Start-Sleep -Seconds 1
                if ($proc.HasExited) { break }
            }
            if (-not $proc.HasExited) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                Start-Sleep -Seconds 2
            }
            $idleStop = $true
            break
        }
    } else {
        $proc.WaitForExit()
    }

    $code = $null
    try { $code = $proc.ExitCode } catch { }
    $secs = [int]((Get-Date) - $started).TotalSeconds
    Remove-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue

    if ($upgrade) {
        Write-Log ("wrapper: CPU PID {0} stopped to use available VRAM" -f $serverPid)
        continue
    }

    if ($idleStop) {
        Write-Log ("wrapper: idle stop after {0} min (uptime {1}s, PID {2})" -f $IdleMinutes, $secs, $serverPid)
        exit 0
    }

    Write-Log ("wrapper: llama-server (PID {0}) exited, code {1}, uptime {2}s; restarting in {3}s" -f $serverPid, $code, $secs, $delay)

    if ($secs -lt 60) { $delay = [Math]::Min(60, $delay * 2) } else { $delay = 10 }
    Start-Sleep -Seconds $delay
}
