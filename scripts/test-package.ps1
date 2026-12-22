# Run only on a disposable Windows runner with a fresh profile.
$ErrorActionPreference = 'Stop'
$dir = "$env:LOCALAPPDATA\Programs\WeavoraLite"
$reg = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\WeavoraLite'
$protocol = 'HKCU:\Software\Classes\weavora'
$command = "$protocol\shell\open\command"
$displayName = if ((Get-UICulture).TwoLetterISOLanguageName -eq 'zh') { '织界 Lite' } else { 'Weavora Lite' }
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "$displayName.lnk"
$otherName = if ($displayName -eq '织界 Lite') { 'Weavora Lite' } else { '织界 Lite' }
$otherShortcut = Join-Path ([Environment]::GetFolderPath('Programs')) "$otherName.lnk"
$oldDir = Join-Path $env:RUNNER_TEMP 'Weavora prior install'
foreach ($path in @($dir, $oldDir, $reg, $protocol, $shortcut, $otherShortcut)) {
    if (Test-Path -LiteralPath $path) { throw "Existing installation, shortcut or protocol detected: $path" }
}

# Only execute the current version, even if release contains older builds.
$root = Split-Path -Parent $PSScriptRoot
$release = Join-Path $root 'release'
$version = (Get-Content -LiteralPath "$root\package.json" -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Expected a numeric x.y.z version' }
$base = "WeavoraLite-$version-Windows-x64"
$setup = "$base-Setup.exe"
$bundle = "$base-Portable.zip"
$source = "WeavoraLite-$version-Source.zip"
$checksums = Get-Content -LiteralPath "$release\SHA256SUMS.txt"
foreach ($file in @($setup, $bundle, $source)) {
    $hash = (Get-FileHash -LiteralPath "$release\$file" -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($checksums -cnotcontains "$hash  $file") { throw "Missing or incorrect checksum: $file" }
}
$portable = Join-Path $env:RUNNER_TEMP 'portable'
Expand-Archive -LiteralPath "$release\$bundle" -DestinationPath $portable
Expand-Archive -LiteralPath "$release\$source" -DestinationPath "$env:RUNNER_TEMP/source"
foreach ($file in @(
    'QuickStart.html', 'README.windows.md', 'src/ui/PlayerGuide.tsx', 'server/ACCOUNTS.md', 'server/ROOMS.md', 'server/TURN.md',
    'server/src/account.rs', 'server/src/rooms.rs', 'server/rooms_backup.py', 'server/turn_config.py',
    'src/account/account.ts', 'src/rooms/roomLease.ts', 'src/files/filePacer.ts', 'src/i18n.ts', 'src/locales/app.ts',
    'public/screen.html', 'internal/desktop/viewer_windows.go', 'internal/desktop/fullscreen_windows.go',
    'main.go', 'server/Cargo.lock', 'server/src/main.rs', 'server/public/index.html',
    'server/compose.yaml', 'scripts/package-server.mjs', 'server/INSTALL.md', 'server/install.sh',
    'server/installer/manage.py', 'server/installer/bundle.py',
    'server/installer/tls.py', 'server/installer/containers.py'
)) {
    if (!(Test-Path "$env:RUNNER_TEMP/source/$file")) { throw "Missing source file: $file" }
}
if ((Get-FileHash "$portable/README.md").Hash -ne (Get-FileHash "$root/README.windows.md").Hash) {
    throw 'Expected the standalone player instructions in the portable package'
}
function Assert-WeavoraRegistration([string] $destination) {
    if (!(Test-Path $reg)) { throw 'Missing uninstaller registration' }
    if ((Get-ItemPropertyValue -LiteralPath $reg -Name InstallLocation) -ne $destination) {
        throw 'Unexpected installation location'
    }
    if ((Get-ItemPropertyValue -LiteralPath $reg -Name UninstallString) -ne ('"{0}\Uninstall.exe"' -f $destination)) {
        throw 'Unexpected uninstaller path'
    }
    if ((Get-ItemPropertyValue -LiteralPath $reg -Name DisplayName) -cne $displayName) {
        throw 'Unexpected installer display language'
    }
    if (!(Test-Path -LiteralPath $shortcut)) { throw 'Missing localized Start Menu shortcut' }
}
function Install-WeavoraPackage([string] $destination = $dir) {
    # NSIS requires an unquoted /D as the final argument, even for paths with spaces.
    $options = if ($destination -eq $dir) { '/S' } else { "/S /D=$destination" }
    if ((Start-Process "$release\$setup" -ArgumentList $options -Wait -PassThru).ExitCode -ne 0) {
        throw 'Silent installation failed'
    }
    Assert-WeavoraRegistration $destination
}
function Uninstall-WeavoraPackage([string] $destination = $dir) {
    if ((Start-Process "$destination\Uninstall.exe" -ArgumentList '/S' -Wait -PassThru).ExitCode -ne 0) {
        throw 'Silent uninstall failed'
    }
    # NSIS may finish cleanup in a second process launched from the temp directory.
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    while ((Test-Path -LiteralPath $destination) -and [DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath $destination) { throw 'Uninstall left files' }
    if ($destination -ne $dir) { return }
    if (Test-Path $reg) { throw 'Uninstall left registry keys' }
    if (Test-Path -LiteralPath $shortcut) { throw 'Start Menu shortcut left behind' }
}

Install-WeavoraPackage
foreach ($file in (Get-ChildItem -LiteralPath "$release\app" -File)) {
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

# Simulate changing display languages and installation paths, then running
# the old uninstaller. Do not change the user's real Windows language.
Install-WeavoraPackage $oldDir
Move-Item -LiteralPath $shortcut -Destination $otherShortcut
Set-ItemProperty -LiteralPath $reg -Name DisplayName -Value $otherName
Install-WeavoraPackage
if (Test-Path -LiteralPath $otherShortcut) { throw 'Old localized shortcut left behind' }
Uninstall-WeavoraPackage $oldDir
Assert-WeavoraRegistration $dir
if ((Get-Item $command).GetValue('') -cne $expected) { throw 'Lost invite handler after moving the app' }
Uninstall-WeavoraPackage
if (Test-Path $protocol) { throw 'Moved protocol registration left behind' }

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
