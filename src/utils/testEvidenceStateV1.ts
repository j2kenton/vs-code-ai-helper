/** Reads a task's plan and progress for the "everything is built, only test evidence is missing" state. */
import { STAGE_ARTIFACT_FILENAMES, type TaskProgress, type TaskStage } from "../types/taskProgress";
import { splitTestEvidenceOnlyStateV1, type TestEvidenceOnlyStateV1 } from "./fastForwardHoldV1";
import {
  getPlanRevisionV1,
  hasApplicablePassingTestReportForItemV1,
  listProvisionalTickedItemsV1,
  listUncheckedChecklistItemTextsV1,
  normalizeChecklistItemTextV1,
  TEST_REPORT_LINE_V1,
  unescapeChecklistItemTextV1,
} from "./implementationChecklist";
import { lastAcceptedReviewTimesV1 } from "./reviewRequestChangedV1";
import { captureTestedSourcesV1, isTestReportAcceptedNowV1 } from "./testReportAcceptanceV1";

export interface TestEvidenceSnapshotV1 {
  /** Set only when nothing is left to build and every unverified item needs a test report. */
  readonly state?: TestEvidenceOnlyStateV1;
  /** When the newest report or owner run that counts now was recorded. */
  readonly newestCountedAtMs?: number;
}

export async function readTestEvidenceSnapshotV1(
  planText: string,
  progress: TaskProgress,
  workspaceRoot: string | undefined
): Promise<TestEvidenceSnapshotV1> {
  const revision = getPlanRevisionV1(planText);
  const counted = new Set<string>();
  let newest: number | undefined;
  const note = (itemKeys: readonly string[], at: string): void => {
    for (const key of itemKeys) counted.add(key);
    const atMs = Date.parse(at);
    if (!Number.isNaN(atMs) && (newest === undefined || atMs > newest)) newest = atMs;
  };
  for (const record of progress.planItemEvidence ?? []) {
    if (record.planRevision !== revision) continue;
    for (const report of record.testReports ?? []) {
      if (await isTestReportAcceptedNowV1(report, workspaceRoot)) note([record.itemKey], report.at);
    }
  }
  for (const run of progress.planItemOwnerTestRuns ?? []) {
    if (run.planRevision === revision && run.exitCode === 0) note(run.itemKeys, run.at);
  }
  const state = splitTestEvidenceOnlyStateV1({
    uncheckedCount: listUncheckedChecklistItemTextsV1(planText, 1).total,
    provisional: listProvisionalTickedItemsV1(planText, progress.planItemEvidence ?? [], progress.planItemOwnerDecisions ?? []),
    hasCountedRun: (text) => counted.has(normalizeChecklistItemTextV1(text)),
  });
  return {
    ...(state ? { state } : {}),
    ...(newest !== undefined ? { newestCountedAtMs: newest } : {}),
  };
}

/**
 * The instruction an Apply Review gets when only test runs are missing. Empty unless there is an item
 * with no counted run and nothing else for the round to do: no task-fixable blocker, no failing
 * automatic check, and no suggestions the owner picked.
 */
export function formatTestRunOnlyInstructionV1(input: {
  readonly state: TestEvidenceOnlyStateV1 | undefined;
  readonly hasTaskFixableBlocker: boolean;
  readonly hasFailingCheck: boolean;
  readonly ownerChoseSuggestions: boolean;
}): string {
  const items = input.state?.noCountedRun ?? [];
  if (items.length === 0 || input.hasTaskFixableBlocker || input.hasFailingCheck || input.ownerChoseSuggestions) {
    return "";
  }
  return [
    "## This round: test runs only",
    "",
    "Everything in the plan is built. What is missing is a counted test run for these items:",
    "",
    ...items.map((item) => `- ${unescapeChecklistItemTextV1(item)}`),
    "",
    "1. Run the tests for these items.",
    `2. Report each run under \`## Verification\` in this form: ${TEST_REPORT_LINE_V1}`,
    "3. List each item as done under `## Plan Item Checklist`, in its exact words and with its test file.",
    "4. Change no files. This overrides every instruction below that says to change files.",
    "5. If a test fails, report it and stop.",
  ].join("\n");
}

/** Ticked items this report gives their first counted test run: progress, as a new tick is. */
export async function listNewlyCountedReportItemsV1(
  planText: string,
  report: string,
  progress: TaskProgress,
  workspaceRoot: string | undefined
): Promise<string[]> {
  // A report that would be stored without a usable source snapshot can never count.
  if (!workspaceRoot) return [];
  if ((await captureTestedSourcesV1(progress.implReviewFiles ?? [], workspaceRoot)).sourceFilesTruncated) return [];
  const revision = getPlanRevisionV1(planText);
  const counted = new Set<string>();
  for (const record of progress.planItemEvidence ?? []) {
    if (record.planRevision !== revision) continue;
    for (const stored of record.testReports ?? []) {
      if (await isTestReportAcceptedNowV1(stored, workspaceRoot)) counted.add(record.itemKey);
    }
  }
  for (const run of progress.planItemOwnerTestRuns ?? []) {
    if (run.planRevision === revision && run.exitCode === 0) run.itemKeys.forEach((key) => counted.add(key));
  }
  return listProvisionalTickedItemsV1(planText, progress.planItemEvidence ?? [], progress.planItemOwnerDecisions ?? [])
    .filter((item) => item.testDependent && !counted.has(normalizeChecklistItemTextV1(item.text)))
    .filter((item) => hasApplicablePassingTestReportForItemV1(planText, unescapeChecklistItemTextV1(item.text), report))
    .map((item) => item.text);
}

/** A counted test run is newer than the stage's last accepted review, which therefore never saw it. */
export async function countedRunAwaitsReviewV1(
  taskFolderPath: string,
  stage: TaskStage,
  planText: string,
  progress: TaskProgress,
  workspaceRoot: string | undefined
): Promise<boolean> {
  const times = await lastAcceptedReviewTimesV1(taskFolderPath, STAGE_ARTIFACT_FILENAMES[stage] ?? "", stage, progress);
  if (!times) return false;
  const { newestCountedAtMs } = await readTestEvidenceSnapshotV1(planText, progress, workspaceRoot);
  return newestCountedAtMs !== undefined && newestCountedAtMs > times.startedAtMs;
}
