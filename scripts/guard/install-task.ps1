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

$WscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$CurrentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
if (-not $CurrentUser) { $CurrentUser = $env:USERNAME }

$Action = New-ScheduledTaskAction -Execute $WscriptPath -Argument "`"$VbsPath`"" -WorkingDirectory $ProjectRoot
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $CurrentUser
if ($DelayMinutes -gt 0) {
    $Trigger.Delay = "PT${DelayMinutes}M"
}
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$Settings.DisallowStartIfOnBatteries = $true
$Settings.StopIfGoingOnBatteries = $true

$Principal = New-ScheduledTaskPrincipal -UserId $CurrentUser -LogonType Interactive -RunLevel Limited

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Principal $Principal `
    -Description 'Microsoft Rewards daily automation with exit-IP region guard and once-per-day lock.' `
    -Force | Out-Null

Write-Output "Installed task '$TaskName' (AtLogOn, Delay=${DelayMinutes}m, User=$CurrentUser)"
