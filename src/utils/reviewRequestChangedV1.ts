/**
 * The unchanged-workspace check compares only the commit and the workspace files.
 * This works out what else changed since the stage's last accepted review, so a
 * review the owner asks for still runs.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  MAX_ROUND_LEDGER_ENTRIES,
  RUNS_DIRNAME,
  type ReviewScoreHistoryEntry,
  type TaskProgress,
  type TaskStage,
} from "../types/taskProgress";
import { resolveImplementationReviewScopeV1 } from "./implReviewFileSelection";
import { updateImplReviewFiles } from "./taskProgressTransforms";
import { REVIEW_INPUTS_RECORD_FILENAME_V1, staleReviewInputsV1 } from "./reviewInputsChangedV1";
import { PARTIAL_SCOPE_ACCEPTANCE_FILE_V1, parsePartialScopeAcceptanceV1 } from "./reviewPartialScopeV1";
import { isTestReportAcceptedNowV1 } from "./testReportAcceptanceV1";

export type ReviewScopeLogV1 =
  | { readonly source: "ledger"; readonly safePaths: number; readonly tracked: number; readonly omittedPaths?: number }
  | { readonly source: "tracked"; readonly tracked: number; readonly reason?: string };

export function formatReviewScopeLogV1(log: ReviewScopeLogV1): string {
  if (log.source === "ledger") {
    return (
      `Source: task-owned round ledger; ${log.safePaths} safe ledger path(s), ${log.tracked} tracked path(s).` +
      (log.omittedPaths ? ` ${log.omittedPaths} unsafe path(s) omitted.` : "")
    );
  }
  return `Source: existing tracked scope (${log.tracked} path(s)); ledger could not prove a complete replacement. ${log.reason ?? ""}`;
}

/** The file count a scope log records; undefined for every other kind of scope log. */
export function readReviewScopeLogCountV1(text: string): number | undefined {
  const match =
    /^Source: task-owned round ledger;[^\n]*?(\d+) tracked path\(s\)/.exec(text) ??
    /^Source: existing tracked scope \((\d+) path\(s\)\)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

export interface LastAcceptedReviewTimesV1 {
  readonly finishedAtMs: number;
  readonly startedAtMs: number;
  /** The dispatch-time inputs record is this review's own. */
  readonly inputsRecordBelongs: boolean;
}

function newestEntryForStageV1(progress: TaskProgress, stage: TaskStage): ReviewScoreHistoryEntry | undefined {
  return [...(progress.reviewScoreHistory ?? [])].reverse().find((entry) => entry.stage === stage);
}

/** The newest scope log of this stage that records a count and was written by `notAfterMs`. */
async function lastScopeLogV1(
  taskFolderPath: string,
  stage: TaskStage,
  notAfterMs: number
): Promise<{ readonly count: number; readonly writtenAtMs: number } | undefined> {
  const runs = path.join(taskFolderPath, RUNS_DIRNAME);
  const suffix = `-impl-review-scope-rebuild-${stage}.md`;
  let names: string[];
  try {
    names = (await fs.readdir(runs)).filter((name) => name.endsWith(suffix));
  } catch {
    return undefined;
  }
  names.sort((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10));
  for (const name of names) {
    try {
      const file = path.join(runs, name);
      const { mtimeMs } = await fs.stat(file);
      if (mtimeMs > notAfterMs) continue;
      const count = readReviewScopeLogCountV1(await fs.readFile(file, "utf8"));
      if (count !== undefined) return { count, writtenAtMs: mtimeMs };
    } catch {
      continue;
    }
  }
  return undefined;
}

async function inputsRecordTimeV1(taskFolderPath: string, reviewFilename: string): Promise<number | undefined> {
  try {
    const record = JSON.parse(
      await fs.readFile(path.join(taskFolderPath, REVIEW_INPUTS_RECORD_FILENAME_V1), "utf8")
    ) as Record<string, { recordedAtMs?: unknown } | undefined>;
    const at = record[reviewFilename]?.recordedAtMs;
    return typeof at === "number" ? at : undefined;
  } catch {
    return undefined;
  }
}

/**
 * When the stage's newest accepted review finished and started. Never read from the review
 * file's own time: rejecting a later review writes the old text back.
 */
export async function lastAcceptedReviewTimesV1(
  taskFolderPath: string,
  reviewFilename: string,
  stage: TaskStage,
  progress: TaskProgress
): Promise<LastAcceptedReviewTimesV1 | undefined> {
  const entry = newestEntryForStageV1(progress, stage);
  const finishedAtMs = entry ? Date.parse(entry.at) : Number.NaN;
  if (!entry || Number.isNaN(finishedAtMs)) return undefined;
  const recordedAtMs = await inputsRecordTimeV1(taskFolderPath, reviewFilename);
  if (recordedAtMs !== undefined && recordedAtMs <= finishedAtMs) {
    return { finishedAtMs, startedAtMs: recordedAtMs, inputsRecordBelongs: true };
  }
  const row = (progress.roundLedger ?? []).find((candidate) => candidate.attemptIds.includes(entry.attemptId));
  const rowStartedAtMs = row ? Date.parse(row.startedAt) : Number.NaN;
  if (Number.isNaN(rowStartedAtMs)) {
    return { finishedAtMs, startedAtMs: finishedAtMs, inputsRecordBelongs: false };
  }
  const log = await lastScopeLogV1(taskFolderPath, stage, finishedAtMs);
  // A log older than the row belongs to this review only if the row was opened after it (a manual review).
  const startedAtMs = log && log.writtenAtMs < rowStartedAtMs ? log.writtenAtMs : rowStartedAtMs;
  return { finishedAtMs, startedAtMs, inputsRecordBelongs: false };
}

export interface ReviewRequestChangeV1 {
  /** Short plain clause, for "The files are the same, but <reason>, so it runs again." */
  readonly reason: string;
  /** A counted test report is among the changes: the only one an automatic re-review runs for. */
  readonly newCountedReport: boolean;
}

/** What changed besides the workspace since the stage's last accepted review, or undefined. */
export async function reviewRequestChangedV1(options: {
  readonly taskFolderPath: string;
  readonly reviewFilename: string;
  readonly stage: TaskStage;
  readonly progress: TaskProgress | undefined;
  readonly workspaceRoot: string;
  readonly isImplementationReview: boolean;
}): Promise<ReviewRequestChangeV1 | undefined> {
  const { taskFolderPath, reviewFilename, stage, progress, workspaceRoot } = options;
  if (!progress) return undefined;
  const times = await lastAcceptedReviewTimesV1(taskFolderPath, reviewFilename, stage, progress);
  if (!times) return undefined;
  const after = (iso: string): boolean => Date.parse(iso) > times.startedAtMs;
  const reasons: string[] = [];

  if ((progress.planItemOwnerDecisions ?? []).some((decision) => after(decision.at))) {
    reasons.push("you settled a plan item since the last review");
  }
  if ((progress.planItemOwnerTestRuns ?? []).some((run) => after(run.at))) {
    reasons.push("you recorded a test run since the last review");
  }

  try {
    const acceptance = parsePartialScopeAcceptanceV1(
      JSON.parse(await fs.readFile(path.join(taskFolderPath, PARTIAL_SCOPE_ACCEPTANCE_FILE_V1), "utf8"))
    );
    if (acceptance && acceptance.stage === stage && after(acceptance.acceptedAt)) {
      reasons.push("you accepted a partial scope since the last review");
    }
  } catch {
    // No acceptance on record.
  }

  if (options.isImplementationReview) {
    const log = await lastScopeLogV1(taskFolderPath, stage, times.finishedAtMs);
    const scope = resolveImplementationReviewScopeV1(progress.implReviewFiles, progress.roundLedger, MAX_ROUND_LEDGER_ENTRIES);
    if (log && scope.kind === "established") {
      const next =
        scope.source === "ledger"
          ? (updateImplReviewFiles(progress, scope.ledgerFiles).implReviewFiles ?? []).length
          : scope.files.length;
      if (next > log.count) {
        reasons.push(`the review's file list grew from ${log.count} to ${next} since the last review`);
      }
    }
  }

  const changedInputs: string[] = [];
  if (times.inputsRecordBelongs) {
    const { stale } = await staleReviewInputsV1(
      taskFolderPath,
      path.join(taskFolderPath, reviewFilename),
      times.finishedAtMs
    );
    changedInputs.push(...stale.map((input) => input.name));
  } else {
    for (const name of ["task.md", "plan.md"]) {
      try {
        if ((await fs.stat(path.join(taskFolderPath, name))).mtimeMs > times.startedAtMs) changedInputs.push(name);
      } catch {
        // A missing file is not an input.
      }
    }
  }
  if (changedInputs.includes("task.md")) reasons.push("task.md changed since the last review");
  if (changedInputs.some((name) => name !== "task.md")) reasons.push("the plan changed since the last review");

  let newCountedReport = (progress.planItemOwnerTestRuns ?? []).some((run) => run.exitCode === 0 && after(run.at));
  for (const report of (progress.planItemEvidence ?? []).flatMap((record) => record.testReports ?? [])) {
    if (after(report.at) && (await isTestReportAcceptedNowV1(report, workspaceRoot))) {
      newCountedReport = true;
      break;
    }
  }
  if (newCountedReport && reasons.length === 0) reasons.push("a new passing test report was recorded since the last review");

  return reasons.length > 0 ? { reason: reasons[0]!, newCountedReport } : undefined;
}
