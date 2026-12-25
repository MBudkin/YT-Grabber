param([int]$WaitPid, [string]$Version, [string]$Attempt, [string]$Cleanup)
# Started detached by the helper. WaitPid remains accepted for older callers.
# Enter-SetupLock waits for every installed helper, including the process that launched us.
$timer = [Diagnostics.Stopwatch]::StartNew()
. (Join-Path $PSScriptRoot 'common.ps1')

function Write-Log([string]$text) {
    try { Add-Content -LiteralPath (Get-InstallPath 'update.log') -Value ("{0:s} {1}" -f (Get-Date), $text) -Encoding UTF8 } catch {}
}

function Write-Status([string]$status, [string]$err) {
    if ($Attempt -cnotmatch '^[a-z0-9]{8,32}\z') { return }
    $data = [ordered]@{ version = $Version; attempt = $Attempt; status = $status; error = $err
        at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
    try {
        $file = Get-InstallPath "update-status\$Attempt.json"
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
        $tmp = "$file.$([guid]::NewGuid()).tmp"
        [IO.File]::WriteAllText($tmp, ($data | ConvertTo-Json -Compress), $utf8)
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($tmp, $file, [NullString]::Value) }
        else { [IO.File]::Move($tmp, $file) }
    } catch { Write-Log "Status $status failed: $_" }
    finally { if ($tmp -and [IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}

# Also coordinate with older detached updaters that only know this mutex.
$mutex = [Threading.Mutex]::new($false, 'Local\YTGrabberUpdate')
$owned = $false
$code = 0
try {
    try { $owned = $mutex.WaitOne([TimeSpan]::FromSeconds($waitSeconds)) }
    catch [Threading.AbandonedMutexException] { $owned = $true }
    if (!$owned) { throw 'Другое обновление ещё выполняется.' }
    if (!$Version) { throw 'Не указана версия обновления.' }
    Write-Status 'installing' ''
    $statusDir = Get-InstallPath 'update-status'
    Get-ChildItem -LiteralPath $statusDir -File -Filter '*.json' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -cmatch '^[a-z0-9]{8,32}\.json\z' -and $_.Name -ne "$Attempt.json" -and
            $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
        Remove-Item -Force -ErrorAction SilentlyContinue
    . (Join-Path $PSScriptRoot 'deployment.ps1')
    $installed = Install-Release (Split-Path $PSScriptRoot) $Version $timer
    Write-Status 'ok' ''
    Write-Log "installed $installed (requested $Version)"
} catch {
    Write-Status 'failed' "$_"
    Write-Log "FAILED: $_"
    $code = 1
} finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    if ($Cleanup) {
        $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
        $full = [IO.Path]::GetFullPath($Cleanup)
        if ([IO.Path]::GetDirectoryName($full) -eq $temp -and (Split-Path -Leaf $full) -like 'ytgrabber-update-*' -and
            $PSScriptRoot -eq "$full\pkg\YT-Grabber\setup") {
            Set-Location -LiteralPath $temp
            Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
exit $code
