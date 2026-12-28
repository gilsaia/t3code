<#
.SYNOPSIS
  Sync and hot-update the T3 Code custom frontend (apps/web/dist) on Windows
  from GitHub Release `custom-web-latest` of `gilsaia/t3code`.

.DESCRIPTION
  Downloads SHA256SUMS from the rolling release `custom-web-latest`, compares
  against the locally installed digest, and when updated:
    1. Downloads `t3-custom-web.zip`
    2. Verifies SHA-256 strictly
    3. Extracts to a temporary staging directory
    4. Atomically swaps `%USERPROFILE%\.t3-custom-frontend\dist`
  T3 Code Desktop watches `dist\index.html` and hot-reloads automatically (~300ms).

.EXAMPLE
  # Run once (manual check & update):
  powershell -ExecutionPolicy Bypass -File .\sync-t3-custom-frontend.ps1

.EXAMPLE
  # Install a background Windows Scheduled Task (at logon + every 10 minutes):
  powershell -ExecutionPolicy Bypass -File .\sync-t3-custom-frontend.ps1 -InstallScheduledTask

.EXAMPLE
  # Uninstall the Scheduled Task:
  powershell -ExecutionPolicy Bypass -File .\sync-t3-custom-frontend.ps1 -UninstallScheduledTask
#>
[CmdletBinding()]
param(
  [string]$Repo = "gilsaia/t3code",
  [string]$ReleaseTag = "custom-web-latest",
  [string]$InstallRoot = (Join-Path $env:USERPROFILE ".t3-custom-frontend"),
  [int]$IntervalMinutes = 10,
  [switch]$Force,
  [switch]$InstallScheduledTask,
  [switch]$UninstallScheduledTask
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$TaskName = "T3Code-CustomFrontend-Sync"

if ($UninstallScheduledTask) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Host "[t3-sync] Removed scheduled task: $TaskName"
  } else {
    Write-Host "[t3-sync] Scheduled task not found: $TaskName"
  }
  exit 0
}

if ($InstallScheduledTask) {
  New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
  $InstalledScript = Join-Path $InstallRoot "sync-t3-custom-frontend.ps1"
  if ($PSCommandPath -and ($PSCommandPath -ne $InstalledScript)) {
    Copy-Item -LiteralPath $PSCommandPath -Destination $InstalledScript -Force
  }
  $Action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$InstalledScript`" -Repo `"$Repo`" -ReleaseTag `"$ReleaseTag`" -InstallRoot `"$InstallRoot`""
  $LogonTrigger = New-ScheduledTaskTrigger -AtLogOn
  $RepeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) `
    -RepetitionDuration (New-TimeSpan -Days 3650)
  $Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew
  Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger @($LogonTrigger, $RepeatTrigger) `
    -Settings $Settings `
    -Description "Sync T3 Code custom frontend bundle from GitHub Releases for automatic hot-reload" `
    -Force | Out-Null
  Write-Host "[t3-sync] Installed scheduled task '$TaskName' (at logon + every ${IntervalMinutes}m)."
  Write-Host "[t3-sync] Running initial sync now..."
}

$DistDir = Join-Path $InstallRoot "dist"
$CurrentShaFile = Join-Path $InstallRoot "current.sha256"
$BaseUrl = "https://github.com/$Repo/releases/download/$ReleaseTag"
$SumsUrl = "$BaseUrl/SHA256SUMS"
$ZipUrl = "$BaseUrl/t3-custom-web.zip"
$Headers = @{ "User-Agent" = "t3-custom-frontend-sync/1.0" }

New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null

# 1. Fetch SHA256SUMS
try {
  $SumsResp = Invoke-WebRequest -Uri $SumsUrl -Headers $Headers -UseBasicParsing -TimeoutSec 20
} catch {
  throw "Failed to download $SumsUrl : $($_.Exception.Message)"
}

$ExpectedHash = $null
foreach ($Line in ($SumsResp.Content -split "`r?`n")) {
  if ($Line -match '^\s*([a-fA-F0-9]{64})\s+\*?t3-custom-web\.zip\s*$') {
    $ExpectedHash = $Matches[1].ToLowerInvariant()
    break
  }
}
if (-not $ExpectedHash) {
  throw "Could not find t3-custom-web.zip SHA-256 entry in SHA256SUMS."
}

$LocalHash = if (Test-Path -LiteralPath $CurrentShaFile) {
  (Get-Content -LiteralPath $CurrentShaFile -Raw).Trim().ToLowerInvariant()
} else {
  ""
}

if ((-not $Force) -and ($LocalHash -eq $ExpectedHash) -and (Test-Path -LiteralPath (Join-Path $DistDir "index.html"))) {
  Write-Host "[t3-sync] Already up to date ($($ExpectedHash.Substring(0, 12)))."
  Write-Host "[t3-sync] Dist folder: $DistDir"
  exit 0
}

# 2. Download zip to temp path and verify SHA-256
$RunId = [Guid]::NewGuid().ToString("N").Substring(0, 8)
$TempRoot = Join-Path $InstallRoot ".tmp-$RunId"
$TempZip = Join-Path $TempRoot "t3-custom-web.zip"
$StageDir = Join-Path $TempRoot "stage"
$BackupDir = Join-Path $InstallRoot ".dist-prev-$RunId"

try {
  New-Item -ItemType Directory -Force -Path $TempRoot, $StageDir | Out-Null
  Write-Host "[t3-sync] Downloading $ZipUrl ..."
  Invoke-WebRequest -Uri $ZipUrl -Headers $Headers -OutFile $TempZip -UseBasicParsing -TimeoutSec 120

  $ActualHash = (Get-FileHash -LiteralPath $TempZip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualHash -ne $ExpectedHash) {
    throw "SHA-256 mismatch! Expected $ExpectedHash, got $ActualHash"
  }

  # 3. Extract and validate index.html
  Expand-Archive -LiteralPath $TempZip -DestinationPath $StageDir -Force
  $ExtractedRoot = if (Test-Path -LiteralPath (Join-Path $StageDir "index.html")) {
    $StageDir
  } elseif (Test-Path -LiteralPath (Join-Path $StageDir "dist\index.html")) {
    Join-Path $StageDir "dist"
  } else {
    throw "Extracted archive does not contain index.html."
  }

  # 4. Atomic directory swap (T3 Code Desktop watches dist + index.html and reloads in ~300ms)
  if (Test-Path -LiteralPath $DistDir) {
    Move-Item -LiteralPath $DistDir -Destination $BackupDir -Force
  }
  try {
    Move-Item -LiteralPath $ExtractedRoot -Destination $DistDir -Force
  } catch {
    if (Test-Path -LiteralPath $BackupDir) {
      Move-Item -LiteralPath $BackupDir -Destination $DistDir -Force
    }
    throw
  }

  Set-Content -LiteralPath $CurrentShaFile -Value $ExpectedHash -NoNewline -Encoding ASCII
  Write-Host "[t3-sync] Updated successfully -> $($ExpectedHash.Substring(0, 12))"
  Write-Host "[t3-sync] Point T3 Desktop (Ctrl+K -> Custom frontend -> Configure) to:"
  Write-Host "          $DistDir"
} finally {
  if (Test-Path -LiteralPath $BackupDir) {
    Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path -LiteralPath $TempRoot) {
    Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
