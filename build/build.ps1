param(
    [string]$Python = "$env:LOCALAPPDATA\Python\bin\python.exe",
    [string]$FFmpegArchive,
    [ValidateNotNullOrEmpty()][string]$YtDlp,
    [switch]$SignRelease
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$root = Split-Path $PSScriptRoot
$scratch = Join-Path ([IO.Path]::GetTempPath()) ('YT-Grabber-build-' + [guid]::NewGuid())
$package = Join-Path $scratch 'YT-Grabber'
$app = Join-Path $package 'app'
$bin = Join-Path $app 'bin'
$ffmpeg = Join-Path $bin 'ffmpeg'
$downloads = Join-Path $scratch 'downloads'
New-Item -ItemType Directory -Path $downloads,$ffmpeg | Out-Null
function Check-Exit($step) { if ($LASTEXITCODE -ne 0) { throw "$step failed ($LASTEXITCODE)" } }
function Download([string]$url, [string]$target) {
    & curl.exe --fail --silent --show-error --location --retry 3 --output $target $url
    Check-Exit $url
}
function Check-Digest($path, $digest) {
    if ("sha256:$((Get-FileHash -LiteralPath $path).Hash)" -ne $digest) { throw "Digest mismatch: $path" }
}
try {
    $manifestVersion = (Get-Content -Raw -LiteralPath "$root\extension\manifest.json" | ConvertFrom-Json).version
    $hostSource = Get-Content -Raw -LiteralPath "$root\host\ytdl_host.py"
    $hostVersion = [regex]::Match([string]$hostSource, '(?m)^VERSION[ \t]*=[ \t]*"(\d+\.\d+\.\d+)"[ \t]*\r?$').Groups[1].Value
    if (-not $hostVersion -or -not $manifestVersion -or $manifestVersion -ne $hostVersion) {
        throw "Version mismatch: manifest $manifestVersion, host $hostVersion"
    }
    & $Python -c "import platform, sys; sys.exit(platform.machine().upper() != 'AMD64' or sys.maxsize <= 2**32 or not (3,11) <= sys.version_info[:2] <= (3,14))"
    Check-Exit 'x64 CPython 3.11-3.14 check'
    & $Python -m venv --without-pip "$scratch\venv"
    Check-Exit 'venv'
    $py = "$scratch\venv\Scripts\python.exe"
    & $Python -m pip --python $py install --disable-pip-version-check --no-compile --require-hashes --only-binary=:all: -r "$PSScriptRoot\requirements.txt"
    Check-Exit 'pip'
    & $py -B -m PyInstaller --clean --noconfirm --console --onedir --noupx --distpath "$scratch\frozen" --workpath "$scratch\work" --specpath $scratch "$root\host\ytdl_host.py"
    Check-Exit 'PyInstaller'
    Get-ChildItem -LiteralPath "$scratch\frozen\ytdl_host" | Copy-Item -Destination $app -Recurse
    $ffmpegUrl = 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/autobuild-2026-12-25-19-54/ffmpeg-N-130785-g19653953bc-win64-gpl-shared.zip'
    $zip = "$downloads\ffmpeg.zip"
    if ($FFmpegArchive) { Copy-Item -LiteralPath $FFmpegArchive -Destination $zip } else { Download $ffmpegUrl $zip }
    Check-Digest $zip 'sha256:00be90edbed81c61ada64cfe20edfdfd0d971cbccc23bbd733e4c00f927d0249'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($entry in $archive.Entries) {
            if ($entry.FullName -match '/bin/(ffmpeg\.exe|ffprobe\.exe|[^/]+\.dll)$|/LICENSE\.txt$') {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $ffmpeg $entry.Name))
            }
        }
    } finally { $archive.Dispose() }
    foreach ($tool in @('ffprobe','ffmpeg')) { & "$ffmpeg\$tool.exe" -version | Out-Null; Check-Exit $tool }
    $qjsTag = 'v0.18.0'
    Download "https://github.com/quickjs-ng/quickjs/releases/download/$qjsTag/qjs-windows-x86_64.exe" "$downloads\qjs.exe"
    Check-Digest "$downloads\qjs.exe" 'sha256:ff03398d74ea6e6bd3a8e58058f7003225abcac229d7d57775b7aaae812a49c7'
    Copy-Item -LiteralPath "$downloads\qjs.exe" -Destination $bin
    if ($YtDlp) { Copy-Item -LiteralPath $YtDlp -Destination "$bin\yt-dlp.exe" }
    else { Download 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe' "$bin\yt-dlp.exe" }
    Check-Digest "$bin\yt-dlp.exe" 'sha256:4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6'
    $plugins = New-Item -ItemType Directory -Path "$bin\yt-dlp-plugins"
    & $py -B "$PSScriptRoot\package.py" plugins "$plugins\ytgrabber.zip"
    Check-Exit 'yt-dlp launcher plugin'
    Download "https://raw.githubusercontent.com/quickjs-ng/quickjs/$qjsTag/LICENSE" "$bin\QuickJS-LICENSE.txt"
    Check-Digest "$bin\QuickJS-LICENSE.txt" 'sha256:96f73f9d2a16c21a36b418f06073be26e7d6d5e7c1bc99756b21a4f2c74ef171'
    Copy-Item -LiteralPath "$root\extension" -Recurse -Destination $app
    Copy-Item -LiteralPath "$root\setup" -Recurse -Destination $package
    foreach ($name in @('Install.bat','Uninstall.bat')) { Copy-Item -LiteralPath "$root\$name" -Destination "$package\$name" }
    Copy-Item -LiteralPath "$PSScriptRoot\README.txt" -Destination $package
    [IO.File]::WriteAllText("$package\VERSION.txt", $manifestVersion, [Text.Encoding]::ASCII)
    & "$app\ytdl_host.exe" --self-test $manifestVersion
    Check-Exit 'frozen host self-test'
    & $py -B "$PSScriptRoot\package.py" manifest $package
    Check-Exit 'release manifest'
    $dest = Join-Path $root 'dist'
    if ($SignRelease) {
        . "$PSScriptRoot\sign.ps1"
        Write-ReleaseSignature "$package\release.json" "$package\release.sig"
        & "$app\ytdl_host.exe" --verify-manifest $manifestVersion
        Check-Exit 'frozen host signature verification'
    } else {
        Write-Warning 'Unsigned local package. Use -SignRelease to build an official update.'
        $dest = Join-Path $dest 'dev'
    }
    [IO.Directory]::CreateDirectory($dest) | Out-Null
    & $py -m zipfile -c "$scratch\YT-Grabber.zip" $package
    Check-Exit 'archive'
    if ($SignRelease) {
        & $py -B "$PSScriptRoot\package.py" verify "$scratch\YT-Grabber.zip"
        Check-Exit 'signed archive verification'
        Write-ReleaseSignature "$scratch\YT-Grabber.zip" "$scratch\YT-Grabber.zip.sig"
        Copy-Item -LiteralPath "$scratch\YT-Grabber.zip.sig" -Destination "$dest\YT-Grabber.zip.sig" -Force
    }
    Copy-Item -LiteralPath "$scratch\YT-Grabber.zip" -Destination "$dest\YT-Grabber.zip" -Force
    $hash = (Get-FileHash -LiteralPath "$dest\YT-Grabber.zip" -Algorithm SHA256).Hash.ToLowerInvariant()
    [IO.File]::WriteAllText("$dest\YT-Grabber.zip.sha256", "$hash  YT-Grabber.zip" + [Environment]::NewLine, [Text.Encoding]::ASCII)
    Get-Item -LiteralPath "$dest\YT-Grabber.zip" | Select-Object FullName, Length
} finally {
    $resolved = (Resolve-Path -LiteralPath $scratch).ProviderPath
    if ($resolved -eq $scratch -and [IO.Path]::GetDirectoryName($resolved) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and (Split-Path -Leaf $resolved) -match '^YT-Grabber-build-[0-9a-f-]{36}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
