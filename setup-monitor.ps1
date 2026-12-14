$ErrorActionPreference = 'Stop'

$root = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$appDir = Join-Path $env:APPDATA 'TradeAnalyzer'
$configPath = Join-Path $appDir 'monitor-config.json'
$taskName = 'Trade Analyzer Market Monitor'
$monitorPath = Join-Path $root 'monitor.mjs'

New-Item -ItemType Directory -Path $appDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $configPath)) {
  $bytes = [byte[]]::new(32)
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $topic = [Convert]::ToHexString($bytes).ToLowerInvariant()
  $json = @{ ntfyTopic = $topic } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($configPath, $json, [Text.UTF8Encoding]::new($false))
} else {
  $topic = (Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json).ntfyTopic
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$monitorPath`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

Write-Output "Монитор установлен и запущен."
Write-Output "Тикеры: BTCUSDT, EURUSD, PAXGUSDT · таймфрейм 15m, опрос каждые 15 сек."
Write-Output "NTFY_TOPIC=$topic"
Write-Output "iPhone: установите ntfy, подпишитесь на этот topic и разрешите уведомления."
Write-Output "Лог: $appDir\monitor.log"

