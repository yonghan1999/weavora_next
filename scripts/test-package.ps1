# Run only on a disposable Windows runner with a fresh profile.
$ErrorActionPreference = 'Stop'
$dir = "$env:LOCALAPPDATA\Programs\WeavoraLite"
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WeavoraLite'
$protocol = 'HKCU:\Software\Classes\weavora'
$command = "$protocol\shell\open\command"
if ((Test-Path $dir) -or (Test-Path $reg) -or (Test-Path $protocol)) { throw 'Existing installation or protocol detected' }

Get-Content release/SHA256SUMS.txt | ForEach-Object {
    $hash, $file = $_ -split '  ', 2
    if ((Get-FileHash "release/$file").Hash -ne $hash) { throw "Checksum mismatch: $file" }
}
$portable = Join-Path $env:RUNNER_TEMP 'portable'
Expand-Archive -Path release/*-Portable.zip -DestinationPath $portable
Expand-Archive -Path release/*-Source.zip -DestinationPath "$env:RUNNER_TEMP/source"
foreach ($file in @(
    'main.go', 'server/Cargo.lock', 'server/src/main.rs', 'server/public/index.html',
    'server/compose.yaml', 'scripts/package-server.mjs', 'server/INSTALL.md', 'server/install.sh',
    'server/installer/manage.py', 'server/installer/bundle.py',
    'server/installer/tls.py', 'server/installer/containers.py'
)) {
    if (!(Test-Path "$env:RUNNER_TEMP/source/$file")) { throw "Missing source file: $file" }
}
$setup = (Get-Item release/*-Setup.exe).FullName
function Install-WeavoraPackage {
    if ((Start-Process $setup -ArgumentList '/S' -Wait -PassThru).ExitCode -ne 0) {
        throw 'Silent installation failed'
    }
    if (!(Test-Path $reg)) { throw 'Missing uninstaller registration' }
}
function Uninstall-WeavoraPackage {
    if ((Start-Process "$dir\Uninstall.exe" -ArgumentList '/S' -Wait -PassThru).ExitCode -ne 0) {
        throw 'Silent uninstall failed'
    }
    # NSIS may finish cleanup in a second process launched from the temp directory.
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while (((Test-Path $dir) -or (Test-Path $reg)) -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 250
    }
    if ((Test-Path $dir) -or (Test-Path $reg)) { throw 'Uninstall left files or registry keys' }
}

Install-WeavoraPackage
foreach ($file in (Get-ChildItem release/app -File)) {
    foreach ($path in @($dir, $portable)) {
        if ((Get-FileHash "$path/$($file.Name)").Hash -ne (Get-FileHash $file.FullName).Hash) {
            throw "Unexpected package contents: $file"
        }
    }
}
$expected = '"{0}\WeavoraLite.exe" --invite "%1"' -f $dir
if (((Get-Item $protocol).GetValueNames() -notcontains 'URL Protocol') -or
    ((Get-Item $command).GetValue('') -cne $expected)) {
    throw 'Incorrect protocol registration'
}
Uninstall-WeavoraPackage
if (Test-Path $protocol) { throw 'Protocol registration left behind' }

# An existing owner, or an owner that takes over after installation, must be preserved.
Install-WeavoraPackage
$foreign = '"C:\Example\Other.exe" "%1"'
try {
    Set-Item -LiteralPath $command -Value $foreign
    Uninstall-WeavoraPackage
    if ((Get-Item $command).GetValue('') -cne $foreign) { throw 'Foreign protocol removed' }
    Install-WeavoraPackage
    if ((Get-Item $command).GetValue('') -cne $foreign) { throw 'Foreign protocol overwritten' }
    Uninstall-WeavoraPackage
} finally {
    if ((Test-Path $command) -and ((Get-Item $command).GetValue('') -ceq $foreign)) {
        Remove-Item -LiteralPath $protocol -Recurse -Force
    }
}
