/** Is the task looping? A pure check of the recent round history, with the click that breaks each loop. */
import { IMPL_REVIEW_STAGES, type ReviewScoreHistoryEntry, type TaskStage } from "../types/taskProgress";
import type { DiagnosisRoundV1 } from "./diagnosisRoundHistoryV1";

export type LoopPatternIdV1 =
  | "empty rounds"
  | "owed continuation"
  | "cancel overridden"
  | "polish loop"
  | "oscillating score"
  | "refused rounds";

export interface LoopFindingV1 {
  readonly pattern: LoopPatternIdV1;
  readonly rounds: number;
  readonly minutes: number;
  readonly leftoversLeftOut: number;
  readonly click: string;
}

export interface LoopInputsV1 {
  /** The history from `buildDiagnosisRoundHistoryV1`; only the last 16 are checked. */
  readonly rounds: readonly DiagnosisRoundV1[];
  readonly droppedLeftovers: number;
  readonly currentStage: TaskStage;
  readonly now: number;
  /** Times of the chat lines that re-armed an owed continuation. */
  readonly rearmLineTimes: readonly string[];
  readonly reviews: readonly Pick<ReviewScoreHistoryEntry, "at" | "stage" | "score" | "blockerCount">[];
  readonly owedContinuation: boolean;
  readonly stopLevel: number;
  /** Option labels on the open cards. */
  readonly openCardButtons: readonly string[];
  readonly untickedItems?: number;
}

const WINDOW_V1 = 16;
const REARM_WINDOW_MS_V1 = 3 * 60 * 60 * 1000;
const CANCEL_REARM_MS_V1 = 15 * 1000;

export function findLoopPatternsV1(input: LoopInputsV1): readonly LoopFindingV1[] {
  const recorded = input.rounds.slice(-WINDOW_V1).filter((round) => round.source === "ledger");
  const stage = recorded.filter((round) => round.stage === input.currentStage);
  const findings: LoopFindingV1[] = [];
  const found = (pattern: LoopPatternIdV1, matched: readonly DiagnosisRoundV1[], count: number, click: string, since?: number): void => {
    const start = since ?? (matched[0] ? Date.parse(matched[0].startedAt) : input.now);
    const end = matched.at(-1)?.endedAt ? Date.parse(matched.at(-1)!.endedAt!) : input.now;
    findings.push({
      pattern,
      rounds: count,
      minutes: Math.max(0, Math.round((end - start) / 60_000)),
      leftoversLeftOut: input.droppedLeftovers,
      click,
    });
  };
  const trailing = <T>(items: readonly T[], matches: (item: T) => boolean): T[] => {
    let from = items.length;
    while (from > 0 && matches(items[from - 1]!)) from--;
    return items.slice(from);
  };

  const building = stage.filter((round) => round.mode !== "review" && round.state !== "scheduled" && round.state !== "open");
  const empty = trailing(building, (round) => round.filesChanged !== undefined && round.filesChanged.length === 0);
  if (empty.length >= 3) {
    found(
      "empty rounds",
      empty,
      empty.length,
      input.untickedItems === 0
        ? "'Complete Stage & Move On' (no plan item is unticked)"
        : "change this stage's model in the AI Models view, then run the stage again"
    );
  }

  const continuations = recorded.filter((round) => round.mode === "continuation");
  const rearms = input.rearmLineTimes.map((at) => Date.parse(at)).filter((at) => input.now - at <= REARM_WINDOW_MS_V1);
  if ((input.owedContinuation && continuations.length >= 3) || rearms.length >= 3) {
    const offered = input.openCardButtons.includes("Discard the owed report")
      ? "'Discard the owed report' on its card"
      : "'Discard the owed report' on its card, or 'Discard This Owed Continuation' in the notification, if Ensemble offers it";
    found(
      "owed continuation",
      continuations,
      Math.max(continuations.length, rearms.length),
      `'Pause Task'. Then ${offered}. Reloading the window doesn't help`,
      rearms.length >= 3 ? Math.min(...rearms) : undefined
    );
  }

  const overridden = recorded.filter(
    (round, index) =>
      round.state === "cancelled" &&
      !!round.endedAt &&
      recorded.slice(index + 1).some((next) => {
        const gap = Date.parse(next.startedAt) - Date.parse(round.endedAt!);
        return next.mode === "continuation" && gap >= 0 && gap <= CANCEL_REARM_MS_V1;
      })
  );
  if (overridden.length > 0) {
    found("cancel overridden", overridden, overridden.length, "'Pause Task' instead of Cancel");
  }

  const reviews = input.reviews
    .filter((review) => review.stage === input.currentStage)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

  let cycles = 0;
  const cycleRounds: DiagnosisRoundV1[] = [];
  for (let i = reviews.length - 1; i >= 0; i--) {
    const review = reviews[i]!;
    const next = reviews[i + 1];
    const fixRounds = stage.filter(
      (round) =>
        round.mode === "apply-review" &&
        Date.parse(round.startedAt) >= Date.parse(review.at) &&
        (!next || Date.parse(round.startedAt) < Date.parse(next.at))
    );
    const applied = fixRounds.filter((round) => (round.filesChanged?.length ?? 0) > 0);
    const clean = review.score !== null && review.score >= input.stopLevel && review.blockerCount === 0;
    if (clean && applied.length > 0) {
      cycles++;
      cycleRounds.unshift(...applied);
    } else if (next || !clean || fixRounds.some((round) => round.state === "completed")) {
      // Only a clean newest review whose fix round hasn't run yet is passed over.
      break;
    }
  }
  if (cycles >= 2) {
    found(
      "polish loop",
      cycleRounds,
      cycles,
      "'Pause Task', then 'Complete Stage & Move On' (first check what is still unverified)"
    );
  }

  const recent = reviews.slice(-6);
  if (recent.length === 6 && new Set(recent.map((review) => review.score)).size <= 2 && recent.at(-1)!.blockerCount > 0) {
    const codeStage = input.currentStage === "impl" || input.currentStage === "publish" || IMPL_REVIEW_STAGES.includes(input.currentStage);
    found(
      "oscillating score",
      [],
      recent.length,
      `answer the blockers only you can settle ('Review Pending Decision'), then run one more round: ${
        codeStage ? "'Implement Actual Work'" : "'Apply Review with AI'"
      }`,
      Date.parse(recent[0]!.at)
    );
  }

  const endedRounds = stage.filter((round) => round.state !== "scheduled" && round.state !== "open");
  const refused = trailing(endedRounds, (round) => round.state === "rejected" || round.state === "failed");
  if (refused.length >= 2) {
    found(
      "refused rounds",
      refused,
      refused.length,
      "fix the cause first (the model for this exact stage in AI Models, credit, sign-in, or the owed report), because retries won't help. Then 'Apply Current Stage Action'"
    );
  }
  return findings;
}
