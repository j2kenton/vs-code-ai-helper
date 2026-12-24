import * as vscode from "vscode";
import { forwardInViewerV1 } from "../services/viewerForwardingV1";
import { TaskInventory } from "../state/taskInventory";
import { resolveTaskContext } from "../utils/resolveTaskContext";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { STAGE_ARTIFACT_FILENAMES } from "../types/taskProgress";
import { describeGeneralModelAlsoMissingV1, ensureStageModelConfigured } from "../utils/modelSelection";
import { NotificationRouter } from "../utils/notificationRouter";
import { showPausedTaskRefusalV1 } from "../utils/pausedTaskRefusalV1";
import { captureRaisedNoticesV1, formatNotificationTaskLabelV1 } from "../utils/notificationTaskContextV1";
import { assertLegacyAiRouteAllowedV0 } from "../services/legacyAiActionSafetyGateV0";
import { TaskCreationStartupReconcilerV1 } from "../state/taskCreationStartupReconcilerV1";
import {
  decidePostReviewActionV1,
  IMPL_REVIEW_STAGES_V1,
} from "../utils/reviewRouting";
import { readPlanOfRecordV1 } from "../utils/implementationArtifactResolver";
import { countChecklistEvidenceProgressV1 } from "../utils/implementationChecklist";
import { goToReviewAndApplyV1 } from "./goToReviewAndApplyV1";
import { reconcileWatchdogPauseAgainstAdmissionV1 } from "../state/workAdmissionReconciliationV1";
import { isEffectivelyPausedV1 } from "../state/effectivePauseStatusV1";
import { publishDispatchCommandV1 } from "../utils/publishStageActionsV1";
import {
  clearStageActionRefusalReasonV1,
  describeStageActionTerminalOutcomeV1,
  peekStageActionTerminalOutcomeV1,
  recordStageActionRefusalReasonV1,
} from "../utils/stageActionRefusalV1";

type ApplyArg = {
  canonicalId?: string;
  taskFolderPath?: string;
  /**
   * Single-use same-process admission handoff token (2026-09-09 review
   * completion blocker: "a scheduled stage action must dispatch, or must not
   * consume its schedule"). Set only by a caller that already holds live
   * durable admission for this exact task and wants THIS dispatch to run
   * under it — currently `scheduleTaskResume.ts`'s `fire()`. Never set by a
   * UI surface (tree buttons, command palette, keyboard shortcut), so an
   * interactive invocation always takes the plain paused-refusal path below.
   * Forwarded into whichever downstream stage command this function
   * dispatches, so that command's own admission acquisition can adopt the
   * caller's marker (`acquireOrAdoptWorkAdmissionV1`) instead of racing a
   * fresh genesis against it and refusing `busy` — the exact self-block that
   * used to make `fire()` silently consume a schedule without dispatching
   * anything.
   */
  admissionHandoffTokenV1?: string;
};

/**
 * Routes the keyboard shortcut and other generic "current stage action"
 * entry points to the primary action for the current task stage.
 *
 * - Task Description  -> draftTaskWithAI
 * - Plan               -> generatePlanWithAI
 * - Implementation     -> runImplementationWithAI
 * - Publish            -> runPublishChecks (first Publish action: run the
 *   checks and produce the report; fixing is the separate second action)
 * - High-Level Review -> applyHighLevelReviewChanges (if artifact exists)
 * - Low-Level Review  -> applyLowLevelReviewChanges (if artifact exists)
 *
 * Returns whether a downstream stage command was actually dispatched (`true`)
 * or this call refused before dispatching anything (`false` — no task
 * resolved, still paused, model not configured, unknown stage, no review
 * artifact yet). `scheduleTaskResume.ts`'s `fire()` reads this to decide
 * whether a fired schedule may be safely cleared or must be restored
 * (2026-09-09 review completion blocker).
 */
export async function applyCurrentStageAction(
  inventory: TaskInventory,
  currentTaskStore: CurrentTaskStore,
  explicitArg?: ApplyArg
): Promise<boolean> {
  const refusal: StageActionRefusalV1 = {};
  const dispatched = await applyCurrentStageActionCore(inventory, currentTaskStore, explicitArg, refusal);
  const taskKey = refusal.taskFolderPath ?? explicitArg?.taskFolderPath;
  if (taskKey) {
    if (dispatched) {
      clearStageActionRefusalReasonV1(taskKey);
    } else {
      recordStageActionRefusalReasonV1(taskKey, refusal.reason ?? "the stage action declined to start");
    }
  }
  return dispatched;
}

type StageActionRefusalV1 = { reason?: string; taskFolderPath?: string };

/**
 * A refusal always carries its reason (bugs2 finding 5). When the command
 * raised no notice, say what could not be established rather than "declined to
 * start without saying why".
 */
function noStatedReasonV1(actionName: string): string {
  return (
    `${actionName} did not start, and it raised no notice saying why ` +
    "(no refusal reason was recorded) — check the task's chat and the Output panel"
  );
}

async function applyCurrentStageActionCore(
  inventory: TaskInventory,
  currentTaskStore: CurrentTaskStore,
  explicitArg: ApplyArg | undefined,
  refusal: StageActionRefusalV1
): Promise<boolean> {
  assertLegacyAiRouteAllowedV0("applyCurrentStage.v1");
  // Block on the startup gate's classification pass before this command's
  // first task-state read (plan §1.4). Runs after the synchronous route gate
  // above, which reads no state.
  await TaskCreationStartupReconcilerV1.waitUntilReady();
  const resolvedTask = await resolveTaskContext(
    inventory,
    explicitArg,
    { allowPaused: true, promptForOwnershipResolution: true },
    currentTaskStore
  );

  if (!resolvedTask) {
    refusal.reason = "no task could be resolved for it";
    NotificationRouter.showWarning(
      "No active task found. Create or resume a task first."
    );
    return false;
  }
  refusal.taskFolderPath = resolvedTask.taskFolderPath;
  const taskLabel = formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.folderName);

  if (resolvedTask.progress.status === "paused") {
    // A caller-presented handoff token means the caller (currently only
    // `scheduleTaskResume.ts`'s `fire()`) already holds live durable
    // admission for this exact task — proof this dispatch is exactly the
    // work a watchdog pause complained was silently missing. Reconcile
    // (never a user/quota pause — see that function's own doc comment)
    // before falling back to the plain refusal below, so a resumed-then-
    // immediately-re-paused race can't defeat a caller that already proved
    // it is doing the work.
    // v1 fixes item 1, Part 1b step 13 ("audit every pause-sensitive read ...
    // command self-checks" / "scheduled dispatch"): the plain (no handoff
    // token) path used to trust the raw `status` field unconditionally, which
    // wrongly refuses a task whose watchdog pause a revocation has already
    // advanced the fence past but whose on-disk `status` has not yet been
    // repaired by some later admission acquisition's barrier cleanup.
    const stillPaused = explicitArg?.admissionHandoffTokenV1
      ? (await reconcileWatchdogPauseAgainstAdmissionV1(
          vscode.Uri.file(resolvedTask.taskFolderPath)
        )).outcome !== "reversed"
      : await isEffectivelyPausedV1(resolvedTask.taskFolderPath, resolvedTask.progress);
    if (stillPaused) {
      refusal.reason = "the task is paused, and nothing has resumed it";
      await showPausedTaskRefusalV1("using this shortcut", resolvedTask.taskFolderPath, resolvedTask.progress.displayName);
      return false;
    }
  }

  const stage = resolvedTask.progress.currentStage;

  // Run-time model guard: a stage without a configured model (or whose
  // model's provider is disabled) shows an alert and opens AI Models
  // instead of failing silently mid-run.
  if (
    !(await ensureStageModelConfigured(
      vscode.Uri.file(resolvedTask.taskFolderPath),
      stage,
      resolvedTask.progress.displayName
    ))
  ) {
    refusal.reason =
      `no model is configured for the ${stage} stage, or its provider is disabled.` + describeGeneralModelAlsoMissingV1(stage);
    return false;
  }

  // Returns whatever the dispatched command's own handler resolves to
  // (2026-09-09 review completion blocker, narrowed): a command that
  // reports whether it actually started real work (`boolean`) lets this
  // router — and through it `scheduleTaskResume.ts`'s `fire()` — tell a
  // genuine dispatch apart from a refusal that never got past its own guard
  // clauses (still paused, no model configured, task not resolved, ...). A
  // command not yet upgraded to report this resolves to `undefined` here,
  // same as before this fix.
  const execute = async (command: string): Promise<unknown> => {
    return vscode.commands.executeCommand(command, {
      canonicalId: resolvedTask.canonicalId,
      taskFolderPath: resolvedTask.taskFolderPath,
      task: {
        progress: resolvedTask.progress,
      },
      admissionHandoffTokenV1: explicitArg?.admissionHandoffTokenV1,
    });
  };

  /** Run a downstream command; when it declines, record which one did. */
  const dispatch = async (command: string): Promise<boolean> => {
    const { result, notices } = await captureRaisedNoticesV1(() => execute(command));
    const started = result === true;
    if (!started) {
      const terminal = peekStageActionTerminalOutcomeV1(resolvedTask.taskFolderPath);
      if (terminal) {
        refusal.reason = describeStageActionTerminalOutcomeV1(terminal);
      } else {
        // The command's own last warning/error is its stated cause; only when it
        // raised none is the command's name all there is to report.
        const name = command.replace("vs-code-ai-helper.", "");
        const stated = notices[notices.length - 1];
        refusal.reason = stated
          ? `${name} declined to start: ${stated}`
          : noStatedReasonV1(name);
      }
    }
    return started;
  };

  if (stage === "desc") {
    return await dispatch("vs-code-ai-helper.draftTaskWithAI");
  }

  if (stage === "plan") {
    return await dispatch("vs-code-ai-helper.generatePlanWithAI");
  }

  if (stage === "impl") {
    // Implementation is rendered with the plan checklist and NOT with the
    // review, so it is structurally blind to a standing blocker. Running it
    // while the newest impl review still reports task-fixable work is the
    // stall this routing exists to prevent: the reviewer keeps reporting the
    // same defects, every round is answered by the one action that cannot see
    // them, and the checklist it CAN see has nothing actionable left. See
    // decidePostReviewActionV1 for the observed case.
    const decision = decidePostReviewActionV1({
      history: resolvedTask.progress.reviewScoreHistory,
      stages: IMPL_REVIEW_STAGES_V1,
        hasUntickedChecklistItems: await readPlanOfRecordV1(vscode.Uri.file(resolvedTask.taskFolderPath)).then((record) =>
          record.text === undefined
            ? (record.counts?.remaining ?? 0) > 0
            : (countChecklistEvidenceProgressV1(
                record.text,
                resolvedTask.progress.planItemEvidence ?? [],
                resolvedTask.progress.planItemOwnerDecisions ?? []
              )?.gate.remaining ?? 0) > 0
        ),
      continuationOwed: resolvedTask.progress.implRecovery !== undefined,
      pendingImplReviewFilesCount: resolvedTask.progress.pendingImplReviewFiles?.length ?? 0,
    });
    if (decision.action === "apply-review") {
      // Say WHY the button did something other than the stage's usual action.
      // A silent substitution is the same opaque "big red button" problem in
      // the other direction.
      NotificationRouter.showInformation(
        `${taskLabel}: running Apply Review instead of Implementation. ${decision.reason}`
      );
      // Moves to the review stage first: the task is at `impl` here, which is
      // precisely why this branch was reached, and every apply command
      // refuses out of stage. See goToReviewAndApplyV1.
      const { result: applied, notices: applyNotices } = await captureRaisedNoticesV1(() => goToReviewAndApplyV1({
        taskFolderPath: resolvedTask.taskFolderPath,
        reviewStage:
          decision.reviewStage === "impl-high-review"
            ? "impl-high-review"
            : "impl-low-review",
        // Relay a scheduler-supplied token (see `ApplyArg` above) so a
        // scheduled dispatch that lands on this redirect adopts the
        // scheduler's already-live admission instead of racing a fresh
        // genesis against it (2026-09-09 review completion blocker,
        // narrowed).
        admissionHandoffTokenV1: explicitArg?.admissionHandoffTokenV1,
      }));
      if (!applied) {
        const terminal = peekStageActionTerminalOutcomeV1(resolvedTask.taskFolderPath);
        if (terminal) {
          refusal.reason = describeStageActionTerminalOutcomeV1(terminal);
        } else {
          const stated = applyNotices[applyNotices.length - 1];
          refusal.reason = stated
            ? `Apply Review declined to start: ${stated}`
            : noStatedReasonV1("Apply Review");
        }
      }
      return applied;
    }
    return await dispatch("vs-code-ai-helper.runImplementationWithAI");
  }

  if (stage === "publish") {
    // The first entry of Publish's action table is the step this button runs
    // (the checks); the same table decides what follows them.
    return await dispatch(publishDispatchCommandV1());
  }

  // `applyHighLevelReviewChanges`/`applyLowLevelReviewChanges` report whether
  // they actually dispatched their downstream apply command (`true`) or
  // refused on their own guard clauses (`false` — task not resolved, wrong
  // stage, still paused) OR on a refusal made internally by the
  // `applyReviewWithAI`/`applyReviewEditWithAI` command they delegate to
  // (missing/stale/invalid review artifact, no current plan content, no
  // model configured — those two commands now resolve to a real `boolean`
  // instead of `void`, and the handoff token above is forwarded into them so
  // a scheduled dispatch adopts the caller's admission instead of
  // self-blocking as busy), mirroring the
  // `draftTaskWithAI`/`generatePlanWithAI`/`runImplementationWithAI`/
  // `runPublishChecks` contract above (2026-09-09 review completion blocker).
  if (stage === "plan-high-review") {
    const artifactName = STAGE_ARTIFACT_FILENAMES["plan-high-review"];
    if (artifactName) {
      const artifactUri = vscode.Uri.joinPath(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        artifactName
      );
      try {
        await vscode.workspace.fs.stat(artifactUri);
        return await dispatch("vs-code-ai-helper.applyHighLevelReviewChanges");
      } catch {
        refusal.reason = "there is no review artifact yet, so the review has to run first";
        NotificationRouter.showWarning(
          `${taskLabel}: no high-level review artifact found yet. Run Review first.`
        );
        return false;
      }
    }
    return false;
  }

  if (stage === "plan-low-review") {
    const artifactName = STAGE_ARTIFACT_FILENAMES["plan-low-review"];
    if (artifactName) {
      const artifactUri = vscode.Uri.joinPath(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        artifactName
      );
      try {
        await vscode.workspace.fs.stat(artifactUri);
        return await dispatch("vs-code-ai-helper.applyLowLevelReviewChanges");
      } catch {
        refusal.reason = "there is no review artifact yet, so the review has to run first";
        NotificationRouter.showWarning(
          `${taskLabel}: no low-level review artifact found yet. Run Review first.`
        );
        return false;
      }
    }
    return false;
  }

  if (stage === "impl-high-review") {
    const artifactName = STAGE_ARTIFACT_FILENAMES["impl-high-review"];
    if (artifactName) {
      const artifactUri = vscode.Uri.joinPath(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        artifactName
      );
      try {
        await vscode.workspace.fs.stat(artifactUri);
        return await dispatch("vs-code-ai-helper.applyHighLevelReviewChanges");
      } catch {
        refusal.reason = "there is no review artifact yet, so the review has to run first";
        NotificationRouter.showWarning(
          `${taskLabel}: no high-level review artifact found yet. Run Review first.`
        );
        return false;
      }
    }
    return false;
  }

  if (stage === "impl-low-review") {
    const artifactName = STAGE_ARTIFACT_FILENAMES["impl-low-review"];
    if (artifactName) {
      const artifactUri = vscode.Uri.joinPath(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        artifactName
      );
      try {
        await vscode.workspace.fs.stat(artifactUri);
        return await dispatch("vs-code-ai-helper.applyLowLevelReviewChanges");
      } catch {
        refusal.reason = "there is no review artifact yet, so the review has to run first";
        NotificationRouter.showWarning(
          `${taskLabel}: no low-level review artifact found yet. Run Review first.`
        );
        return false;
      }
    }
    return false;
  }

  return false;
}

/**
 * Register the applyCurrentStageAction command.
 */
export function registerApplyCurrentStageActionCommand(
  context: vscode.ExtensionContext,
  inventory: TaskInventory,
  currentTaskStore: CurrentTaskStore
): void {
  const disposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.applyCurrentStageAction",
    forwardInViewerV1("vs-code-ai-helper.applyCurrentStageAction", (arg?: ApplyArg) =>
      applyCurrentStageAction(inventory, currentTaskStore, arg)
    )
  );
  context.subscriptions.push(disposable);
}
