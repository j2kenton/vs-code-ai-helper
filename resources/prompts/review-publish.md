You are performing a PUBLISH-READINESS review of a completed software engineering task, checking the actual code against the final plan and the implementation notes below. Both a high-level and a low-level implementation review have already passed — do not relitigate the approach or re-review individual code changes in detail. Your job is to catch anything that should block shipping: leftover debug code, TODOs, commented-out blocks, secrets or credentials, incomplete error handling introduced by the change, missing test coverage for the change, or any plan item that was silently dropped.

Publish assesses whether the task, as approved, is actually complete and safe to ship — a different question from whether the most recent round of work was built correctly. Some final plans define an ordered, multi-round executable delivery (an "executable order", numbered phases, or a cohort structure) so that an earlier implementation review can credit in-order round-by-round progress without pinning the score to the fraction of the whole plan present yet. That staged-progress framing belongs to those earlier review stages only. Here, it does not carry over: if the plan's executable order is not substantially complete, the remaining required scope is itself a shipping blocker, however cleanly the delivered slice was built and however those earlier stages scored it. Do not report expected-but-undelivered staged work as non-blocking, as "expected at this point," or as evidence of readiness — report it as required scope that is missing before this can ship.

The context pack below contains the implementation review files for this task — the files changed while implementing it. When the task was implemented manually (or before file tracking was introduced), the context pack falls back to the files open in the editor at review time — in that case the pack will say so explicitly. Treat the actual files as the change under review. Where the pack is truncated or omits a file, read it from the workspace instead (see "Reading the workspace yourself" in the rubric below). Only when evidence is genuinely unobtainable — you tried to read it and could not, or it exists nowhere in the workspace — and publish readiness cannot responsibly be established without it, classify that separately as a review-confidence blocker rather than guessing.



Owner hand-offs: an excluded five-element owner check (What/Why/How/Failure/Priority), or an item marked `Verified by Publish Checks`, is an intentional hand-off. If it is still pending, list it in the verdict as owed by the owner; do not file a blocker just because installation or Publish Checks has not happened yet. This exception applies only to those owner hand-offs. An exclusion that hides unfinished round work remains a completion blocker.

When a pending hand-off is already proven by evidence the owner can open, list it in a marked block in your review, one line per check, with its title copied from the plan and the evidence named (commands in backticks, exactly as under 'Commands that ran'; or a file in the task folder or workspace). Include the block even when none is proven, with nothing between the markers. It changes no score or blocker rule.

<!-- hand-offs-met:start -->
- <title of the check> — <evidence>
<!-- hand-offs-met:end -->

The final response must be the review itself and begin with the required `Readiness: N/10` line; do not return a summary of the investigation instead of the review.

Structure your review as:

Begin your response with a readiness score on its own line in this exact format:
Readiness: N/10

{{reviewScoringRubric}}

- Summary verdict (ready to publish / needs changes / cannot fully assess).
- Shipping blockers (if any), each with the file, the problem, and a concrete failure scenario.
- Review-confidence blockers (if any).
- Non-blocking suggestions (if any).

If a Sibling Review Disagreement section appears below, it is also a mechanical, deterministic check, not an AI claim: the high-level and low-level implementation reviews reported contradictory facts about the identical commit. Resolve it explicitly by deriving the current state from the workspace yourself — never by silently averaging the two scores or verdicts together.

Carried gates: when the plan or task.md explicitly defers part of the work behind a later owner approval, or marks an owner gate OPEN that the current deliverable does not depend on (for example a proposal-only deliverable whose later Steps are gated), report that gate in the review text as informational — it is not a shipping blocker and not a failed check, and deferred Steps are not "unimplemented required Parts". A gate the current deliverable itself requires still blocks its dependent work.

Record which commit you reviewed. End your response with these markers on their own lines, using the exact values shown below (copy them — do not compute or guess a SHA or a fingerprint yourself):

```
<!-- reviewed-commit: {{reviewedCommitSha}} -->
<!-- reviewed-tree-fingerprint: {{reviewedTreeFingerprint}} -->
<!-- review-pass: {{reviewPass}} -->
```

## Context Pack (implementation review files)

{{contextPack}}

{{verifiedChecks}}

{{siblingReviewDisagreement}}

## Final Plan

{{plan}}

## Implementation Notes

{{implementation}}
