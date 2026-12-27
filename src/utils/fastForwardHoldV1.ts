/**
 * bugs4 item 25 (Step 23): the pure decisions behind "Fast Forward obeys its own
 * cards". The loop in `reviewScoreLoop.ts` calls these through hooks that
 * `fastForwardReviewWithAI` supplies; keeping them here lets the rules be tested
 * without a VS Code host.
 */
import type { RoundLedgerEntryV1 } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { stripMoveOnSummaryV1 } from "./moveOnSummaryV1";
import type { FastForwardHoldV1 } from "./reviewScoreLoop";

/**
 * A card raised since this Fast Forward run started that waits on the owner. The
 * run stops dispatching until it is answered, dismissed or Fast Forward is stopped.
 * Cards from before the run are not this run's to wait on, and an optional card
 * (a notice with a button) never holds the run.
 *
 * @param isBlocking `isBlockingDecisionV1` (injected so this stays host-free).
 */
export function findBlockingDecisionSinceRunStartV1(
  pending: readonly WorkflowDecisionV1[],
  runStartedAtMs: number,
  isBlocking: (decision: WorkflowDecisionV1) => boolean
): string | undefined {
  for (const decision of pending) {
    if (decision.state !== "pending") {
      continue;
    }
    const createdMs = Date.parse(decision.createdAt);
    if (Number.isNaN(createdMs) || createdMs < runStartedAtMs) {
      continue;
    }
    if (!isBlocking(decision)) {
      continue;
    }
    const headline = stripMoveOnSummaryV1(decision.whatHappened.trim()).split(/\r?\n/)[0] ?? "";
    return headline.length > 0 ? headline : decision.decisionKey;
  }
  return undefined;
}

/**
 * Whether the most recent Apply Review started since the run began ended terminal
 * with a known, empty change list. An unknown list (no `filesChanged`) is not
 * "changed nothing": that stays conservative and does not stop the run.
 */
export function latestApplyReviewChangedNothingV1(
  ledger: readonly RoundLedgerEntryV1[] | undefined,
  runStartedAtMs: number
): boolean {
  const rows = (ledger ?? []).filter((row) => {
    const startedMs = Date.parse(row.startedAt);
    return row.mode === "apply-review" && !Number.isNaN(startedMs) && startedMs >= runStartedAtMs;
  });
  const latest = rows.at(-1);
  if (!latest || latest.state === "scheduled" || latest.state === "open") {
    return false;
  }
  const files = latest.outcome?.filesChanged;
  return Array.isArray(files) && files.length === 0;
}

/**
 * Whether a plan item's test requirement can only be met by a run the owner does by hand: a Docker
 * drill, or a command that needs a live Postgres. Editing rounds are refused `docker` and have no
 * database, so no round can produce that report. Deliberately narrow; an unclear item is not owner-only.
 */
export function isOwnerOnlyTestRunItemV1(itemText: string): boolean {
  return /\bdocker\b|--require-postgres\b|\bowner[- ]run\b|\bruns? (?:it )?by hand\b/i.test(itemText);
}

/** No plan item is unticked, some ticked item is unverified, and every unverified one needs a test report. */
export function isOnlyTestEvidenceOpenV1(
  uncheckedCount: number,
  provisional: readonly { readonly testDependent: boolean }[]
): boolean {
  return uncheckedCount === 0 && provisional.length > 0 && provisional.every((item) => item.testDependent);
}

/** The unverified items of that state: without a counted test run, or counted but not yet confirmed by a review. */
export interface TestEvidenceOnlyStateV1 {
  readonly noCountedRun: readonly string[];
  readonly notConfirmed: readonly string[];
}

export function splitTestEvidenceOnlyStateV1(input: {
  readonly uncheckedCount: number;
  readonly provisional: readonly { readonly testDependent: boolean; readonly text: string }[];
  readonly hasCountedRun: (itemText: string) => boolean;
}): TestEvidenceOnlyStateV1 | undefined {
  if (!isOnlyTestEvidenceOpenV1(input.uncheckedCount, input.provisional)) {
    return undefined;
  }
  const texts = input.provisional.map((item) => item.text);
  return {
    noCountedRun: texts.filter((text) => !input.hasCountedRun(text)),
    notConfirmed: texts.filter((text) => input.hasCountedRun(text)),
  };
}

export function describeTestEvidenceOnlyStateV1(state: TestEvidenceOnlyStateV1): string {
  const need = (count: number): string => (count === 1 ? "1 item still needs" : `${count} items still need`);
  const run = state.noCountedRun.length;
  const confirm = state.notConfirmed.length;
  if (run === 0) {
    return `Everything is built and tested; ${need(confirm)} a review to confirm ${confirm === 1 ? "it" : "them"}.`;
  }
  if (confirm === 0) {
    return `Everything is built; ${need(run)} a counted test run.`;
  }
  return `Everything is built; ${need(run)} a counted test run, and ${confirm} more ${confirm === 1 ? "needs" : "need"} a review to confirm ${confirm === 1 ? "it" : "them"}.`;
}

/** The warning for a Fast Forward that stopped without progress. */
export function describeFastForwardStalledStopV1(input: {
  readonly attempts: number;
  readonly stalledDetail: string;
  /** Set only when nothing failed and only test evidence is missing. */
  readonly evidenceOnly?: TestEvidenceOnlyStateV1;
  readonly publishSuffix: string;
}): string {
  if (input.evidenceOnly) {
    return (
      `Fast Forward Review stopped after ${input.attempts} attempt(s). ${describeTestEvidenceOnlyStateV1(input.evidenceOnly)} ` +
      "The ways on are on the card in this task's chat." +
      input.publishSuffix
    );
  }
  return (
    `Fast Forward Review stopped after ${input.attempts} attempt(s): ${input.stalledDetail}. ` +
    "Running Fast Forward again continues from here — if the review is clean and plan steps remain, run Implementation to build them; otherwise check the run log for a failed or blocked round." +
    input.publishSuffix
  );
}

/**
 * Every open item has a counted run that the last accepted review already saw, so another editing
 * round would add nothing. A run newer than that review gets the review first instead.
 */
export function unconfirmedTestEvidenceHoldV1(input: {
  readonly state: TestEvidenceOnlyStateV1 | undefined;
  readonly reviewStartedAtMs: number | undefined;
  readonly newestCountedAtMs: number | undefined;
}): string | undefined {
  const { state, reviewStartedAtMs, newestCountedAtMs } = input;
  if (!state || state.noCountedRun.length > 0 || state.notConfirmed.length === 0) {
    return undefined;
  }
  if (reviewStartedAtMs === undefined || (newestCountedAtMs !== undefined && newestCountedAtMs >= reviewStartedAtMs)) {
    return undefined;
  }
  return describeTestEvidenceOnlyStateV1(state).replace(/\.$/, "");
}

/**
 * bugs4 item 11 (Step 23): whether the only thing holding a plan open is test evidence that an
 * editing round cannot produce. Then dispatching one more Apply Review is wasted provider time:
 * the last editing round's test commands were refused with nothing changed since, or the project
 * offers no targeted test command a round can run. Returns the reason, or undefined when a round
 * could still make progress (unticked items remain, or some provisional item needs no test run).
 *
 * Conservative on purpose: any unticked item, or any provisional item that is not test-dependent,
 * keeps the normal path. The test-evidence rule itself is untouched.
 */
export function unproducibleTestEvidenceHoldV1(input: {
  readonly uncheckedCount: number;
  readonly provisional: readonly { readonly testDependent: boolean; readonly text?: string }[];
  readonly lastRoundTestsRefused: boolean;
  /** True when the project exposes a targeted test command a round could run. */
  readonly hasAllowedTestCommand: boolean;
  /** True when files changed since the round that reported the refusal. */
  readonly changedSinceRefusal?: boolean;
}): string | undefined {
  if (!isOnlyTestEvidenceOpenV1(input.uncheckedCount, input.provisional)) {
    return undefined;
  }
  const count = input.provisional.length;
  const items = `${count} built ${count === 1 ? "item is" : "items are"} waiting only for a passing test report`;
  if (input.provisional.every((item) => item.text !== undefined && isOwnerOnlyTestRunItemV1(item.text))) {
    return (
      `${items}, and every one needs a test run only you can do (a Docker or live-database run that an ` +
      "editing round is refused). Run it yourself and record the run, or settle the items by decision"
    );
  }
  if (input.lastRoundTestsRefused && input.changedSinceRefusal !== true) {
    return (
      `${items}, and the last editing round's test commands were refused, so another round cannot produce ` +
      "that evidence. Allow the test command, run it yourself and record the run, or settle the items by decision"
    );
  }
  if (!input.hasAllowedTestCommand) {
    return (
      `${items}, and this project offers no targeted test command a round can run. ` +
      "Run the tests yourself and record the run, or settle the items by decision"
    );
  }
  return undefined;
}

/**
 * The open cards that wait on the owner: every one that is blocking, plus every owner plan decision.
 *
 * @param isBlocking `isBlockingDecisionV1` (injected so this stays host-free).
 */
export function countCardsWaitingOnOwnerV1(
  pending: readonly WorkflowDecisionV1[],
  isBlocking: (decision: WorkflowDecisionV1) => boolean
): number {
  return pending.filter(
    (decision) =>
      decision.state === "pending" &&
      (decision.decisionKey.startsWith("ownerPlanDecision:") || isBlocking(decision))
  ).length;
}

/** The chat line for a Fast Forward that stopped on purpose, with the reason and the way on. */
export function describeFastForwardHoldV1(
  hold: FastForwardHoldV1,
  stageName: string,
  attempts: number,
  openCardCount = 1
): string {
  const rounds = `${attempts} round${attempts === 1 ? "" : "s"} dispatched`;
  const headline = hold.detail.length > 160 ? `${hold.detail.slice(0, 159).trimEnd()}…` : hold.detail;
  const nextStep =
    (openCardCount > 1
      ? `${openCardCount} cards are open. Answer or dismiss those cards`
      : "Answer or dismiss that card") + ", then click Fast Forward to continue if nothing starts by itself.";
  switch (hold.kind) {
    case "pending-decision":
      return (
        `Fast Forward (${stageName}) stopped and is waiting for your answer: "${headline}". ` +
        `Nothing more is dispatched (${rounds}). ${nextStep}`
      );
    case "no-change-decision":
      return (
        `Fast Forward (${stageName}) stopped: the last Apply Review changed no files and raised a decision ` +
        `("${headline}"). Re-reviewing the same tree would only repeat it (${rounds}). ${nextStep}`
      );
    case "test-evidence-unproducible":
      return (
        `Fast Forward (${stageName}) stopped: ${hold.detail}. ` +
        `Another Apply Review would change nothing, so none was dispatched (${rounds}). ` +
        "The open items and the ways on are in the decision card that follows."
      );
    case "test-evidence-unconfirmed":
      return (
        `Fast Forward (${stageName}) stopped: ${hold.detail}. ` +
        `The last review already saw those test runs, so no Apply Review was dispatched (${rounds}). ` +
        "The ways on are on the card in this chat."
      );
    case "clean-review":
      return (
        `Fast Forward (${stageName}) stopped: ${hold.detail}. ` +
        `It follows the clean-review path instead of dispatching another round (${rounds}).`
      );
  }
}
