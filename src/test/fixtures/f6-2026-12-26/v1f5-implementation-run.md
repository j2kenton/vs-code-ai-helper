# Implementation Run

Round ID: 18c70134-3eed-478e-8d39-697427e7c6c6
Prompt Round ID: ffd557a2633696c42f7b9c1b9bb027ab

Mode: implementation

Status: completed

Provider: Claude Code (claude-sonnet-5-6@high)

Files changed:
- scripts/release.ps1
- scripts/ship.ps1
- src/commands/reviewActions.ts
- src/test/claudeUsageLimitV1.test.ts
- src/test/fastForwardPublishInitialReviewRc9.test.ts
- src/test/fastForwardPublishRefusalV1.test.ts
- src/test/providerChainExhaustion.test.ts
- src/test/releaseScriptsV1.test.ts
- src/test/runLintingFixesExecutionV1.test.ts
- src/test/taskActionCoordinatorV1.test.ts
- src/utils/quota.ts

All four items are built. The changes for items 1 and 2 pass their tests. The release script changes (items 3 and 4) have **never been executed**: there is no PowerShell on this box, the download was refused, and their new tests skip on Linux. Run those tests on Windows before relying on them.

## Files Changed

- `src/utils/quota.ts`: added `isClaudeUsageLimitFailureV1`, used it in `isQuotaError`, and added `formatQuotaResetTimeV1`.
- `src/commands/reviewActions.ts`: the card shows local reset times, and Fast Forward settles a failed initial review as "failed".
- `scripts/release.ps1`: added `-ResultPath`, the workflow-change warning, "one step left" handling, per-tag pushes and exit code 3.
- `scripts/ship.ps1`: it now works from the recorded result, has three listing answers, a "still to do" summary and `-MarketplaceUrl`.
- `src/test/releaseScriptsV1.test.ts`: new tests for both scripts, Windows only.
- `src/test/runLintingFixesExecutionV1.test.ts`: waits for the dispatch instead of 200 ms, with delayed, removed and duplicated cases.
- `src/test/claudeUsageLimitV1.test.ts`: tests for classifying from the failure text alone.
- `src/test/providerChainExhaustion.test.ts`: card tests for the recorded chain, Claude only and the weekly limit; local-time assertions.
- `src/test/taskActionCoordinatorV1.test.ts`: replays the recorded two-model chain.
- `src/test/fastForwardPublishRefusalV1.test.ts`: the Notifications text says "failed" with the reason.
- `src/test/fastForwardPublishInitialReviewRc9.test.ts`: requires the settle call before both returns.

## Lost-dispatch check (Step 5)

I found no timing path that loses the dispatch, so there is no product fix.

- The chain subscribes while the parent is still live.
- `publish-review-after-fix` dispatches however the parent ends.
- The bookkeeping writes before the command are best-effort.

The deferred dispatch is held in memory, so closing or reloading the window between the parent ending and the command starting would still drop it.

## Plan deviations

- A failed promote publish also records its recovery commands, so `ship.ps1` can list them if the version turns out to be listed.
- `ship.ps1` says to check the Marketplace if the result file exists but can't be read, rather than "not published".
- If `release.ps1` fails other than with exit 3, the "still to do" line also says to fix what it reported.
- The limit matcher accepts a window name of up to three words.
- In one existing card test I removed ISO times from the made-up provider reasons, so it can assert that the card shows none.

One limit remains from before: on GitHub, if the push of `main` fails, the printed commands assume the runner's version commit, which a laptop clone doesn't have.

## Plan Item Checklist

- In `src/utils/quota.ts`, add a helper that recognises Claude's limit sentence only when it is the whole failure text, allowing only Ensemble's own lead-in before it: the attempt phrase ('invoked, but ... - '), a `cliExit.N: ` code and 'Claude Code CLI failed: '. — done — `isClaudeUsageLimitFailureV1`; `claudeUsageLimitV1.test.ts`
- In that helper, accept straight and curly apostrophes, any window name ('5-hour', 'weekly') and an optional final full stop. After 'resets', accept only a time, an optional date before it and an optional zone in brackets, so free text after 'resets' does not match (line breaks are already flattened to spaces at this point). — done — `CLAUDE_USAGE_LIMIT_FAILURE_V1`; `claudeUsageLimitV1.test.ts`
- Use the helper in `isQuotaError`, so `classifyFailure` and `classifyFixChainBlockV1` both get it. Leave `QUOTA_MARKERS` unchanged. — done — `src/utils/quota.ts`, `isQuotaError`
- In `src/test/claudeUsageLimitV1.test.ts`, pass the runner's own `diagnosticText` to `classifyFailure`, with and without the `cliExit.1: ` and attempt-phrase lead-ins, and assert `quota`. — done — `claudeUsageLimitV1.test.ts`, "reads the runner's diagnostic text with and without Ensemble's lead-ins"
- In the same file, assert that a weekly limit without a reset time is `quota` and that `parseQuotaResetV1` returns `undefined` for it. — done — `claudeUsageLimitV1.test.ts`, "reads a weekly limit without a reset time"
- In the same file, assert that these are not usage limits: the sentence quoted after a file name, the sentence followed by another error on the same line, and another provider's error that quotes the full Claude line. — done — `claudeUsageLimitV1.test.ts`, "does not read words that are only quoted"
- In `src/utils/quota.ts`, add a small formatter that turns an ISO reset time into local text with `toLocaleString()`, as `buildQuotaRemedyTextV1` does, and returns the input unchanged if it can't be parsed. — done — `formatQuotaResetTimeV1`
- In `pauseTaskForExhaustedChainV1` (`src/commands/reviewActions.ts`), use the formatter for every reset time a person reads: the backup sentence, the paused reason, the 'Wait for reset' consequence, the recommendation and the gating detail. Keep ISO in `resetAtIso` and `quotaParkRecord`. — done — `providerChainExhaustion.test.ts`
- In `src/test/providerChainExhaustion.test.ts`, update the two assertions that expect an ISO time (`/resets 2099/` and `consequence.includes(backupReset)`) to the local text, and assert that no ISO timestamp appears in the card's text. — done — `providerChainExhaustion.test.ts`, `ISO_TIMESTAMP` assertions
- In `src/test/taskActionCoordinatorV1.test.ts`, run two failing transports with the exact texts from `.ensemble/2026-12-24_task_1/runs/020-review-v1-publish.md`, and assert `candidatesDeferred` and a reset time on both candidates. — done — `taskActionCoordinatorV1.test.ts`, "defers the recorded chain"
- In `src/test/providerChainExhaustion.test.ts`, pass the same chain to `pauseTaskForExhaustedChainV1` with the clock fixed at 2026-12-24T23:05:00Z. Assert that 'wait' is recommended and listed first, and that its `resetAtIso` is 2026-12-25T00:30:00.000Z (02:30 in Israel). — done — `providerChainExhaustion.test.ts`, "recommends waiting for Claude's 02:30 reset"
- Add the same card test with only Claude configured. — done — `providerChainExhaustion.test.ts`, "with only Claude configured"
- Add a card test with only Claude and a weekly limit without a reset time: a quota park with no reset, and no 'Wait for reset' option. — done — `providerChainExhaustion.test.ts`, "parks a weekly limit without a reset time"
- In `fastForwardReviewWithAI`, in the branch where the initial review left no usable content, call `settleOperationFailedForRoundOutcomeV1(op, ffInitialReviewProbe.coordinatorOutcome)` before either `return false`. A review refused before any model ran has no coordinator outcome, so it still reads as refused. — done — `src/commands/reviewActions.ts`, `!initialContent` branch
- In `src/test/fastForwardPublishRefusalV1.test.ts`, settle an operation with a `candidatesDeferred` outcome and assert that its Notifications text says 'failed' with the reason, not 'refused' or 'nothing was started'. — done — `fastForwardPublishRefusalV1.test.ts`
- In `src/test/fastForwardPublishInitialReviewRc9.test.ts`, extend the existing source-wiring checks so that they require the settle call before both returns. — done — `fastForwardPublishInitialReviewRc9.test.ts`
- Replace the 200 ms wait in `runFix` with a poll that ends when the three expected commands have been recorded and the dispatched `checkAndReviewPublishV1` call has settled (the review's stamp is read after its command is recorded). — done — `awaitNestedDispatch` in `runLintingFixesExecutionV1.test.ts`
- Give the poll a 15-second limit. On timeout, throw an error that lists the commands dispatched so far, or 'none'. — done — `runLintingFixesExecutionV1.test.ts`
- After the poll, keep a short quiet period (about 250 ms) and then check the exact command list, so a second dispatch is caught. — done — `runLintingFixesExecutionV1.test.ts`
- Also assert that exactly one chain was scheduled. — done — `runLintingFixesExecutionV1.test.ts`
- Leave the 50 ms check that nothing is dispatched while the parent is live as it is. — done — unchanged
- Add a test-only option to `realChain` that can delay, remove or duplicate the dispatch. — done — `realChain.dispatch` in `runLintingFixesExecutionV1.test.ts`
- Add a case with the dispatch delayed by one second that expects the helper to succeed. — done — `runLintingFixesExecutionV1.test.ts`, "outlasts a dispatch that starts a second late"
- Add a case with the dispatch removed, using a short limit, that expects the clear timeout error. — done — `runLintingFixesExecutionV1.test.ts`, "names what was dispatched when nothing arrives"
- Add a case with the dispatch duplicated that expects the second dispatch to be caught. — done — `runLintingFixesExecutionV1.test.ts`, "catches a second dispatch"
- Check whether the code shows any way for the dispatch to be lost after the parent ends, and record the answer in the implementation summary. If it does, treat it as a product bug: fix it in `src/utils/automationChain.ts` with its own test instead of hiding it behind the longer wait. — done — see "Lost-dispatch check" above
- Add an optional `-ResultPath` parameter to `scripts/release.ps1`. When given, write a small JSON file with one entry per release in the run: version, channel, state and the steps left as exact commands. — done — `Save-ReleaseResult`, `New-ReleaseEntry` (not executed)
- Use three states: `notStarted` once the version is known, `attempted` just before `vsce publish`, and `published` right after it succeeds. A failed `vsce publish` stays `attempted`, because the Marketplace may have accepted it. — done — `scripts/release.ps1` (not executed)
- Stop if the result file can't be written before publishing (nothing has been published at that point). — done — unguarded `Save-ReleaseResult` before publish (not executed)
- Record the steps left at every failure after publishing: version commit, tag creation, push of `main`, push of the tag. — done — `Set-PublishedProgress` (not executed)
- In `Invoke-PromotePreRelease`, before the worktree is created, run `git diff --quiet <tag> HEAD -- .github/workflows` (`HEAD` is the local `main` that this run pushes). Treat an exit code above 1 as 'could not check': say so and continue. — done — `scripts/release.ps1` (not executed)
- If the files differ and `GITHUB_ACTIONS` is `true`, say that GitHub will refuse the tag, that the release goes ahead, and which commands finish the job. Say where to run them: a clone on the laptop or dev box, signed in with a token that has the Workflows permission. — done — `scripts/release.ps1` (not executed)
- If the files differ on another machine, print one line saying the tag push needs that permission (the script can't tell which sign-in is in use). — done — `scripts/release.ps1` (not executed)
- If nothing differs, print nothing new. — done — no branch for exit 0 (not executed)
- When `main` was pushed but the tag wasn't, print 'Published <version>; one step left' with the commands, record the step and don't throw. — done — `$pushTag -ne 0` branch (not executed)
- On GitHub, print the full set of commands, because the tag exists only on the runner: `git fetch origin --tags`, then `git tag -a v<version> -m <message> <promoted tag>^{commit}` with the message and commit quoted, then `git push origin v<version>`. On other machines print the push alone. — done — `$finishTagSteps` (not executed)
- Keep the tag on the promoted pre-release's own commit. — done — `git tag` still targets `$FromTag^{commit}`
- When the push of `main` fails, still stop with an error and don't start the pre-release. — done — `throw "git push failed."` (not executed)
- With 'promote + pre-release', continue to the pre-release after a refused tag. — done — the refused-tag branch returns (not executed)
- Replace `git push --follow-tags` at the end of options 1-4 with a push of the branch and then a push of this release's own tag, both with `--no-follow-tags`, so no later push retries a refused stable tag. — done — end of `scripts/release.ps1` (not executed)
- Handle a refused tag in options 1-4 the same way as on a promote. — done — end of `scripts/release.ps1` (not executed)
- When the script finishes with steps left, exit with code 3. — done — `if (Write-StepsLeft) { exit 3 }` (not executed)
- Print the leftover commands again at the end so they aren't buried by the pre-release output. — done — `Write-StepsLeft` and the script `trap` (not executed)
- In `scripts/ship.ps1`, pass a temporary `-ResultPath` to `release.ps1`, read it afterwards and delete it. Take the version from it, not from `package.json`. — done — `scripts/ship.ps1`, section 1 (not executed)
- If a release was published, wait with `Wait-Live` for the newest published one, roll it out as today and then list what is left. This includes a published stable whose pre-release half failed. — done — `scripts/ship.ps1` (not executed)
- If nothing got past `notStarted`, or there is no result file, say it was not published and stop without waiting. — done — `$published.Count -eq 0` branch (not executed)
- If the newest release is only `attempted`, ask the Marketplace once. If it is listed, treat it as published. If not, say '<version> isn't listed yet; it may still be processing', tell the owner to check before releasing again, and give the `ship -Version` command for when it is live. — done — `attempted` branch (not executed)
- Make the listing check return three answers: listed, not listed and could not ask. If it could not ask, say so, and never say the version wasn't published. — done — `Get-ListingState` (not executed)
- End with exit code 1 when any step is left or failed, with last lines that say '<version> is published; still to do: ...' for a published version. — done — summary section and `Stop-Ship` (not executed)
- On GitHub, also append that text to `GITHUB_STEP_SUMMARY`. — done — `Stop-Ship` (not executed)
- Add a `-MarketplaceUrl` parameter that defaults to the real address, so tests can use a local server. — done — `scripts/ship.ps1` parameters (not executed)
- Update the header comments of `release.ps1` and `ship.ps1` for the new parameters and exit code. — done — both headers
- Add `src/test/releaseScriptsV1.test.ts`, skipped unless `process.platform` is `win32` (the scripts need Windows PowerShell and `curl.exe`), with a two-minute limit for its tests. — done — `releaseScriptsV1.test.ts` compiles and both suites skip here
- Set up the `release.ps1` tests with a scratch repository, a bare remote and a fake `pnpm` placed first on `PATH`, so nothing can reach the real Marketplace. Add an `update` hook in the remote that refuses chosen refs with GitHub's message. — [PROVISIONAL — evidence missing] written (`scratchRelease`), never run
- Add a `release.ps1` case: tag refused on a promote. — [PROVISIONAL — evidence missing] written, never run
- Add a `release.ps1` case: tag refused on 'promote + pre-release', asserting that the pre-release goes out and its tag is pushed. — [PROVISIONAL — evidence missing] written, never run
- Add a `release.ps1` case: no workflow change, asserting no new output and exit 0. — [PROVISIONAL — evidence missing] written, never run
- Add a `release.ps1` case: push of `main` refused, asserting that the run stops and no pre-release starts. — [PROVISIONAL — evidence missing] written, never run
- Add a `release.ps1` case: publish command fails, asserting the state stays `attempted`. — [PROVISIONAL — evidence missing] written, never run
- In the refused-tag case with a workflow change, assert that the warning appears before the publish step and that the stable tag points to the promoted commit. — [PROVISIONAL — evidence missing] written, never run
- Set up the `ship.ps1` tests with a fake `release.ps1` that writes a result file and a local HTTP server as the Marketplace, running with `-SkipBox -SkipLocal -PollSeconds 1`. — [PROVISIONAL — evidence missing] written, never run
- Add a `ship.ps1` case: published, then a failed step, and listed only on the third check. — [PROVISIONAL — evidence missing] written, never run
- Add a `ship.ps1` case: failed before publishing, asserting there is no wait. — [PROVISIONAL — evidence missing] written, never run
- Add a `ship.ps1` case: attempted and not listed. — [PROVISIONAL — evidence missing] written, never run
- Add a `ship.ps1` case: attempted and the Marketplace request fails. — [PROVISIONAL — evidence missing] written, never run
- For the recorded chain, the code path leads to a card that recommends 'Wait for reset' with Claude's 02:30 reset, not the backup's 30 December one. — done — `providerChainExhaustion.test.ts`, "recommends waiting for Claude's 02:30 reset"
- Every reset time in the review card's text goes through the local-time formatter. — done — `providerChainExhaustion.test.ts`, no-ISO assertions
- A sentence that only quotes Claude's limit message doesn't match the new helper. — done — `claudeUsageLimitV1.test.ts`
- A Fast Forward whose initial review ran and failed settles as 'failed' with the reason. One refused before any model ran still settles as 'refused'. — done — `fastForwardPublishRefusalV1.test.ts`
- The nested-fix test has no fixed wait that a slow dispatch can outlast, and its timeout message names the commands dispatched. — done — `runLintingFixesExecutionV1.test.ts`
- In `release.ps1`, no push after a refused stable tag tries to push that tag again. — done — read from the diff: every later push uses `--no-follow-tags` and names only its own ref
- In `ship.ps1`, 'was not published' can be reached only when the result shows publishing never started. — done — read from the code: only a `notStarted` entry produces it
- Nothing under `.github/workflows/` has changed. — done — `git status` lists nothing there

## Verification

- `pnpm run test:unit -- src/test/claudeUsageLimitV1.test.ts src/test/providerChainExhaustion.test.ts src/test/taskActionCoordinatorV1.test.ts src/test/fastForwardPublishRefusalV1.test.ts src/test/fastForwardPublishInitialReviewRc9.test.ts src/test/runLintingFixesExecutionV1.test.ts src/test/releaseScriptsV1.test.ts` — 232 passed, 0 failed; post-edit source state (both `releaseScriptsV1` suites skipped, so none of their cases are in that count)
- `pnpm run check-types` passed and `pnpm run lint` reported 0 errors. Both ran before a last comment and regex edit in the new test file, which the test run above then compiled.
- tests could not run: the provider refused the command `curl -sSfL ... https://github.com/PowerShell/PowerShell/releases/download/v7.4.6/powershell-7.4.6-linux-arm64.tar.gz` (the portable PowerShell download)
- I did not run the old 200 ms helper against the one-second delay. It would fail because the delay is longer than its wait.

### Run the release script tests on Windows - Priority: HIGH

- **What:** all nine cases in `releaseScriptsV1.test.ts` run and pass, rather than being skipped.
- **Why:** neither changed script, nor these tests, has ever been executed.
- **How:** on the Windows laptop, with these changes, run `pnpm run test:unit -- src/test/releaseScriptsV1.test.ts`. Alternatively, after the push to `main`, read the "Extension unit tests (Windows)" job log in CI.
- **If it fails:** a named case fails, possibly with a PowerShell parse error, or the suites show as skipped.
- **Priority:** HIGH. A script mistake could otherwise appear only during a real release, and a publish can't be undone. Do this before the next release of any kind.

## Remaining Blockers

- The 12 script test items marked provisional above need a Windows run. This box can't provide one.

## Dispatch-time model chain

Captured: 2026-12-25T07:23:45.477Z
Invoked: Claude Code — claude-cli:claude-sonnet-5-6@high
Configured: `{"primary":"claude-cli:claude-sonnet-5-6@high","backup":"antigravity-cli:claude-sonnet-5-5-high","backups":["antigravity-cli:claude-sonnet-5-5-high"],"strategy":"switch-to-backup"}`
Effective primary: claude-cli:claude-sonnet-5-6@high
Effective enabled backups: antigravity-cli:claude-sonnet-5-5-high
Chain source: stage (impl)


## Round Outcome

Classification: `edits-produced`


## Retroactive plan ticks

Items ticked this round via a retroactive claim (verified complete from an earlier round, not built this round):

- In `src/utils/quota.ts`, add a helper that recognises Claude's limit sentence only when it is the whole failure text, allowing only Ensemble's own lead-in before it: the attempt phrase ('invoked, but ... - '), a `cliExit.N: ` code and 'Claude Code CLI failed: '. — `isClaudeUsageLimitFailureV1`; `claudeUsageLimitV1.test.ts`
- In that helper, accept straight and curly apostrophes, any window name ('5-hour', 'weekly') and an optional final full stop. After 'resets', accept only a time, an optional date before it and an optional zone in brackets, so free text after 'resets' does not match (line breaks are already flattened to spaces at this point). — `CLAUDE_USAGE_LIMIT_FAILURE_V1`; `claudeUsageLimitV1.test.ts`
- Use the helper in `isQuotaError`, so `classifyFailure` and `classifyFixChainBlockV1` both get it. Leave `QUOTA_MARKERS` unchanged. — `src/utils/quota.ts`, `isQuotaError`
- In `src/test/claudeUsageLimitV1.test.ts`, pass the runner's own `diagnosticText` to `classifyFailure`, with and without the `cliExit.1: ` and attempt-phrase lead-ins, and assert `quota`. — `claudeUsageLimitV1.test.ts`, "reads the runner's diagnostic text with and without Ensemble's lead-ins"
- In the same file, assert that a weekly limit without a reset time is `quota` and that `parseQuotaResetV1` returns `undefined` for it. — `claudeUsageLimitV1.test.ts`, "reads a weekly limit without a reset time"
- In the same file, assert that these are not usage limits: the sentence quoted after a file name, the sentence followed by another error on the same line, and another provider's error that quotes the full Claude line. — `claudeUsageLimitV1.test.ts`, "does not read words that are only quoted"
- In `src/utils/quota.ts`, add a small formatter that turns an ISO reset time into local text with `toLocaleString()`, as `buildQuotaRemedyTextV1` does, and returns the input unchanged if it can't be parsed. — `formatQuotaResetTimeV1`
- In `pauseTaskForExhaustedChainV1` (`src/commands/reviewActions.ts`), use the formatter for every reset time a person reads: the backup sentence, the paused reason, the 'Wait for reset' consequence, the recommendation and the gating detail. Keep ISO in `resetAtIso` and `quotaParkRecord`. — `providerChainExhaustion.test.ts`
- In `src/test/providerChainExhaustion.test.ts`, update the two assertions that expect an ISO time (`/resets 2099/` and `consequence.includes(backupReset)`) to the local text, and assert that no ISO timestamp appears in the card's text. — `providerChainExhaustion.test.ts`, `ISO_TIMESTAMP` assertions
- In `src/test/taskActionCoordinatorV1.test.ts`, run two failing transports with the exact texts from `.ensemble/2026-12-24_task_1/runs/020-review-v1-publish.md`, and assert `candidatesDeferred` and a reset time on both candidates. — `taskActionCoordinatorV1.test.ts`, "defers the recorded chain"
- In `src/test/providerChainExhaustion.test.ts`, pass the same chain to `pauseTaskForExhaustedChainV1` with the clock fixed at 2026-12-24T23:05:00Z. Assert that 'wait' is recommended and listed first, and that its `resetAtIso` is 2026-12-25T00:30:00.000Z (02:30 in Israel). — `providerChainExhaustion.test.ts`, "recommends waiting for Claude's 02:30 reset"
- Add the same card test with only Claude configured. — `providerChainExhaustion.test.ts`, "with only Claude configured"
- Add a card test with only Claude and a weekly limit without a reset time: a quota park with no reset, and no 'Wait for reset' option. — `providerChainExhaustion.test.ts`, "parks a weekly limit without a reset time"
- In `fastForwardReviewWithAI`, in the branch where the initial review left no usable content, call `settleOperationFailedForRoundOutcomeV1(op, ffInitialReviewProbe.coordinatorOutcome)` before either `return false`. A review refused before any model ran has no coordinator outcome, so it still reads as refused. — `src/commands/reviewActions.ts`, `!initialContent` branch
- In `src/test/fastForwardPublishRefusalV1.test.ts`, settle an operation with a `candidatesDeferred` outcome and assert that its Notifications text says 'failed' with the reason, not 'refused' or 'nothing was started'. — `fastForwardPublishRefusalV1.test.ts`
- In `src/test/fastForwardPublishInitialReviewRc9.test.ts`, extend the existing source-wiring checks so that they require the settle call before both returns. — `fastForwardPublishInitialReviewRc9.test.ts`
- Replace the 200 ms wait in `runFix` with a poll that ends when the three expected commands have been recorded and the dispatched `checkAndReviewPublishV1` call has settled (the review's stamp is read after its command is recorded). — `awaitNestedDispatch` in `runLintingFixesExecutionV1.test.ts`
- Give the poll a 15-second limit. On timeout, throw an error that lists the commands dispatched so far, or 'none'. — `runLintingFixesExecutionV1.test.ts`
- After the poll, keep a short quiet period (about 250 ms) and then check the exact command list, so a second dispatch is caught. — `runLintingFixesExecutionV1.test.ts`
- Also assert that exactly one chain was scheduled. — `runLintingFixesExecutionV1.test.ts`
- Leave the 50 ms check that nothing is dispatched while the parent is live as it is. — unchanged
- Add a test-only option to `realChain` that can delay, remove or duplicate the dispatch. — `realChain.dispatch` in `runLintingFixesExecutionV1.test.ts`
- Add a case with the dispatch delayed by one second that expects the helper to succeed. — `runLintingFixesExecutionV1.test.ts`, "outlasts a dispatch that starts a second late"
- Add a case with the dispatch removed, using a short limit, that expects the clear timeout error. — `runLintingFixesExecutionV1.test.ts`, "names what was dispatched when nothing arrives"
- Add a case with the dispatch duplicated that expects the second dispatch to be caught. — `runLintingFixesExecutionV1.test.ts`, "catches a second dispatch"
- Check whether the code shows any way for the dispatch to be lost after the parent ends, and record the answer in the implementation summary. If it does, treat it as a product bug: fix it in `src/utils/automationChain.ts` with its own test instead of hiding it behind the longer wait. — see "Lost-dispatch check" above
- Add an optional `-ResultPath` parameter to `scripts/release.ps1`. When given, write a small JSON file with one entry per release in the run: version, channel, state and the steps left as exact commands. — `Save-ReleaseResult`, `New-ReleaseEntry` (not executed)
- Use three states: `notStarted` once the version is known, `attempted` just before `vsce publish`, and `published` right after it succeeds. A failed `vsce publish` stays `attempted`, because the Marketplace may have accepted it. — `scripts/release.ps1` (not executed)
- Stop if the result file can't be written before publishing (nothing has been published at that point). — unguarded `Save-ReleaseResult` before publish (not executed)
- Record the steps left at every failure after publishing: version commit, tag creation, push of `main`, push of the tag. — `Set-PublishedProgress` (not executed)
- In `Invoke-PromotePreRelease`, before the worktree is created, run `git diff --quiet <tag> HEAD -- .github/workflows` (`HEAD` is the local `main` that this run pushes). Treat an exit code above 1 as 'could not check': say so and continue. — `scripts/release.ps1` (not executed)
- If the files differ and `GITHUB_ACTIONS` is `true`, say that GitHub will refuse the tag, that the release goes ahead, and which commands finish the job. Say where to run them: a clone on the laptop or dev box, signed in with a token that has the Workflows permission. — `scripts/release.ps1` (not executed)
- If the files differ on another machine, print one line saying the tag push needs that permission (the script can't tell which sign-in is in use). — `scripts/release.ps1` (not executed)
- If nothing differs, print nothing new. — no branch for exit 0 (not executed)
- When `main` was pushed but the tag wasn't, print 'Published <version>; one step left' with the commands, record the step and don't throw. — `$pushTag -ne 0` branch (not executed)
- On GitHub, print the full set of commands, because the tag exists only on the runner: `git fetch origin --tags`, then `git tag -a v<version> -m <message> <promoted tag>^{commit}` with the message and commit quoted, then `git push origin v<version>`. On other machines print the push alone. — `$finishTagSteps` (not executed)
- Keep the tag on the promoted pre-release's own commit. — `git tag` still targets `$FromTag^{commit}`
- When the push of `main` fails, still stop with an error and don't start the pre-release. — `throw "git push failed."` (not executed)
- With 'promote + pre-release', continue to the pre-release after a refused tag. — the refused-tag branch returns (not executed)
- Replace `git push --follow-tags` at the end of options 1-4 with a push of the branch and then a push of this release's own tag, both with `--no-follow-tags`, so no later push retries a refused stable tag. — end of `scripts/release.ps1` (not executed)
- Handle a refused tag in options 1-4 the same way as on a promote. — end of `scripts/release.ps1` (not executed)
- When the script finishes with steps left, exit with code 3. — `if (Write-StepsLeft) { exit 3 }` (not executed)
- Print the leftover commands again at the end so they aren't buried by the pre-release output. — `Write-StepsLeft` and the script `trap` (not executed)
- In `scripts/ship.ps1`, pass a temporary `-ResultPath` to `release.ps1`, read it afterwards and delete it. Take the version from it, not from `package.json`. — `scripts/ship.ps1`, section 1 (not executed)
- If a release was published, wait with `Wait-Live` for the newest published one, roll it out as today and then list what is left. This includes a published stable whose pre-release half failed. — `scripts/ship.ps1` (not executed)
- If nothing got past `notStarted`, or there is no result file, say it was not published and stop without waiting. — `$published.Count -eq 0` branch (not executed)
- If the newest release is only `attempted`, ask the Marketplace once. If it is listed, treat it as published. If not, say '<version> isn't listed yet; it may still be processing', tell the owner to check before releasing again, and give the `ship -Version` command for when it is live. — `attempted` branch (not executed)
- Make the listing check return three answers: listed, not listed and could not ask. If it could not ask, say so, and never say the version wasn't published. — `Get-ListingState` (not executed)
- End with exit code 1 when any step is left or failed, with last lines that say '<version> is published; still to do: ...' for a published version. — summary section and `Stop-Ship` (not executed)
- On GitHub, also append that text to `GITHUB_STEP_SUMMARY`. — `Stop-Ship` (not executed)
- Add a `-MarketplaceUrl` parameter that defaults to the real address, so tests can use a local server. — `scripts/ship.ps1` parameters (not executed)
- Update the header comments of `release.ps1` and `ship.ps1` for the new parameters and exit code. — both headers
- Add `src/test/releaseScriptsV1.test.ts`, skipped unless `process.platform` is `win32` (the scripts need Windows PowerShell and `curl.exe`), with a two-minute limit for its tests. — `releaseScriptsV1.test.ts` compiles and both suites skip here
- For the recorded chain, the code path leads to a card that recommends 'Wait for reset' with Claude's 02:30 reset, not the backup's 30 December one. — `providerChainExhaustion.test.ts`, "recommends waiting for Claude's 02:30 reset"
- Every reset time in the review card's text goes through the local-time formatter. — `providerChainExhaustion.test.ts`, no-ISO assertions
- A sentence that only quotes Claude's limit message doesn't match the new helper. — `claudeUsageLimitV1.test.ts`
- A Fast Forward whose initial review ran and failed settles as 'failed' with the reason. One refused before any model ran still settles as 'refused'. — `fastForwardPublishRefusalV1.test.ts`
- The nested-fix test has no fixed wait that a slow dispatch can outlast, and its timeout message names the commands dispatched. — `runLintingFixesExecutionV1.test.ts`
- In `release.ps1`, no push after a refused stable tag tries to push that tag again. — read from the diff: every later push uses `--no-follow-tags` and names only its own ref
- In `ship.ps1`, 'was not published' can be reached only when the result shows publishing never started. — read from the code: only a `notStarted` entry produces it
- Nothing under `.github/workflows/` has changed. — `git status` lists nothing there


## Claims and verification

61 claimed; 0 verified: review named none yet (a model claim is verified only when a review names it under Verified Complete); 2 test reports parsed; the provider refused the round's test commands, so no report could exist.


## Tests could not run (testsRefused)

The round reports it couldn't run the tests. This is recorded separately from tests that ran and failed. Publish Checks run the tests.

Commands it reports as refused:

- `curl -sSfL ... https://github.com/PowerShell/PowerShell/releases/download/v7.4.6/powershell-7.4.6-linux-arm64.tar.gz`


## Checklist merge diagnostics

Merge kind: `merged`. Latch (`checklistProgressUnreliable`) after this round: not set.
