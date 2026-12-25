# Read only files actually enumerated below the package root. A name from release.json
# must never be treated as an arbitrary path to read or install.
function Get-ReleaseFiles([IO.DirectoryInfo]$folder) {
    if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Ссылка в пакете: $folder" }
    foreach ($entry in $folder.GetFileSystemInfos()) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Ссылка в пакете: $entry" }
        if ($entry -is [IO.DirectoryInfo]) { Get-ReleaseFiles $entry }
        else { $entry }
    }
}

function Assert-FileHash([string]$path, [string]$digest) {
    $stream = [IO.File]::OpenRead($path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
        if ($hash -ne $digest) { throw "Неверная контрольная сумма: $([IO.Path]::GetFileName($path))" }
    } finally { $sha.Dispose(); $stream.Dispose() }
}

function Get-ExtensionVersion([string]$path) {
    $value = ([IO.File]::ReadAllText($path) | ConvertFrom-Json).version
    if ($value -isnot [string] -or $value -notmatch '^[0-9]+(\.[0-9]+){2}\z') { throw 'Неверная версия расширения.' }
    return [version]$value
}

function Get-VerifiedRelease([string]$package, [string]$expectedVersion) {
    $files = @(Get-ReleaseFiles $package)
    $release = [IO.File]::ReadAllText("$package\release.json") | ConvertFrom-Json
    $version = $release.version
    if ($version -isnot [string] -or $version -notmatch '^[0-9]+(\.[0-9]+){2}\z' -or
        ($expectedVersion -and $version -ne $expectedVersion) -or $release.files -isnot [PSCustomObject]) {
        throw 'Неверный манифест выпуска или версия обновления.'
    }
    $hashes = @{}
    foreach ($property in $release.files.PSObject.Properties) {
        if ($property.Value -isnot [string] -or $property.Value -cnotmatch '^[a-f0-9]{64}\z') {
            throw "Неверная контрольная сумма: $($property.Name)"
        }
        $hashes.Add($property.Name, $property.Value)
    }
    foreach ($name in @('app/ytdl_host.exe','app/extension/manifest.json','app/extension/background.js',
        'app/_internal/base_library.zip','app/bin/yt-dlp.exe','app/bin/qjs.exe','app/bin/yt-dlp-plugins/ytgrabber.zip',
        'app/bin/ffmpeg/ffmpeg.exe','app/bin/ffmpeg/ffprobe.exe','VERSION.txt','setup/common.ps1',
        'setup/deployment.ps1','setup/install.ps1','setup/update.ps1','setup/uninstall.ps1')) {
        if (!$hashes.ContainsKey($name)) { throw "Неполный пакет: $name" }
    }
    $app = [ordered]@{}
    $bytes = 0L
    foreach ($file in $files) {
        $name = $file.FullName.Substring($package.Length + 1).Replace('\','/')
        if ($name -in 'release.json','release.sig') { continue }
        if (!$hashes.ContainsKey($name)) { throw "Лишний файл в пакете: $name" }
        Assert-FileHash $file.FullName $hashes[$name]
        if ($name.StartsWith('app/', [StringComparison]::OrdinalIgnoreCase)) {
            $relative = $name.Substring(4).Replace('/','\')
            $null = Get-ProductPath $relative
            $app.Add($relative, $hashes[$name])
            $bytes += $file.Length
        }
        $hashes.Remove($name)
    }
    if ($hashes.Count) { throw "Неполный пакет: $(@($hashes.Keys)[0])" }
    if ([IO.File]::ReadAllText("$package\VERSION.txt").Trim() -ne $version -or
        (Get-ExtensionVersion "$package\app\extension\manifest.json").ToString() -ne $version) {
        throw 'Версии компонентов пакета не совпадают.'
    }
    if ([IO.File]::Exists("$package\release.sig")) {
        Invoke-HostCheck "$package\app" '--verify-manifest' $version
    } elseif ($expectedVersion) {
        throw 'Для автообновления требуется подпись release.sig.'
    }
    return @{ Version=[version]$version; Files=$app; Bytes=$bytes }
}

function Get-AvailableSpace {
    return [IO.DriveInfo]::new([IO.Path]::GetPathRoot($installDir)).AvailableFreeSpace
}

function Copy-ReleaseFiles($release, [string]$package, [string]$stage) {
    # Old files will be renamed on this volume, not duplicated. Reserve room for
    # filesystem overhead, the native manifest, inventory, defaults and status.
    if ((Get-AvailableSpace) -lt ($release.Bytes + 16MB + 4KB * $release.Files.Count)) {
        throw 'Недостаточно места для распаковки новой версии YT Grabber.'
    }
    foreach ($relative in $release.Files.Keys) {
        $dest = "$stage\$relative"
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        try { [IO.File]::Copy("$package\app\$relative", $dest) }
        catch [IO.IOException] { throw "Не удалось скопировать $relative. $($_.Exception.Message)" }
        Assert-FileHash $dest $release.Files[$relative]
        Unblock-File -LiteralPath $dest
    }
    [IO.File]::WriteAllLines("$stage\installed-files.txt", [string[]]$release.Files.Keys, $utf8)
    $data = [ordered]@{ name=$hostName; description='YT Grabber'; type='stdio'; path="$installDir\ytdl_host.exe"
        allowed_origins=@('chrome-extension://ielgkfmkaipmjgmgabobogdjcgdmaejm/') }
    [IO.File]::WriteAllText("$stage\$hostName.json", ($data | ConvertTo-Json), $utf8)
}

function Invoke-HostCheck([string]$directory, [string]$command, [version]$version) {
    $start = [Diagnostics.ProcessStartInfo]::new("$directory\ytdl_host.exe", "$command $version")
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.WorkingDirectory = $directory
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (!$process.WaitForExit(30000) -or $process.ExitCode -ne 0) {
            if ($command -eq '--verify-manifest') { throw 'Не удалось проверить подпись выпуска.' }
            throw "Не удалось запустить помощник версии $version."
        }
    } finally { $process.Dispose() }
}

function Move-InstallFile($moves, [string]$source, [string]$target) {
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
    try { [IO.File]::Move($source, $target) }
    catch [IO.IOException] { throw "Не удалось заменить $([IO.Path]::GetFileName($source)): $($_.Exception.Message)" }
    $moves.Push(@($source, $target))
}

function Set-InstalledRelease($release, [string]$stage, [string]$backup, [bool]$update) {
    $extension = Get-InstallPath 'extension\manifest.json'
    $list = Get-InstallPath 'installed-files.txt'
    $exe = Get-InstallPath 'ytdl_host.exe'
    if ($update -and (![IO.File]::Exists($extension) -or ![IO.File]::Exists($exe) -or ![IO.File]::Exists($list))) {
        throw 'Установка YT Grabber не найдена или повреждена.'
    }
    if ([IO.File]::Exists($extension)) {
        $current = Get-ExtensionVersion $extension
        if ($update -and $current -ge $release.Version) {
            # A different profile already installed this or a later release.
            Invoke-HostCheck $installDir '--self-test' $current
            return $current
        }
        if ($current -gt $release.Version) { throw "Уже установлена более новая версия $current." }
    }

    $old = [ordered]@{}
    if ([IO.File]::Exists($list)) {
        foreach ($relative in [IO.File]::ReadAllLines($list)) {
            $old.Add($relative, (Get-ProductPath $relative))
        }
    }
    $new = [ordered]@{}
    foreach ($relative in $release.Files.Keys) {
        $path = Get-ProductPath $relative
        if (!$old.Contains($relative) -and [IO.File]::Exists($path)) { throw "Файл уже существует: $relative" }
        $new.Add($relative, $path)
    }
    foreach ($relative in @('installed-files.txt', "$hostName.json")) {
        $old[$relative] = $new[$relative] = Get-InstallPath $relative
    }
    $config = Get-InstallPath 'config.json'
    if (![IO.File]::Exists($config)) {
        $defaults = [ordered]@{ ytdlpPath="$installDir\bin\yt-dlp.exe"; ffmpegPath="$installDir\bin\ffmpeg"
            defaultDir="$env:USERPROFILE\Downloads\YT Grabber"; maxConcurrent=2 }
        [IO.File]::WriteAllText("$stage\config.json", ($defaults | ConvertTo-Json), $utf8)
        $new['config.json'] = $config
    }

    # Rename only managed files. User downloads may even be inside bin/ or extension/.
    # The executable leaves first and returns last, including during rollback.
    $moves = [Collections.Generic.Stack[object]]::new()
    $changes = [Collections.Generic.Stack[object]]::new()
    try {
        if ([IO.File]::Exists($exe)) {
            Move-InstallFile $moves $exe "$backup\ytdl_host.exe"
            if (Test-HostRunning "$backup\ytdl_host.exe") { throw 'Помощник занят. Повторите попытку позже.' }
        }
        foreach ($relative in $old.Keys) {
            if ($relative -ne 'ytdl_host.exe' -and [IO.File]::Exists($old[$relative])) {
                Move-InstallFile $moves $old[$relative] "$backup\$relative"
            }
        }
        foreach ($relative in $new.Keys) {
            if ($relative -ne 'ytdl_host.exe') {
                Move-InstallFile $moves "$stage\$relative" $new[$relative]
            }
        }
        Move-InstallFile $moves "$stage\ytdl_host.exe" $exe
        if ((Get-ExtensionVersion $extension) -ne $release.Version) { throw 'Версия установленного расширения неверна.' }
        Invoke-HostCheck $installDir '--self-test' $release.Version
        Register-NativeHosts $changes
        return $release.Version
    } catch {
        $failure = $_
        $errors = @()
        while ($changes.Count) {
            try { Undo-Registration $changes.Pop() } catch { $errors += $_ }
        }
        while ($moves.Count) {
            $move = $moves.Pop()
            try { [IO.File]::Move($move[1], $move[0]) } catch { $errors += $_ }
        }
        if ($errors) { throw "$failure Откат не завершён: $($errors[0]). Резервная копия: $backup" }
        throw $failure
    }
}

function Install-Release([string]$package, [string]$expectedVersion, $timer) {
    $release = Get-VerifiedRelease $package $expectedVersion
    $work = [IO.Path]::Combine($local, ('YT-Grabber-' + [guid]::NewGuid().ToString('N')))
    $stage = "$work\new"
    $backup = "$work\old"
    $lock = $null
    $committed = $false
    try {
        Copy-ReleaseFiles $release $package $stage
        $lock = Enter-SetupLock $timer
        $installed = Set-InstalledRelease $release $stage $backup ([bool]$expectedVersion)
        $committed = $true
        return $installed
    } finally {
        if ($lock) { $lock.Dispose() }
        # If any old file could not be put back, keep the backup for recovery.
        if ([IO.Directory]::Exists($work) -and [IO.Path]::GetDirectoryName($work) -eq $local -and
            [IO.Path]::GetFileName($work) -match '^YT-Grabber-[0-9a-f]{32}\z') {
            if ($committed -or ![IO.Directory]::Exists($backup) -or ![IO.Directory]::GetFiles($backup, '*', 'AllDirectories').Length) {
                Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    }
}
