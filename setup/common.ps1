$ErrorActionPreference = 'Stop'
$local = [Environment]::GetFolderPath('LocalApplicationData')
$installDir = [IO.Path]::GetFullPath((Join-Path $local 'YT Grabber'))
$hostName = 'com.ytgrabber.host'
$browsers = @('Google\Chrome', 'Google\Chrome for Testing', 'Microsoft\Edge',
    'BraveSoftware\Brave-Browser', 'Chromium', 'Yandex\YandexBrowser', 'Vivaldi')
$manifest = Join-Path $installDir "$hostName.json"
$utf8 = [Text.UTF8Encoding]::new($false)
# Leave time for the transaction and the browser's final poll within its five-minute deadline.
$waitSeconds = 210

function Get-InstallPath([string]$relative) {
    if (!$relative -or $relative -match '[:*?"<>|\x00-\x1f]|(^|[\\/])([. ]*[\\/]|$)|[. ]([\\/]|$)') {
        throw "Недопустимый путь: $relative"
    }
    $path = [IO.Path]::GetFullPath([IO.Path]::Combine($installDir, $relative))
    if (!$path.StartsWith($installDir + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Недопустимый путь: $relative" }
    $node = $path
    while ($node -ne $local) {
        if (([IO.Directory]::Exists($node) -or [IO.File]::Exists($node)) -and
            ([IO.File]::GetAttributes($node) -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Ссылка в пути установки: $node"
        }
        $node = [IO.Path]::GetDirectoryName($node)
    }
    return $path
}

# Both the package and the previous installed-files.txt are limited to product paths.
function Get-ProductPath([string]$relative) {
    if ($relative -notmatch '^(ytdl_host\.exe|(_internal|bin|extension)\\.+)\z') {
        throw "Неизвестный компонент: $relative"
    }
    return Get-InstallPath $relative
}

function Remove-ProductFile([string]$relative) {
    $file = Get-InstallPath $relative
    if ([IO.File]::Exists($file)) { Remove-Item -Force -LiteralPath $file }
    $dir = [IO.Path]::GetDirectoryName($file)
    while ($dir -ne $installDir -and [IO.Directory]::Exists($dir) -and ![IO.Directory]::GetFileSystemEntries($dir).Length) {
        [IO.Directory]::Delete($dir)
        $dir = [IO.Path]::GetDirectoryName($dir)
    }
}

# 1.1.2 and earlier do not open activity.lock. Check again after moving the old
# executable out of the way, in case Chrome started it just before the rename.
function Test-HostRunning([string]$backupExe) {
    $exe = [IO.Path]::Combine($installDir, 'ytdl_host.exe')
    foreach ($process in @(Get-Process -Name ytdl_host -ErrorAction SilentlyContinue)) {
        try {
            $path = $process.Path
            if (!$process.HasExited -and (!$path -or $path -eq $exe -or $path -eq $backupExe)) { return $true }
        } finally { $process.Dispose() }
    }
    return $false
}

function Enter-SetupLock($timer, [switch]$Uninstall) {
    $file = Get-InstallPath 'activity.lock'
    $null = [IO.Directory]::CreateDirectory($installDir)
    $options = [IO.FileOptions]::None
    if ($Uninstall) { $options = [IO.FileOptions]::DeleteOnClose }
    while ($timer.Elapsed.TotalSeconds -lt $waitSeconds) {
        if (!(Test-HostRunning)) {
            try {
                return [IO.FileStream]::new($file, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite,
                    [IO.FileShare]::None, 4096, $options)
            } catch [IO.IOException] {
                if (($_.Exception.HResult -band 0xffff) -notin 32,33) { throw }
            }
        }
        Start-Sleep -Milliseconds 500
    }
    throw 'Установка отложена. Дождитесь завершения загрузок во всех профилях браузера и повторите попытку.'
}

function Register-NativeHosts($changes) {
    $root = [Microsoft.Win32.Registry]::CurrentUser
    foreach ($browser in $browsers) {
        $path = "Software\$browser\NativeMessagingHosts\$hostName"
        $key = $root.OpenSubKey($path, $true)
        $existed = $null -ne $key
        if (!$existed) { $key = $root.CreateSubKey($path) }
        try {
            $value = $key.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if ($value -is [string] -and $value -eq $manifest) { continue }
            $kind = if ($null -ne $value) { $key.GetValueKind('') }
            $changes.Push(@{ Path=$path; Existed=$existed; Value=$value; Kind=$kind })
            $key.SetValue('', $manifest)
        } finally { $key.Dispose() }
    }
}

function Undo-Registration($change) {
    $root = [Microsoft.Win32.Registry]::CurrentUser
    $key = $root.OpenSubKey($change.Path, $true)
    try {
        if ($null -ne $change.Value) { $key.SetValue('', $change.Value, $change.Kind) }
        else { $key.DeleteValue('', $false) }
        $remove = !$change.Existed -and !$key.ValueCount -and !$key.SubKeyCount
    } finally { $key.Dispose() }
    if ($remove) { $root.DeleteSubKey($change.Path, $false) }
}

function Unregister-NativeHosts {
    $root = [Microsoft.Win32.Registry]::CurrentUser
    foreach ($browser in $browsers) {
        $path = "Software\$browser\NativeMessagingHosts\$hostName"
        $key = $root.OpenSubKey($path, $true)
        if (!$key) { continue }
        try {
            if ($key.GetValue('') -ne $manifest) { continue }
            $key.DeleteValue('', $false)
            $remove = !$key.ValueCount -and !$key.SubKeyCount
        } finally { $key.Dispose() }
        if ($remove) { $root.DeleteSubKey($path, $false) }
    }
}
