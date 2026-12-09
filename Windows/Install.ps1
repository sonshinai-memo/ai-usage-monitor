# 1) Registers the monitor as the Claude Code status line for every session of this Windows user.
#    The previous status line (if any) is kept and still displayed.
# 2) Registers a Task Scheduler job that reads Codex quota and pushes every 10 minutes while you are signed in.
# Example: .\Windows\Install.ps1 -Repo your-github-name/ai-usage-monitor
param([Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9_.-]+/ai-usage-monitor$')][string]$Repo)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$monitor = Join-Path $root 'bin\monitor.mjs'
$node = (Get-Command node -ErrorAction Stop).Source
& $node $monitor setup --repo $Repo
if ($LASTEXITCODE -ne 0) { throw 'setup failed' }
# Launched through wscript + run-hidden.vbs so no console window flashes every 10 minutes
# (conhost --headless was observed to still flash a window on Windows 11).
$hidden = Join-Path $PSScriptRoot 'run-hidden.vbs'
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('//B //NoLogo "{0}" "{1}" "{2}" sync' -f $hidden, $node, $monitor) -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 3)
Register-ScheduledTask -TaskName 'AI Usage Monitor' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output 'Installed. Run: node bin\monitor.mjs doctor'
