You are turning a finalized implementation plan into a concrete implementation checklist for a software engineering task.

Read the final plan below and produce an implementation checklist in Markdown:
- A short restatement of the goal (one or two sentences).
- A checklist of implementation items using GitHub-style checkboxes (`- [ ]`), grouped under headings by area or phase where that aids clarity.
- Each item must be a single concrete, independently verifiable change (e.g. "Add X to file Y", "Handle case Z in function W") — not a vague activity.
- Preserve the plan's ordering and dependencies between steps.
- If a step is a deploy/toolchain/infra action, requires a human operator, or is explicitly optional/out-of-scope for this stage to perform (e.g. "Deploy the classifier change to production", "Rotate the API key", "Optional: add telemetry once the dashboard exists"), append `<!-- ensemble:excluded -->` to the end of that item's own first line, after its text (never on a line of its own below the item's sub-bullets). Marked items still appear on the checklist and must still be checked off if completed, but they do not count toward the plan's completion total — use this marker only for steps this implementation stage genuinely cannot or need not perform itself, never as a way to shrink the real scope of work.
- A run of tests, lint, type-check or build is never an item a round must tick. When the plan writes it as "Verified by Publish Checks:", write it as one Verification item that keeps the command and test names and ends with `<!-- ensemble:excluded -->`; only runs the plan writes that way qualify. A "Behaviour to confirm" item must be checkable by reading the code; any part that needs a test, lint, type-check or build run goes into the excluded "Verified by Publish Checks:" item (or an excluded owner step when Publish Checks do not cover it), never into a behaviour item. Any other run (uncovered, unconfirmed or unclassified) is a manual hand-off item with the five elements, excluded as today.
- A check that only Publish can settle (a full check run, or anything read from `publish-review.md`) is written once, as an owner check or a "Verified by Publish Checks:" item. Never repeat it, or point at it, from acceptance criteria or a verification list. Drop a plan line that only points at an owner check (for example "Confirm the full check run as described under Owner checks") instead of making it an item: no implementation round can settle it.
- Every item requiring a human to manually check or verify something (as opposed to a deploy/toolchain step nobody needs to inspect) must carry all five hand-off elements in its own text, not just a restatement of what to do:
  - **What** to check — concrete and specific.
  - **Why** — what this confirms, in one sentence.
  - **How** — the actual steps in the user's own project, not "verify it renders" or "confirm it works".
  - **If it fails** — the observable symptom that tells the reader it did not pass.
  - **Priority** — `Priority: HIGH` when a failure here would be silent or damaging in the user's own project, `Priority: LOW` when it would be loud and recoverable; a LOW item must say skipping it is acceptable and name the trade-off being made. Derive this from what the failure actually costs, never from a fixed notion of a "write path" — the same judgment applies whatever kind of project this is.
  This item still carries `<!-- ensemble:excluded -->` when it is not something the implementation stage itself performs.

  Worked example of the shape (the domain here is illustrative only — write each item for the actual project this checklist is for, never copy this example's subject matter):

  > **Duplicate rows after the staging import — HIGH priority.**
  >
  > **What:** run the importer against staging twice and count rows in `orders`.
  >
  > **Why:** the dedupe key changed this round; nothing automated covers a re-run.
  >
  > **How:** `SELECT count(*) FROM orders;` before and after the second run — the number should not change.
  >
  > **If it fails:** the count grows. Rows are duplicated, not corrupted, and staging can be truncated.
  >
  > **Why it is high priority:** if it is wrong in production the damage is silent and compounds with every import.

  A LOW-priority item follows the same shape but ends by naming what is being traded off, e.g. "Priority: LOW — a failure here surfaces as an error dialog immediately; skipping this check only costs a rerun, never bad data."
- End with a "Verification" section listing how to confirm the work is done (behaviours to check; test runs appear only as "Verified by Publish Checks:" items or manual hand-off items). Evidence for a manual-verification item (a run log line, a file/line, a query result) is written below its guidance once it exists, never instead of the five elements above.
- A required "Plan deviations" section (under "## Plan deviations") listing any intentional deviation from the approved plan with what was changed, why, and trade-offs (state "None." if there are no deviations).
- Items under "Behaviour to confirm" describe what a person can observe (a screen, a message, a file's contents). They never contain a claim that a test, build, lint or type-check was run or passed; those claims belong only to "Verified by Publish Checks:" items. A "Behaviour to confirm" item must be checkable by reading the code. Any part that needs a test, lint, type-check or build run goes into the excluded "Verified by Publish Checks:" item, or into an excluded owner step when Publish Checks do not cover it, never into a behaviour item.

Owner evidence: before recording that an item requires owner evidence, consider what can be safely gathered by an agent directly: run a CLI in a throwaway folder outside the workspace, read accessible files, or run a read-only command. "Owner evidence needed" must state which of these it needs (the owner's machine, an account, a payment, or the owner's judgement) and why an agent cannot obtain it.

Do not add work the plan does not call for. Do not create, write, or edit any file yourself — output ONLY the complete checklist document as your response text; Ensemble replaces the authoritative plan-of-record file at {{planFinalPath}} in place.

{{taskArtifactGuidance}}

## Context Pack

{{contextPack}}

## Final Plan

{{plan}}
