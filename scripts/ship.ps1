#Requires -Version 5.1
<#
  Ship: release Ensemble, wait until the new version is live on the
  Marketplace, then update the dev box and this machine's VS Code to it.

    ship                  run the release menu (scripts/release.ps1), then roll out
    ship -Choice patch    answer the release menu without asking (1-6, or
                          patch / minor / major / pre-release / promote)
    ship -Version 1.20.0  skip the release; roll out 1.20.0 once it is live
    ship -SkipBox         do not touch the dev box
    ship -SkipLocal       do not touch this machine's VS Code
    -MarketplaceUrl       the Marketplace's address; tests point it elsewhere

  Nothing is rolled out until the Marketplace both LISTS the version and
  SERVES its package (the same download the box's update-ensemble.sh makes),
  so a failed or still-processing publish never reaches the box or VS Code.

  release.ps1 reports how far it got (-ResultPath), so a publish is never
  guessed from one Marketplace check. A published version is waited for and
  rolled out even when a later step failed. Exit code 1 when any step failed
  or is left; the last lines then say what is still to do, and on GitHub they
  are added to the run summary too.

  The box update is ~/update-ensemble.sh <version> (see deploy/devbox/): it
  installs into the runner and both viewers, and touches the runner only once
  every runner is idle. Local VS Code gets the same version through the
  `code` CLI; reload the window afterwards to load it.

  One-time setup, so "ship" works in every PowerShell window: add this line to
  your profile (notepad $PROFILE), with the path to your clone:
    function ship { & 'C:\path\to\vs-code-ai-helper\scripts\ship.ps1' @args }

  ASCII only, deliberately: Windows PowerShell 5.1 reads a UTF-8 file with no
  BOM as ANSI (see install-local.ps1).
#>

param(
    [string]$Choice,
    [string]$Version,
    [switch]$SkipBox,
    [switch]$SkipLocal,
    [int]$TimeoutMinutes = 30,
    [int]$PollSeconds = 30,
    [string]$MarketplaceUrl = 'https://marketplace.visualstudio.com'
)

$ErrorActionPreference = 'Stop'

$ExtensionId = 'j2kenton.vs-code-ai-helper'
$Publisher, $Name = $ExtensionId.Split('.', 2)
$BoxHost = 'ensemble-devbox'
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Get-ListingState([string]$v) {
    # 'listed', 'notListed', or 'unknown' when the Marketplace could not be asked.
    $body = '{"filters":[{"criteria":[{"filterType":7,"value":"' + $ExtensionId + '"}],"pageSize":1}],"flags":17}'
    try {
        $r = Invoke-RestMethod -Method Post -TimeoutSec 30 `
            -Uri "$MarketplaceUrl/_apis/public/gallery/extensionquery" `
            -ContentType 'application/json' `
            -Headers @{ Accept = 'application/json;api-version=7.2-preview.1' } `
            -Body $body
        $versions = @($r.results[0].extensions[0].versions)
        if (@($versions | Where-Object { $_.version -eq $v }).Count -gt 0) { return 'listed' }
        return 'notListed'
    }
    catch {
        return 'unknown'
    }
}

function Test-Downloadable([string]$v) {
    # HEAD is refused (405) and Range is ignored, so this is a full GET of the
    # package (a few MB), thrown away. Only made once the version is listed.
    $url = "$MarketplaceUrl/_apis/public/gallery/publishers/$Publisher/vsextensions/$Name/$v/vspackage"
    $code = & curl.exe -s -L -m 120 -o NUL -w '%{http_code}' $url
    return ($LASTEXITCODE -eq 0 -and $code -eq '200')
}

function Wait-Live([string]$v) {
    $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
    Write-Host ""
    Write-Host "Waiting for $v to go live on the Marketplace (checking every $PollSeconds s, up to $TimeoutMinutes min)..." -ForegroundColor Cyan
    while ($true) {
        $state = Get-ListingState $v
        if ($state -eq 'listed' -and (Test-Downloadable $v)) {
            Write-Host "$v is live." -ForegroundColor Green
            return
        }
        if ((Get-Date) -gt $deadline) {
            throw "$v is still not live after $TimeoutMinutes minutes. Nothing was rolled out. Once it shows on the Marketplace, run: ship -Version $v"
        }
        $why = if ($state -eq 'unknown') { 'could not ask the Marketplace' } else { 'not live yet' }
        Write-Host ("  {0}  {1}" -f (Get-Date -Format 'HH:mm:ss'), $why) -ForegroundColor DarkGray
        Start-Sleep -Seconds $PollSeconds
    }
}

function Format-StepsLeft([string]$v, [string[]]$Steps) {
    # One command per line: joined on one line and pasted, they would carry on
    # after one of them failed. The blank line after the heading makes GitHub's
    # run summary show the commands as a code block.
    @('', "$v is published; still to do:", '')
    foreach ($step in $Steps) { "    $step" }
    ''
}

function Stop-Ship([string[]]$Lines) {
    # The run's last lines, repeated in the GitHub run summary.
    Write-Host ""
    foreach ($line in $Lines) { Write-Host $line -ForegroundColor Red }
    if ($env:GITHUB_STEP_SUMMARY) {
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $Lines -Encoding utf8
    }
    exit 1
}

if ($Version -and $Version -notmatch '^\d+\.\d+\.\d+$') {
    throw "-Version must look like 1.20.0 (got '$Version')."
}
if ($Version -and $Choice) {
    throw "Use -Choice to release, or -Version to roll out an existing version, not both."
}

# The caller's folder is restored in the finally below: a script run with &
# from the profile shares the terminal's location, so without this every
# ship would leave the terminal sitting in the repo.
Push-Location $RepoRoot
try {

$releaseExit = 0
$published = @()
# Lines about releases that did not (or may not) get published.
$unpublished = @()

# --- 1. Release (unless a version was given) ---
if ($Version) {
    $target = $Version
    Write-Host "Skipping the release; rolling out $target." -ForegroundColor Cyan
}
else {
    $resultPath = Join-Path ([System.IO.Path]::GetTempPath()) ("ensemble-release-" + [guid]::NewGuid().ToString('N') + ".json")
    $releaseArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $RepoRoot 'scripts\release.ps1'), '-ResultPath', $resultPath)
    if ($Choice) { $releaseArgs += @('-Choice', $Choice) }
    & powershell @releaseArgs
    $releaseExit = $LASTEXITCODE

    # No file at all means release.ps1 never got as far as publishing.
    $releases = @()
    if (Test-Path -LiteralPath $resultPath) {
        try {
            $releases = @((Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json).releases | Where-Object { $_ })
            if ($releases.Count -eq 0) { throw "it names no release." }
        }
        catch {
            Stop-Ship @("The release script's result could not be read ($_), so check the Marketplace before releasing again. Nothing was rolled out.")
        }
        finally {
            Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
        }
    }

    $published = @($releases | Where-Object { $_.state -eq 'published' })
    if ($releases.Count -gt 0) {
        $newest = $releases[$releases.Count - 1]
        $v = $newest.version
        if ($newest.state -eq 'attempted') {
            Write-Host ""
            Write-Host "The publish of $v reported a failure. Asking the Marketplace whether it is listed..." -ForegroundColor Yellow
            $state = Get-ListingState $v
            if ($state -eq 'listed') {
                $published += $newest
            }
            else {
                $first = if ($state -eq 'unknown') { "Could not ask the Marketplace about $v, so it may or may not be published." }
                else { "$v isn't listed yet; it may still be processing." }
                $unpublished = @($first, "Check the Marketplace before releasing again. Once $v is live, run: ship -Version $v")
            }
        }
        elseif ($newest.state -eq 'notStarted') {
            $unpublished = @("$v was not published. Fix what the release script reported (above), then release it again.")
        }
    }

    if ($published.Count -eq 0) {
        if ($unpublished.Count -eq 0) {
            $unpublished = @("Nothing was published. Fix what the release script reported (above), then release again.")
        }
        Stop-Ship ($unpublished + "Nothing was rolled out.")
    }
    $target = $published[$published.Count - 1].version
    if ($releaseExit -ne 0) {
        Write-Host ""
        Write-Host "The release script reported a problem (exit $releaseExit), but $target is published; continuing." -ForegroundColor Yellow
    }
}

# --- 2. Wait until it is live ---
# Steps of the rollout that are left for $target.
$rollout = @()
$live = $true
try {
    Wait-Live $target
}
catch {
    # With -Version nothing says it was published, so do not claim it.
    if ($Version) { throw }
    Write-Host "$_" -ForegroundColor Red
    $live = $false
    $rollout += "wait for it to go live, then run: ship -Version $target"
}

# --- 3. Dev box ---
if ($SkipBox -or -not $live) {
    Write-Host "Skipping the dev box." -ForegroundColor DarkGray
}
else {
    Write-Host ""
    Write-Host "Updating the dev box to $target..." -ForegroundColor Cyan
    & ssh $BoxHost "~/update-ensemble.sh $target"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Dev box update failed (exit $LASTEXITCODE). Retry with: box update $target" -ForegroundColor Red
        $rollout += "box update $target"
    }
}

# --- 4. Local VS Code ---
if ($SkipLocal -or -not $live) {
    Write-Host "Skipping local VS Code." -ForegroundColor DarkGray
}
else {
    Write-Host ""
    Write-Host "Updating local VS Code to $target..." -ForegroundColor Cyan
    if (-not (Get-Command code -ErrorAction SilentlyContinue)) {
        Write-Host "The 'code' CLI is not on PATH. In VS Code run: Shell Command: Install 'code' command in PATH." -ForegroundColor Red
        $rollout += "code --install-extension $ExtensionId@$target --force"
    }
    else {
        & code --install-extension "$ExtensionId@$target" --force
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Local install failed (exit $LASTEXITCODE). Retry with: code --install-extension $ExtensionId@$target --force" -ForegroundColor Red
            $rollout += "code --install-extension $ExtensionId@$target --force"
        }
    }
}

# --- Summary ---
$left = @()
$needsSignIn = $false
foreach ($release in $published) {
    $steps = @($release.stepsLeft | Where-Object { $_ })
    if ($steps.Count -gt 0) { $needsSignIn = $true }
    if ($release.version -eq $target) {
        # Exit 3 means only the listed steps are left; any other failure needs reading.
        if ($releaseExit -ne 0 -and $releaseExit -ne 3) { $steps = @("fix what the release script reported (above)") + $steps }
        $steps += $rollout
    }
    if ($steps.Count -gt 0) {
        $left += Format-StepsLeft $release.version $steps
    }
}
# -Version rolls out a version this run did not publish.
if ($Version -and $rollout.Count -gt 0) {
    $left += Format-StepsLeft $target $rollout
}
if ($needsSignIn -and $env:GITHUB_ACTIONS -eq 'true') {
    $left = @("Run the git commands in a clone on the laptop or dev box with nothing uncommitted or unpushed, signed in with a token that has the Workflows permission.") + $left
}
if ($unpublished.Count -gt 0 -or $left.Count -gt 0) {
    Stop-Ship ($unpublished + $left)
}

Write-Host ""
Write-Host "Shipped $target." -ForegroundColor Green
if (-not $SkipLocal) {
    Write-Host "Reload your VS Code windows (Developer: Reload Window) to load it." -ForegroundColor Green
}
if (-not $SkipBox) {
    Write-Host "Box viewer windows load it on their next reload; a busy runner restarts once it is idle (see the box output above)." -ForegroundColor Green
}

}
finally {
    Pop-Location
}
