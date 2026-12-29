/**
 * The task's rounds as a diagnosis may read them: in start order, without leftover rows, and with
 * the rounds that only left a dispatch file. End times are never used for order.
 */
import type {
  RoundLedgerEntryV1,
  RoundLedgerModeV1,
  RoundLedgerStateV1,
  TaskStage,
} from "../types/taskProgress";

/** One `runs/dispatch-model-chain-*` file. */
export interface DiagnosisDispatchFileV1 {
  readonly fileName: string;
  readonly capturedAt: string;
  readonly stage: TaskStage;
  readonly operationId?: string;
  readonly attemptId?: string;
  readonly candidateOrdinal?: number;
  readonly modelId?: string;
  readonly providerLabel?: string;
  readonly modelSelectionNote?: string;
}

export interface DiagnosisRoundV1 {
  readonly roundId: string;
  readonly stage: TaskStage;
  readonly mode?: RoundLedgerModeV1;
  readonly startedAt: string;
  /** Absent for a round known only by its dispatch file: its outcome isn't recorded. */
  readonly state?: RoundLedgerStateV1;
  readonly endedAt?: string;
  readonly operationId?: string;
  readonly attemptIds: readonly string[];
  /** Absent when the change list isn't known. */
  readonly filesChanged?: readonly string[];
  readonly rejectionReason?: string;
  readonly continuationOwed?: boolean;
  readonly continuationOf?: string;
  readonly score?: number;
  readonly dispatch: readonly DiagnosisDispatchFileV1[];
  /** A dispatch file was attached by time, not by id. */
  readonly dispatchMatchedByTime?: boolean;
  readonly source: "ledger" | "dispatchOnly";
}

export interface DiagnosisRoundHistoryV1 {
  readonly rounds: readonly DiagnosisRoundV1[];
  readonly droppedLeftovers: number;
}

const timeV1 = (iso: string | undefined): number => {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
};

function fromRowV1(row: RoundLedgerEntryV1): DiagnosisRoundV1 {
  return {
    roundId: row.roundId,
    stage: row.stage,
    mode: row.mode,
    startedAt: row.startedAt,
    state: row.state,
    ...(row.endedAt ? { endedAt: row.endedAt } : {}),
    ...(row.operationId ? { operationId: row.operationId } : {}),
    attemptIds: row.attemptIds ?? [],
    ...(row.outcome?.filesChanged && !row.outcome.filesChangedUnknown ? { filesChanged: row.outcome.filesChanged } : {}),
    ...(row.outcome?.rejectionReason ? { rejectionReason: row.outcome.rejectionReason } : {}),
    ...(row.outcome?.continuationOwed ? { continuationOwed: true } : {}),
    ...(row.continuationOf ? { continuationOf: row.continuationOf } : {}),
    ...(typeof row.outcome?.score === "number" ? { score: row.outcome.score } : {}),
    dispatch: [],
    source: "ledger",
  };
}

const byCandidateV1 = (a: DiagnosisDispatchFileV1, b: DiagnosisDispatchFileV1): number =>
  timeV1(a.capturedAt) - timeV1(b.capturedAt) || (a.candidateOrdinal ?? 0) - (b.candidateOrdinal ?? 0);

/** Attach dispatch files to rows; the ones that belong to no row and are newer than every row become rounds. */
function withDispatchRoundsV1(
  rows: readonly DiagnosisRoundV1[],
  files: readonly DiagnosisDispatchFileV1[]
): DiagnosisRoundV1[] {
  const rounds = rows.map((row) => ({ ...row, dispatch: [] as DiagnosisDispatchFileV1[] }));
  const latestStart = rounds.length > 0 ? timeV1(rounds[rounds.length - 1]!.startedAt) : 0;
  const orphans = new Map<string, DiagnosisDispatchFileV1[]>();
  for (const file of [...files].sort(byCandidateV1)) {
    const byId = rounds.find(
      (row) =>
        (file.operationId !== undefined && row.operationId === file.operationId) ||
        (file.attemptId !== undefined && row.attemptIds.includes(file.attemptId))
    );
    if (byId) {
      byId.dispatch.push(file);
      continue;
    }
    const at = timeV1(file.capturedAt);
    const open = [...rounds].reverse().find((row) => timeV1(row.startedAt) <= at);
    if (open && !open.operationId && (!open.endedAt || timeV1(open.endedAt) >= at)) {
      open.dispatch.push(file);
      (open as { dispatchMatchedByTime?: boolean }).dispatchMatchedByTime = true;
      continue;
    }
    if (at > latestStart) {
      const key = file.operationId ?? file.attemptId ?? file.fileName;
      orphans.set(key, [...(orphans.get(key) ?? []), file]);
    }
  }
  for (const [key, group] of orphans) {
    const first = group[0]!;
    rounds.push({
      roundId: key,
      stage: first.stage,
      startedAt: first.capturedAt,
      ...(first.operationId ? { operationId: first.operationId } : {}),
      attemptIds: group.flatMap((file) => (file.attemptId ? [file.attemptId] : [])),
      dispatch: group,
      source: "dispatchOnly",
    });
  }
  return rounds.sort((a, b) => timeV1(a.startedAt) - timeV1(b.startedAt));
}

/** A later round that was more than refused at the start. */
const reallyRanV1 = (round: DiagnosisRoundV1): boolean =>
  round.source === "dispatchOnly" ||
  round.state === "completed" ||
  round.operationId !== undefined ||
  (round.filesChanged?.length ?? 0) > 0;

export function buildDiagnosisRoundHistoryV1(input: {
  readonly ledger: readonly RoundLedgerEntryV1[];
  readonly currentStage: TaskStage;
  /** Operation ids running now. */
  readonly liveOperationIds?: ReadonlySet<string>;
  /** Something is working on the task, so its latest open row may be that work. */
  readonly workIsRunning?: boolean;
  /** Rounds holding a live round lease; it counts only while something is working. */
  readonly leasedRoundIds?: ReadonlySet<string>;
  readonly dispatchFiles?: readonly DiagnosisDispatchFileV1[];
}): DiagnosisRoundHistoryV1 {
  const rows = [...input.ledger].sort((a, b) => timeV1(a.startedAt) - timeV1(b.startedAt)).map(fromRowV1);
  const all = withDispatchRoundsV1(rows, input.dispatchFiles ?? []);
  const rounds = all.filter((round, index) => {
    const unfinished = round.state === "scheduled" || round.state === "open";
    if (!unfinished && round.state !== "interrupted") return true;
    if (round.operationId && input.liveOperationIds?.has(round.operationId)) return true;
    if (input.workIsRunning && input.leasedRoundIds?.has(round.roundId)) return true;
    const later = all.slice(index + 1);
    if (later.some(reallyRanV1)) return false;
    if (unfinished && input.workIsRunning && later.length === 0) return true;
    return !(unfinished && round.stage !== input.currentStage);
  });
  return { rounds, droppedLeftovers: all.length - rounds.length };
}
