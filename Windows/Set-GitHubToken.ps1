# Saves the GitHub write token for this PC, encrypted with Windows DPAPI (only this Windows user can decrypt it).
# Use a fine-grained PAT limited to the ai-usage-monitor repository with "Contents: Read and write".
# Do NOT reuse the iPhone read-only token. The token is never written in plain text, argv or the task definition.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$state = Join-Path $root '.local-state'
New-Item -ItemType Directory -Force -Path $state | Out-Null
$secure = Read-Host 'GitHub fine-grained PAT (ai-usage-monitor only, Contents: Read and write)' -AsSecureString
if ($secure.Length -eq 0) { Write-Output 'Cancelled.'; exit 1 }
$secure | ConvertFrom-SecureString | Set-Content -LiteralPath (Join-Path $state 'github-token.dpapi') -Encoding ASCII
Write-Output 'Saved (DPAPI, current user only).'
