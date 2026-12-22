<#
.SYNOPSIS
  Registers a Nous Agent OS Hub/Node/All-in-One process as a Windows Interactive Logon Scheduled Task.

.DESCRIPTION
  STRICT ARCHITECTURAL RULE:
  NEVER register `nous node-agent` as a non-interactive Session 0 Windows Service.
  Session 0 breaks Chrome GPU/profile access, Windows DPAPI/Credential Manager, and Windows `srt` alpha.
  This script enforces `-LogonType Interactive` with `LeastPrivilege` for physically isolated `work` / `home` profiles.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern('^[a-z0-9][a-z0-9_-]{0,31}$')]
  [string]$Profile,

  [ValidateSet('hub', 'node', 'all-in-one')]
  [string]$Role = 'all-in-one',

  [string]$NodeExe = (Get-Command node -ErrorAction Stop).Source,
  [string]$NousCli = (Join-Path $PSScriptRoot '..\..\apps\cli\dist\index.js')
)

$ErrorActionPreference = 'Stop'

$TaskName = "Nous-$Role-$Profile"
$CliArgs = switch ($Role) {
  'hub'        { "`"$NousCli`" hub start --profile $Profile" }
  'node'       { "`"$NousCli`" node start --profile $Profile" }
  'all-in-one' { "`"$NousCli`" all-in-one --profile $Profile" }
}

$Action = New-ScheduledTaskAction -Execute $NodeExe -Argument $CliArgs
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

Write-Host "Registered Interactive Logon Task '$TaskName' (LogonType=Interactive, RunLevel=Limited)."
