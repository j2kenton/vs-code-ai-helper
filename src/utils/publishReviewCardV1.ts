/**
 * v1 fixes item 7: a Publish review that isn't clean raises one card with the next step. It never pauses
 * the task and nothing on it starts by itself.
 */
import type * as vscode from "vscode";

import type { ChatTarget } from "../views/chatView";
import type { WorkflowDecisionRecommendationV1, WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { postWorkflowDecisionV1, withdrawWorkflowDecisionsByKeyV1 } from "./workflowDecisionDispatchV1";
import type { ReviewBlocker } from "./reviewReadiness";

export const PUBLISH_REVIEW_NOT_CLEAN_KEY_V1 = "publishReviewNotClean";

export interface PublishReviewFindingsV1 {
  readonly score: number | null | undefined;
  readonly blockers: readonly Pick<ReviewBlocker, "category" | "description">[];
  /** Lines in the blocker list that could not be parsed; they are never treated as clean. */
  readonly unreadableLines?: readonly string[];
  /** Why the stage is held although the score meets the threshold; omitted when the score is below it. */
  readonly holdReason?: string;
}

/** The true reason a review whose score meets the threshold still holds the stage. */
export function describePublishScoreHoldV1(facts: {
  readonly hasTrackedFileSet: boolean;
  /** Set only when a partial review scope holds the stage. */
  readonly partialScope?: string;
  readonly openPlanItems: number;
}): string {
  const reason = !facts.hasTrackedFileSet
    ? "this task has no tracked file set, so the review covered only the files open in the editor"
    : facts.partialScope ??
      (facts.openPlanItems > 0
        ? `${facts.openPlanItems} plan ${facts.openPlanItems === 1 ? "item is" : "items are"} still open or unchecked`
        : "it is still held");
  return `The score meets the threshold, but ${reason}.`;
}

export function recommendForPublishReviewCardV1(findings: PublishReviewFindingsV1): WorkflowDecisionRecommendationV1 {
  const unreadable = findings.unreadableLines?.length ?? 0;
  if (findings.blockers.length === 0 && unreadable === 0) {
    return {
      kind: "none",
      reasoning: findings.holdReason
        ? `${findings.holdReason} The review names no blocker, so this is your judgement.`
        : "The score is low but the review names no blocker, so this is your judgement.",
    };
  }
  if (unreadable === 0 && findings.blockers.every((blocker) => blocker.category === "review-confidence")) {
    return {
      kind: "option",
      optionId: "commitAndPush",
      reasoning: "Every blocker is about how much the review could confirm, not a fault it found. You can accept that.",
    };
  }
  return {
    kind: "option",
    optionId: "backToImplementation",
    reasoning: "The review names a blocker that is more than a gap in what it could confirm.",
  };
}

/** A newer Publish review replaces whatever an earlier one left open. */
export async function withdrawPublishReviewCardsV1(
  target: Pick<ChatTarget, "taskFolderPath" | "canonicalId">
): Promise<void> {
  const reason = "A newer Publish review ran.";
  await withdrawWorkflowDecisionsByKeyV1(target, "publishReadyToCommit", reason);
  await withdrawWorkflowDecisionsByKeyV1(target, PUBLISH_REVIEW_NOT_CLEAN_KEY_V1, reason);
}

export function describePublishReviewFindingsV1(findings: PublishReviewFindingsV1): string {
  const items = [
    ...findings.blockers.map((blocker) => blocker.description),
    ...(findings.unreadableLines ?? []).map((line) => line.trim()),
  ];
  const score = typeof findings.score === "number" ? `scored ${findings.score}/10` : "gave no score";
  const count = items.length === 0 ? "and names no blockers" : `with ${items.length} ${items.length === 1 ? "blocker" : "blockers"}`;
  return `The Publish review ${score} ${count}.${items.map((item) => `\n- ${item}`).join("")}`;
}

export async function postPublishReviewNotCleanCardV1(
  folderUri: vscode.Uri,
  findings: PublishReviewFindingsV1,
  lead?: string
): Promise<WorkflowDecisionV1 | undefined> {
  const taskFolderPath = folderUri.fsPath;
  const target: ChatTarget = { canonicalId: taskFolderPath, taskFolderPath, stage: "publish" };
  return postWorkflowDecisionV1(
    {
      decisionKey: "publishReviewNotClean",
      suppressNotification: true,
      taskCanonicalId: target.canonicalId,
      stage: "publish",
      whatHappened: `${lead ? `${lead}\n\n` : ""}${describePublishReviewFindingsV1(findings)}`,
      whyUserNeeded: "Publish has no further automatic step, so the next one is yours.",
      options: [
        {
          optionId: "commitAndPush",
          label: "Commit & Push",
          consequence: "Starts the existing Commit & Push flow, including its confirmation and branch checks.",
          resumeKind: "continue",
          effect: { kind: "command", command: "vs-code-ai-helper.commitAndPushTask", args: [{ taskFolderPath }] },
        },
        {
          optionId: "backToImplementation",
          label: "Back to Implementation",
          consequence: "Moves the task back to Implementation to work on what the review named. Nothing runs by itself.",
          resumeKind: "unpause",
          effect: { kind: "command", command: "vs-code-ai-helper.setTaskStage", args: [{ taskFolderPath, stage: "impl" }] },
        },
        {
          optionId: "notNow",
          label: "Not now",
          consequence: "Leaves the task at Publish; you can act on the review later.",
          resumeKind: "unpause",
          effect: { kind: "doNothing" },
        },
      ],
      recommendation: recommendForPublishReviewCardV1(findings),
      gating: {
        holdsTaskPaused: false,
        unblocksProgress: false,
        detail: "The task stays at Publish; choosing later changes nothing.",
      },
    },
    target
  );
}
