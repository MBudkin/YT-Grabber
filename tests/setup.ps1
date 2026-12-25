# Windows PowerShell 5.1. The entry points run only from a new temporary package.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$sandbox = Join-Path $temp ('ytg-setup-' + [guid]::NewGuid().ToString('N'))
$package = "$sandbox\YT-Grabber"
$app = "$package\app"
$local = "$sandbox\тест установки"
$target = "$local\YT Grabber"
$utf8 = [Text.UTF8Encoding]::new($false)
$bom = [Text.UTF8Encoding]::new($true)

function Assert-True($condition, [string]$message) {
    if (!$condition) { throw $message }
}
function Expect-Failure([scriptblock]$action, [string]$message) {
    try { & $action } catch {
        if ("$_" -notlike "*$message*") { throw }
        return
    }
    throw "Expected error containing $message"
}
function Write-Text($path, $value) {
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
    [IO.File]::WriteAllText($path, $value, $utf8)
}
function Write-Release([string]$version) {
    $hashes = [ordered]@{}
    foreach ($file in Get-ChildItem -LiteralPath $package -File -Recurse -Force) {
        $name = $file.FullName.Substring($package.Length + 1).Replace('\','/')
        if ($name -notin 'release.json','release.sig') {
            $hashes[$name] = (Get-FileHash -LiteralPath $file.FullName).Hash.ToLowerInvariant()
        }
    }
    Write-Text "$package\release.json" (@{version=$version;files=$hashes} | ConvertTo-Json -Compress)
}
function New-TestPackage([string]$version) {
    foreach ($file in @('ytdl_host.exe','bin\yt-dlp.exe','bin\qjs.exe','bin\ffmpeg\ffmpeg.exe','bin\ffmpeg\ffprobe.exe',
        'bin\yt-dlp-plugins\ytgrabber.zip','_internal\base_library.zip','extension\background.js')) {
        Write-Text "$app\$file" $version
    }
    Write-Text "$app\extension\manifest.json" (@{version=$version} | ConvertTo-Json)
    Write-Text "$package\VERSION.txt" $version
    Write-Release $version
}
function Invoke-TestInstall { & "$package\setup\install.ps1" -Quiet }
function Invoke-TestUpdate([string]$version, [string]$status, [string]$message = '') {
    $id = [guid]::NewGuid().ToString('N')
    $record = "$target\update-status\$id.json"
    Write-Text $record '{"status":"pending"}'
    & "$package\setup\update.ps1" -Version $version -Attempt $id
    $code = $LASTEXITCODE
    $data = [IO.File]::ReadAllText($record) | ConvertFrom-Json
    Assert-True ($code -eq [int]($status -eq 'failed')) "Unexpected exit code $code for $version ($($data.error))"
    Assert-True ($data.status -eq $status -and $data.version -eq $version -and $data.attempt -eq $id) "Incorrect status: $data"
    Assert-True ($data.error -like "*$message*") "Expected error containing '$message', got '$($data.error)'"
}
function Get-InstalledSnapshot {
    $files = foreach ($file in Get-ChildItem -LiteralPath $target -File -Recurse -Force) {
        if ($file.FullName -like "$target\update-status\*" -or $file.Name -in 'update.log','activity.lock') { continue }
        $file.FullName + ':' + (Get-FileHash -LiteralPath $file.FullName).Hash
    }
    return ($files -join '|')
}
function Assert-Unchanged {
    Assert-True ((Get-InstalledSnapshot) -eq $before) 'Installed files changed unexpectedly'
    Assert-True (!(Get-ChildItem -LiteralPath $local -Directory -Filter 'YT-Grabber-*')) 'Staging or backup leaked'
    Assert-True ([IO.File]::ReadAllText("$local\registration") -eq '1.1.2') 'Previous registration lost'
}

try {
    $null = [IO.Directory]::CreateDirectory($package)
    Copy-Item -LiteralPath "$root\setup" -Destination $package -Recurse
    # Replace the real profile and prevent registry access, even if a mock is removed.
    $path = "$package\setup\common.ps1"
    $common = [IO.File]::ReadAllText($path).Replace("[Environment]::GetFolderPath('LocalApplicationData')", '$testProfile')
    $common = $common.Replace('[Microsoft.Win32.Registry]::CurrentUser', '(throw "unexpected registry access")')
    Assert-True ($common.Contains('$local = $testProfile')) 'Cannot redirect the installation'
    $testProfile = $local
    $common += @'
if ($fault -in 'legacy','shared') { $waitSeconds = 2 }
function Test-HostRunning([string]$backupExe) {
    return ($fault -eq 'legacy' -or ($fault -eq 'race' -and $backupExe))
}
function Register-NativeHosts($changes) {
    $key = "$local\registration"
    if ([IO.File]::Exists($key)) { $changes.Push([IO.File]::ReadAllText($key)) }
    [IO.File]::WriteAllText($key, [IO.File]::ReadAllText("$installDir\ytdl_host.exe"))
    if ($fault -eq 'registry') { throw 'injected registry failure' }
}
function Undo-Registration($change) { [IO.File]::WriteAllText("$local\registration", $change) }
function Unregister-NativeHosts { [IO.File]::Delete("$local\registration") }
'@
    [IO.File]::WriteAllText($path, $common, $bom)
    $path = "$package\setup\update.ps1"
    $update = [IO.File]::ReadAllText($path).Replace('Local\YTGrabberUpdate', ('Local\ytg-test-' + [guid]::NewGuid()))
    [IO.File]::WriteAllText($path, $update, $bom)
    $path = "$package\setup\deployment.ps1"
    $mocks = @'
function Get-AvailableSpace { if ($fault -eq 'space') { return 0 }; return 1GB }
function Unblock-File($LiteralPath) {
    if ($fault -eq 'copy' -and !$faultState.Lock) {
        # Mocks run after copying the first staged file. Force File.Copy itself to fail on the second.
        $next = @($release.Files.Keys)[1]
        $faultState.Lock = [IO.File]::Open("$package\app\$next", 'Open','Read','None')
    }
}
function Invoke-HostCheck([string]$directory, [string]$command, [version]$version) {
    if ($command -eq '--verify-manifest') {
        if ($directory -ne "$package\app" -or [IO.File]::ReadAllText("$directory\ytdl_host.exe") -ne $version.ToString()) {
            throw 'Unexpected signature check arguments'
        }
        if ([IO.File]::ReadAllText("$package\release.sig") -ne 'valid') { throw 'injected signature failure' }
        return
    }
    if ($command -ne '--self-test' -or $directory -ne $installDir) { throw 'Unexpected self-test arguments' }
    try {
        $reader = [IO.File]::Open("$installDir\activity.lock",'Open','Read','ReadWrite')
        $reader.Dispose()
        throw 'Self-test without an exclusive lock'
    } catch [IO.IOException] {}
    if ($fault -eq 'self-test' -or [IO.File]::ReadAllText("$installDir\ytdl_host.exe") -ne $version.ToString()) {
        throw 'injected self-test failure'
    }
}
'@
    [IO.File]::AppendAllText($path, $mocks, $utf8)

    $fault = ''
    Write-Text "$app\bin\obsolete.dll" 'old'
    New-TestPackage '1.1.2'
    Invoke-TestInstall
    Assert-True ([IO.File]::Exists("$target\config.json")) 'Missing defaults'
    Write-Text "$target\config.json" '{"defaultDir":"Сохранить"}'
    Write-Text "$target\bin\user.mkv" 'download'
    Write-Text "$target\outputs.sqlite3" 'database'
    Write-Text "$target\outputs.sqlite3-journal" 'journal'
    $before = Get-InstalledSnapshot
    [IO.File]::Delete("$app\bin\obsolete.dll")
    Write-Text "$app\bin\new.dll" 'new'
    New-TestPackage '1.1.3'
    Invoke-TestUpdate '1.1.3' 'failed' 'подпись'
    Write-Text "$package\release.sig" 'bad'
    Expect-Failure { Invoke-TestInstall } 'injected signature failure'
    Invoke-TestUpdate '1.1.3' 'failed' 'injected signature failure'
    Write-Text "$app\bin\new.dll" 'corrupt'
    Expect-Failure { Invoke-TestInstall } 'контрольная сумма'
    Write-Text "$package\release.sig" 'valid'
    [IO.File]::Delete("$app\bin\new.dll")
    Expect-Failure { Invoke-TestInstall } 'Неполный пакет'
    Write-Text "$app\bin\new.dll" 'new'
    Write-Text "$app\extra.txt" 'not in manifest'
    Expect-Failure { Invoke-TestInstall } 'Лишний файл'
    [IO.File]::Delete("$app\extra.txt")
    Write-Text "$app\config.json" 'overwrite'
    Write-Release '1.1.3'
    Expect-Failure { Invoke-TestInstall } 'Неизвестный компонент'
    [IO.File]::Delete("$app\config.json")
    Write-Release '1.1.3'
    Invoke-TestUpdate '1.1.4' 'failed' 'версия'
    Assert-Unchanged

    foreach ($fault in 'space','copy','legacy','race','self-test','registry') {
        $faultState = @{}
        $errorText = switch ($fault) {
            'space' { 'Недостаточно места' }
            'copy' { 'Не удалось скопировать' }
            'legacy' { 'отложена' }
            'race' { 'занят' }
            default { "injected $fault failure" }
        }
        try { Invoke-TestUpdate '1.1.3' 'failed' $errorText }
        finally { if ($faultState.Lock) { $faultState.Lock.Dispose() } }
        Assert-Unchanged
    }
    $fault = ''
    $dll = [IO.File]::Open("$target\bin\obsolete.dll", 'Open','Read','None')
    try { Invoke-TestUpdate '1.1.3' 'failed' 'obsolete.dll' } finally { $dll.Dispose() }
    Assert-Unchanged
    $fault = 'shared'
    $otherProfile = [IO.File]::Open("$target\activity.lock", 'Open','ReadWrite','ReadWrite')
    try {
        $second = [IO.File]::Open("$target\activity.lock", 'Open','ReadWrite','ReadWrite')
        $second.Dispose()
        Invoke-TestUpdate '1.1.3' 'failed' 'отложена'
        Assert-Unchanged
    } finally { $otherProfile.Dispose() }
    $fault = ''
    Invoke-TestUpdate '1.1.3' 'ok'
    Assert-True (![IO.File]::Exists("$target\bin\obsolete.dll") -and [IO.File]::Exists("$target\bin\new.dll")) 'Incorrect inventory'
    Assert-True ([IO.File]::ReadAllText("$target\config.json") -eq '{"defaultDir":"Сохранить"}') 'Config overwritten'
    Assert-True ([IO.File]::ReadAllText("$target\outputs.sqlite3") -eq 'database') 'Database overwritten'
    $after = Get-InstalledSnapshot
    $fault = 'registry'
    Invoke-TestUpdate '1.1.3' 'ok'
    New-TestPackage '1.1.2'
    Invoke-TestUpdate '1.1.2' 'ok'
    Expect-Failure { Invoke-TestInstall } 'более новая версия'
    Assert-True ((Get-InstalledSnapshot) -eq $after) 'Stale update changed installed version'
    $fault = ''
    & "$package\setup\uninstall.ps1" -Quiet
    $remaining = @(Get-ChildItem -LiteralPath $target -File -Recurse -Force)
    Assert-True ($remaining.Count -eq 1 -and $remaining[0].Name -eq 'user.mkv') 'Uninstall left data or removed a download'
    Write-Host 'Setup tests passed.'
} finally {
    $full = [IO.Path]::GetFullPath($sandbox)
    if ([IO.Path]::GetDirectoryName($full) -eq $temp -and [IO.Path]::GetFileName($full) -match '^ytg-setup-[a-f0-9]{32}\z') {
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}
