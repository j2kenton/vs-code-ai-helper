/** v1 fixes item 16: a Resume that started nothing says so in the chat, why, and what to click. */
import * as vscode from "vscode";

import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { hasLiveWorkAdmissionBestEffortV1 } from "../state/workAdmissionV1";
import { appendChatMessageV1 } from "./chatHistoryStore";
import { hasOwedImplContinuationV1 } from "./owedContinuationCardGuardV1";
import { loadResumeActionPlanV1, type ResumeActionPlanV1 } from "./resumeActionPlanV1";
import { taskOperations } from "./taskOperations";
import type { TaskStage } from "../types/taskProgress";

export function describeResumeStartedNothingV1(plan: ResumeActionPlanV1, stage: TaskStage): string {
  const said = "Resumed. Nothing was started";
  if (plan.kind === "blocked") {
    return `${said}: ${plan.precondition} Next: fix that, then run this stage's action on the task.`;
  }
  if (plan.kind !== "resume-only") {
    const click =
      plan.kind === "run-review" ? "Review with AI" : plan.kind === "apply-review" ? "Apply Review" : "Run Current Stage Action";
    return `${said}: Resume only lifts the pause, it does not run the next step. Next: click "${click}" on the task.`;
  }
  const click = plan.publishChecksNeeded
    ? "Run Publish Checks"
    : stage === "desc"
      ? "Draft with AI"
      : stage === "publish"
        ? "Commit & Push"
        : "Run Current Stage Action";
  return `${said}: ${plan.reason} Next: click "${click}" on the task.`;
}

/** Posts the line only when nothing is running, scheduled or owed for the resumed task. */
export async function reportResumeStartedNothingV1(taskFolderPath: string): Promise<void> {
  try {
    if (taskOperations.hasRootOperationForTask(taskFolderPath) || hasLiveWorkAdmissionBestEffortV1(taskFolderPath)) {
      return;
    }
    const read = await readTaskProgressStrictV1(vscode.Uri.file(taskFolderPath));
    if (!read.ok) return;
    const progress = read.decoded.progress;
    if (
      progress.status !== "active" ||
      progress.scheduledRun !== undefined ||
      progress.scheduledResumeTime !== undefined ||
      hasOwedImplContinuationV1(progress)
    ) {
      return;
    }
    const plan = await loadResumeActionPlanV1(taskFolderPath, progress);
    await appendChatMessageV1(taskFolderPath, {
      role: "assistant",
      text: describeResumeStartedNothingV1(plan, progress.currentStage),
      stage: progress.currentStage,
      at: new Date().toISOString(),
    });
  } catch (error) {
    console.warn("Could not report what Resume did:", error);
  }
}
