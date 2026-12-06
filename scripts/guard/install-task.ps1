param(
    [int]$DelayMinutes = 3
)

$ErrorActionPreference = 'Stop'
$TaskName = 'MicrosoftRewardsDailyGuard'
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VbsPath = Join-Path $ScriptDir 'run-guard-hidden.vbs'
$ProjectRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)

if (-not (Test-Path $VbsPath)) {
    throw "Missing launcher script: $VbsPath"
}

if ($DelayMinutes -lt 0) { $DelayMinutes = 0 }
if ($DelayMinutes -gt 60) { $DelayMinutes = 60 }

$Action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$VbsPath`"" -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
if ($DelayMinutes -gt 0) {
    $Trigger.Delay = "PT${DelayMinutes}M"
}
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$Settings.DisallowStartIfOnBatteries = $true
$Settings.StopIfGoingOnBatteries = $true

$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Principal $Principal `
    -Description 'Microsoft Rewards daily automation with exit-IP region guard and once-per-day lock.' `
    -Force | Out-Null

Write-Output "Installed task '$TaskName' (AtLogOn, Delay=${DelayMinutes}m, User=$env:USERNAME)"
