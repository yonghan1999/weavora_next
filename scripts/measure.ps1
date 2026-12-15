# Run on Windows with the app closed, or pass -ProcessId for a live voice/game session.
param(
    [string]$Exe = "$PSScriptRoot\..\release\app\WeavoraLite.exe",
    [int]$ProcessId,
    [ValidateRange(5, 3600)][int]$Seconds = 30
)
$ErrorActionPreference = 'Stop'

if (!$ProcessId) {
    if (Get-Process -Name WeavoraLite -ErrorAction SilentlyContinue) {
        throw 'Close the existing instance or specify -ProcessId.'
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $app = Start-Process -FilePath $Exe -PassThru
    while (!$app.MainWindowHandle) {
        if ($app.HasExited -or $clock.Elapsed.TotalSeconds -gt 30) { throw 'Window did not open' }
        Start-Sleep -Milliseconds 25
        $app.Refresh()
    }
    # This measures visible window creation, not completion of WebView rendering.
    Write-Host "First visible window (ms): $($clock.ElapsedMilliseconds)"
    $ProcessId = $app.Id
    Start-Sleep -Seconds 10
}

function Get-WeavoraSample {
    $fields = @('ProcessId', 'ParentProcessId', 'CreationDate', 'WorkingSetSize',
                'PrivatePageCount', 'KernelModeTime', 'UserModeTime')
    $all = Get-CimInstance Win32_Process -Property $fields
    $tree = @($all | Where-Object ProcessId -eq $ProcessId)
    if (!$tree) { throw 'Application exited' }
    do {
        $children = @($all | Where-Object {
            $_.ParentProcessId -in $tree.ProcessId -and $_.ProcessId -notin $tree.ProcessId
        })
        $tree += $children
    } while ($children)
    $cpu = @{}
    foreach ($p in $tree) {
        $cpu["$($p.ProcessId)-$($p.CreationDate.Ticks)"] = [long]$p.KernelModeTime + [long]$p.UserModeTime
    }
    [pscustomobject]@{
        Processes = $tree.Count
        Cpu = $cpu
        WorkingMiB = ($tree | Measure-Object WorkingSetSize -Sum).Sum / 1048576
        PrivateMiB = ($tree | Measure-Object PrivatePageCount -Sum).Sum / 1048576
    }
}

# Sum the entire live process tree, including WebView2. Working sets can count shared pages twice.
$previous = Get-WeavoraSample
$window = [Diagnostics.Stopwatch]::StartNew()
$totalCpuTicks = 0
$samples = @(
    do {
        Start-Sleep -Seconds 1
        $sample = Get-WeavoraSample
        foreach ($id in $sample.Cpu.Keys) {
            $totalCpuTicks += $sample.Cpu[$id] - $previous.Cpu[$id]
        }
        $sample
        $previous = $sample
    } while ($window.Elapsed.TotalSeconds -lt $Seconds)
)
$window.Stop()
[pscustomobject]@{
    ProcessId = $ProcessId
    Samples = $samples.Count
    PeakProcesses = ($samples | Measure-Object Processes -Maximum).Maximum
    CpuPercent = [math]::Round(100 * $totalCpuTicks / $window.Elapsed.Ticks / [Environment]::ProcessorCount, 2)
    MeanWorkingMiB = [math]::Round(($samples | Measure-Object WorkingMiB -Average).Average, 1)
    PeakWorkingMiB = [math]::Round(($samples | Measure-Object WorkingMiB -Maximum).Maximum, 1)
    MeanPrivateMiB = [math]::Round(($samples | Measure-Object PrivateMiB -Average).Average, 1)
}
