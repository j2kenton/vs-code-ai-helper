/**
 * Works out what "retry now" or "resume Fast Forward" would do for one task, before anyone is asked
 * to confirm it. Reads only: the task's progress fresh from disk, its open cards and what is running.
 */
import * as vscode from "vscode";
import { getFastForwardMaxIterations } from "../config/settings";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { STAGE_DISPLAY_NAMES, type TaskProgress, type TaskStage } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { isBlockingDecisionV1 } from "../views/chatView";
import { buildDiagnosisRoundHistoryV1, type DiagnosisRoundV1 } from "./diagnosisRoundHistoryV1";
import { getLiveTaskOperationV1 } from "./liveTaskOperationLookupV1";
import { loadResumeActionPlanV1, preflightFixedDispatchV1, type ResumeActionPlanV1 } from "./resumeActionPlanV1";
import { REVIEW_TARGETS } from "./reviewReadiness";
import { listPendingWorkflowDecisionsForTaskV1 } from "./workflowDecisionDispatchV1";

export const EXHAUSTED_CHAIN_CARD_KEY_V1 = "providerChainExhausted";
const STALLED_CARD_KEY_V1 = "watchdogStalledEscalation";

export interface RetryTaskRefV1 {
  readonly taskFolderPath: string;
  readonly canonicalId: string;
  readonly folderName: string;
}

export interface RetryPlanDepsV1 {
  readonly listDecisions: (canonicalId: string) => readonly WorkflowDecisionV1[];
  readonly runningOperation: (taskFolderPath: string) => string | undefined;
}

export const defaultRetryPlanDepsV1: RetryPlanDepsV1 = {
  listDecisions: (canonicalId) => listPendingWorkflowDecisionsForTaskV1(canonicalId),
  runningOperation: (taskFolderPath) => getLiveTaskOperationV1(taskFolderPath)?.label,
};

const newestFirstV1 = (a: WorkflowDecisionV1, b: WorkflowDecisionV1): number => Date.parse(b.createdAt) - Date.parse(a.createdAt);

export const isCardHoldingTaskV1 = (decision: WorkflowDecisionV1): boolean =>
  isBlockingDecisionV1(decision) || decision.decisionKey.startsWith("ownerPlanDecision:");

/** The card that stops a new run from being started, if any. */
export function findCardBlockingRunV1(
  decisions: readonly WorkflowDecisionV1[],
  status: TaskProgress["status"]
): WorkflowDecisionV1 | undefined {
  return [...decisions]
    .sort(newestFirstV1)
    .find(
      (d) =>
        isCardHoldingTaskV1(d) &&
        d.decisionKey !== EXHAUSTED_CHAIN_CARD_KEY_V1 &&
        !(d.decisionKey === STALLED_CARD_KEY_V1 && status === "paused")
    );
}

export interface RetryFactsV1 {
  readonly progress: TaskProgress;
  readonly taskName: string;
  readonly running?: string;
  readonly decisions: readonly WorkflowDecisionV1[];
}

export type RetryChoiceV1 =
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "chosen";
      readonly what: "review" | "implementation" | "stage-action";
      readonly paused: boolean;
      readonly lastRound?: DiagnosisRoundV1;
      /** When the card or quota record used as evidence was written. */
      readonly evidenceAt?: string;
    };

function statusOrRunRefusalV1(facts: RetryFactsV1): string | undefined {
  const { progress, taskName } = facts;
  if (progress.status === "completed" || progress.status === "archived") {
    return `"${taskName}" is ${progress.status}, so nothing can be run on it.`;
  }
  if (facts.running) {
    return `"${taskName}" already has "${facts.running}" running. Wait for it to finish, or stop it first.`;
  }
  const card = findCardBlockingRunV1(facts.decisions, progress.status);
  return card
    ? `"${taskName}" is waiting on a card: "${card.whatHappened}" Answer it first. Reply 'open the card for ${taskName}' and I'll open it.`
    : undefined;
}

export function lastEndedRoundV1(progress: TaskProgress): DiagnosisRoundV1 | undefined {
  const { currentStage } = progress;
  return buildDiagnosisRoundHistoryV1({ ledger: progress.roundLedger ?? [], currentStage })
    .rounds.filter((round) => round.state !== undefined && round.state !== "scheduled" && round.state !== "open")
    .at(-1);
}

export function chooseRetryV1(facts: RetryFactsV1): RetryChoiceV1 {
  const refused = (reason: string): RetryChoiceV1 => ({ kind: "refused", reason });
  const early = statusOrRunRefusalV1(facts);
  if (early) return refused(early);

  const { progress, taskName } = facts;
  const { currentStage } = progress;
  const lastRound = lastEndedRoundV1(progress);
  const sinceRound = (iso: string): boolean => !lastRound || Date.parse(iso) >= Date.parse(lastRound.startedAt);
  const card = facts.decisions
    .filter((d) => d.decisionKey === EXHAUSTED_CHAIN_CARD_KEY_V1 && sinceRound(d.createdAt))
    .sort(newestFirstV1)[0];
  const quota = progress.quotaParkRecord;
  const freshQuota = quota && sinceRound(quota.observedAt) ? quota : undefined;
  const failedRound = lastRound && lastRound.state !== "completed" ? lastRound : undefined;
  if (!card && !failedRound && !freshQuota) {
    return refused(`No failed round is recorded for "${taskName}", so there is nothing to retry.`);
  }

  const now = STAGE_DISPLAY_NAMES[currentStage];
  const mismatch = (what: string, stage: TaskStage): RetryChoiceV1 =>
    refused(
      `${what} failed at ${STAGE_DISPLAY_NAMES[stage]}, but "${taskName}" is now at ${now}, so a retry would run something else.`
    );
  const reviewTarget = REVIEW_TARGETS[currentStage];
  const paused = progress.status === "paused";
  const evidenceAt = card?.createdAt ?? freshQuota?.observedAt;
  const chosen = (what: "review" | "implementation" | "stage-action"): RetryChoiceV1 => ({
    kind: "chosen",
    what,
    paused,
    ...(lastRound ? { lastRound } : {}),
    ...(evidenceAt ? { evidenceAt } : {}),
  });

  const failedReviewStage = card?.stage ?? (failedRound?.mode === "review" ? failedRound.stage : undefined);
  if (failedReviewStage) {
    if (failedReviewStage !== currentStage && failedReviewStage !== reviewTarget) {
      return mismatch("A review", failedReviewStage);
    }
    return reviewTarget ? chosen("review") : refused(`"${taskName}" is at ${now}, which has no review to run.`);
  }
  if (failedRound) {
    if (failedRound.stage !== currentStage) return mismatch("A round", failedRound.stage);
    const building = failedRound.mode === "implementation" || failedRound.mode === "continuation";
    return chosen(building && currentStage === "impl" ? "implementation" : "stage-action");
  }
  if (lastRound && lastRound.stage !== currentStage) {
    return refused(
      `A usage limit is recorded for "${taskName}", but its last round was at ${STAGE_DISPLAY_NAMES[lastRound.stage]} and the task is now at ${now}, so what failed isn't clear.`
    );
  }
  return chosen(currentStage === "impl" ? "implementation" : "stage-action");
}

async function readProgressV1(taskFolderPath: string): Promise<TaskProgress | undefined> {
  try {
    const read = await readTaskProgressStrictV1(vscode.Uri.file(taskFolderPath));
    return read.ok ? read.decoded.progress : undefined;
  } catch {
    return undefined;
  }
}

async function loadFactsV1(task: RetryTaskRefV1, deps: RetryPlanDepsV1): Promise<RetryFactsV1 | string> {
  const progress = await readProgressV1(task.taskFolderPath);
  if (!progress) return `The progress file of "${task.folderName}" couldn't be read.`;
  const running = deps.runningOperation(task.taskFolderPath);
  return {
    progress,
    taskName: progress.displayName ?? task.folderName,
    ...(running ? { running } : {}),
    decisions: deps.listDecisions(task.canonicalId),
  };
}

export type RunPlanV1 =
  | { readonly kind: "refused"; readonly reason: string }
  | {
      readonly kind: "ready";
      readonly command: string;
      readonly taskName: string;
      /** Where the step runs. */
      readonly stage: TaskStage;
      /** The stage whose models the step uses. */
      readonly modelsStage: TaskStage;
      readonly paused: boolean;
      /** Changes when the task has moved on since the card was shown. */
      readonly key: string;
      readonly card: string;
    };

function scheduledNoteV1(progress: TaskProgress): string {
  const at = progress.scheduledRun?.runAt;
  return at ? `\nA run is already scheduled for ${new Date(at).toLocaleString()}; it stays scheduled.` : "";
}

export async function loadRetryRoundPlanV1(
  task: RetryTaskRefV1,
  deps: RetryPlanDepsV1 = defaultRetryPlanDepsV1
): Promise<RunPlanV1> {
  const refused = (reason: string): RunPlanV1 => ({ kind: "refused", reason });
  const facts = await loadFactsV1(task, deps);
  if (typeof facts === "string") return refused(facts);
  const choice = chooseRetryV1(facts);
  if (choice.kind === "refused") return choice;

  const { progress, taskName } = facts;
  const { currentStage } = progress;
  const { paused } = choice;
  let command: string;
  let stage: TaskStage = currentStage;
  let modelsStage: TaskStage = currentStage;
  let step: string;
  if (choice.what === "review") {
    stage = REVIEW_TARGETS[currentStage]!;
    modelsStage = stage;
    step = `the ${STAGE_DISPLAY_NAMES[stage]}`;
    command = paused ? "resumeAndRerunReview" : "runReviewWithAI";
  } else if (choice.what === "implementation") {
    step = "an Implementation round";
    command = paused ? "resumeAndDispatchImplementation" : "runImplementationWithAI";
  } else {
    let plan: ResumeActionPlanV1;
    try {
      plan = await loadResumeActionPlanV1(task.taskFolderPath, progress);
    } catch (error) {
      return refused(`The action's prerequisites couldn't be checked: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (plan.kind === "blocked") return refused(plan.precondition);
    if (plan.kind === "resume-only") return refused(plan.reason);
    if (plan.kind === "apply-review") {
      modelsStage = currentStage.startsWith("plan") ? "plan" : "impl";
      step = `Apply Review (${STAGE_DISPLAY_NAMES[currentStage]})`;
    } else {
      step = plan.kind === "run-review" ? `the ${STAGE_DISPLAY_NAMES[currentStage]}` : `the ${STAGE_DISPLAY_NAMES[currentStage]} step`;
    }
    command = paused
      ? "resumeAndApplyCurrentStageAction"
      : plan.kind === "run-review"
        ? "runReviewWithAI"
        : "applyCurrentStageAction";
  }
  if (choice.what !== "stage-action") {
    const refusal = await preflightFixedDispatchV1(
      task.taskFolderPath,
      stage,
      choice.what === "review" ? "review" : "implementation",
      progress
    ).catch((error: unknown) => ({ precondition: error instanceof Error ? error.message : String(error) }));
    if (refusal) return refused(refusal.precondition);
  }

  return {
    kind: "ready",
    command: `vs-code-ai-helper.${command}`,
    taskName,
    stage,
    modelsStage,
    paused,
    key: JSON.stringify([
      command,
      stage,
      paused,
      choice.lastRound?.roundId ?? null,
      choice.lastRound?.state ?? null,
      choice.evidenceAt ?? null,
    ]),
    card:
      `Retry now: run ${step} on "${taskName}" (folder ${task.folderName}).` +
      (paused ? " The task is resumed first." : "") +
      `\nIt uses the ${STAGE_DISPLAY_NAMES[modelsStage]} models and provider quota.` +
      scheduledNoteV1(progress),
  };
}

export async function loadFastForwardResumePlanV1(
  task: RetryTaskRefV1,
  deps: RetryPlanDepsV1 = defaultRetryPlanDepsV1
): Promise<RunPlanV1> {
  const refused = (reason: string): RunPlanV1 => ({ kind: "refused", reason });
  const facts = await loadFactsV1(task, deps);
  if (typeof facts === "string") return refused(facts);
  const early = statusOrRunRefusalV1(facts);
  if (early) return refused(early);

  const { progress, taskName } = facts;
  const { currentStage } = progress;
  const stage = REVIEW_TARGETS[currentStage];
  if (!stage) {
    return refused(`"${taskName}" is at ${STAGE_DISPLAY_NAMES[currentStage]}, which Fast Forward can't run.`);
  }
  const refusal = await preflightFixedDispatchV1(task.taskFolderPath, stage, "review", progress).catch(
    (error: unknown) => ({ precondition: error instanceof Error ? error.message : String(error) })
  );
  if (refusal) return refused(refusal.precondition);

  const paused = progress.status === "paused";
  const lastRound = lastEndedRoundV1(progress);
  return {
    kind: "ready",
    command: `vs-code-ai-helper.${paused ? "resumeAndFastForward" : "fastForwardReviewWithAI"}`,
    taskName,
    stage,
    modelsStage: stage,
    paused,
    key: JSON.stringify([currentStage, paused, lastRound?.roundId ?? null, lastRound?.state ?? null]),
    card:
      `Resume Fast Forward on "${taskName}" (folder ${task.folderName}) at ${STAGE_DISPLAY_NAMES[stage]}: ` +
      `a new run of up to ${getFastForwardMaxIterations()} rounds.` +
      (paused ? " The task is resumed first." : "") +
      "\nIt uses provider quota." +
      scheduledNoteV1(progress),
  };
}
