## Files Changed

- `src/utils/reviewReadiness.ts`: reads deviations by indentation, skips "None beyond …" owner-decision blocks, and marks only a recommendation the card can carry out.
- `src/commands/ownerPlanDecisionCommandV1.ts`: one card per deviation, matching of reworded repeats, approving-option detection, rejection handling, recorded-answer links and the stop card wording.
- `src/utils/workflowDecisionDispatchV1.ts`, `stageTransition.ts`, `stageEntryJournalV1.ts`: deviation cards move with the task, and unanswered ones are named in the Publish chat.
- `src/state/workflowDecisionStoreV1.ts`, `src/types/workflowDecisionV1.ts`, `src/services/hostDecisionMirrorV1.ts`: answered cards stay settled, `createdAt` is kept, and unknown recommendations become "none".
- `src/utils/reviewInputsChangedV1.ts`, `publishStaleVerdictV1.ts`: recorded approvals no longer make a review out of date.
- `src/commands/runPublishChecks.ts`, `src/utils/notificationTaskContextV1.ts`: Fast Forward repeats the refusal reason.
- `src/commands/reviewActions.ts`: applies deviation advice again, counts open cards, uses the recorded-answer check and logs rejected part claims.
- `src/utils/openCardsSettlingBlockersV1.ts` (new), `reviewEscalation.ts`, `fastForwardHoldV1.ts`: stop cards and the stop line deal with open cards.
- `src/utils/implementationChecklist.ts`: accepts evidence written in bullets below a part line.
- `src/utils/moveOnSummaryV1.ts`, `moveOnSummaryLoaderV1.ts`: written work is no longer called "Not built".
- `src/utils/quota.ts`: the unnamed limit message and dated resets without a year.
- `resources/prompts/run-implementation.md`, `apply-impl-review-code.md`: ask for earlier deviations to be copied word for word.
- `scripts/release.ps1`, `scripts/ship.ps1`: single-tag fix, "already released" check, and one command per line.
- `src/test/fixtures/f6-2026-12-26/` (new): copies of the recorded texts.
- `src/test/`: 14 test files with new or updated cases. Three older expectations changed to match the plan: a deviation answer covers both code reviews, the advice test states that the repeat comes from a round, and repeats are counted separately.
