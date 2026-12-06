param(
    [string]$ShortcutName = 'Microsoft Rewards 助手.lnk'
)

$ErrorActionPreference = 'Stop'
$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $LauncherDir)
$ExePath = Join-Path $ProjectRoot 'MicrosoftRewards助手.exe'

if (-not (Test-Path $ExePath)) {
    throw "未找到可执行文件：$ExePath"
}

$Desktop = [Environment]::GetFolderPath('Desktop')
if (-not $Desktop) {
    $Desktop = Join-Path $env:USERPROFILE 'Desktop'
}
$ShortcutPath = Join-Path $Desktop $ShortcutName

$WshShell = New-Object -ComObject WScript.Shell
$Shortcut = $WshShell.CreateShortcut($ShortcutPath)
$Shortcut.TargetPath = $ExePath
$Shortcut.WorkingDirectory = $ProjectRoot
$Shortcut.IconLocation = "$ExePath,0"
$Shortcut.Description = '启动 Microsoft Rewards 中文控制台（本机版）'
$Shortcut.Save()

Write-Output "SHORTCUT_CREATED=$ShortcutPath"
