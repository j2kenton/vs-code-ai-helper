import * as vscode from "vscode";
import * as path from "path";
import { TaskInventory, TaskWithProgress } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { resolveTaskContext } from "../utils/resolveTaskContext";
import { STAGE_DISPLAY_NAMES } from "../types/taskProgress";
import { IncompleteTask } from "../types/incompleteTask";
import { NotificationRouter } from "../utils/notificationRouter";
import { formatNotificationTaskLabelV1 } from "../utils/notificationTaskContextV1";
import { runTrackedOperation } from "../utils/taskOperations";
import { TaskCreationStartupReconcilerV1 } from "../state/taskCreationStartupReconcilerV1";
import { invokeLifecycleRowV1 } from "../actions/productionTaskActionRuntimeV1";
import { MARK_TASK_DONE_ACTION_KEY_V1 } from "../actions/rows/markTaskDoneRowV1";
import { deriveTaskBindingV1 } from "../types/taskBindingV1";
import { missingCompletionArtifactsV1 } from "../utils/stageArtifactRequirementsV1";
import { retirePendingWorkflowDecisionsForTaskV1 } from "../utils/workflowDecisionDispatchV1";
import { offerActionInChatV1 } from "../utils/chatActionOfferV1";
import { describeTaskActionFailureV1 } from "../utils/taskActionOutcomeTextV1";
import { reportTaskHeldRefusalV1 } from "../utils/taskHeldRefusalNoticeV1";
import { appendChatMessageV1 } from "../utils/chatHistoryStore";
import { countUnpushedCommitsV1 } from "../utils/gitRepoInfo";
import { describeUnpushedCommitsV1 } from "../utils/pushFailureTextV1";

/**
 * Accepted argument shapes for markTaskDone.
 * - Tree-view task node passes { task: IncompleteTask }
 * - Resolver-aware callers pass { canonicalId?, taskFolderPath? }
 */
type MarkTaskDoneArg =
  | { task?: IncompleteTask }
  | { canonicalId?: string; taskFolderPath?: string; artifactOverride?: "user" };

/**
 * Normalize a command argument into the shape resolveTaskContext expects.
 */
function normalizeArg(node: MarkTaskDoneArg | undefined): {
  canonicalId?: string;
  taskFolderPath?: string;
  artifactOverride?: "user";
} | undefined {
  if (!node) {
    return undefined;
  }

  if ("task" in node && node.task) {
    return { taskFolderPath: node.task.folderUri.fsPath };
  }

  const n = node as { canonicalId?: string; taskFolderPath?: string; artifactOverride?: "user" };
  const hasExplicit = !!(n.canonicalId || n.taskFolderPath);
  return hasExplicit
    ? {
        canonicalId: n.canonicalId,
        taskFolderPath: n.taskFolderPath,
        ...(n.artifactOverride === "user" ? { artifactOverride: "user" as const } : {}),
      }
    : undefined;
}

/**
 * Whether a task is lifecycle-eligible for the "Complete and Move On to Next
 * Task" command.
 *
 * A task is eligible only when:
 *   - It is not paused, AND
 *   - It is not already completed (re-running this on an already-completed
 *     task would re-stamp `completedAt` and re-run "select next task" —
 *     re-completing is Resume/reopen's job, not this command's), AND
 *   - It has already reached the Publish stage ("completed").
 *
 * Reaching Publish (via `nextStage` from impl-low-review) does not itself
 * select the next task — that only happens once this command runs, so the
 * user gets a chance to fix lint issues / commit / push on the Publish row
 * first.
 */
export function isMarkTaskDoneEligible(
  progress: TaskWithProgress["progress"]
): boolean {
  if (
    progress.status === "paused" ||
    progress.status === "completed" ||
    progress.status === "archived"
  ) {
    return false;
  }
  return progress.currentStage === "publish";
}

/**
 * Select the next active task deterministically after completing the current
 * task. Priority order:
 *   1. The first active (non-paused, non-completed, non-archived) task in
 *      inventory order (most recently updated first) that is NOT the
 *      just-completed task.
 *   2. If none exists, clear the current task store so no task is selected.
 *
 * Returns the canonicalId of the selected task, or undefined if none was found.
 */
export function selectNextTask(
  inventory: TaskInventory,
  completedCanonicalId: string
): string | undefined {
  const tasks = inventory.getTasks();
  const next = tasks.find(
    (t) =>
      t.canonicalId !== completedCanonicalId &&
      t.progress.currentStage !== "publish" &&
      t.progress.status !== "paused" &&
      t.progress.status !== "completed" &&
      // An archived task is parked: it must never silently become the
      // current task — resuming it is an explicit user action.
      t.progress.status !== "archived"
  );
  return next?.canonicalId;
}

/**
 * Complete a task that has already reached the Publish stage and
 * deterministically select the next active task.
 *
 * This is a dedicated completion command, separate from `nextStage`. The
 * transition into Publish ("completed") happens earlier, via the normal
 * `nextStage` advance from impl-low-review — reaching Publish does not by
 * itself select the next task, so the user gets a chance to fix lint issues,
 * commit, and push on the Publish row first. This command only performs the
 * final "move on" step.
 *
 * Completion never runs completion checks, but it does require the Publish
 * artifact to exist. A human may explicitly override that artifact gate; the
 * override is persisted so a task completed without its publish review is
 * never indistinguishable from a fully reviewed task.
 *
 * Ordering (strict):
 *   1. Persist completion (status + completedAt + completedStages).
 *   2. Refresh inventory.
 *   3. Select the next active task in CurrentTaskStore.
 *   4. Record the completion in the Notifications section.
 */
export async function markTaskDone(
  inventory: TaskInventory,
  currentTaskStore: CurrentTaskStore,
  explicitArg?: MarkTaskDoneArg
): Promise<void> {
  // Block on the startup gate's classification pass before this lifecycle
  // command's first task-state read, so it cannot race the read-only
  // creating-folder reconciliation extension.ts kicks off during activate()
  // — same barrier contract as startNewTask/resumeTask (plan §1.4).
  await TaskCreationStartupReconcilerV1.waitUntilReady();

  const resolverArg = normalizeArg(explicitArg);
  const hasExplicitArg = resolverArg !== undefined;

  // ── Step 0: Resolve the task ─────────────────────────────────────────────
  const resolvedTask = await resolveTaskContext(
    inventory,
    resolverArg,
    { allowPaused: false },
    currentTaskStore
  );

  if (!resolvedTask) {
    if (hasExplicitArg) {
      NotificationRouter.showError(
        "The task could not be found. It may have been deleted or moved. " +
          "Please refresh the Tasks panel and try again."
      );
    } else {
      NotificationRouter.showWarning(
        "No active task found. Select a task first using the Tasks panel."
      );
    }
    return;
  }

  // ── Lifecycle eligibility check ──────────────────────────────────────────
  if (!isMarkTaskDoneEligible(resolvedTask.progress)) {
    const currentStageName =
      STAGE_DISPLAY_NAMES[resolvedTask.progress.currentStage];
    NotificationRouter.showWarning(
      `${formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName)}: "Complete Task" is only available once the task ` +
        `has reached ${STAGE_DISPLAY_NAMES["publish"]}. ` +
        `Current stage: ${currentStageName}.`
    );
    return;
  }

  const taskFolderUri = vscode.Uri.file(resolvedTask.taskFolderPath);
  const missingArtifacts = await missingCompletionArtifactsV1(taskFolderUri, "publish");
  if (missingArtifacts.length > 0 && resolverArg?.artifactOverride !== "user") {
    const noticeText =
      `${formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName)}: cannot complete — ${missingArtifacts.join(", ")} has not been created. ` +
      "Run or create the Publish review first, or explicitly complete anyway.";
    const chatPointer = await offerActionInChatV1({
      taskFolderPath: taskFolderUri.fsPath,
      progress: resolvedTask.progress,
      actionLabel: "Complete Anyway",
      command: "vs-code-ai-helper.markTaskDone",
      args: [{ taskFolderPath: taskFolderUri.fsPath, artifactOverride: "user" }],
      noticeText,
      optional: true,
      taskLabel: resolvedTask.progress.displayName,
    });
    NotificationRouter.showWarning(
      noticeText /* taskLabel */,
      undefined,
      undefined,
      undefined,
      chatPointer
    );
    return;
  }

  // ── Step 1: Acquire the task lock and complete — no checks, no prompts ───
  // Task-level: completing a task is not scoped to one stage, so it spins the
  // task row rather than a stage row. This is an instant mutation (taxonomy),
  // so the lock is held only for the persistence writes below.
  const lockKey = taskFolderUri.fsPath;
  await runTrackedOperation(
    lockKey,
    { label: "Complete Task", taskName: resolvedTask.progress.displayName ?? resolvedTask.folderName, kind: "complete-task" },
    async (op) => {
    // Completion is an explicit user action. Reaching Publish alone never
    // changes lifecycle status, but this command is the durable terminal
    // edge — persisted through the markTaskDone.v1 registry row (plan §6.6),
    // which applies the field policy via the strict progress stack.
    // Plan §3.9: the task-binding identity is the digest derived from this
    // task's persisted ownership + taskFolder, never the raw canonical
    // folder path — the same derivation every provider row uses for the
    // same task, so leases and audit records key on one identity per task.
    const derivedBinding = deriveTaskBindingV1(resolvedTask.progress);
    if (!derivedBinding.ok) {
      op.settleAs("failed", "ownership binding could not be verified");
      NotificationRouter.showError(
        `${formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName)}: could not complete — its ownership binding could not be verified. ` +
          `The task's progress file needs recovery.`
      );
      return;
    }
    const taskBindingId = derivedBinding.binding.bindingId;
    const outcome = await invokeLifecycleRowV1({
      actionKey: MARK_TASK_DONE_ACTION_KEY_V1,
      taskFolderPath: taskFolderUri.fsPath,
      taskBindingId,
      chatDocumentIdentitySeed: resolvedTask.canonicalId,
      workspaceCwd: resolvedTask.workspaceFolder?.fsPath ?? path.dirname(taskFolderUri.fsPath),
      taskStatus: resolvedTask.progress.status ?? "active",
      taskStage: resolvedTask.progress.currentStage,
      rawInput: {
        taskFolderPath: taskFolderUri.fsPath,
        ...(resolverArg?.artifactOverride === "user" ? { artifactOverride: "user" as const } : {}),
      },
      taskDisplayName: resolvedTask.progress.displayName,
    });
    if (outcome.kind !== "completed") {
      // chat1 Steps 18 and 19: another action holds the task: say what, since when and what to do, in
      // one entry. The refused operation's own end entry is skipped so the owner sees it once.
      if (
        reportTaskHeldRefusalV1({
          outcome,
          taskFolderPath: taskFolderUri.fsPath,
          canonicalId: resolvedTask.canonicalId,
          progress: resolvedTask.progress,
          folderName: resolvedTask.folderName,
          op,
          attemptedAction: "Complete Task",
          attemptedVerb: "complete",
        })
      ) {
        return;
      }
      const detail = outcome.kind === "failed" ? outcome.code : outcome.kind;
      op.settleAs("failed", detail, { reportedByCommand: true });
      NotificationRouter.showError(
        `${formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName)}: could not complete — ${describeTaskActionFailureV1(outcome)}.`
      );
      return;
    }
    await inventory.refresh();

    // 1.0.0 gate, A4 (review finding, 2026-09-06): a decision for a task that
    // has just been completed can never be acted on again — retire any still
    // pending ones now, rather than leaving a stale card (e.g. a
    // `reconcilePlanChecklist` reconciliation nudge) presenting for a task no
    // further round will ever touch.
    await retirePendingWorkflowDecisionsForTaskV1(
      { taskFolderPath: taskFolderUri.fsPath, canonicalId: resolvedTask.canonicalId },
      "the task was marked complete"
    ).catch(() => undefined);

    // ── Step 2: Select next active task deterministically ──────────────────
    const nextCanonicalId = selectNextTask(inventory, resolvedTask.canonicalId);
    if (nextCanonicalId) {
      await currentTaskStore.set(nextCanonicalId);
    } else {
      await currentTaskStore.clear();
    }

    // ── Step 3: Record the completion in the Notifications section ──────────
    // (taxonomy: instant-mutation → terminal entry there, no duplicate native
    // IDE toast for a success the Notifications section already records).
    const completedLabel = formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName);
    NotificationRouter.showInformation(
      nextCanonicalId
        ? `${completedLabel} complete. Next task selected.`
        : `${completedLabel} complete. No remaining active tasks.`
    );

    await mentionUnpushedCommitsV1(taskFolderUri.fsPath);
    }
  );
}

/** f10 item 1: says in the chat that commits are still only on this machine. Informs, never blocks. */
export async function mentionUnpushedCommitsV1(taskFolderPath: string): Promise<void> {
  try {
    const unpushed = await countUnpushedCommitsV1(taskFolderPath);
    if (!unpushed || unpushed.count === 0) return;
    await appendChatMessageV1(taskFolderPath, {
      role: "assistant",
      text: describeUnpushedCommitsV1(unpushed),
      stage: "publish",
      at: new Date().toISOString(),
    });
  } catch {
    // Completion has already happened; a line that cannot be written changes nothing.
  }
}

/**
 * Register the markTaskDone command.
 */
export function registerMarkTaskDoneCommand(
  context: vscode.ExtensionContext,
  inventory: TaskInventory,
  currentTaskStore: CurrentTaskStore
): void {
  const disposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.markTaskDone",
    (arg?: MarkTaskDoneArg) => markTaskDone(inventory, currentTaskStore, arg)
  );
  context.subscriptions.push(disposable);
}
