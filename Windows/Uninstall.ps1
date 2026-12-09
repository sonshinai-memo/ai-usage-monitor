# Restores the previous Claude Code status line and removes the scheduled task. The token file is left; delete .local-state to remove it.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
& (Get-Command node).Source (Join-Path $root 'bin\monitor.mjs') uninstall
Unregister-ScheduledTask -TaskName 'AI Usage Monitor' -Confirm:$false -ErrorAction SilentlyContinue
Write-Output 'Uninstalled.'
