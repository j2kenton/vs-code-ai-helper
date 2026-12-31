/** Reads the facts `buildMoveOnSummaryV1` needs for one task. Read-only and best-effort. */
import { statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type * as vscode from "vscode";

import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { IMPLEMENTATION_SUMMARY_FILENAME, isPlanReviewStage, type TaskStage } from "../types/taskProgress";
import { readPlanOfRecordForDisplayV1 } from "./implementationArtifactResolver";
import {
  collectPlanItemReasonsV1,
  collectRetroactiveTickClaimsV1,
  listOpenOwnerHandOffsV1,
  listUnsettledPlanItemsV1,
  normalizeChecklistItemTextV1,
} from "./implementationChecklist";
import { findMetHandOffsV1, type MetHandOffV1 } from "./metHandOffsV1";
import { buildMoveOnSummaryV1, classifyRoundItemNoteV1, type MoveOnFactsV1, type RoundItemNoteV1 } from "./moveOnSummaryV1";
import { formatReviewCoverageV1, type ReviewCoverageCountsV1 } from "./reviewScopeGapV1";

/** The last summary first, then the Implementation and Apply Review run logs, newest number first. */
async function listRoundReportPathsV1(taskFolderPath: string): Promise<string[]> {
  const runsDir = path.join(taskFolderPath, "runs");
  const logs = await fs.readdir(runsDir).catch(() => [] as string[]);
  const numberOf = (name: string): number => Number.parseInt(name, 10);
  return [
    path.join(taskFolderPath, IMPLEMENTATION_SUMMARY_FILENAME),
    ...logs
      .filter((name) => /^\d+-.*-impl\.md$/.test(name))
      .sort((a, b) => numberOf(b) - numberOf(a))
      .map((name) => path.join(runsDir, name)),
  ];
}

/**
 * For each open item, the newest note saying whether it was built. `undefined` when no report could be read, so
 * the card stays as it was.
 */
async function loadRoundItemNotesV1(
  taskFolderPath: string,
  planOfRecord: string
): Promise<ReadonlyMap<string, RoundItemNoteV1> | undefined> {
  const open = new Set(listUnsettledPlanItemsV1(planOfRecord).map((item) => normalizeChecklistItemTextV1(item.text)));
  const notes = new Map<string, RoundItemNoteV1>();
  let readAny = false;
  for (const file of await listRoundReportPathsV1(taskFolderPath)) {
    if (notes.size >= open.size) {
      break;
    }
    const report = await fs.readFile(file, "utf8").catch(() => undefined);
    if (report === undefined) {
      continue;
    }
    readAny = true;
    const entries = [
      ...collectRetroactiveTickClaimsV1(report, open).map((claim) => ({
        itemText: claim.itemText,
        status: "done",
        note: claim.evidence,
      })),
      ...collectPlanItemReasonsV1(report, open).map((entry) => ({
        itemText: entry.itemText,
        status: entry.status,
        note: entry.reason,
      })),
    ];
    for (const entry of entries) {
      const key = normalizeChecklistItemTextV1(entry.itemText);
      const built = classifyRoundItemNoteV1(entry.status, entry.note);
      if (built !== undefined && open.has(key) && !notes.has(key)) {
        notes.set(key, { built, note: entry.note || entry.status });
      }
    }
  }
  return readAny ? notes : undefined;
}

/** What the last dispatched review of a task's stage was given, and whether it could open files itself. */
const readCoverageByTaskStage = new Map<
  string,
  { readonly counts: ReviewCoverageCountsV1 | "full"; readonly canOpenFiles?: boolean }
>();

/** Called at dispatch, before it is known which model answers. */
export function recordReviewReadCoverageV1(
  taskFolderPath: string,
  stage: TaskStage,
  counts: ReviewCoverageCountsV1 | "full"
): void {
  readCoverageByTaskStage.set(`${taskFolderPath}::${stage}`, { counts });
}

/** Called when the review completes, for the model that actually answered. */
export function recordReviewFileAccessV1(taskFolderPath: string, stage: TaskStage, canOpenFiles: boolean): void {
  const key = `${taskFolderPath}::${stage}`;
  const record = readCoverageByTaskStage.get(key);
  if (record) readCoverageByTaskStage.set(key, { ...record, canOpenFiles });
}

/**
 * `"full"`, or the coverage line ("given N of M changed files in full; …"). `undefined` when no review of that
 * stage was dispatched in this session.
 */
export function readReviewReadCoverageV1(taskFolderPath: string, stage: TaskStage): string | undefined {
  const record = readCoverageByTaskStage.get(`${taskFolderPath}::${stage}`);
  if (record === undefined) return undefined;
  return record.counts === "full" ? "full" : formatReviewCoverageV1(record.counts, record.canOpenFiles);
}

/** The owner checks the Publish review found met. A missing or unreadable review means none. */
async function loadMetHandOffsV1(
  taskFolderPath: string,
  planOfRecord: string,
  workspaceRoot: string | undefined
): Promise<MetHandOffV1[]> {
  const review = await fs.readFile(path.join(taskFolderPath, "publish-review.md"), "utf8").catch(() => undefined);
  if (review === undefined) return [];
  const roots = [taskFolderPath, ...(workspaceRoot ? [workspaceRoot] : [])];
  const fileExists = (relativePath: string): boolean => {
    if (path.isAbsolute(relativePath) || relativePath.split(/[/\\]/).includes("..")) return false;
    return roots.some((root) => {
      try {
        return statSync(path.join(root, relativePath)).isFile();
      } catch {
        return false;
      }
    });
  };
  return findMetHandOffsV1(listOpenOwnerHandOffsV1(planOfRecord), review, fileExists);
}

export async function loadMoveOnSummaryV1(
  folderUri: vscode.Uri,
  facts: Pick<MoveOnFactsV1, "recommended" | "why" | "awaitingOwnerAnswer"> & { readonly stage?: TaskStage }
): Promise<string | undefined> {
  try {
    const read = await readTaskProgressStrictV1(folderUri);
    const progress = read.ok ? read.decoded.progress : undefined;
    const stage = facts.stage ?? progress?.currentStage;
    // A task rolled back to planning keeps its old plan-final.md; that checklist says nothing about this move.
    if (stage === "desc" || stage === "plan" || (stage && isPlanReviewStage(stage))) return undefined;
    const plan = await readPlanOfRecordForDisplayV1(folderUri);
    if (!plan.hasChecklist || plan.text === undefined) return undefined;
    const coverage = stage ? readReviewReadCoverageV1(folderUri.fsPath, stage) : undefined;
    const roundNotes = await loadRoundItemNotesV1(folderUri.fsPath, plan.text);
    const metHandOffs =
      stage === "publish"
        ? await loadMetHandOffsV1(folderUri.fsPath, plan.text, progress?.ownership?.workspaceRoot)
        : [];
    return buildMoveOnSummaryV1({
      ...(metHandOffs.length > 0 ? { metHandOffs } : {}),
      ...(roundNotes ? { roundNotes } : {}),
      ...(facts.awaitingOwnerAnswer?.length ? { awaitingOwnerAnswer: facts.awaitingOwnerAnswer } : {}),
      recommended: facts.recommended,
      why: facts.why,
      planOfRecord: plan.text,
      itemEvidence: progress?.planItemEvidence ?? [],
      ownerDecisions: progress?.planItemOwnerDecisions ?? [],
      ...(coverage !== undefined ? { coverage } : {}),
      ...(stage === "impl-high-review" ? { nextReader: "Low-Level Code Review" } : {}),
    });
  } catch {
    return undefined;
  }
}

const MOVE_ON_OPTION_IDS_V1 = new Set(["advance", "moveOn", "acknowledgeAdvance", "publishAnyway", "checkAfterInstall"]);

/** Any card with an option that moves on leads with what that leaves open; only its text changes. */
export async function withMoveOnSummaryV1<
  T extends {
    readonly whatHappened: string;
    readonly options: readonly { readonly optionId: string }[];
    readonly recommendation: { readonly kind: string; readonly optionId?: string; readonly reasoning: string };
  },
>(folderUri: vscode.Uri, stage: TaskStage, input: T, awaitingOwnerAnswer?: readonly string[]): Promise<T> {
  if (!input.options.some((option) => MOVE_ON_OPTION_IDS_V1.has(option.optionId))) {
    return input;
  }
  const { recommendation } = input;
  const recommended = recommendation.optionId !== undefined && MOVE_ON_OPTION_IDS_V1.has(recommendation.optionId);
  const summary = await loadMoveOnSummaryV1(folderUri, {
    stage,
    recommended,
    ...(awaitingOwnerAnswer ? { awaitingOwnerAnswer } : {}),
    why: recommended
      ? recommendation.reasoning
      : "you can still choose it; what is open stays recorded and is checked again at Publish.",
  });
  return { ...input, whatHappened: leadWithMoveOnSummaryV1(input.whatHappened, summary) };
}

/** The summary first, then what the card already said. */
export function leadWithMoveOnSummaryV1(text: string, summary: string | undefined): string {
  return summary ? `${summary}\n\n${text}` : text;
}
