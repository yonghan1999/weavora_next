# Run only on a disposable Windows runner with a fresh profile.
$ErrorActionPreference = 'Stop'
$dir = "$env:LOCALAPPDATA\Programs\WeavoraLite"
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WeavoraLite'
if ((Test-Path $dir) -or (Test-Path $reg)) { throw 'Existing installation detected' }

Get-Content release/SHA256SUMS.txt | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash "release/$file").Hash -ne $hash) { throw "Checksum mismatch: $file" }
}
$portable = Join-Path $env:RUNNER_TEMP 'portable'
Expand-Archive -Path release/*-Portable.zip -DestinationPath $portable
Expand-Archive -Path release/*-Source.zip -DestinationPath "$env:RUNNER_TEMP/source"
if (!(Test-Path "$env:RUNNER_TEMP/source/main.go")) { throw 'Incomplete source archive' }
$setup = (Get-Item release/*-Setup.exe).FullName
if ((Start-Process $setup -ArgumentList '/S' -Wait -PassThru).ExitCode -ne 0) {
    throw 'Silent installation failed'
}
if (!(Test-Path $reg)) { throw 'Missing uninstaller registration' }
foreach ($file in (Get-ChildItem release/app -File)) {
    foreach ($path in @($dir, $portable)) {
        if ((Get-FileHash "$path/$($file.Name)").Hash -ne (Get-FileHash $file.FullName).Hash) {
            throw "Unexpected package contents: $file"
        }
    }
}
if ((Start-Process "$dir\Uninstall.exe" -ArgumentList '/S' -Wait -PassThru).ExitCode -ne 0) {
    throw 'Silent uninstall failed'
}
# NSIS may finish cleanup in a second process launched from the temp directory.
$deadline = [DateTime]::UtcNow.AddSeconds(15)
while (((Test-Path $dir) -or (Test-Path $reg)) -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 250
}
if ((Test-Path $dir) -or (Test-Path $reg)) { throw 'Uninstall left files or registry keys' }
