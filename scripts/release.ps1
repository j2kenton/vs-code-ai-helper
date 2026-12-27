#Requires -Version 5.1
<#
  Release script: bumps the extension version and publishes to the VS Code Marketplace.
  Replaces the "update versioning if not done yet and publish" AI prompt with a fixed script.

  -Choice answers the menu without asking (1-6, or patch / minor / major /
  pre-release / promote); the Release workflow in .github/workflows passes it.

  -ResultPath writes a JSON file saying how far each release in this run got:
  {"releases":[{"version","channel","state","stepsLeft"}]}, where state is
  notStarted, attempted (vsce publish was called) or published, and stepsLeft
  holds the commands that finish a published release. ship.ps1 reads it.

  Exit codes: 0 done; 3 published, but steps are left (they are printed last);
  1 the run failed.
#>

param(
    [string]$Choice,
    [string]$ResultPath
)

$ErrorActionPreference = "Stop"

# Made absolute now: .NET file calls ignore Set-Location.
if ($ResultPath) {
    $ResultPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ResultPath)
}
$script:Releases = @()

function Save-ReleaseResult {
    if (-not $ResultPath) { return }
    $json = ConvertTo-Json -InputObject @{ releases = @($script:Releases) } -Depth 4
    [System.IO.File]::WriteAllText($ResultPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}

function New-ReleaseEntry {
    # Before publishing, a result file that cannot be written stops the run.
    param([string]$Version, [string]$Channel)
    $entry = [pscustomobject]@{ version = $Version; channel = $Channel; state = "notStarted"; stepsLeft = [string[]]@() }
    $script:Releases += $entry
    Save-ReleaseResult
    return $entry
}

function Set-PublishedProgress {
    # After publishing nothing may stop the run, so a failed write only warns.
    param($Entry, [string[]]$StepsLeft)
    $Entry.state = "published"
    $Entry.stepsLeft = [string[]]@($StepsLeft | Where-Object { $_ })
    try { Save-ReleaseResult }
    catch { Write-Host "Could not write the result file ${ResultPath}: $_" -ForegroundColor Yellow }
}

function Write-StepsLeft {
    # Returns $true when any published release still has steps left.
    $any = $false
    foreach ($release in $script:Releases) {
        if ($release.state -ne "published" -or $release.stepsLeft.Count -eq 0) { continue }
        $any = $true
        Write-Host ""
        if ($env:GITHUB_ACTIONS -eq "true") {
            Write-Host "$($release.version) is published. Finish it in a clone on the laptop or dev box" -ForegroundColor Yellow
            Write-Host "with nothing uncommitted or unpushed, signed in with a token that has the Workflows permission:" -ForegroundColor Yellow
        }
        else {
            Write-Host "$($release.version) is published. To finish it, run in the repository (on main):" -ForegroundColor Yellow
        }
        foreach ($step in $release.stepsLeft) { Write-Host "  $step" -ForegroundColor Yellow }
    }
    return $any
}

function Get-RepoRoot {
    $root = & git rev-parse --show-toplevel 2>$null
    if (-not $root) {
        throw "Not inside a git repository."
    }
    return $root.Trim()
}

# On GitHub Actions, publish through Marketplace Trusted Publishing: --oidc
# exchanges the run's own identity for a short-lived credential, so no token is
# stored. Anywhere else, vsce uses that machine's login (vsce login / VSCE_PAT).
$PublishAuthArgs = @()
if ($env:GITHUB_ACTIONS -eq "true") { $PublishAuthArgs += "--oidc" }

function Get-LatestPublishedVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string]$ExtensionId
    )

    try {
        $json = & pnpm exec vsce show $ExtensionId --json 2>$null
        if (-not $json) {
            return $null
        }
        $data = $json | ConvertFrom-Json
        $latest = $data.versions | Select-Object -First 1
        if (-not $latest -or -not $latest.version) {
            return $null
        }
        return [string]$latest.version
    }
    catch {
        return $null
    }
}

function TryParse-SemVer {
    param(
        [Parameter(Mandatory = $true)]
        [string]$VersionText
    )

    try {
        return [Version]$VersionText
    }
    catch {
        return $null
    }
}

function Get-NewestReleaseTag {
    # Newest vMAJOR.MINOR.PATCH tag by version order (vsce tags every publish).
    # The array marks go round the filtered result: one match would otherwise be
    # a plain string, and $tags[0] its first letter.
    $tags = @(& git tag --list "v*" --sort=-v:refname | Where-Object { $_ -match '^v\d+\.\d+\.\d+$' })
    if ($tags.Count -eq 0) { return $null }
    return [string]$tags[0]
}

function Assert-NotReleased {
    # Stops when GitHub already has the version's tag or the Marketplace already
    # lists it, so a release started again never reads as a failed new one.
    param(
        [Parameter(Mandatory = $true)][string]$Version,
        [Parameter(Mandatory = $true)][string]$ExtensionId
    )
    $next = "This run did not publish it. If an earlier run published it and its push failed, run the commands that run printed."
    $remoteTag = & git ls-remote --tags origin "refs/tags/v$Version"
    if ($LASTEXITCODE -ne 0) {
        # Not "nothing was published": in option 6 the promote may already be out.
        throw "Could not reach origin to check for tag v$Version. $Version was not published."
    }
    if ($remoteTag) {
        throw "Version $Version is already released: tag v$Version is on origin. $next"
    }
    $listed = $null
    try {
        $json = & pnpm exec vsce show $ExtensionId --json 2>$null
        if ($json) {
            $listed = @(($json | ConvertFrom-Json).versions | ForEach-Object { [string]$_.version } | Where-Object { $_ })
        }
    }
    catch {
        $listed = $null
    }
    if (-not $listed) {
        Write-Host "Could not read the Marketplace's versions; continuing on the git tag alone." -ForegroundColor Yellow
    }
    elseif ($listed -contains $Version) {
        throw "Version $Version is already released: the Marketplace lists it. $next"
    }
}

function Remove-PromoteWorktree {
    param([Parameter(Mandatory = $true)][string]$Path)
    # Only ever called on the uniquely named worktree this run created.
    # `git worktree remove` cannot delete a fresh node_modules on Windows
    # ("Directory not empty", "Filename too long" for deep react-native
    # paths), so delete it with rmdir and the \\?\ long-path prefix, then
    # drop git's record of the worktree. The name check keeps rmdir away from
    # any other folder.
    $full = [System.IO.Path]::GetFullPath($Path)
    if ((Test-Path -LiteralPath $full) -and (Split-Path $full -Leaf) -like "ensemble-promote-*") {
        # \\?\C:\... for a drive path, \\?\UNC\server\share\... for a UNC one.
        $longPath = if ($full.StartsWith("\\")) { "\\?\UNC\" + $full.Substring(2) } else { "\\?\" + $full }
        # Passed through an environment variable, not the command line: cmd
        # expands %...% only once, so a literal % in the path is never
        # re-expanded into a different folder.
        $env:ENSEMBLE_PROMOTE_RMDIR = $longPath
        try {
            & cmd /c 'rmdir /s /q "%ENSEMBLE_PROMOTE_RMDIR%"'
        }
        finally {
            Remove-Item Env:\ENSEMBLE_PROMOTE_RMDIR -ErrorAction SilentlyContinue
        }
    }
    & git worktree prune
    if (Test-Path $Path) {
        Write-Host "Could not delete the temporary folder $Path; delete it by hand." -ForegroundColor Yellow
    }
}

function Write-PromoteRecovery {
    # What is left to do by hand after a partial failure, as exact commands.
    param([Parameter(Mandatory = $true)][string[]]$Steps)
    Write-Host ""
    if ($env:GITHUB_ACTIONS -eq "true") {
        Write-Host "To finish by hand, run in a clone on the laptop or dev box with nothing uncommitted or unpushed:" -ForegroundColor Yellow
    }
    else {
        Write-Host "To finish by hand, run in the repository (on main):" -ForegroundColor Yellow
    }
    foreach ($step in $Steps) { Write-Host "  $step" -ForegroundColor Yellow }
}

function Invoke-PromotePreRelease {
    <#
      Option 5: publish the newest PRE-RELEASE as the next STABLE version, built
      from that pre-release's own tag in a temporary worktree, so nothing on
      main that was never published goes out. The Marketplace will not re-mark
      an existing version as stable, so the same code gets the next even minor.
    #>
    param(
        [Parameter(Mandatory = $true)][string]$FromTag,
        [Parameter(Mandatory = $true)][string]$ToVersion,
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$ExtensionId
    )

    $fromVersion = $FromTag.TrimStart('v')
    $message = "$ToVersion (stable, promoted from $FromTag)"
    $setVersionStep = "npm pkg set version=$ToVersion"
    $commitStep = "git commit --only -m `"$message`" -- package.json"
    $tagStep = "git tag -a v$ToVersion -m `"$message`" `"$FromTag^{commit}`""
    $pushMainStep = "git push origin main"
    $pushTagStep = "git push origin v$ToVersion"
    # On GitHub the tag exists only on the runner, so it must be made again.
    $onGitHub = $env:GITHUB_ACTIONS -eq "true"
    $finishTagSteps = if ($onGitHub) { @("git fetch origin --tags", $tagStep, $pushTagStep) } else { @($pushTagStep) }
    # The version commit exists only on the runner too, so until main is pushed
    # another clone has to make it again.
    $remakeMainSteps = @("git fetch origin --tags", "git switch main", "git pull --ff-only origin main", $setVersionStep, $commitStep, $pushMainStep)
    $allSteps = if ($onGitHub) { $remakeMainSteps + @($tagStep, $pushTagStep) } else { @($setVersionStep, $commitStep, $tagStep, $pushMainStep, $pushTagStep) }

    # The version commit and the push go to main, so refuse anywhere else.
    $branch = & git symbolic-ref --quiet --short HEAD
    if ($branch -ne "main") {
        $where = if ($branch) { $branch } else { "a detached HEAD" }
        throw "Option 5 must run on main (you are on $where). Check out main and try again."
    }
    # Uncommitted work elsewhere is fine (it is neither built nor committed),
    # but the version commit below must contain only the version change.
    if (& git status --porcelain -- package.json) {
        throw "package.json has uncommitted changes. Commit or stash them first; option 5 commits only the new version number."
    }
    if (& git tag --list "v$ToVersion") {
        throw "Tag v$ToVersion already exists locally; $ToVersion has been released before."
    }
    # A local clone can lack a tag that exists on GitHub, and the push at the
    # end needs GitHub anyway, so check it there too before publishing.
    $remoteTag = & git ls-remote --tags origin "refs/tags/v$ToVersion"
    if ($LASTEXITCODE -ne 0) {
        throw "Could not reach origin to check for tag v$ToVersion. Nothing was published."
    }
    if ($remoteTag) {
        throw "Tag v$ToVersion already exists on origin; $ToVersion has been released before. Run 'git fetch --tags'."
    }
    $published = Get-LatestPublishedVersion -ExtensionId $ExtensionId
    if (-not $published) {
        Write-Host "Could not read the Marketplace's latest version; continuing on the git tags alone." -ForegroundColor Yellow
    }
    elseif ($published -ne $fromVersion) {
        throw "The Marketplace's latest version is $published, not $fromVersion. Promote only the newest published pre-release."
    }
    # Only now: the stops above can mean $ToVersion is already out, and an
    # entry would make ship.ps1 say it was not published.
    $entry = New-ReleaseEntry -Version $ToVersion -Channel "stable"

    Write-Host ""
    Write-Host "Promote pre-release $fromVersion to stable $ToVersion" -ForegroundColor Cyan
    Write-Host "  - builds the code at $FromTag in a temporary worktree (nothing unpublished on main is included)"
    Write-Host "  - publishes it as stable $ToVersion"
    Write-Host "  - sets main's package.json to $ToVersion and commits only that file"
    Write-Host "  - tags v$ToVersion on the same commit as $FromTag, and pushes main and the tag"
    Write-Host "    (your uncommitted changes are left as they are and are not pushed)"

    # GitHub refuses a new tag on a commit whose workflow files differ from
    # main's unless the sign-in may change workflows, and publishing cannot be
    # undone, so say so first. HEAD is the local main that this run pushes.
    & git diff --quiet $FromTag HEAD -- .github/workflows
    $workflowDiff = $LASTEXITCODE
    if ($workflowDiff -gt 1) {
        Write-Host "Could not check whether .github/workflows changed since $FromTag; continuing." -ForegroundColor Yellow
    }
    elseif ($workflowDiff -eq 1 -and $onGitHub) {
        Write-Host ""
        Write-Host "GitHub will refuse tag v${ToVersion}: .github/workflows changed since $FromTag," -ForegroundColor Yellow
        Write-Host "and this run may not push such a tag. The release goes ahead. Afterwards, finish it" -ForegroundColor Yellow
        Write-Host "in a clone on the laptop or dev box, signed in with a token that has the Workflows permission:" -ForegroundColor Yellow
        foreach ($step in $finishTagSteps) { Write-Host "  $step" -ForegroundColor Yellow }
    }
    elseif ($workflowDiff -eq 1) {
        Write-Host "Note: .github/workflows changed since $FromTag, so pushing tag v$ToVersion needs the Workflows permission." -ForegroundColor Yellow
    }

    # A fresh, uniquely named folder per run, so cleanup can only ever delete
    # what this run created.
    $suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
    $worktree = Join-Path ([System.IO.Path]::GetTempPath()) "ensemble-promote-$ToVersion-$suffix"
    & git worktree prune
    & git worktree add --detach $worktree $FromTag
    if ($LASTEXITCODE -ne 0) { throw "git worktree add failed for $FromTag. Nothing was published." }

    try {
        Push-Location $worktree
        try {
            Write-Host ""
            Write-Host "Installing dependencies for $FromTag..." -ForegroundColor Cyan
            & pnpm install --frozen-lockfile
            if ($LASTEXITCODE -ne 0) { throw "pnpm install failed in the $FromTag worktree. Nothing was published." }

            # vsce runs vscode:prepublish (type-check, lint, production build,
            # workflow-safety, package-contents check) before publishing, so a
            # failing build publishes nothing. --no-update-package-json and
            # --no-git-tag-version keep the worktree untouched: the version is
            # set only in the published package.
            Write-Host ""
            Write-Host "Publishing $FromTag as stable $ToVersion..." -ForegroundColor Cyan
            $entry.state = "attempted"
            Save-ReleaseResult
            & pnpm exec vsce publish $ToVersion --no-update-package-json --no-git-tag-version @PublishAuthArgs
            if ($LASTEXITCODE -ne 0) {
                # A dropped connection can fail here after the Marketplace has
                # already accepted the version, so do not claim nothing happened.
                Write-Host ""
                Write-Host "vsce publish reported a failure. Check the Marketplace for ${ToVersion}:" -ForegroundColor Yellow
                Write-Host "  pnpm exec vsce show $ExtensionId" -ForegroundColor Yellow
                Write-Host "If $ToVersion is NOT listed, nothing was released: fix the error and run option 5 again." -ForegroundColor Yellow
                Write-Host "If $ToVersion IS listed, the publish went through." -ForegroundColor Yellow
                Write-PromoteRecovery -Steps $allSteps
                # For ship.ps1, should it find the version listed after all.
                $entry.stepsLeft = [string[]]$allSteps
                Save-ReleaseResult
                throw "vsce publish failed."
            }
            # Narrowed below as each step succeeds, so any later failure reports what is left.
            Set-PublishedProgress $entry $allSteps
        }
        finally {
            Pop-Location
        }
    }
    finally {
        Remove-PromoteWorktree -Path $worktree
    }

    Write-Host ""
    Write-Host "Published $ToVersion (stable, from $FromTag)." -ForegroundColor Green

    # Record it in git, version commit first so a failure never leaves a tag
    # without it: main's package.json moves to the stable number so the next
    # release continues from it (pre-release -> next odd minor, patch ->
    # $ToVersion + 1 patch), then an annotated tag on the promoted commit.
    $packagePath = Join-Path $RepoRoot "package.json"
    $packageText = [System.IO.File]::ReadAllText($packagePath)
    $updated = [regex]::new('"version"\s*:\s*"[^"]*"').Replace($packageText, "`"version`": `"$ToVersion`"", 1)
    [System.IO.File]::WriteAllText($packagePath, $updated, (New-Object System.Text.UTF8Encoding($false)))
    # --only commits package.json alone; anything else you have staged stays
    # staged and uncommitted.
    & git commit --only -m $message -- package.json
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Published, but committing package.json failed (package.json already says $ToVersion)." -ForegroundColor Yellow
        $left = if ($onGitHub) { $allSteps } else { @($commitStep, $tagStep, $pushMainStep, $pushTagStep) }
        Write-PromoteRecovery -Steps $left
        throw "git commit failed."
    }

    # On GitHub the steps do not get fewer until main is pushed.
    $left = if ($onGitHub) { $allSteps } else { @($tagStep, $pushMainStep, $pushTagStep) }
    Set-PublishedProgress $entry $left

    & git tag -a "v$ToVersion" -m $message "$FromTag^{commit}"
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Published and committed, but creating tag v$ToVersion failed." -ForegroundColor Yellow
        Write-PromoteRecovery -Steps $left
        throw "git tag failed."
    }
    $left = if ($onGitHub) { $allSteps } else { @($pushMainStep, $pushTagStep) }
    Set-PublishedProgress $entry $left

    Write-Host ""
    Write-Host "Pushing main and v$ToVersion..." -ForegroundColor Cyan
    # --no-follow-tags: a push.followTags setting must not send the tag along
    # with main, where its refusal would read as main not being pushed.
    & git push --no-follow-tags origin main
    $pushMain = $LASTEXITCODE
    & git push --no-follow-tags origin "v$ToVersion"
    $pushTag = $LASTEXITCODE
    if ($pushMain -ne 0) {
        if ($onGitHub) {
            $left = $remakeMainSteps
            if ($pushTag -ne 0) { $left += @($tagStep, $pushTagStep) }
        }
        else {
            $left = @($pushMainStep)
            if ($pushTag -ne 0) { $left += $pushTagStep }
        }
        Set-PublishedProgress $entry $left
        Write-Host "Published, committed and tagged, but a push failed. Fix the cause shown above" -ForegroundColor Yellow
        Write-Host "(network, sign-in, branch protection) first." -ForegroundColor Yellow
        if (-not $onGitHub) {
            Write-Host "If git said main on GitHub has commits you do not have, run" -ForegroundColor Yellow
            Write-Host "'git pull --rebase --autostash origin main' first." -ForegroundColor Yellow
        }
        Write-PromoteRecovery -Steps $left
        throw "git push failed."
    }
    if ($pushTag -ne 0) {
        # main is on GitHub and the local tag exists, so the run can carry on.
        Set-PublishedProgress $entry $finishTagSteps
        Write-Host "Published $ToVersion; one step left" -ForegroundColor Yellow
        foreach ($step in $finishTagSteps) { Write-Host "  $step" -ForegroundColor Yellow }
        return
    }
    Set-PublishedProgress $entry @()
    Write-Host "Done." -ForegroundColor Green
}

# Repeat what is left when a later step fails, so it is not buried.
trap {
    Write-StepsLeft | Out-Null
    break
}

$repoRoot = Get-RepoRoot
Set-Location $repoRoot

# Validate the release entry point before executing it. This prevents a
# modified package script from turning a release into arbitrary command execution.
$package = Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json
$allowedRunners = @("npm", "pnpm", "yarn", "bun", "vsce")
# Only scripts the release actually runs: `package` (options 1-4) and
# `vscode:prepublish`, which vsce runs before packaging or publishing. Every
# option calls vsce directly, so the publish:* scripts are not used here.
foreach ($name in @("package", "vscode:prepublish")) {
    $command = [string]$package.scripts.$name
    if (-not $command) { throw "Missing package script '$name'." }
    $runner = ($command -split '\s+')[0]
    # Package scripts are deliberately limited to a runner plus `run <script>`
    # chains.  The package script uses &&, so validate each command rather than
    # rejecting the shell operator outright.
    $safe = ($command -match '^(?:[a-zA-Z0-9_:\-.]+\s+run\s+[a-zA-Z0-9_:\-.]+)(?:\s+&&\s+(?:[a-zA-Z0-9_:\-.]+\s+run\s+[a-zA-Z0-9_:\-.]+|node\s+[a-zA-Z0-9_./:\-]+(?:\s+--production)?))*$') -or
    ($command -match '^vsce\s+publish\s+(patch|minor|major)$')
    if ($allowedRunners -notcontains $runner -or -not $safe) {
        throw "Unsafe package script '$name': $command"
    }
}

$currentVersion = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
Write-Host "Current version (package.json): $currentVersion" -ForegroundColor Cyan
Write-Host ""

# --- Version lines: the Marketplace has no "-beta" style labels, so stable and
# pre-release builds are told apart by the minor number: EVEN minors are stable
# (1.0.x, 1.2.x), ODD minors are pre-release (1.1.x, 1.3.x). A pre-release is
# always numbered above the latest stable, so users who opt in keep getting it. ---
if ($currentVersion -notmatch '^(\d+)\.(\d+)\.(\d+)$') {
    throw "package.json version '$currentVersion' is not a plain MAJOR.MINOR.PATCH version."
}
$curMajor = [int]$Matches[1]; $curMinor = [int]$Matches[2]; $curPatch = [int]$Matches[3]
$onPreReleaseLine = ($curMinor % 2) -eq 1

if ($onPreReleaseLine) {
    $nextPatch = "$curMajor.$($curMinor + 1).0"   # leave the pre-release line
    $nextMinor = "$curMajor.$($curMinor + 1).0"
    $nextPreRelease = "$curMajor.$curMinor.$($curPatch + 1)"
}
else {
    $nextPatch = "$curMajor.$curMinor.$($curPatch + 1)"
    $nextMinor = "$curMajor.$($curMinor + 2).0"
    $nextPreRelease = "$curMajor.$($curMinor + 1).0"
}
$nextMajor = "$($curMajor + 1).0.0"

# Option 5 is offered only when the newest released tag is a pre-release.
$newestTag = Get-NewestReleaseTag
$promoteTo = $null
if ($newestTag -and $newestTag -match '^v(\d+)\.(\d+)\.(\d+)$' -and ([int]$Matches[2] % 2) -eq 1) {
    $promoteTo = "$($Matches[1]).$([int]$Matches[2] + 1).0"
    # Option 6: the pre-release that follows the promoted stable.
    $preReleaseAfterPromote = "$($Matches[1]).$([int]$Matches[2] + 2).0"
}

# --- Prompt for release type, with a reminder of what each one means ---
Write-Host "Which kind of release is this?" -ForegroundColor Cyan
Write-Host "  [1] patch       -> $nextPatch  bug fixes, small internal changes, no new features, nothing breaks"
Write-Host "  [2] minor       -> $nextMinor  new features / commands, backwards compatible"
Write-Host "  [3] major       -> $nextMajor  breaking changes (rare for an extension: e.g. dropped commands/settings)"
Write-Host "  [4] pre-release -> $nextPreRelease  only for users who chose 'Switch to Pre-Release Version'"
if ($promoteTo) {
    Write-Host "  [5] promote     -> $promoteTo  publish pre-release $newestTag as stable, without anything unpublished on main"
}
else {
    Write-Host "  [5] promote     -> (unavailable: the newest release, $newestTag, is not a pre-release)" -ForegroundColor DarkGray
}
if ($promoteTo) {
    Write-Host "  [6] promote + pre-release -> $promoteTo, then $preReleaseAfterPromote  option 5, then option 4 for everything on main since $newestTag"
}
else {
    Write-Host "  [6] promote + pre-release -> (unavailable: needs a pre-release to promote, as option 5 does)" -ForegroundColor DarkGray
}
if ($onPreReleaseLine) {
    Write-Host ""
    Write-Host "  (You are on the pre-release line, so patch and minor both publish the next stable minor.)" -ForegroundColor DarkGray
}
Write-Host ""

# PowerShell names are case-insensitive: $choice below IS the -Choice parameter.
if ($choice) {
    Write-Host "Choice given on the command line: $choice"
}
else {
    $choice = Read-Host "Enter 1-6 (or type patch/minor/major/pre-release/promote)"
}

$promoteThenPreRelease = $choice.Trim() -eq "6"
if ($promoteThenPreRelease -or $choice.Trim().ToLower() -match '^(5|promote)$') {
    if (-not $promoteTo) {
        throw "Nothing to promote: the newest release, $newestTag, is not a pre-release."
    }
    if ($promoteThenPreRelease) {
        # Check everything the option 4 half needs BEFORE the promote
        # publishes anything: it builds from the working folder, so that must
        # be clean, and there must be something new to pre-release.
        $status = & git status --porcelain
        if ($status) {
            Write-Host "Working tree has uncommitted changes:" -ForegroundColor Yellow
            Write-Host $status
            throw "Option 6 also pre-releases your working folder, so commit or stash your changes first (or use option 5 alone)."
        }
        # The pre-release must be part of main's history, or "commits since
        # the tag" would count unrelated work and promote a side branch.
        & git merge-base --is-ancestor $newestTag HEAD
        if ($LASTEXITCODE -ne 0) {
            throw "$newestTag is not part of main's history, so option 6 cannot tell what is new. Use option 5 and option 4 separately."
        }
        $newCommits = [int](& git rev-list --count "$newestTag..HEAD")
        if ($newCommits -eq 0) {
            throw "main has no commits since $newestTag, so there is nothing new to pre-release. Use option 5 alone."
        }
        Assert-NotReleased -Version $preReleaseAfterPromote -ExtensionId "$($package.publisher).$($package.name)"
    }
    Invoke-PromotePreRelease -FromTag $newestTag -ToVersion $promoteTo -RepoRoot $repoRoot -ExtensionId "$($package.publisher).$($package.name)"
    if (-not $promoteThenPreRelease) {
        if (Write-StepsLeft) { exit 3 }
        return
    }

    # Second half: continue exactly as option 4, from the version the promote
    # just committed to main's package.json.
    $promotedVersion = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
    if ($promotedVersion -ne $promoteTo) {
        throw "Promoted to $promoteTo, but package.json says $promotedVersion. Stopping before the pre-release; run option 4 once that is fixed."
    }
    Write-Host ""
    Write-Host "Stable $promoteTo is out. Now pre-releasing main as $preReleaseAfterPromote..." -ForegroundColor Cyan
    $nextPreRelease = $preReleaseAfterPromote
    $choice = "4"
}

# --- Guard (options 1-4, and option 6's pre-release half): working tree must
# be clean, otherwise vsce will bump/commit/tag on top of unrelated changes and
# build them into the release. Option 5 builds from a tag in its own worktree,
# so it skips this. ---
$status = & git status --porcelain
if ($status) {
    Write-Host "Working tree has uncommitted changes:" -ForegroundColor Yellow
    Write-Host $status
    throw "Commit or stash your changes before releasing."
}

$preRelease = $false
switch -Regex ($choice.Trim().ToLower()) {
    '^(1|patch)$' { $bump = "patch"; $targetVersion = $nextPatch }
    '^(2|minor)$' { $bump = "minor"; $targetVersion = $nextMinor }
    '^(3|major)$' { $bump = "major"; $targetVersion = $nextMajor }
    '^(4|pre-?release)$' { $bump = "pre-release"; $targetVersion = $nextPreRelease; $preRelease = $true }
    default {
        throw "Unrecognized choice '$choice'. Expected patch, minor, major, or pre-release."
    }
}

# Belt and braces: the minor number must match the channel.
$targetMinor = [int]($targetVersion -split '\.')[1]
if ($preRelease -ne (($targetMinor % 2) -eq 1)) {
    throw "Internal error: $targetVersion does not fit the $bump channel (odd minor = pre-release, even minor = stable)."
}

Write-Host ""
Write-Host "Selected: $bump release -> $targetVersion" -ForegroundColor Green
$channel = if ($preRelease) { "pre-release" } else { "stable" }
# Before the result entry: an entry would make ship.ps1 say it was not published.
Assert-NotReleased -Version $targetVersion -ExtensionId "$($package.publisher).$($package.name)"
$entry = New-ReleaseEntry -Version $targetVersion -Channel $channel

# --- Build/verify before publishing (same checks vscode:prepublish would run) ---
Write-Host ""
Write-Host "Running checks (type-check, lint, build)..." -ForegroundColor Cyan
& pnpm run package
if ($LASTEXITCODE -ne 0) {
    throw "pnpm run package failed. Fix the errors above before publishing."
}

# --- Guard: the package must not contain task run logs, notes, or other private
# files. v0.53.0-v0.56.1 shipped ~82 MB of AI prompts and run logs because a
# folder rename updated .gitignore but not .vscodeignore, and vsce ignores
# .gitignore whenever .vscodeignore exists. That failure was silent; this check
# is not. See scripts/verify-package-contents.js. ---
Write-Host ""
Write-Host "Verifying package contents..." -ForegroundColor Cyan
& node (Join-Path $repoRoot "scripts/verify-package-contents.js")
if ($LASTEXITCODE -ne 0) {
    throw "Package contents check failed. Fix .vscodeignore before publishing."
}

# --- vsce publish <version> sets package.json to that version, commits "<version>",
# tags v<version>, and publishes. An explicit version (not patch/minor/major) keeps
# stable releases on even minors and pre-releases on odd ones. ---
Write-Host ""
Write-Host "Publishing $targetVersion ($bump)..." -ForegroundColor Cyan
$publishArgs = @("exec", "vsce", "publish", $targetVersion)
if ($preRelease) { $publishArgs += "--pre-release" }
$publishArgs += $PublishAuthArgs

# What is left once vsce has published: push its version commit and tag.
$branch = & git symbolic-ref --quiet --short HEAD
$pushBranchStep = if ($branch) { "git push origin $branch" } else { "git push" }
$pushTagStep = "git push origin v$targetVersion"
$pushSteps = @($pushBranchStep, $pushTagStep)
if ($env:GITHUB_ACTIONS -eq "true") {
    # That commit and tag exist only on the runner. Make them again on the
    # commit that was published, even if main has moved, then merge into main.
    $publishedFrom = & git rev-parse HEAD
    $pushSteps = @(
        "git fetch origin --tags",
        "git switch --detach $publishedFrom",
        "npm pkg set version=$targetVersion",
        "git commit --only -m `"$targetVersion`" -- package.json",
        "git tag -a v$targetVersion -m `"$targetVersion`"",
        "git switch main",
        "git pull --ff-only origin main",
        "git merge --no-edit `"v$targetVersion^{commit}`"",
        $pushBranchStep,
        $pushTagStep
    )
}

$entry.state = "attempted"
Save-ReleaseResult
$previousErrorActionPreference = $ErrorActionPreference
$hadNativeStderrPreference = Test-Path Variable:PSNativeCommandUseErrorActionPreference
if ($hadNativeStderrPreference) {
    $previousNativeStderrPreference = $PSNativeCommandUseErrorActionPreference
    $PSNativeCommandUseErrorActionPreference = $false
}

try {
    # Capture stdout+stderr so transient Marketplace errors can be classified
    # without letting warning-only stderr lines short-circuit the script.
    $ErrorActionPreference = "Continue"
    $publishLines = @(& pnpm @publishArgs 2>&1)
    $publishExitCode = $LASTEXITCODE
}
finally {
    $ErrorActionPreference = $previousErrorActionPreference
    if ($hadNativeStderrPreference) {
        $PSNativeCommandUseErrorActionPreference = $previousNativeStderrPreference
    }
}

$publishLines | ForEach-Object { Write-Host $_ }
if ($publishExitCode -ne 0) {
    $publishText = ($publishLines | ForEach-Object { $_.ToString() }) -join "`n"
    $isMarketplaceTransient =
    ($publishText -match "TF10216") -or
    ($publishText -match "Azure DevOps services are currently unavailable")

    $localVersionAfterFailure = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
    $extensionId = "$($package.publisher).$($package.name)"
    $publishedVersion = Get-LatestPublishedVersion -ExtensionId $extensionId

    $localVersionParsed = TryParse-SemVer -VersionText $localVersionAfterFailure
    $publishedVersionParsed = if ($publishedVersion) { TryParse-SemVer -VersionText $publishedVersion } else { $null }

    $tagsAtHead = @(& git tag --points-at HEAD)
    $hasCurrentVersionTagAtHead = $tagsAtHead -contains "v$localVersionAfterFailure"

    Write-Host "" -ForegroundColor Yellow
    Write-Host "Publish failed." -ForegroundColor Yellow
    if ($publishedVersion) {
        Write-Host "Marketplace latest version: $publishedVersion" -ForegroundColor Yellow
    }
    else {
        Write-Host "Marketplace latest version: (unavailable)" -ForegroundColor Yellow
    }
    Write-Host "Local package.json version: $localVersionAfterFailure" -ForegroundColor Yellow

    if ($isMarketplaceTransient) {
        Write-Host "" -ForegroundColor Yellow
        Write-Host "Detected transient Marketplace outage (TF10216)." -ForegroundColor Yellow
    }

    if ($localVersionParsed -and $publishedVersionParsed -and $localVersionParsed -gt $publishedVersionParsed -and $hasCurrentVersionTagAtHead) {
        Write-Host "" -ForegroundColor Yellow
        Write-Host "A local release commit/tag appears to exist but is not published yet." -ForegroundColor Yellow
        Write-Host "Retry publishing THIS exact version (no extra bump):" -ForegroundColor Yellow
        $preReleaseFlag = if ($preRelease) { " --pre-release" } else { "" }
        Write-Host "  pnpm exec vsce publish $localVersionAfterFailure --no-git-tag-version --no-update-package-json --skip-duplicate$preReleaseFlag" -ForegroundColor Yellow
    }
    else {
        Write-Host "" -ForegroundColor Yellow
        Write-Host "Check local release state before retrying:" -ForegroundColor Yellow
        Write-Host "  git status --short" -ForegroundColor Yellow
        Write-Host "  git log --oneline -n 5" -ForegroundColor Yellow
    }

    # For ship.ps1, should it find the version listed after all.
    $entry.stepsLeft = [string[]]$pushSteps
    Save-ReleaseResult
    throw "vsce publish failed. See diagnostics above."
}

Set-PublishedProgress $entry $pushSteps

$newVersion = (Get-Content (Join-Path $repoRoot "package.json") -Raw | ConvertFrom-Json).version
Write-Host ""
Write-Host "Published $newVersion ($bump)." -ForegroundColor Green
if ($preRelease) {
    Write-Host "Only users who chose 'Switch to Pre-Release Version' get this build; everyone else stays on stable." -ForegroundColor Green
}

# --- Push the version-bump commit and tag that vsce created locally ---
Write-Host ""
Write-Host "Pushing commit and tags..." -ForegroundColor Cyan
# Only this release's own tag: --follow-tags would also retry a stable tag
# that GitHub refused earlier in the same run.
& git push --no-follow-tags
if ($LASTEXITCODE -ne 0) {
    throw "git push failed. The extension is already published to the Marketplace; finish with the commands listed as left to do."
}
& git push --no-follow-tags origin "v$targetVersion"
if ($LASTEXITCODE -ne 0) {
    $finishTagSteps = @($pushTagStep)
    if ($env:GITHUB_ACTIONS -eq "true") {
        $commit = & git rev-parse HEAD
        $finishTagSteps = @("git fetch origin --tags", "git tag -a v$targetVersion -m `"$targetVersion`" `"$commit^{commit}`"", $pushTagStep)
    }
    Set-PublishedProgress $entry $finishTagSteps
    Write-Host "Published $targetVersion; one step left" -ForegroundColor Yellow
}
else {
    Set-PublishedProgress $entry @()
}
if (Write-StepsLeft) { exit 3 }
