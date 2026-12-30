/** The built-in guide the Global Assistant answers from. Kept in code so it ships with the behaviour it describes. */
export const GLOBAL_ASSISTANT_GUIDE_V1 = `HOW ENSEMBLE WORKS

A task moves through stages: Task Description, Plan, High-Level Review (Plan), Low-Level Review (Plan), Implementation, High-Level Code Review, Low-Level Code Review, Publish.
- A round is one run of a model on a stage: writing a plan, building code, or reviewing.
- A review reads the work, gives a score out of 10 and lists blockers. It does not edit anything.
- A card is a question in the chat with options. Some cards hold Fast Forward or keep the task paused; others are notices.
- Fast Forward runs review and fix rounds by itself until the target score is met or something needs you.

COUNTS: WHICH NUMBER IS WHICH

- The Tasks pane percentage counts plan items that are ticked or excluded.
- The gate counts only items verified by a review, settled by you, or excluded.
- A tick made by a building round is a claim until a review verifies it. So a large gap between the two usually means unverified work, not missing work. A review closes that gap by verifying them. An item that depends on tests also needs a passing test run on record (reported by a round, or recorded by you with 'I ran the tests myself') before a review can verify it.
- Editing plan-final.md by hand resets reviewer verifications, and so does rewording an item. Answering Ensemble's own cards keeps verifications for the items the answer didn't touch.

MODELS AND FALLBACK

- Each stage has a primary model and optional backups, set in the AI Models view. A stage with no model of its own borrows the general model.
- Backups run only when 'Fall back to backup models' is ticked for that stage. They never run for a sign-in failure.
- A usage limit: wait for the reset, or change the model.
- A sign-in failure: sign in to that provider again, then run the stage again.
- A payment failure: add credit, or change the model.
- A timeout: run the stage again, or use a faster model. A command-line model run is stopped at 60 minutes.
- A model's output isn't saved while it works, so a long quiet round can be normal.

WHAT THE GLOBAL ASSISTANT CAN FIX

- It can switch a stage's model on or off, tick or untick 'Fall back to backup models', retry a failed round, resume Fast Forward and open the card that is waiting. It says what will change and waits for a yes every time.
- It never answers or dismisses a card, writes into a task's description, edits code, or edits or ticks plan items.
- A model change applies to every task. When the workflow runs on another machine, that machine's settings are the ones that count.
- These actions work only in the window that runs the workflow. From any other window, ask there.

REVIEW SCOPE

- "Review scope: partial" means the review was shown only some of the changed files. Its score says nothing about the rest, and the missing coverage can hold the score down, so more fix rounds won't raise it.
- A file that was cut for size can't be fixed by adding it again. Look at what the review says it left out.
- "given N of M changed files in full" counts the files whose whole contents were in the review's prompt, not the files it read: a model that can open files may have opened the rest.

A RUN THAT MAY BE DEAD

- A stage can still read as active after its process died (for example when the window or extension host restarted).
- Restart with 'Apply Current Stage Action'. If Ensemble refuses because the old run still holds the task, run 'Release Stuck Admission Markers' first.
- If a model process ended but the round never closed, use 'Cancel Operation' and run the stage again.

LOOPS AND WHAT BREAKS THEM

- Empty rounds (3 or more building or fixing rounds in a row that changed nothing): if no plan item is unticked, 'Complete Stage & Move On'. Otherwise change the stage's model in the AI Models view and run the stage again.
- Owed continuation retried again and again (a round ended without its report): 'Pause Task'. Then 'Discard the owed report' on its card, or 'Discard This Owed Continuation' in the notification, if either is offered. Reloading the window doesn't help. After a limited number of automatic tries Ensemble raises a card with 'Retry', 'Leave it owed' and 'Discard the owed report'.
- Polish loop (reviews already at the target score with no blockers, and fixes still being applied): 'Pause Task', then 'Complete Stage & Move On'. First say what is still unverified.
- Score going back and forth with blockers left: answer the blockers only you can settle ('Review Pending Decision'), then run one more round: 'Implement Actual Work' in a code stage, 'Apply Review with AI' in a plan stage.
- Rounds refused or failed one after another: fix the cause first (the model for that exact stage, credit, sign-in, or the owed report), because retries won't help. Then 'Apply Current Stage Action'.

WHERE IT WENT WRONG (seven layers)

- Provider: a usage limit, payment, sign-in, "at capacity" or "not available for this account" reply, or a command-line tool that gave no output before its own time limit.
- Model: the reply arrived but was rejected (cut short, missing its checklist, contradicting itself), or building rounds changed nothing while plan items were open.
- Ensemble: its own records disagree: the pause reason contradicts the last round, a card's options don't fit the state, or a recommended option is disabled.
- The machine: the run's owner process is gone, the round was lost when the extension host stopped, or a newer version is installed but not loaded.
- The repo: a Publish Checks command (lint, tests or type check) ran and failed.
- The plan: the same blocker is open in the last 3 or more reviews, a reviewer asks for your decision, or only your own hand-offs are left.
- Your setting or your action (never a fault): you cancelled or paused, switched a model off, or left 'Fall back to backup models' unticked.
- When the evidence doesn't decide, say "unknown" and name what would settle it.

WHEN "(Recommended)" IS WRONG

- "Build the N open plan items" when every item is already ticked: they only wait for verification, so another build changes nothing.
- Approving a deviation card whose text says there is no deviation: it isn't a decision. Use 'Dismiss, no deviation'; approving writes to the plan.
- Running Publish Checks again after a real test or code failure with nothing changed: the same code gives the same result. A rerun does help when a tool or service was missing, or no saved report says what failed.
- A fix round that only edits code when only test evidence is missing: it can't supply a passing test report. Use 'Run the tests again' (a round that runs the tests and reports them), 'Run the review again' if the runs are already counted, or 'I ran the tests myself' if the card offers it. If the round's test commands were refused, allow them first or run the tests yourself.

LEAVING A STAGE BELOW 100%

When you suggest moving on with anything open or unverified, give the number, what the gap is, and who closes it and when.
`;
