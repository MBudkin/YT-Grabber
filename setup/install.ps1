param([switch]$Quiet, [switch]$NoPause)
. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'deployment.ps1')
$null = Install-Release (Split-Path $PSScriptRoot) '' ([Diagnostics.Stopwatch]::StartNew())

$ext = Join-Path $installDir 'extension'
Write-Host "Помощник установлен. Папка расширения: $ext"
if (!$Quiet) {
    try { Set-Clipboard -Value $ext } catch { Write-Warning 'Скопируйте путь вручную.' }
    Start-Process explorer.exe -ArgumentList ('"{0}"' -f $ext)
    $chrome = @(
        (Get-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe' -ErrorAction SilentlyContinue | ForEach-Object { $_.GetValue('') })
        (Get-Item 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe' -ErrorAction SilentlyContinue | ForEach-Object { $_.GetValue('') })
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe"
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
    ) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
    if ($chrome) { Start-Process -FilePath $chrome -ArgumentList 'chrome://extensions' }
}
Write-Host '1. Откройте chrome://extensions и включите «Режим разработчика».'
Write-Host '2. Нажмите «Загрузить распакованное расширение».'
Write-Host "3. Вставьте путь $ext и нажмите «Выбор папки»."
