/** Pure conclusions about counts, review coverage and cards. A cause is stated only when a record ties it to the event. */
import { STAGE_ARTIFACT_FILENAMES, type PlanItemEvidenceV1, type ReviewScoreHistoryEntry, type TaskStage } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import {
  countChecklistEvidenceProgressV1,
  countChecklistProgressV1,
  describeChecklistGateGapV1,
  getPlanRevisionV1,
  listOpenOwnerHandOffTextsV1,
  listOpenPlanItemRecordsV1,
  listProvisionalTickedItemsV1,
  normalizeChecklistItemTextV1,
  type OwnerDecisionRowV1,
} from "./implementationChecklist";
import { isNoDeviationStatementV1, parseOwnerDecisionsNeededV1, type ReviewBlocker } from "./reviewReadiness";
import { parseReviewCoverageLineV1 } from "./reviewScopeGapV1";

const LIST_CAP_V1 = 8;

export function capListV1(items: readonly string[], cap = LIST_CAP_V1): readonly string[] {
  return items.length <= cap ? items : [...items.slice(0, cap), `and ${items.length - cap} more`];
}

const listUntickedItemTextsV1 = (planText: string): string[] =>
  listOpenPlanItemRecordsV1(planText).flatMap((record) => (record.settled ? [] : [record.itemText]));

export function countUntickedPlanItemsV1(planText: string): number {
  return listUntickedItemTextsV1(planText).length;
}

/** Ticked top-level items that an unticked sub-item still holds open. */
export function countParentsHeldOpenV1(planText: string): number {
  return Math.max(0, (countChecklistProgressV1(planText)?.remaining ?? 0) - countUntickedPlanItemsV1(planText));
}

/** A review asks in its `## Owner decisions needed` section, or through a blocker only the owner can clear. */
export function reviewAsksOwnerV1(
  reviewText: string,
  blockers: readonly ReviewBlocker[],
  isOwnerBlocker: (blocker: ReviewBlocker) => boolean
): boolean {
  return parseOwnerDecisionsNeededV1(reviewText).length > 0 || blockers.some((blocker) => isOwnerBlocker(blocker));
}

export interface PlanNumbersV1 {
  /** The gate's total. */
  readonly total: number;
  /** Behind the Tasks pane percentage: ticked or excluded. */
  readonly ticked: number;
  /** The percentage's total: like `ticked`, without items closed before Implementation started. */
  readonly paneTotal: number;
  /** What the gate uses: verified by a review, settled by you, or excluded. */
  readonly settled: number;
  readonly unticked: number;
  readonly explanation: string;
  readonly provisionalItems: readonly string[];
  readonly openItems: readonly string[];
  readonly handOffs: readonly string[];
}

export function describePlanNumbersV1(
  planText: string,
  evidence: readonly PlanItemEvidenceV1[],
  ownerDecisions: readonly OwnerDecisionRowV1[]
): PlanNumbersV1 | undefined {
  const progress = countChecklistEvidenceProgressV1(planText, evidence, ownerDecisions);
  const shown = countChecklistProgressV1(planText);
  if (!progress || !shown) return undefined;
  const open = listUntickedItemTextsV1(planText);
  const handOffs = listOpenOwnerHandOffTextsV1(planText).map((item) =>
    item.replace(/\s*<!-- ensemble:closed-before-implementation -->/g, "").replace(/\*\*/g, "")
  );
  return {
    total: shown.total,
    ticked: shown.settled - (shown.closedBeforeImplementation ?? 0),
    paneTotal: shown.total - (shown.closedBeforeImplementation ?? 0),
    settled: progress.gate.settled,
    unticked: open.length,
    explanation: `${describeChecklistGateGapV1(progress)}. The Tasks pane percentage counts ticked or excluded items; the gate counts only items verified by a review, settled by you, or excluded`,
    provisionalItems: capListV1(listProvisionalTickedItemsV1(planText, evidence, ownerDecisions).map((item) => item.text)),
    openItems: capListV1(open),
    handOffs: capListV1(handOffs),
  };
}

/** One `review-inputs-v1.json` entry, with the plan digests already pulled out. */
export interface ReviewInputsDigestV1 {
  readonly reviewFile: string;
  readonly recordedAtMs: number;
  readonly planDigest?: string;
  readonly answers: readonly { readonly cardId: string; readonly planDigest: string }[];
}

export interface CountChangeV1 {
  readonly before: number;
  readonly beforeAt: string;
  readonly after: number;
  readonly afterAt: string;
  readonly cause: "plan write" | "card answers" | "evidence withdrawn" | "not recorded";
  readonly statement: string;
}

const rowDatesV1 = (row: PlanItemEvidenceV1): number[] =>
  [...(row.claims ?? []), ...(row.verifications ?? [])].map((entry) => Date.parse(entry.at));

/** Proof that the plan changed between two reviews: an evidence row of a new revision dated inside the interval. */
function revisionStartedInsideV1(evidence: readonly PlanItemEvidenceV1[], from: number, to: number): boolean {
  const revisions = new Set(evidence.map((row) => row.planRevision));
  return [...revisions].some((revision) => {
    const rows = evidence.filter((row) => row.planRevision === revision);
    const dated = rows.map(rowDatesV1);
    if (dated.some((dates) => dates.length === 0 || dates.some((at) => !Number.isFinite(at)))) return false;
    const all = dated.flat();
    if (!all.some((at) => at > from && at <= to) || !all.every((at) => at > from)) return false;
    return evidence.some((row) => {
      const dates = rowDatesV1(row);
      return row.planRevision !== revision && dates.length > 0 && dates.every((at) => at <= from);
    });
  });
}

// The placeholders `reviewInputsChangedV1` records when there was no plan text to digest.
const NO_DIGESTS_V1: ReadonlySet<string> = new Set(["absent", "unreadable"]);
const hasDigestV1 = (entry: ReviewInputsDigestV1): boolean => !!entry.planDigest && !NO_DIGESTS_V1.has(entry.planDigest);

const reviewCountsV1 = <T extends Pick<ReviewScoreHistoryEntry, "at" | "settledItemCount">>(history: readonly T[]): T[] =>
  history
    .filter((entry) => typeof entry.settledItemCount === "number")
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/** The count now against the one the last review recorded, whether or not anything dropped. */
export function describeCountNowV1(
  history: readonly Pick<ReviewScoreHistoryEntry, "at" | "settledItemCount">[],
  settledNow: number | undefined
): string | undefined {
  const last = reviewCountsV1(history).at(-1);
  return last && settledNow !== undefined
    ? `${settledNow} settled now, ${last.settledItemCount} at the last review (${last.at})`
    : undefined;
}

export function describeCountChangeV1(input: {
  readonly history: readonly Pick<ReviewScoreHistoryEntry, "at" | "stage" | "settledItemCount">[];
  readonly settledNow?: number;
  readonly now: number;
  readonly planText: string;
  readonly planDigestNow: string;
  readonly evidence: readonly PlanItemEvidenceV1[];
  readonly reviewInputs: readonly ReviewInputsDigestV1[];
  readonly cardTitle?: (cardId: string) => string;
}): CountChangeV1 | undefined {
  const counted = reviewCountsV1(input.history);
  const last = counted.at(-1);
  if (!last) return undefined;

  let before: typeof last | undefined;
  let after: { count: number; at: string } | undefined;
  const sinceLast = input.settledNow !== undefined && input.settledNow < last.settledItemCount!;
  if (sinceLast) {
    before = last;
    after = { count: input.settledNow, at: new Date(input.now).toISOString() };
  } else {
    for (let i = counted.length - 1; i > 0; i--) {
      if (counted[i]!.settledItemCount! < counted[i - 1]!.settledItemCount!) {
        before = counted[i - 1];
        after = { count: counted[i]!.settledItemCount!, at: counted[i]!.at };
        break;
      }
    }
  }
  if (!before || !after) return undefined;
  const from = Date.parse(before.at);
  const to = Date.parse(after.at);

  const revision = getPlanRevisionV1(input.planText);
  const planKeys = new Set(
    listOpenPlanItemRecordsV1(input.planText).map((record) => normalizeChecklistItemTextV1(record.itemText))
  );
  const staleRows = input.evidence.some(
    (row) => row.planRevision !== revision && planKeys.has(row.itemKey) && (row.verifications?.length ?? 0) === 0
  );

  let changed: string | undefined;
  let answeredBy: readonly string[] | undefined;
  let equalDigests = false;
  const chainEnd = (entry: ReviewInputsDigestV1): string | undefined => entry.answers.at(-1)?.planDigest ?? entry.planDigest;
  // The earlier review's own record: written when it was dispatched, so after the review before it
  // and not after it was published. A later review of the same stage overwrites it.
  const previousAt = Math.max(-Infinity, ...input.history.map((entry) => Date.parse(entry.at)).filter((at) => at < from));
  const record = input.reviewInputs.find(
    (entry) =>
      entry.reviewFile === STAGE_ARTIFACT_FILENAMES[before.stage] && hasDigestV1(entry) && entry.recordedAtMs <= from && entry.recordedAtMs > previousAt
  );
  if (sinceLast) {
    if (record) {
      if (chainEnd(record) !== input.planDigestNow) {
        changed = "the plan's text differs from the text the last review was sent";
      } else if (record.answers.length > 0 && record.planDigest !== input.planDigestNow) {
        answeredBy = record.answers.map((answer) => answer.cardId);
      } else {
        equalDigests = true;
      }
    }
  } else {
    const later = input.reviewInputs.filter((entry) => hasDigestV1(entry) && entry.recordedAtMs > from && entry.recordedAtMs <= to);
    const b = [...later].sort((x, y) => y.recordedAtMs - x.recordedAtMs)[0];
    if (record && b) {
      if (record.planDigest === b.planDigest) equalDigests = true;
      else if (chainEnd(record) === b.planDigest) answeredBy = record.answers.map((answer) => answer.cardId);
      else changed = "the reviews on each side of the drop were sent different plan text";
    }
    if (!changed && !answeredBy && !equalDigests && revisionStartedInsideV1(input.evidence, from, to)) {
      changed = "a new plan version's first evidence is dated inside that interval, and older evidence sits under the earlier version";
    }
  }

  const base = `the settled count fell from ${before.settledItemCount} (${before.at}) to ${after.count} (${after.at})`;
  const common = {
    before: before.settledItemCount!,
    beforeAt: before.at,
    after: after.count,
    afterAt: after.at,
  };
  if (answeredBy) {
    const names = answeredBy.map((id) => input.cardTitle?.(id) ?? id);
    return { ...common, cause: "card answers", statement: `${base}. The change came from your own card answers: ${names.join("; ")}` };
  }
  if (changed && staleRows) {
    return {
      ...common,
      cause: "plan write",
      statement: `${base}. Cause: a plan write reset reviewer verifications (${changed}; items still in the plan now have rows under an older revision with no verifications)`,
    };
  }
  if (equalDigests) {
    return { ...common, cause: "evidence withdrawn", statement: `${base}. The plan's text didn't change, so evidence was withdrawn` };
  }
  return {
    ...common,
    cause: "not recorded",
    statement: `${base}. The cause isn't recorded${
      staleRows ? ". Possibly, not a finding: older evidence sits under an earlier plan version" : ""
    }`,
  };
}

export interface ReviewCoverageV1 {
  readonly read?: number;
  readonly changed?: number;
  readonly text: string;
  readonly estimate?: boolean;
  /** `read` counts the files in the review's list, not the ones it was given in full. */
  readonly listOnly?: boolean;
}

/** The ended line's older form, and the saved review's scope note. */
const OLD_READ_V1 = /\bread (\d+) of (\d+) changed files/i;
const REVIEWED_NOTE_V1 = /\breviewed (\d+) of (\d+) changed files/i;

export function describeReviewCoverageV1(input: {
  readonly sessionRecord?: string;
  readonly scopeNote?: string;
  readonly ledgerChangedFiles?: readonly string[];
  readonly implReviewFiles?: readonly string[];
}): ReviewCoverageV1 | undefined {
  if (input.sessionRecord === "full") return { text: "the review was given every changed file in full" };
  const line = parseReviewCoverageLineV1(input.sessionRecord ?? "");
  if (line) return { read: line.full, changed: line.changed, text: `the review was ${line.line}` };
  const old = OLD_READ_V1.exec(input.sessionRecord ?? "");
  if (old) {
    const read = Number(old[1]);
    const changed = Number(old[2]);
    return { read, changed, text: `the review was given ${read} of ${changed} changed files in full` };
  }
  const note = REVIEWED_NOTE_V1.exec(input.scopeNote ?? "");
  if (note) {
    const read = Number(note[1]);
    const changed = Number(note[2]);
    return { read, changed, listOnly: true, text: `${read} of ${changed} changed files were in the review's list` };
  }
  if (!input.ledgerChangedFiles?.length || !input.implReviewFiles) return undefined;
  const reviewSet = new Set(input.implReviewFiles);
  const changed = new Set(input.ledgerChangedFiles);
  const read = [...changed].filter((file) => reviewSet.has(file)).length;
  return { read, changed: changed.size, estimate: true, text: `estimate: ${read} of ${changed.size} changed files are in the review set` };
}

export function describeStuckScoreV1(input: {
  readonly history: readonly Pick<ReviewScoreHistoryEntry, "stage" | "score">[];
  readonly stage: TaskStage;
  readonly coverage?: ReviewCoverageV1;
  readonly blockers: readonly { readonly category: string; readonly description: string }[];
}): string | undefined {
  const scores = input.history.filter((entry) => entry.stage === input.stage).map((entry) => entry.score);
  const [previous, latest] = scores.slice(-2);
  const { coverage } = input;
  if (scores.length < 2 || previous !== latest || latest === null || !coverage) return undefined;
  const partial = coverage.read !== undefined && coverage.changed !== undefined && coverage.read < coverage.changed;
  if (!partial || !input.blockers.some((blocker) => blocker.category === "review-confidence")) return undefined;
  const others = input.blockers.filter((blocker) => blocker.category !== "review-confidence").map((blocker) => blocker.description);
  const gap =
    coverage.listOnly || coverage.estimate
      ? `only ${coverage.read} of ${coverage.changed} changed files were in the review's list`
      : `the review was given only ${coverage.read} of ${coverage.changed} changed files in full`;
  return (
    `the score is held because ${gap}, so another fix round won't raise it by itself` +
    (others.length ? `. Other open blockers: ${capListV1(others).join("; ")}` : "")
  );
}

/** What is wrong with an open card, given the state now. */
export function describeCardNotesV1(
  card: Pick<WorkflowDecisionV1, "decisionKey" | "whatHappened" | "options" | "recommendation">,
  untickedItems: number | undefined,
  heldParents = 0
): readonly string[] {
  const notes: string[] = [];
  const build = card.options.map((option) => /^Build the (\d+) open plan items?\b/i.exec(option.label)).find(Boolean);
  if (build && untickedItems === 0 && heldParents > 0) {
    notes.push(`'${build[0]}': every top-level plan item is ticked, but unticked sub-items still hold ${heldParents} of them open`);
  } else if (build && untickedItems === 0) {
    notes.push(
      `'${build[0]}' doesn't fit: no plan item is unticked. They are all ticked and only wait for verification, so another build changes nothing`
    );
  } else if (build && untickedItems !== undefined && untickedItems !== Number(build[1])) {
    notes.push(`'${build[0]}' is out of date: ${untickedItems} plan items are unticked now`);
  }
  if (
    card.decisionKey.startsWith("ownerPlanDecision:plan-deviation-") &&
    isNoDeviationStatementV1(card.whatHappened.replace(/^#+[^\n]*\n?/, "").replace(/^\s*[-*]\s+/, "").trim())
  ) {
    notes.push("this is not a decision: the text says there is no deviation. The right click is 'Dismiss, no deviation'; Approve would write to the plan");
  }
  const recommendation = card.recommendation;
  if (recommendation.kind === "option") {
    const option = card.options.find((entry) => entry.optionId === recommendation.optionId);
    if (option?.disabled) {
      notes.push(`the recommended option '${option.label}' is disabled${option.disabledReason ? `: ${option.disabledReason}` : ""}`);
    }
  }
  return notes;
}
