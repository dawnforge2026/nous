<#
.SYNOPSIS
  Registers a Nous Agent OS Hub/Node/All-in-One process as a Windows Interactive Logon Scheduled Task.

.DESCRIPTION
  STRICT ARCHITECTURAL RULE:
  NEVER register `nous node-agent` as a non-interactive Session 0 Windows Service.
  Session 0 breaks Chrome GPU/profile access, Windows DPAPI/Credential Manager, and Windows `srt` alpha.
  This script enforces `-LogonType Interactive` with `-RunLevel Limited` (`LeastPrivilege`) for
  physically isolated `work` / `home` profiles, validates a persistent `node.exe` binary (explicitly
  rejecting ephemeral `fnm_multishells` paths), and sets `-WorkingDirectory` explicitly.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-z0-9][a-z0-9_-]{0,31}$')]
  [string]$Profile,

  [ValidateSet('hub', 'node', 'all-in-one')]
  [string]$Role = 'all-in-one',

  [string]$NodeExe = '',
  [string]$NousCli = (Join-Path $PSScriptRoot '..\..\apps\cli\dist\index.js'),
  [string]$WorkingDirectory = '',
  [switch]$StartNow
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($NodeExe)) {
  $NodeCmd = Get-Command node -ErrorAction Stop
  $NodeExe = $NodeCmd.Source
}

$ResolvedNodeExe = (Resolve-Path -LiteralPath $NodeExe -ErrorAction Stop).Path

if ($ResolvedNodeExe -match '(?i)fnm_multishells' -or $ResolvedNodeExe -match '(?i)[\\/]Temp[\\/]') {
  throw "Refusing to register Scheduled Task with ephemeral Node path '$ResolvedNodeExe'. Ephemeral fnm_multishells/Temp paths vanish when your shell closes. Pass -NodeExe pointing to a persistent node.exe (for example, 'C:\Program Files\nodejs\node.exe' or '%APPDATA%\fnm\node-versions\<ver>\installation\node.exe')."
}

$NodeVersionRaw = (& $ResolvedNodeExe -v).Trim()
if ($NodeVersionRaw -notmatch '^v(\d+)\.(\d+)\.' -or ([int]$Matches[1] -lt 22) -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 12)) {
  throw "Nous requires Node.js >= 22.12.0; detected '$NodeVersionRaw' at '$ResolvedNodeExe'."
}

$ResolvedNousCli = (Resolve-Path -LiteralPath $NousCli -ErrorAction Stop).Path

if ([string]::IsNullOrWhiteSpace($WorkingDirectory)) {
  $DefaultRoot = Join-Path $PSScriptRoot '..\..'
  if (Test-Path -LiteralPath $DefaultRoot) {
    $WorkingDirectory = (Resolve-Path -LiteralPath $DefaultRoot).Path
  } else {
    $WorkingDirectory = Split-Path -Parent $ResolvedNousCli
  }
} else {
  $WorkingDirectory = (Resolve-Path -LiteralPath $WorkingDirectory -ErrorAction Stop).Path
}

$TaskName = "Nous-$Role-$Profile"
$CliArgs = switch ($Role) {
  'hub'        { "`"$ResolvedNousCli`" hub start --profile $Profile" }
  'node'       { "`"$ResolvedNousCli`" node start --profile $Profile" }
  'all-in-one' { "`"$ResolvedNousCli`" all-in-one --profile $Profile" }
}

$Action = New-ScheduledTaskAction `
  -Execute $ResolvedNodeExe `
  -Argument $CliArgs `
  -WorkingDirectory $WorkingDirectory

$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Principal $Principal `
  -Settings $Settings `
  -Description "Nous Agent OS ($Role) for isolated profile '$Profile' (Interactive Logon)" `
  -Force | Out-Null

Write-Host "Registered Interactive Logon Task '$TaskName' (LogonType=Interactive, RunLevel=Limited, WorkingDirectory='$WorkingDirectory', Node='$ResolvedNodeExe')."

if ($StartNow) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "Started Scheduled Task '$TaskName'."
}
