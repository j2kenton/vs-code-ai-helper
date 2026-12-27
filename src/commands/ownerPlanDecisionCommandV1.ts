import * as vscode from "vscode";
import { createHash } from "crypto";
import {
  BlockerSupersessionRecordV1,
  IMPL_REVIEW_STAGES,
  TaskProgress,
  TaskStage,
  isReviewStage,
} from "../types/taskProgress";
import type {
  WorkflowDecisionCommandResultV1,
  WorkflowDecisionOptionV1,
  WorkflowDecisionRecommendationV1,
  WorkflowDecisionV1,
} from "../types/workflowDecisionV1";
import { recordOwnerAnswerInReviewInputsV1 } from "../utils/reviewInputsChangedV1";
import { countOpenCardsSettlingBlockersV1, describeAnswerCardsFirstV1 } from "../utils/openCardsSettlingBlockersV1";
import { readDisplayPlanChecklistProgressV1 } from "../utils/effectiveReviewProgress";
import { normalizePath } from "../utils/taskRoot";
import { hasLiveWorkAdmissionBestEffortV1 } from "../state/workAdmissionV1";
import { armDeferredOptionRunV1 } from "../utils/deferredOptionRunV1";
import { taskOperations } from "../utils/taskOperations";
import { withTaskLock } from "../state/taskStateStore";
import { patchTaskProgressStrictV1 } from "../services/taskProgressWriterV1";
import { carryPlanItemEvidenceAcrossPlanEditV1, recordPlanItemOwnerDecisionV1 } from "../utils/taskProgressTransforms";
import { getPlanRevisionV1, isChecklistItemAlreadyExcludedV1, settleChecklistItemV1 } from "../utils/implementationChecklist";
import { getCanonicalImplementationUri } from "../utils/implementationArtifactResolver";
import { readTextIfExists, writeTextFileIfUnchangedV1 } from "../utils/fileUtils";
import { appendChatMessageV1 } from "../utils/chatHistoryStore";
import { logChatStatusToNotificationsV1 } from "../utils/chatStatusLogV1";
import {
  openWorkflowDecisionStoreV1,
  postWorkflowDecisionV1,
  PostWorkflowDecisionInputV1,
} from "../utils/workflowDecisionDispatchV1";
import {
  ParsedOwnerDecisionBlockV1,
  describePlanDeviationV1,
  parseOwnerDecisionsNeededV1,
  parsePlanDeviationAdviceV1,
  parsePlanDeviationsV1,
} from "../utils/reviewReadiness";

export const RECORD_OWNER_PLAN_DECISION_COMMAND_V1 = "vs-code-ai-helper.recordOwnerPlanDecisionV1";

const OWNER_DECISIONS_HEADING_RE = /(?:^|\n)##[ \t]+Owner Decisions[ \t]*\n/i;
const MAX_SUPERSESSION_DESCRIPTION_LENGTH = 300;
const PLAN_WRITE_ATTEMPTS = 3;

export interface RecordOwnerPlanDecisionArgV1 {
  readonly taskFolderPath: string;
  readonly stage: TaskStage;
  readonly blockerId: string;
  readonly optionId: string;
  readonly optionLabel: string;
  readonly planAction?: {
    readonly kind: "exclude" | "reword" | "approveDeviation" | "note";
    readonly itemText?: string;
    readonly items?: readonly string[];
    readonly newText?: string;
  };
  /** The chosen option keeps the plan as written: record the decision, but do not set the blocker aside. */
  readonly rejects?: boolean;
  readonly rawContentHash?: string;
  readonly note?: string;
  /** What is being approved or rejected, in one line. Absent on cards posted by an older version. */
  readonly description?: string;
  /** On a plan-deviation card, the option that approves the deviation. */
  readonly approving?: boolean;
  /** The round's own wording of a deviation, kept to match a reworded repeat of it. */
  readonly wording?: string;
}

const PLAN_DEVIATION_ID_PREFIX_V1 = "plan-deviation-";
const OWNER_PLAN_DECISION_KEY_PREFIX_V1 = "ownerPlanDecision:";

/** True for an answer that keeps the plan as written, including the built-in reject option of older cards. */
function isRejectingAnswerV1(answer: Pick<RecordOwnerPlanDecisionArgV1, "optionId" | "optionLabel" | "rejects">): boolean {
  return (
    answer.rejects === true ||
    (answer.optionId === "reject" && answer.optionLabel === "Reject and require implementation as planned")
  );
}

/** What an option writes when chosen, or `undefined` for an option that records nothing. */
function recordArgsOfOptionV1(option: WorkflowDecisionOptionV1): RecordOwnerPlanDecisionArgV1 | undefined {
  return option.effect.kind === "command" && option.effect.command === RECORD_OWNER_PLAN_DECISION_COMMAND_V1
    ? (option.effect.args?.[0] as RecordOwnerPlanDecisionArgV1 | undefined)
    : undefined;
}

function recordArgsOfCardV1(decision: WorkflowDecisionV1): RecordOwnerPlanDecisionArgV1 | undefined {
  return decision.options.map(recordArgsOfOptionV1).find((args) => args !== undefined);
}

const NAMES_THE_ORIGINAL_PLAN_RE_V1 =
  /\b(?:original|as (?:originally )?(?:written|planned|approved)|approved plan)\b|^\W*(?:approve|accept)\s+(?:the\s+)?plan\b(?!\s+(?:deviation|change|update))/i;

/**
 * The option that approves a card: `approve-deviation`, or the only recording option that starts "Approve" or
 * "Accept", is not a rejection and does not go on to name the original plan. `undefined` when none or several do.
 */
function findApprovingOptionIdV1(
  options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly records: boolean; readonly rejects: boolean }>
): string | undefined {
  const recording = options.filter((option) => option.records);
  if (recording.some((option) => option.id === "approve-deviation")) {
    return "approve-deviation";
  }
  const approving = recording.filter(
    (option) =>
      !option.rejects &&
      /^\W*(?:approve|accept)\b/i.test(option.label) &&
      !NAMES_THE_ORIGINAL_PLAN_RE_V1.test(option.label)
  );
  return approving.length === 1 ? approving[0]!.id : undefined;
}

function findCardApprovingOptionIdV1(decision: WorkflowDecisionV1): string | undefined {
  return findApprovingOptionIdV1(
    decision.options.map((option) => {
      const args = recordArgsOfOptionV1(option);
      return {
        id: option.optionId,
        label: option.label,
        records: args !== undefined,
        rejects: args !== undefined && isRejectingAnswerV1(args),
      };
    })
  );
}

/** Whether recording this answer leaves the review that asked for it current. */
function keepsReviewCurrentV1(arg: RecordOwnerPlanDecisionArgV1): boolean {
  if (arg.rejects) {
    return false;
  }
  if (arg.blockerId.startsWith(PLAN_DEVIATION_ID_PREFIX_V1)) {
    return arg.approving === true || (arg.approving === undefined && arg.optionId === "approve-deviation");
  }
  return arg.planAction?.kind !== "exclude" && arg.planAction?.kind !== "reword";
}

/** The stage of the card being answered now (a deviation card moves with its task). */
function currentCardStageV1(arg: RecordOwnerPlanDecisionArgV1): TaskStage {
  const card = [...(openWorkflowDecisionStoreV1()?.listForTask(normalizePath(arg.taskFolderPath)) ?? [])]
    .reverse()
    .find(
      (decision) =>
        decision.decisionKey === `${OWNER_PLAN_DECISION_KEY_PREFIX_V1}${arg.blockerId}` &&
        (decision.state === "pending" || decision.state === "resolved")
    );
  return card?.stage ?? arg.stage;
}

export interface OwnerPlanDecisionPlanChangeV1 {
  /** The plan text after the change (unchanged when the plan could not be read). */
  readonly planText: string | undefined;
  /** Checklist items the decision excluded or reworded, as they now read. */
  readonly settledItems: readonly string[];
  /**
   * bugs6 item 12 (1.18 backport): the plan text this change was applied to (the one the conditional write
   * replaced), so the caller can carry evidence for the items the change did not touch over to the new revision.
   */
  readonly priorPlanText?: string;
  /** Named items that matched nothing in the plan, so were not dropped. */
  readonly notFoundItems?: readonly string[];
  /** Named items the plan already marks excluded. */
  readonly alreadyExcludedItems?: readonly string[];
}

/**
 * The review stages an owner decision is shown to: a round's own stage maps to both implementation reviews, and a
 * plan deviation is answered for both, whichever one its card sits on.
 */
function stagesForOwnerDecisionV1(stage: TaskStage, blockerId: string): readonly TaskStage[] {
  return isReviewStage(stage) && !blockerId.startsWith(PLAN_DEVIATION_ID_PREFIX_V1) ? [stage] : IMPL_REVIEW_STAGES;
}

/** The line a decision adds under `## Owner Decisions` when it names no checklist item. */
function ownerDecisionSectionLineV1(arg: RecordOwnerPlanDecisionArgV1, decisionNote: string): string {
  const named = arg.description ? `: '${arg.description}'` : "";
  return `- ${decisionNote}${named} (${arg.blockerId}${arg.rejects ? "; plan kept as written" : ""})`;
}

function addOwnerDecisionSectionLineV1(planText: string, line: string): string {
  if (planText.includes(line)) {
    return planText;
  }
  const heading = OWNER_DECISIONS_HEADING_RE.exec(planText);
  if (heading) {
    const insertAt = heading.index + heading[0].length;
    return `${planText.slice(0, insertAt)}${line}\n${planText.slice(insertAt)}`;
  }
  return `${planText.replace(/\s*$/, "")}\n\n## Owner Decisions\n\n${line}\n`;
}

/**
 * Applies the plan-final.md half of an owner decision: the named items are excluded (or reworded) with an
 * "Owner decision YYYY-MM-DD" note, or, when no item is named or the owner kept the plan, the decision is
 * written under `## Owner Decisions`. Uses the conditional plan writer, so a concurrent edit is retried rather
 * than overwritten.
 */
export async function applyOwnerPlanDecisionToPlanV1(
  planUri: vscode.Uri,
  arg: RecordOwnerPlanDecisionArgV1,
  decisionNote: string
): Promise<OwnerPlanDecisionPlanChangeV1> {
  const targetItems = arg.rejects
    ? []
    : arg.planAction?.items && arg.planAction.items.length > 0
      ? [...arg.planAction.items]
      : arg.planAction?.itemText
        ? [arg.planAction.itemText]
        : [];
  for (let attempt = 0; attempt < PLAN_WRITE_ATTEMPTS; attempt++) {
    const plan = await readTextIfExists(planUri);
    if (plan === undefined) {
      return { planText: undefined, settledItems: [] };
    }
    let next = plan;
    const settledItems: string[] = [];
    const notFoundItems: string[] = [];
    const alreadyExcludedItems: string[] = [];
    for (const itemText of targetItems) {
      if (arg.planAction?.kind === "reword" && arg.planAction.newText) {
        if (next.includes(itemText)) {
          const reworded = `${arg.planAction.newText} — ${decisionNote}`;
          next = next.replace(itemText, () => reworded);
          settledItems.push(arg.planAction.newText);
        } else {
          notFoundItems.push(itemText);
        }
        continue;
      }
      const settled = settleChecklistItemV1(next, itemText, "exclude", decisionNote, { excludeTicked: true });
      if (settled.settledItemText !== undefined) {
        next = settled.content;
        settledItems.push(settled.settledItemText);
      } else {
        (isChecklistItemAlreadyExcludedV1(next, itemText) ? alreadyExcludedItems : notFoundItems).push(itemText);
      }
    }
    if (settledItems.length === 0) {
      next = addOwnerDecisionSectionLineV1(next, ownerDecisionSectionLineV1(arg, decisionNote));
    }
    if (next === plan || (await writeTextFileIfUnchangedV1(planUri, plan, next))) {
      return { planText: next, settledItems, priorPlanText: plan, notFoundItems, alreadyExcludedItems };
    }
  }
  throw new Error("plan-final.md kept changing while the owner decision was being recorded; choose the option again.");
}

/** Execute the plan-final.md and task-progress updates for an owner decision under the task lock. */
export async function executeOwnerPlanDecisionLockedV1(input: RecordOwnerPlanDecisionArgV1): Promise<void> {
  const arg = isRejectingAnswerV1(input) ? { ...input, rejects: true } : input;
  const folderUri = vscode.Uri.file(arg.taskFolderPath);
  const today = new Date().toISOString().slice(0, 10);
  const decisionNote = arg.note ?? `Owner decision ${today}: ${arg.optionLabel}`;
  const nowIso = new Date().toISOString();

  const change = await applyOwnerPlanDecisionToPlanV1(getCanonicalImplementationUri(folderUri), arg, decisionNote);

  // bugs6 item 12 (1.18 backport): the line this answer wrote changed the plan revision, and every reader counts
  // only evidence stamped with the current one. Move the evidence of every item the write left as it was to the new
  // revision, so answering a card no longer wipes the reviewer's verifications. A rejecting answer writes a line too.
  const { priorPlanText, planText: nextPlanText } = change;
  if (priorPlanText !== undefined && nextPlanText !== undefined && keepsReviewCurrentV1(arg)) {
    await recordOwnerAnswerInReviewInputsV1(arg.taskFolderPath, arg.blockerId, priorPlanText, nextPlanText);
  }
  if (
    priorPlanText !== undefined &&
    nextPlanText !== undefined &&
    getPlanRevisionV1(priorPlanText) !== getPlanRevisionV1(nextPlanText)
  ) {
    await patchTaskProgressStrictV1(
      folderUri,
      (progress: TaskProgress) => carryPlanItemEvidenceAcrossPlanEditV1(progress, priorPlanText, nextPlanText),
      { skipLock: true }
    );
  }

  if (!arg.rejects) {
    // What the reviewer reads in `{{ownerDecisions}}`: the owner's answer, not only the blocker's id.
    const description = (
      `${arg.blockerId}: the owner chose "${arg.optionLabel}"` + (arg.description ? ` for '${arg.description}'` : "")
    ).slice(0, MAX_SUPERSESSION_DESCRIPTION_LENGTH);
    const revision = change.planText !== undefined ? getPlanRevisionV1(change.planText) : undefined;
    await patchTaskProgressStrictV1(
      folderUri,
      (progress: TaskProgress) => {
        let next = progress;
        if (revision !== undefined) {
          for (const item of change.settledItems) {
            next = recordPlanItemOwnerDecisionV1(next, {
              planRevision: revision,
              itemText: item,
              at: nowIso,
              formId: `owner-decision:${arg.blockerId}`,
              decision: "exclude",
            });
          }
        }
        const stages = stagesForOwnerDecisionV1(arg.stage, arg.blockerId);
        const kept = (next.blockerSupersessions ?? []).filter(
          (s: BlockerSupersessionRecordV1) =>
            !(stages.includes(s.stage) && s.blockerDescription.startsWith(`${arg.blockerId}:`))
        );
        const added = stages.map(
          (stage): BlockerSupersessionRecordV1 => ({
            stage,
            blockerDescription: description,
            supersededAt: nowIso,
            planRelPath: "plan-final.md",
            source: "chat-confirmed",
          })
        );
        return { ...next, blockerSupersessions: [...kept, ...added] };
      },
      { skipLock: true }
    );
  }

  const unmatched = [
    ...(change.notFoundItems ?? []).map(
      (item) => `The plan item "${item}" was not found in plan-final.md, so it was not dropped and still counts.`
    ),
    ...(change.alreadyExcludedItems ?? []).map((item) => `The plan item "${item}" was already excluded.`),
  ].join(" ");
  const outcome = arg.rejects
    ? `Recorded: "${arg.optionLabel}" for ${arg.blockerId}. The plan stays as written, and the next round builds it that way.`
    : unmatched
      ? `Recorded: "${arg.optionLabel}" for ${arg.blockerId}. ` +
        (change.settledItems.length > 0
          ? `Excluded ${change.settledItems.length} plan item(s) in plan-final.md with your decision noted. `
          : "Your decision is noted in plan-final.md. ") +
        `${unmatched} The next review will not carry this blocker.`
    : change.settledItems.length > 0
      ? `Recorded: "${arg.optionLabel}" for ${arg.blockerId}. Excluded ${change.settledItems.length} plan item(s) in plan-final.md with your decision noted; the next review will not carry this blocker.`
      : `Recorded: "${arg.optionLabel}" for ${arg.blockerId}. Your decision is noted in plan-final.md; the next review will not carry this blocker.`;
  const cardStage = currentCardStageV1(arg);
  await appendChatMessageV1(arg.taskFolderPath, {
    role: "assistant",
    text: outcome,
    stage: cardStage,
    at: nowIso,
    kind: "outcome",
  }).catch(() => undefined);
  void logChatStatusToNotificationsV1(arg.taskFolderPath, outcome, cardStage);
}

/** Command handler for recording an owner plan decision. */
export async function recordOwnerPlanDecisionV1(
  arg: RecordOwnerPlanDecisionArgV1
): Promise<WorkflowDecisionCommandResultV1> {
  if (hasLiveWorkAdmissionBestEffortV1(arg.taskFolderPath)) {
    // A round is open: a write to plan-final.md now would be a foreign write to it. Carry the answer out
    // as soon as the task is free.
    armDeferredOptionRunV1({
      key: `owner-plan-decision:${normalizePath(arg.taskFolderPath)}:${arg.blockerId}`,
      isTaskBusy: () => hasLiveWorkAdmissionBestEffortV1(arg.taskFolderPath),
      subscribeToTaskFree: (listener) => taskOperations.onDidEnd(() => listener()),
      carryOut: async () => {
        await withTaskLock(arg.taskFolderPath, () => executeOwnerPlanDecisionLockedV1(arg));
        return { kind: "done" };
      },
      report: () => Promise.resolve(),
    });

    const heldText = `Your choice "${arg.optionLabel}" for ${arg.blockerId} is recorded. It is written to plan-final.md as soon as the running round ends.`;
    const cardStage = currentCardStageV1(arg);
    await appendChatMessageV1(arg.taskFolderPath, {
      role: "assistant",
      text: heldText,
      stage: cardStage,
      at: new Date().toISOString(),
      kind: "outcome",
    }).catch(() => undefined);
    void logChatStatusToNotificationsV1(arg.taskFolderPath, heldText, cardStage);

    return { outcome: "done" };
  }

  await withTaskLock(arg.taskFolderPath, () => executeOwnerPlanDecisionLockedV1(arg));
  return { outcome: "done" };
}

export function registerOwnerPlanDecisionCommandV1(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      RECORD_OWNER_PLAN_DECISION_COMMAND_V1,
      async (arg: RecordOwnerPlanDecisionArgV1) => recordOwnerPlanDecisionV1(arg)
    )
  );
}

/**
 * bugs5 Step 23: Post a workflow decision card for a single parsed owner-decision block. The card is
 * keyed on the blocker id and carries a hash of the block's content, so the same block is not raised
 * again unless its content changes.
 */
export async function postOwnerPlanDecisionCardV1(options: {
  taskFolderPath: string;
  stage: TaskStage;
  block: ParsedOwnerDecisionBlockV1;
  taskDisplayName?: string;
  /** Who raised it: a round's summary, or a review's decision block. */
  route?: "round" | "review";
}): Promise<WorkflowDecisionV1 | undefined> {
  const { taskFolderPath, stage, block, route } = options;
  const canonicalId = normalizePath(taskFolderPath);
  const decisionKey = `${OWNER_PLAN_DECISION_KEY_PREFIX_V1}${block.id}`;

  // A `plan-deviation-*` id stands for the deviation, whoever repeats it.
  const isDeviation = block.id.startsWith(PLAN_DEVIATION_ID_PREFIX_V1);
  const open = isDeviation
    ? openWorkflowDecisionStoreV1()
        ?.listPending(canonicalId)
        .find((decision) => decision.decisionKey === decisionKey)
    : undefined;
  if (open && route === "round") {
    return open;
  }
  const openArgs = open ? recordArgsOfCardV1(open) : undefined;
  const description = openArgs?.description ?? block.description;
  const wording = openArgs?.wording ?? (route === "round" ? block.problem : undefined);
  const approvingId = isDeviation
    ? findApprovingOptionIdV1(
        block.options.map((o) => ({ id: o.id, label: o.label, records: !o.dismisses, rejects: o.rejects === true }))
      )
    : undefined;

  const offersOption = (optionId: string): boolean =>
    block.options.some((o) => (o.dismisses ? "dismiss-deviation" : o.id) === optionId);
  let recommendation: WorkflowDecisionRecommendationV1;
  if (block.recommendation) {
    recommendation = { kind: "option", optionId: block.recommendation.optionId, reasoning: block.recommendation.reason };
  } else if (block.unmatchedRecommendation) {
    recommendation = {
      kind: "none",
      reasoning: `The review recommends "${block.unmatchedRecommendation}", which is not one of these buttons.`,
    };
  } else if (
    open &&
    (open.recommendation.kind === "none" || offersOption(open.recommendation.optionId))
  ) {
    recommendation = open.recommendation;
  } else {
    recommendation = { kind: "none", reasoning: "No recommendation was written for this decision." };
  }

  const cardInput: PostWorkflowDecisionInputV1 = {
    decisionKey,
    taskCanonicalId: canonicalId,
    stage,
    whatHappened: block.problem,
    whyUserNeeded: block.planPurpose,
    suppressWhileAnswered: {
      conditionFingerprint: block.rawContentHash,
      answeredOptionIds: block.options.map((o) => o.id),
      ...(isDeviation ? { acceptAnyAnswer: true } : {}),
    },
    ...(open ? { keepCreatedAt: true, quietRepost: true } : {}),
    // Technical detail is labelled "Details", which the chat card renders behind a collapsed toggle.
    evidence: block.technicalDetails ? [{ label: "Details", detail: block.technicalDetails }] : [],
    options: block.options.map((opt) => opt.dismisses ? {
      optionId: "dismiss-deviation",
      label: opt.label,
      consequence: opt.consequence,
      resumeKind: "unpause",
      effect: { kind: "doNothing" },
    } : {
      optionId: opt.id,
      label: opt.label,
      consequence: opt.consequence,
      resumeKind: "unpause",
      effect: {
        kind: "command",
        command: RECORD_OWNER_PLAN_DECISION_COMMAND_V1,
        args: [
          {
            taskFolderPath,
            stage,
            blockerId: block.id,
            optionId: opt.id,
            optionLabel: opt.label,
            planAction: opt.planAction,
            ...(opt.rejects ? { rejects: true } : {}),
            rawContentHash: block.rawContentHash,
            ...(description ? { description } : {}),
            ...(opt.id === approvingId ? { approving: true } : {}),
            ...(wording ? { wording } : {}),
          } satisfies RecordOwnerPlanDecisionArgV1,
        ],
      },
    }),
    recommendation,
    gating: {
      holdsTaskPaused: true,
      unblocksProgress: true,
      detail: `Waiting for your decision: ${block.id}`,
    },
  };

  return postWorkflowDecisionV1(cardInput, { canonicalId, taskFolderPath, stage });
}

/**
 * bugs5 Step 22: Fast Forward has stopped because every blocker holding the score needs the owner, but the
 * review wrote no `## Owner decisions needed` block to build a card from. Raise one card naming those blockers
 * in plain words, so the stop is a question the owner can act on, not only a chat line. Posted once per set of
 * blockers (the decision key carries a hash of their text).
 */
export async function postOwnerOnlyBlockersCardV1(options: {
  taskFolderPath: string;
  stage: TaskStage;
  blockerDescriptions: readonly string[];
}): Promise<WorkflowDecisionV1 | undefined> {
  const { taskFolderPath, stage, blockerDescriptions } = options;
  if (blockerDescriptions.length === 0) {
    return undefined;
  }
  const canonicalId = normalizePath(taskFolderPath);
  const fingerprint = createHash("sha256").update(blockerDescriptions.join("\n")).digest("hex").slice(0, 16);
  const openPlanItems =
    (await readDisplayPlanChecklistProgressV1(vscode.Uri.file(taskFolderPath)).catch(() => undefined))?.verifiedCounts
      .remaining ?? 0;
  const settlingCards =
    openPlanItems === 0
      ? countOpenCardsSettlingBlockersV1(
          blockerDescriptions,
          (openWorkflowDecisionStoreV1()?.listPending(canonicalId) ?? []).map((d) => d.decisionKey)
        )
      : 0;
  const answerFirst = settlingCards > 0 ? describeAnswerCardsFirstV1(settlingCards) : undefined;
  const cardInput: PostWorkflowDecisionInputV1 = {
    decisionKey: `ownerOnlyBlockers:${fingerprint}`,
    taskCanonicalId: canonicalId,
    stage,
    whatHappened:
      (answerFirst ? `${answerFirst}\n\n` : "") +
      `Fast Forward stopped. ${blockerDescriptions.length === 1 ? "The one thing" : `All ${blockerDescriptions.length} things`} ` +
      "holding this review's score can only be settled by you, so another Apply Review round would not help.",
    whyUserNeeded:
      "These are decisions or evidence that only you can give: " +
      blockerDescriptions.map((d) => `“${d}”`).join("; "),
    evidence: [],
    options: [
      {
        optionId: "settleItem",
        label: "Tick or Exclude a Checklist Item…",
        consequence:
          "Opens the form to tick an item you have checked yourself, or exclude one you have decided not to build, " +
          "with a dated note the next review can read. Fast Forward does not restart by itself; run the review again afterwards.",
        resumeKind: "unpause",
        effect: {
          kind: "command",
          command: "vs-code-ai-helper.settleChecklistItem",
          args: [{ canonicalId, taskFolderPath }],
        },
      },
      {
        optionId: "notNow",
        label: "Not now",
        consequence: "Does nothing. The task stays as it is until you settle these.",
        resumeKind: "unpause",
        effect: { kind: "doNothing" },
      },
    ],
    recommendation: answerFirst
      ? { kind: "none", reasoning: answerFirst }
      : {
          kind: "option",
          optionId: "settleItem",
          reasoning: "Only your answer changes the score; running another Apply Review against these would repeat the same result.",
        },
    gating: {
      holdsTaskPaused: false,
      unblocksProgress: true,
      detail: "the next review round",
    },
  };
  return postWorkflowDecisionV1(cardInput, { canonicalId, taskFolderPath, stage });
}

/** The task's pending and answered deviation cards; withdrawn and dismissed ones were never answered. */
function listDeviationCardsV1(taskFolderPath: string): readonly WorkflowDecisionV1[] {
  return (openWorkflowDecisionStoreV1()?.listForTask(normalizePath(taskFolderPath)) ?? []).filter(
    (decision) =>
      decision.decisionKey.startsWith(`${OWNER_PLAN_DECISION_KEY_PREFIX_V1}${PLAN_DEVIATION_ID_PREFIX_V1}`) &&
      (decision.state === "pending" || decision.state === "resolved")
  );
}

/** The open card of a deviation id, else the latest answered one. */
function findDeviationCardV1(taskFolderPath: string, id: string): WorkflowDecisionV1 | undefined {
  const cards = listDeviationCardsV1(taskFolderPath).filter(
    (decision) => decision.decisionKey === `${OWNER_PLAN_DECISION_KEY_PREFIX_V1}${id}`
  );
  return cards.find((decision) => decision.state === "pending") ?? cards.at(-1);
}

function isRejectedCardV1(decision: WorkflowDecisionV1): boolean {
  const chosen = decision.options.find((option) => option.optionId === decision.resolvedOptionId);
  const args = chosen ? recordArgsOfOptionV1(chosen) : undefined;
  return args !== undefined && isRejectingAnswerV1(args);
}

function deviationNameV1(decision: WorkflowDecisionV1): string {
  return recordArgsOfCardV1(decision)?.description ?? describePlanDeviationV1(decision.whatHappened);
}

function describeRejectedStillReportedV1(decision: WorkflowDecisionV1): string {
  return `A deviation you rejected is still reported: "${deviationNameV1(decision)}". The plan stays as written.`;
}

const FILLER_WORDS_V1 = new Set(
  (
    "the is are was were be been being am an it its of to in on and or but if when then than that this these those so " +
    "as at by for from with you your we our they them their he she his her do does did has have had will would can " +
    "could should may might also just"
  ).split(" ")
);

function significantWordsV1(text: string): ReadonlySet<string> {
  const words = text.toLowerCase().replace(/['’]s\b/g, "").replace(/['’]/g, "").match(/[a-z0-9]+/g) ?? [];
  return new Set(words.filter((word) => (word.length > 1 || /\d/.test(word)) && !FILLER_WORDS_V1.has(word)));
}

/**
 * The card a reworded carried-over deviation repeats: the one whose round wording holds most of the new line's
 * significant words, when that is clearly one card. `undefined` when in doubt, so a card is raised.
 */
function findRewordedDeviationCardV1(taskFolderPath: string, line: string): WorkflowDecisionV1 | undefined {
  const words = [...significantWordsV1(line)];
  if (words.length < 5) {
    return undefined;
  }
  const best = new Map<string, { score: number; card: WorkflowDecisionV1 }>();
  for (const card of listDeviationCardsV1(taskFolderPath)) {
    const original = significantWordsV1(recordArgsOfCardV1(card)?.wording ?? card.whatHappened);
    const score = words.filter((word) => original.has(word)).length / words.length;
    const known = best.get(card.decisionKey);
    if (!known || score > known.score || (score === known.score && card.state === "pending")) {
      best.set(card.decisionKey, { score, card });
    }
  }
  const [first, second] = [...best.values()].sort((a, b) => b.score - a.score);
  return first && first.score >= 0.7 && first.score - (second?.score ?? 0) >= 0.2 ? first.card : undefined;
}

/** Parse `## Owner decisions needed` blocks from review content and raise a card for each (bugs5 Step 23). */
export async function raiseOwnerDecisionCardsFromReviewV1(
  taskFolderPath: string,
  stage: TaskStage,
  reviewContent: string,
  /** Say in the chat when the review repeats a deviation the owner rejected; set once, when the review ends. */
  options: { readonly announceRejected?: boolean } = {}
): Promise<readonly WorkflowDecisionV1[]> {
  const posted: WorkflowDecisionV1[] = [];
  for (const block of parseOwnerDecisionsNeededV1(reviewContent)) {
    const prior =
      options.announceRejected && block.id.startsWith(PLAN_DEVIATION_ID_PREFIX_V1)
        ? findDeviationCardV1(taskFolderPath, block.id)
        : undefined;
    const decision = await postOwnerPlanDecisionCardV1({ taskFolderPath, stage, block, route: "review" });
    if (prior && prior.state === "resolved" && isRejectedCardV1(prior)) {
      await appendChatMessageV1(taskFolderPath, {
        role: "assistant",
        text: describeRejectedStillReportedV1(prior),
        stage,
        at: new Date().toISOString(),
        kind: "outcome",
      }).catch(() => undefined);
    }
    if (decision) {
      posted.push(decision);
    }
  }
  return posted;
}

/** The pending plan-deviation cards of a task, with what each one asks about. */
function listOpenPlanDeviationCardsV1(
  taskFolderPath: string
): ReadonlyArray<{ readonly id: string; readonly decision: WorkflowDecisionV1; readonly description: string }> {
  return listDeviationCardsV1(taskFolderPath)
    .filter((decision) => decision.state === "pending")
    .map((decision) => ({
      id: decision.decisionKey.slice(OWNER_PLAN_DECISION_KEY_PREFIX_V1.length),
      decision,
      description: deviationNameV1(decision),
    }));
}

/** What a review prompt says about open deviation cards, or "" when there are none. */
export function formatOpenPlanDeviationCardsV1(taskFolderPath: string): string {
  const cards = listOpenPlanDeviationCardsV1(taskFolderPath);
  if (cards.length === 0) {
    return "";
  }
  return (
    "\n\nPlan deviation cards still waiting on the owner:\n" +
    cards.map((card) => `- ${card.id}: ${card.description}`).join("\n") +
    "\n\nAdd a `## Plan deviation advice` section to your review with one line for each card above: " +
    "`- <id>: approve - <reason>` or `- <id>: advise against - <reason>`."
  );
}

/** Make each open deviation card's recommendation follow the advice of an accepted review. */
export async function applyPlanDeviationAdviceV1(taskFolderPath: string, reviewContent: string): Promise<void> {
  const cards = listOpenPlanDeviationCardsV1(taskFolderPath);
  const store = openWorkflowDecisionStoreV1();
  if (!store || cards.length === 0) {
    return;
  }
  for (const advice of parsePlanDeviationAdviceV1(reviewContent, cards.map((card) => card.id))) {
    const card = cards.find((candidate) => candidate.id === advice.id)!;
    const because = advice.reason ? `: ${advice.reason}` : ".";
    const approvingId = advice.advice === "approve" ? findCardApprovingOptionIdV1(card.decision) : undefined;
    let recommendation: WorkflowDecisionRecommendationV1;
    if (advice.advice !== "approve") {
      recommendation = { kind: "none", reasoning: `The latest review advises against approving this${because}` };
    } else if (approvingId !== undefined) {
      recommendation = {
        kind: "option",
        optionId: approvingId,
        reasoning: "Review and approve if the deviation is acceptable.",
      };
    } else {
      recommendation = {
        kind: "none",
        reasoning: `The latest review advises approving this, but no button here is clearly the approving one${because}`,
      };
    }
    await store.setPendingRecommendation(card.decision.decisionId, recommendation);
  }
}

/** One reported plan deviation and its card record, absent when none could be raised. */
export interface PlanDeviationCardResultV1 {
  readonly deviation: ParsedOwnerDecisionBlockV1;
  readonly decision?: WorkflowDecisionV1;
  /** Set when the card predates this round: still open, already answered, or answered with a rejection. */
  readonly repeat?: "open" | "answered" | "rejected";
}

/**
 * bugs5 Step 23: Parse the `## Plan deviations` section of a round's summary and raise a card for each.
 * A post that throws stops the raising there; that deviation and the rest come back without a record.
 */
export async function raisePlanDeviationCardsV1(
  taskFolderPath: string,
  stage: TaskStage,
  summaryContent: string
): Promise<readonly PlanDeviationCardResultV1[]> {
  const results: PlanDeviationCardResultV1[] = [];
  const raisedNow = new Set<string>();
  let failed = false;
  for (const deviation of parsePlanDeviationsV1(summaryContent)) {
    let prior = findDeviationCardV1(taskFolderPath, deviation.id);
    if (!prior && deviation.carriedOver) {
      prior = findRewordedDeviationCardV1(taskFolderPath, deviation.problem);
    }
    let decision = prior;
    if (!decision && !failed) {
      try {
        decision = await postOwnerPlanDecisionCardV1({ taskFolderPath, stage, block: deviation, route: "round" });
        if (decision?.state === "pending") {
          raisedNow.add(decision.decisionId);
        }
      } catch (error) {
        failed = true;
        console.warn("Could not raise a plan deviation card", error);
      }
    }
    let repeat: PlanDeviationCardResultV1["repeat"];
    if (decision && !raisedNow.has(decision.decisionId)) {
      repeat = decision.state === "pending" ? "open" : isRejectedCardV1(decision) ? "rejected" : "answered";
    }
    results.push({ deviation, ...(decision ? { decision } : {}), ...(repeat ? { repeat } : {}) });
  }
  return results;
}

/**
 * chat2 Step 3: the round-end chat line(s) after plan deviations. The count points at the cards, so
 * their text is not repeated; a deviation without a card is named, as there is no card to hold it.
 */
export function describePlanDeviationRoundEndV1(
  roundName: string,
  results: readonly PlanDeviationCardResultV1[]
): ReadonlyArray<{ readonly text: string; readonly kind?: "outcome" }> {
  const pendingIds = (wanted: boolean): number =>
    new Set(
      results.flatMap((result) =>
        result.decision?.state === "pending" && (result.repeat === "open") === wanted ? [result.decision.decisionId] : []
      )
    ).size;
  const pending = pendingIds(false);
  const stillOpen = pendingIds(true);
  const missing = results.filter((result) => result.decision === undefined);
  const lines: Array<{ text: string; kind?: "outcome" }> = [];
  const plural = (count: number): string => `${count} decision${count === 1 ? "" : "s"}`;
  if (pending > 0 || stillOpen > 0) {
    const parts = [
      ...(pending > 0 ? [`${plural(pending)} below`] : []),
      ...(stillOpen > 0
        ? [`${pending > 0 ? stillOpen : plural(stillOpen)} from earlier rounds still open`]
        : []),
    ];
    lines.push({ text: `${roundName} completed · ${parts.join(", ")}`, kind: "outcome" });
  } else if (missing.length === 0) {
    lines.push({ text: `${roundName} completed; its plan deviations were already answered.`, kind: "outcome" });
  }
  const rejected = new Map(
    results.flatMap((result) =>
      result.repeat === "rejected" && result.decision ? [[result.decision.decisionId, result.decision] as const] : []
    )
  );
  for (const decision of rejected.values()) {
    lines.push({ text: describeRejectedStillReportedV1(decision) });
  }
  if (missing.length > 0) {
    const texts = missing.map((result) => result.deviation.problem.trim().replace(/[.\s]+$/, "")).join("; ");
    lines.push({
      text:
        `Ensemble could not raise a card for ${missing.length} plan deviation(s) from this ${roundName}, ` +
        `so nothing is waiting for your answer on them: ${texts}. They are also in the round's summary.`,
    });
  }
  return lines;
}
