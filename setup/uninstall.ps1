param([switch]$Quiet, [switch]$NoPause)
. (Join-Path $PSScriptRoot 'common.ps1')
$lock = Enter-SetupLock ([Diagnostics.Stopwatch]::StartNew()) -Uninstall
try {
    $list = Get-InstallPath 'installed-files.txt'
    $files = @()
    if ([IO.File]::Exists($list)) {
        $files = [IO.File]::ReadAllLines($list)
        foreach ($rel in $files) { $null = Get-ProductPath $rel }
    }
    # Remove the entry point first. A concurrent 1.1.2 launch must not lose its DLLs.
    if ($files -contains 'ytdl_host.exe') { Remove-ProductFile 'ytdl_host.exe' }
    Unregister-NativeHosts
    foreach ($rel in $files) { if ($rel -ne 'ytdl_host.exe') { Remove-ProductFile $rel } }
    foreach ($rel in @('installed-files.txt','config.json','host.log','host.log.1','update.log',
        'outputs.sqlite3','outputs.sqlite3-journal',"$hostName.json")) {
        Remove-ProductFile $rel
    }
    $statusDir = Get-InstallPath 'update-status'
    if ([IO.Directory]::Exists($statusDir)) {
        foreach ($file in [IO.Directory]::GetFiles($statusDir, '*.json')) {
            $name = [IO.Path]::GetFileName($file)
            if ($name -cmatch '^[a-z0-9]{8,32}\.json\z') { Remove-ProductFile "update-status\$name" }
        }
        if ([IO.Directory]::Exists($statusDir) -and ![IO.Directory]::GetFileSystemEntries($statusDir).Length) {
            [IO.Directory]::Delete($statusDir)
        }
    }
} finally { $lock.Dispose() } # DeleteOnClose removes activity.lock without an unlock/delete race.
if ([IO.Directory]::Exists($installDir) -and ![IO.Directory]::GetFileSystemEntries($installDir).Length) {
    [IO.Directory]::Delete($installDir)
}
Write-Host 'Помощник удалён. Скачанные файлы сохранены. Расширение можно удалить на chrome://extensions.'
