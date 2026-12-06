$ErrorActionPreference = 'Stop'
$TaskName = 'MicrosoftRewardsDailyGuard'

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Uninstalled task '$TaskName'"
} else {
    Write-Output "Task '$TaskName' is not installed"
}
