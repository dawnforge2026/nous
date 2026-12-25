<#
.SYNOPSIS
  Zero-friction Windows onboarding bootstrap for a Nous Agent OS Node (or Hub / All-in-One).

.DESCRIPTION
  Verifies persistent Node.js >= 22.12.0 (rejecting ephemeral `fnm_multishells` shims),
  checks Chromium/Edge and `agent-browser` readiness, runs `nous doctor --json`, registers
  the Windows Task Scheduler task strictly with `LogonType Interactive` and `RunLevel Limited`
  (NEVER a Session 0 Windows Service), and starts the task immediately.

.EXAMPLE
  .\deploy\windows\bootstrap-nous-node.ps1 -Profile work -Role node
#>
[CmdletBinding()]
param(
  [ValidatePattern('^[a-z0-9][a-z0-9_-]{0,31}$')]
  [string]$Profile = 'default',

  [ValidateSet('node', 'hub', 'all-in-one')]
  [string]$Role = 'node',

  [string]$RuntimeRoot = '',
  [string]$NodeExe = '',
  [switch]$SkipStart
)

$ErrorActionPreference = 'Stop'

function Get-FnmPersistentNodeCandidates {
  $fnmCandidateRoots = @()
  if (-not [string]::IsNullOrWhiteSpace($env:FNM_DIR)) {
    $fnmCandidateRoots += $env:FNM_DIR.Trim()
  }
  if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
    $fnmCandidateRoots += (Join-Path $env:APPDATA 'fnm')
  }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $fnmCandidateRoots += (Join-Path $env:LOCALAPPDATA 'fnm')
  }

  $seenRoots = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $fnmRoots = @()
  foreach ($root in $fnmCandidateRoots) {
    $normalized = $root.TrimEnd('\', '/')
    if (-not [string]::IsNullOrWhiteSpace($normalized) -and $seenRoots.Add($normalized)) {
      $fnmRoots += $normalized
    }
  }

  $supported = @()
  $older = @()
  foreach ($fnmRoot in $fnmRoots) {
    $fnmVersionsDir = Join-Path $fnmRoot 'node-versions'
    if (-not (Test-Path -LiteralPath $fnmVersionsDir)) {
      continue
    }

    $parsedVersions = @(
      Get-ChildItem -LiteralPath $fnmVersionsDir -Directory -Filter 'v*' -ErrorAction SilentlyContinue |
        ForEach-Object {
          if ($_.Name -match '^v(\d+)\.(\d+)\.(\d+)(?:-(.+))?$') {
            [pscustomobject]@{
              Major       = [int]$Matches[1]
              Minor       = [int]$Matches[2]
              Patch       = [int]$Matches[3]
              IsStable    = [string]::IsNullOrEmpty($Matches[4])
              IsSupported = ([int]$Matches[1] -gt 22) -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -ge 12)
              NodePath    = (Join-Path $_.FullName 'installation\node.exe')
            }
          }
        } |
        Sort-Object -Property @(
          @{ Expression = { $_.Major }; Descending = $true },
          @{ Expression = { $_.Minor }; Descending = $true },
          @{ Expression = { $_.Patch }; Descending = $true },
          @{ Expression = { $_.IsStable }; Descending = $true }
        )
    )

    foreach ($ver in $parsedVersions) {
      if ($ver.IsSupported) {
        $supported += $ver.NodePath
      } else {
        $older += $ver.NodePath
      }
    }
  }

  return @($supported + $older)
}

function Resolve-PersistentNodeExe {
  param([string]$RequestedPath)

  if (-not [string]::IsNullOrWhiteSpace($RequestedPath)) {
    $resolved = (Resolve-Path -LiteralPath $RequestedPath -ErrorAction Stop).Path
    if ($resolved -match '(?i)fnm_multishells' -or $resolved -match '(?i)[\\/]Temp[\\/]') {
      throw "Provided -NodeExe '$resolved' is an ephemeral fnm_multishells/Temp shim. Specify a persistent node.exe path."
    }
    return $resolved
  }

  $detectedFnmShim = $false
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
    $candidate = (Resolve-Path -LiteralPath $cmd.Source -ErrorAction SilentlyContinue).Path
    if ($candidate -and $candidate -notmatch '(?i)fnm_multishells' -and $candidate -notmatch '(?i)[\\/]Temp[\\/]') {
      return $candidate
    }
    if ($candidate -match '(?i)fnm_multishells') {
      $detectedFnmShim = $true
    }
    Write-Warning "Detected ephemeral Node shim on PATH ('$candidate'); probing persistent Node.js installations..."
  }

  $systemFallbacks = @()
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) {
    $systemFallbacks += (Join-Path $env:ProgramFiles 'nodejs\node.exe')
  }
  $systemFallbacks += 'C:\Program Files\nodejs\node.exe'
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    $systemFallbacks += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
  }

  $fnmFallbacks = @(Get-FnmPersistentNodeCandidates)
  $fallbacks = if ($detectedFnmShim -or -not [string]::IsNullOrWhiteSpace($env:FNM_DIR)) {
    @($fnmFallbacks + $systemFallbacks)
  } else {
    @($systemFallbacks + $fnmFallbacks)
  }

  foreach ($path in $fallbacks) {
    if (-not [string]::IsNullOrWhiteSpace($path) -and (Test-Path -LiteralPath $path)) {
      $resolved = (Resolve-Path -LiteralPath $path).Path
      if ($resolved -notmatch '(?i)fnm_multishells' -and $resolved -notmatch '(?i)[\\/]Temp[\\/]') {
        return $resolved
      }
    }
  }

  throw "Could not locate a persistent node.exe (fnm_multishells paths are rejected because they vanish across logons). Install Node.js 22+ LTS (e.g. 'winget install OpenJS.NodeJS.LTS') or pass -NodeExe explicitly."
}

function Find-ChromiumBrowser {
  $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
  $relPaths = @(
    'Google\Chrome\Application\chrome.exe',
    'Microsoft\Edge\Application\msedge.exe'
  )
  foreach ($rel in $relPaths) {
    foreach ($root in $roots) {
      $candidate = Join-Path $root $rel
      if (Test-Path -LiteralPath $candidate) {
        return $candidate
      }
    }
  }
  foreach ($bin in @('chrome', 'msedge', 'chromium')) {
    $found = Get-Command $bin -ErrorAction SilentlyContinue
    if ($null -ne $found -and -not [string]::IsNullOrWhiteSpace($found.Source)) {
      return $found.Source
    }
  }
  return $null
}

function Find-AgentBrowserCli {
  param([string]$RootDir)

  $candidates = @(
    (Join-Path $RootDir 'packages\node-runtimes\node_modules\.bin\agent-browser.cmd'),
    (Join-Path $RootDir 'node_modules\.bin\agent-browser.cmd'),
    (Join-Path $env:USERPROFILE '.nous\tools\node_modules\.bin\agent-browser.cmd'),
    (Join-Path $env:USERPROFILE '.nous\bin\agent-browser.cmd'),
    (Join-Path $env:USERPROFILE '.local\bin\agent-browser.cmd')
  )
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) {
      return (Resolve-Path -LiteralPath $candidate).Path
    }
  }
  $onPath = Get-Command agent-browser -ErrorAction SilentlyContinue
  if ($null -ne $onPath -and -not [string]::IsNullOrWhiteSpace($onPath.Source)) {
    return $onPath.Source
  }
  return $null
}

Write-Host "=== Nous Windows Bootstrap (Profile='$Profile', Role='$Role') ==="

# 1. Resolve runtime root & CLI entrypoint
if ([string]::IsNullOrWhiteSpace($RuntimeRoot)) {
  $RuntimeRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..') -ErrorAction Stop).Path
} else {
  $RuntimeRoot = (Resolve-Path -LiteralPath $RuntimeRoot -ErrorAction Stop).Path
}

$NousCli = Join-Path $RuntimeRoot 'apps\cli\dist\index.js'
if (-not (Test-Path -LiteralPath $NousCli)) {
  throw "Nous CLI bundle not found at '$NousCli'. Extract the nous-runtime archive or run 'pnpm build' first."
}

# 2. Verify persistent Node.js >= 22.12.0 (strictly rejecting fnm_multishells)
$ResolvedNode = Resolve-PersistentNodeExe -RequestedPath $NodeExe
$NodeVersionRaw = (& $ResolvedNode -v).Trim()
if ($NodeVersionRaw -notmatch '^v(\d+)\.(\d+)\.' -or ([int]$Matches[1] -lt 22) -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 12)) {
  throw "Nous requires Node.js >= 22.12.0; detected '$NodeVersionRaw' at '$ResolvedNode'."
}
Write-Host "[OK] Persistent Node.js: $NodeVersionRaw ($ResolvedNode)"

# 3. Verify Chromium / Edge & agent-browser availability
$BrowserExe = Find-ChromiumBrowser
if ($BrowserExe) {
  Write-Host "[OK] Chromium/Edge detected: $BrowserExe"
} else {
  Write-Warning "Neither Google Chrome nor Microsoft Edge was detected. Install Chrome or Edge to enable Web CUA."
}

$AgentBrowserCli = Find-AgentBrowserCli -RootDir $RuntimeRoot
if ($AgentBrowserCli) {
  Write-Host "[OK] agent-browser detected: $AgentBrowserCli"
} else {
  Write-Warning "agent-browser binary was not found in bundled dirs or PATH. Run 'pnpm install --frozen-lockfile' or 'nous doctor --sync --install-npm'."
}

# 4. Run `nous doctor --json` verification
Write-Host "Running 'nous doctor --json'..."
$ManifestPath = Join-Path $RuntimeRoot 'binary-manifest.json'
$DoctorArgs = @($NousCli, 'doctor', '--json')
if (Test-Path -LiteralPath $ManifestPath) {
  $DoctorArgs += @('--manifest', $ManifestPath)
}

Push-Location $RuntimeRoot
try {
  $DoctorJsonRaw = & $ResolvedNode @DoctorArgs
  $DoctorExit = $LASTEXITCODE
} finally {
  Pop-Location
}

if ($DoctorExit -ne 0) {
  throw "'nous doctor --json' exited with code $DoctorExit."
}

$DoctorReport = $DoctorJsonRaw | ConvertFrom-Json
Write-Host ("[Doctor] healthy={0} agentBrowser={1} (v{2}) chromiumAvailable={3} osSandbox={4}" -f `
  $DoctorReport.healthy, `
  $DoctorReport.capabilities.agentBrowser, `
  $DoctorReport.capabilities.agentBrowserVersion, `
  $DoctorReport.capabilities.chromiumAvailable, `
  $DoctorReport.capabilities.osSandbox)

if (-not $DoctorReport.healthy) {
  Write-Warning "Doctor reported missing critical dependencies (check 'git' / 'node' installation)."
}

# 5. Register Interactive Logon Scheduled Task (STRICT: LogonType=Interactive, RunLevel=Limited, NEVER Session 0)
$RegisterScript = Join-Path $PSScriptRoot 'register-nous-task.ps1'
if (-not (Test-Path -LiteralPath $RegisterScript)) {
  throw "Missing registration script: '$RegisterScript'"
}

$RegisterParams = @{
  Profile          = $Profile
  Role             = $Role
  NodeExe          = $ResolvedNode
  NousCli          = $NousCli
  WorkingDirectory = $RuntimeRoot
}
if (-not $SkipStart) {
  $RegisterParams['StartNow'] = $true
}

& $RegisterScript @RegisterParams

$TaskName = "Nous-$Role-$Profile"
$Task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -ne $Task) {
  Write-Host ("[OK] Task '{0}' State={1} LogonType={2} RunLevel={3}" -f `
    $TaskName, `
    $Task.State, `
    $Task.Principal.LogonType, `
    $Task.Principal.RunLevel)
}

Write-Host "=== Nous Windows Bootstrap Complete ==="
