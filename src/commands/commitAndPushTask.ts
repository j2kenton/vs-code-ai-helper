import * as vscode from "vscode";
import * as path from "path";
import { formatNotificationTaskLabelV1, notificationTaskDisplayNameV1 } from "../utils/notificationTaskContextV1";
import { offerActionInChatV1 } from "../utils/chatActionOfferV1";
import { TaskInventory, TaskWithProgress } from "../state/taskInventory";
import { resolveTaskContext, ResolvedTaskContext, peekTaskFolderPathSynchronouslyV1 } from "../utils/resolveTaskContext";
import { TASK_FILENAME, STAGE_DISPLAY_NAMES, TaskProgress, TaskStage } from "../types/taskProgress";
import {
  getImplementationSummaryUri,
  isUnusableImplementationSummaryV1,
  resolveImplementationArtifact,
} from "../utils/implementationArtifactResolver";
import { splitSummaryAtEchoV1 } from "../utils/implementationChecklist";
import { getLowLevelPlanUri } from "../utils/lowLevelPlanArtifactResolver";
import { IncompleteTask } from "../types/incompleteTask";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { selectNextTask } from "./markTaskDone";
import { NotificationRouter } from "../utils/notificationRouter";
import {
  CompletionLintResult,
  resolveCurrentPublishCommandPlanV1,
  resolvePublishScopeFolder,
  upsertCompletionChecksReportV1,
} from "../utils/completionLint";
import { decideCommitPushChecksReuseV1 } from "../utils/commitPushChecksReuseV1";
import { estimateChecksMinutesV1, readPublishChecksOutcomeV1 } from "../utils/publishChecksOutcomeV1";
import { appendChatMessageV1 } from "../utils/chatHistoryStore";
import { runPublishScopeCheck } from "../utils/publishScopeCheck";
import { describeSinceLastPublishPassV1 } from "../utils/lastPublishPassV1";
import { beginCompletePublishRunV1, recordCompletePublishRunV1 } from "../utils/recordCompletePublishRunV1";
import { checkPublishPreflight } from "../utils/publishPreflight";
import { runGitCommand, resolveGitRepo, checkGitPublishReadiness, GitPublishReadiness, resolveHeadCommitSha, repoRelativePathV1, describeUpstreamRemoteV1 } from "../utils/gitRepoInfo";
import { describePushFailureV1, type PushFailureTextV1 } from "../utils/pushFailureTextV1";
import { buildCommitPushUnstagedListV1, describeCommitPushUnstagedListV1 } from "../utils/commitPushUnstagedListV1";
import { refreshStaleReviewBannersForTaskV1 } from "../utils/reviewFreshness";
import { runLintingFixes } from "./runLintingFixes";
import { resolveFreshModelForStage } from "../utils/modelSelection";
import {
  runTrackedOperation,
  taskOperations,
  TaskOperationHandle,
} from "../utils/taskOperations";
import { CHAT_HISTORY_FILENAME, CHAT_HISTORY_CORRUPT_FILENAME } from "../utils/chatHistoryConstants";
import { isWorkflowPrivatePathV1 } from "../services/workflowPrivacyClassifierV1";
import { assertLegacyAiRouteAllowedV0, isLegacyAiRouteDisabledV0 } from "../services/legacyAiActionSafetyGateV0";
import {
  forwardToRunnerV1,
  MAX_RELAYED_COMMIT_MESSAGE_FILES_V1,
  WRITE_COMMIT_MESSAGE_COMMAND_V1,
} from "../services/viewerForwardingV1";
import { isViewerHostV1, resolveEnsembleHostRoleV1 } from "../state/hostRoleV1";
import { writeRunLog } from "../utils/runLog";
import { TaskCreationStartupReconcilerV1 } from "../state/taskCreationStartupReconcilerV1";
import { awaitWorkflowDecisionAnswerV1, type AwaitedDecisionOutcomeV1 } from "../utils/workflowDecisionDispatchV1";
import {
  clearCommitPushStopStateV1,
  commitPushChecksWereReusedV1,
  commitPushCheckedTreeV1,
  noteCommitPushCheckedTreeV1,
  noteCommitPushChecksReusedV1,
  recordCommitPushStopV1,
  type CommitPushCheckedTreeV1,
} from "../utils/commitPushStopCauseV1";
import { computeCommandIdentityV1, computeTreeFingerprintV1 } from "../utils/publishChecksFreshness";
import {
  ensureTaskRunsDirectoryV1,
  ensureWorkflowTaskFolderRootV1,
  getVerifiedTaskBindingIdV1,
  getWorkflowFileStoreV1,
} from "../services/workflowRuntimeServicesV1";
import { readChatDocumentIdentityV1 } from "../utils/chatHistoryStore";
import { ActionCorrelationV1, allocateHex128IdV1, InteractionIdV1, OperationIdV1 } from "../types/actionCorrelationV1";
import {
  createProductionTaskActionCoordinatorV1,
  getProductionActionConversationOrchestratorV1,
  invokeLifecycleRowV1,
} from "../actions/productionTaskActionRuntimeV1";
import {
  COMMIT_PUSH_METADATA_ACTION_KEY_V1,
  CommitPushMetadataActionInputV1,
} from "../actions/rows/commitPushMetadataRowV1";
import { NEXT_STAGE_ACTION_KEY_V1 } from "../actions/rows/nextStageRowV1";
import { MARK_TASK_DONE_ACTION_KEY_V1 } from "../actions/rows/markTaskDoneRowV1";
import { COMMIT_PUSH_ACTION_KEY_V1, CommitPushServicesV1 } from "../actions/rows/commitPushRowV1";
import { deriveTaskBindingV1 } from "../types/taskBindingV1";
import { ChatInteractionRefV1, ChatInteractionResumeResultV1, ChatViewProvider } from "../views/chatView";
import {
  acquireEarlyWorkAdmissionForCandidatePathV1,
  acquireWorkAdmissionV1,
  beginTargetResolutionV1,
  describeTargetResolutionUnprotectedRootsV1,
  describeTargetResolutionWriteFailureV1,
  endTargetResolutionV1,
  WorkAdmissionHandleV1,
  WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1,
  createSafeAdmissionReleaseStateV1,
  deriveAdmissionReleaseTriggerV1,
  recordAdmissionReleaseTriggerV1,
  requestSafeAdmissionReleaseV1,
  trySafeAdmissionReleaseV1,
} from "../state/workAdmissionV1";
import { describeWorkAdmissionRefusalForUserV1 } from "../utils/busyAdmissionTextV1";
import { offerBusyRefusalChoicesOnceV1 } from "../utils/busyRefusalChoicesV1";
import { TaskActionOutcomeV1 } from "../types/taskActionOutcomeV1";
import { describeResumeNotSettledV1 } from "../utils/storedAnswerResumeV1";
import { createAdmissionHeldNotifierV1 } from "./releaseStuckAdmissionMarkers";
import {
  reconcileWatchdogPauseAgainstAdmissionV1,
  WorkAdmissionPauseReconciliationV1,
} from "../state/workAdmissionReconciliationV1";
import { isEffectivelyPausedV1, resolveEffectiveStageTaskStatusV1 } from "../state/effectivePauseStatusV1";
import { resolveTaskRootCandidates } from "../utils/taskRoot";
import { buildFullListConfirmMessageV1 } from "../utils/commitPushFullListV1";
import { describeTaskActionFailureV1 } from "../utils/taskActionOutcomeTextV1";
import {
  buildTaskHeldRefusalMessageV1,
  reportTaskHeldRefusalV1,
  showTaskHeldRefusalWarningV1,
} from "../utils/taskHeldRefusalNoticeV1";

/**
 * chat1 Steps 18 and 19: report a lifecycle row refused because another action holds the task, as the
 * one holder warning, and settle the composite's operation as `refused` so its end entry is not a
 * second message. Returns false for any other outcome.
 */
function reportCompleteCommitPushHeldV1(
  outcome: TaskActionOutcomeV1,
  resolvedTask: ResolvedTaskContext,
  op: TaskOperationHandle
): boolean {
  return reportTaskHeldRefusalV1({
    outcome,
    taskFolderPath: resolvedTask.taskFolderPath,
    canonicalId: resolvedTask.canonicalId,
    progress: resolvedTask.progress,
    folderName: resolvedTask.folderName,
    op,
    attemptedAction: "Complete, Commit and Push",
    attemptedVerb: "complete and commit",
  });
}

/**
 * A pending `commitPushMetadata.v1` Chat interaction being explicitly
 * resumed (plan §10.2 point 5). Threaded privately through
 * `reviewCommitPushMessageV1` into `reviewCommitMessage`/`resumeCommitMessage`
 * so the metadata attempt (`coordinator.resumeAction`) runs as part of THIS
 * fresh operation's own token acquisition, index/privacy checks, and lint —
 * never generated ahead of that validation. `onSettled` reports the
 * interaction's terminal settlement (or a failure reason) back to
 * `resumeCommitPushMetadataInteractionV1`'s caller exactly once. Never set by
 * UI surfaces; only that function constructs one.
 */
interface CommitPushMetadataResumeRequestV1 {
  ref: ChatInteractionRefV1;
  resumeIdempotencyId: string;
  onSettled: (result: ChatInteractionResumeResultV1) => void;
}

/**
 * Accepted argument shapes for commitAndPushTask.
 * - Tree-view task node passes { task: IncompleteTask }
 * - Resolver-aware callers pass { canonicalId?, taskFolderPath? }
 */
export type CommitAndPushTaskArg =
  | { task?: IncompleteTask; resumeInteraction?: CommitPushMetadataResumeRequestV1 }
  | { canonicalId?: string; taskFolderPath?: string; resumeInteraction?: CommitPushMetadataResumeRequestV1 };

function extractResumeInteraction(
  node: CommitAndPushTaskArg | undefined
): CommitPushMetadataResumeRequestV1 | undefined {
  return node && typeof node === "object" && "resumeInteraction" in node
    ? node.resumeInteraction
    : undefined;
}

/**
 * Normalize a command argument into the shape resolveTaskContext expects.
 */
function normalizeArg(node: CommitAndPushTaskArg | undefined): {
  canonicalId?: string;
  taskFolderPath?: string;
} | undefined {
  if (!node) {
    return undefined;
  }

  if ("task" in node && node.task) {
    return { taskFolderPath: node.task.folderUri.fsPath };
  }

  const n = node as { canonicalId?: string; taskFolderPath?: string };
  const hasExplicit = !!(n.canonicalId || n.taskFolderPath);
  return hasExplicit
    ? { canonicalId: n.canonicalId, taskFolderPath: n.taskFolderPath }
    : undefined;
}

/**
 * Synchronously extract a task folder path from `explicitArg`, when the
 * shape carries one directly — mirrors `runLintingFixes.ts`'s
 * `extractSynchronousLintingFolderPathV1` (v1 fixes item 1, Part 1a,
 * "publish/complete actions" route). Commit and Push's own setup — index/
 * privacy checks, lint, staging-scope resolution, and (via
 * `buildCommitMessage`) a real AI commit-message generation run — can take
 * long enough for the watchdog sweep to observe an `active` task with
 * nothing durable yet recorded, the same setup-phase race Part 1a closes for
 * the other stage actions. Neither `invokeLifecycleRowV1` nor the
 * `taskActionCoordinatorV1` it routes through opens a `roundLedger` row for
 * this action (that coordinator never touches `roundLedger` at all — see its
 * own header notes), so this command must register admission itself rather
 * than relying on an exemption a caller elsewhere already gets for free.
 */
function extractSynchronousCommitPushFolderPathV1(node: CommitAndPushTaskArg | undefined): string | undefined {
  if (!node) {
    return undefined;
  }
  if ("task" in node && node.task) {
    return node.task.folderUri.fsPath;
  }
  const n = node as { canonicalId?: string; taskFolderPath?: string };
  return n.taskFolderPath;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Lazily-created singleton output channel used for the full file-list debug
 * surface in the commit-and-push flow. Cleared before each use.
 *
 * Name is pinned: "Ensemble: Commit Preview"
 */
let commitPreviewChannel: vscode.OutputChannel | undefined;
function getCommitPreviewChannel(): vscode.OutputChannel {
  if (!commitPreviewChannel) {
    commitPreviewChannel = vscode.window.createOutputChannel(
      "Ensemble: Commit Preview"
    );
  }
  return commitPreviewChannel;
}

/**
 * Render a repo-relative path for display in modal dialogs and the output
 * channel. Uses JSON string-escaping so quotes, backslashes, tabs, and
 * newlines render losslessly and reversibly.
 *
 * e.g.  src/foo.ts  →  src/foo.ts
 *       a "b".ts    →  "a \"b\".ts"
 */
function renderPath(repoRelativePath: string): string {
  // JSON.stringify adds surrounding quotes and escapes special chars.
  // We only want the escaping, not the outer quotes, unless there are
  // characters that need escaping.
  const json = JSON.stringify(repoRelativePath);
  // If the path contains any character that JSON needed to escape,
  // keep the quoted form; otherwise return the bare path.
  if (json === `"${repoRelativePath}"`) {
    return repoRelativePath;
  }
  return json;
}

/**
 * Check if a file path is inside a folder.
 * Uses proper path boundary checking to avoid false positives.
 * Case normalization is applied on Windows only for drive-letter compatibility.
 */
function isFileInFolder(filePath: string, folderPath: string): boolean {
  // Normalize separators first
  const normalizedFilePath = filePath.replace(/\\/g, "/");
  const normalizedFolderPath = folderPath.replace(/\\/g, "/");

  // Apply case normalization on Windows only
  const isCaseSensitive = process.platform !== "win32";
  const compareFilePath = isCaseSensitive
    ? normalizedFilePath
    : normalizedFilePath.toLowerCase();
  const compareFolderPath = isCaseSensitive
    ? normalizedFolderPath
    : normalizedFolderPath.toLowerCase();

  // Ensure folder path ends with separator for boundary-safe comparison
  const folderPathWithSeparator = compareFolderPath.endsWith("/")
    ? compareFolderPath
    : compareFolderPath + "/";

  return compareFilePath.startsWith(folderPathWithSeparator) ||
         compareFilePath === compareFolderPath;
}

/**
 * Ask one Commit & Push confirmation in the task chat instead of a pop-up
 * (owner rule 2026-09-29: everything Ensemble asks is asked in chat, with
 * its own controls). The caller is already awaiting the answer in-process,
 * so `awaitWorkflowDecisionAnswerV1` keeps the existing control flow —
 * every branch below still runs in this same command invocation. A
 * dismissal (or a run with no chat available) is the same "declined"
 * outcome the old dismissed modal produced, so nothing is ever staged,
 * committed, or pushed on a missing answer.
 */
const COMMIT_PUSH_COMMAND_NAME_V1 = "Commit & Push";
/** bugs5 Step 9: what answering any Commit & Push card unblocks. */
const COMMIT_PUSH_UNBLOCKS_V1 = "the commit and push";
/** bugs5 Step 9: the non-committing choice, worded like other cards' "Not now". */
const COMMIT_PUSH_NOT_NOW_V1 = {
  label: "Not now",
  consequence: "Nothing is staged, committed or pushed. Choose Commit & Push again when you're ready.",
  recordedNext: "stopped; nothing was staged, committed or pushed",
} as const;

async function askCommitPushInChatV1(args: {
  taskFolderUri: vscode.Uri;
  decisionKey: string;
  whatHappened: string;
  whyUserNeeded: string;
  /**
   * `recordedNext` is what the chat's "Recorded" line says the choice does next (bugs5 Step 7):
   * the command itself acts on the answer, so the decision's own effect is `doNothing` and could
   * not say it.
   */
  options: readonly { optionId: string; label: string; consequence: string; recordedNext: string }[];
  recommendation?: { optionId: string; reasoning: string };
  /** What the answer unblocks, in the owner's words ("the commit and push"). */
  detail?: string;
  token?: vscode.CancellationToken;
  /**
   * The answer to assume when no chat is available to ask (no activated extension), so a headless
   * run proceeds as it did before the card existed instead of treating "nobody to ask" as a refusal.
   */
  answerWhenUnavailable?: string;
}): Promise<string | undefined> {
  const stage: TaskStage = "publish";
  let ended: AwaitedDecisionOutcomeV1 | undefined;
  const answer = await awaitWorkflowDecisionAnswerV1(
    {
      decisionKey: args.decisionKey,
      taskCanonicalId: args.taskFolderUri.fsPath,
      stage,
      whatHappened: args.whatHappened,
      whyUserNeeded: args.whyUserNeeded,
      restartGuidance:
        "Commit & Push was interrupted by a reload, so nothing was committed or pushed; choose Commit & Push again.",
      options: args.options.map((option) => ({
        optionId: option.optionId,
        label: option.label,
        resumeKind: "continue" as const,
        consequence: option.consequence,
        recordedNext: option.recordedNext,
        effect: { kind: "doNothing" as const },
      })),
      recommendation: args.recommendation
        ? { kind: "option", optionId: args.recommendation.optionId, reasoning: args.recommendation.reasoning }
        : { kind: "none", reasoning: "The choice is yours." },
      // bugs5 Step 9: Commit & Push is waiting on this answer, so the card is blocking and never
      // "Optional"; it says what the answer unblocks and what Dismiss does.
      gating: {
        holdsTaskPaused: false,
        unblocksProgress: true,
        detail: args.detail ?? COMMIT_PUSH_UNBLOCKS_V1,
        waitingCommand: COMMIT_PUSH_COMMAND_NAME_V1,
        waitingNothingDone: "committed",
      },
    },
    { canonicalId: args.taskFolderUri.fsPath, taskFolderPath: args.taskFolderUri.fsPath, stage },
    args.token,
    (outcome) => {
      ended = outcome;
    },
    // The owner started Commit & Push and may look away while the checks run: the
    // confirmation waits for them instead of being withdrawn unanswered.
    { noTimeout: true }
  );
  // bugs3 Step 17: say what stopped the run. An explicit Cancel is an answer and
  // never reaches here; a timeout, a reload or a dismissal is not the owner
  // cancelling, and the final notice must not claim it was.
  if (answer === undefined && ended?.kind === "unavailable" && args.answerWhenUnavailable !== undefined) {
    return args.answerWhenUnavailable;
  }
  if (answer === undefined && ended !== undefined && (ended.kind === "timedOut" || ended.kind === "interrupted" || ended.kind === "dismissed")) {
    recordCommitPushStopV1(args.taskFolderUri.fsPath, ended.kind, args.decisionKey);
  }
  return answer;
}

/**
 * Review the AI-suggested commit message in the task chat — no editor
 * document, no file to save, and no re-triggering the whole command to see
 * it again. "Regenerate" asks for a different message without restarting
 * staging, PR-description generation, or the earlier file-scope
 * confirmation. Nothing is staged, committed, or pushed until the user picks
 * "Commit & Push" here — cancelling (or dismissing the chat decision) leaves
 * the working tree and index exactly as they were.
 *
 * Returns a discriminated result rather than a bare `string | undefined` so
 * the caller can settle `reviewCommitPushMessageV1`'s result correctly: metadata
 * generation returning structured questions is not the same event as the
 * user explicitly dismissing the confirmation modal, even though both used
 * to collapse into the same `undefined` — the former needs a `questions`
 * outcome carrying the real question's correlation/interactionId (routed to
 * Chat With AI, resumable), the latter a plain `cancelled` outcome (nothing
 * to resume, the user just said no).
 */
type CommitMessageReviewResultV1 =
  | { kind: "confirmed"; message: string }
  | { kind: "questionsPosted"; interactionId: InteractionIdV1; correlation: ActionCorrelationV1 }
  | { kind: "declined" }
  | { kind: "refused" };

async function reviewCommitMessage(
  repoRoot: string,
  taskFolderUri: vscode.Uri,
  taskName: string,
  scopedFiles: string[],
  runArtifactPaths: string[],
  pushDestination: string,
  workspaceUri: vscode.Uri,
  cancellationToken: vscode.CancellationToken,
  taskStatus: string | undefined,
  chatViewProvider?: ChatViewProvider,
  resumeInteraction?: CommitPushMetadataResumeRequestV1,
  /** See `reviewCommitPushMessageV1`'s `coordinatorOperationId` param — passed straight through. */
  coordinatorOperationId?: OperationIdV1,
  /** See `buildCommitMessage`'s matching param — passed straight through to whichever of `buildCommitMessage`/`resumeCommitMessage` this call's `generate()` dispatches to. */
  dispatchProbe?: { coordinatorOutcome?: TaskActionOutcomeV1 }
): Promise<CommitMessageReviewResultV1> {
  const MAX_PREVIEW_FILES = 15;
  const previewFiles = scopedFiles.slice(0, MAX_PREVIEW_FILES);
  const remaining = scopedFiles.length - previewFiles.length;
  const fileList = previewFiles
    .map((f) => {
      const marker = runArtifactPaths.includes(f) ? " ⚠ (run artifact)" : "";
      return `  • ${renderPath(f)}${marker}`;
    })
    .join("\n");
  const moreNote = remaining > 0 ? `\n  … and ${remaining} more file(s)` : "";

  // Plan §10.2 point 4: when metadata generation returns questions, this
  // Commit and Push attempt must end here rather than falling back to a
  // placeholder message the user could unknowingly accept — no modal is
  // shown, the token this attempt holds is released by the caller's
  // outermost finally, and the question itself already reached the user
  // via Chat With AI inside buildCommitMessage.
  //
  // Plan §10.2 point 5: when this attempt was started by an explicit Resume
  // (resumeInteraction set), the FIRST generation call resumes that pending
  // interaction — via coordinator.resumeAction, after this operation's own
  // token acquisition, index/privacy checks, and lint have already run —
  // instead of starting a brand-new attempt from scratch. A resume
  // idempotency ID is single-use, so a later "Regenerate" click (if the
  // resume itself completed) falls back to ordinary fresh generation.
  let resumeAttempted = false;
  const generate = async (): Promise<CommitMessageResultV1> => {
    let result: CommitMessageResultV1;
    if (resumeInteraction && !resumeAttempted) {
      resumeAttempted = true;
      result = await resumeCommitMessage(
        taskFolderUri,
        workspaceUri,
        taskName,
        cancellationToken,
        taskStatus,
        chatViewProvider,
        resumeInteraction,
        coordinatorOperationId,
        dispatchProbe
      );
    } else {
      result = await buildCommitMessage(
        repoRoot,
        taskFolderUri,
        workspaceUri,
        taskName,
        scopedFiles,
        cancellationToken,
        chatViewProvider,
        coordinatorOperationId,
        dispatchProbe
      );
    }
    if (result.kind === "message" && result.standInReason !== undefined) {
      await logCommitMessageStandInV1(taskFolderUri, result);
    }
    if (result.kind === "questionsPosted") {
      NotificationRouter.showWarning(
        `${formatNotificationTaskLabelV1(taskName, taskFolderUri.fsPath)} — Commit and Push needs more information before it can generate a commit message. ` +
          "Answer the question in Chat With AI, then start Commit and Push again."
      );
    }
    return result;
  };

  const generated = await generate();
  if (generated.kind === "refused") {
    return { kind: "refused" };
  }
  if (generated.kind === "questionsPosted") {
    return { kind: "questionsPosted", interactionId: generated.interactionId, correlation: generated.correlation };
  }
  let message = generated.text;
  let standInReason = generated.standInReason;
  for (;;) {
    const standInLine =
      standInReason === undefined
        ? ""
        : `This is a stand-in message. The AI message couldn't be written: ${standInReason}. Regenerate tries again.\n\n`;
    const confirmText =
      `${formatNotificationTaskLabelV1(taskName, taskFolderUri.fsPath)}\n\n` +
      `Commit message:\n\n${message}\n\n` +
      standInLine +
      `Files (${scopedFiles.length} total):\n${fileList}${moreNote}\n\n` +
      `Destination: ${pushDestination}`;
    const choice = await askCommitPushInChatV1({
      taskFolderUri,
      decisionKey: "commitPushReviewMessage",
      whatHappened: confirmText,
      whyUserNeeded:
        "Nothing is staged, committed, or pushed until you confirm this message and file list.",
      options: [
        {
          optionId: "commitAndPush",
          label: "Commit & Push",
          consequence: "Commits these files with this message and pushes the branch.",
          recordedNext: "committing with this message and pushing now",
        },
        {
          optionId: "regenerate",
          label: "Regenerate",
          consequence: "Asks the configured model for a different commit message; nothing is committed.",
          recordedNext: "asking for a different commit message; the confirmation is offered again",
        },
        {
          optionId: "cancel",
          ...COMMIT_PUSH_NOT_NOW_V1,
        },
      ],
      recommendation: {
        optionId: "commitAndPush",
        reasoning:
          standInReason === undefined
            ? "Use this message if it describes the change accurately."
            : "The right files are committed either way. Regenerate asks for a message written from the change.",
      },
      token: cancellationToken,
    });
    if (choice === "regenerate") {
      const regenerated = await generate();
      if (regenerated.kind === "refused") {
        return { kind: "refused" };
      }
      if (regenerated.kind === "questionsPosted") {
        return { kind: "questionsPosted", interactionId: regenerated.interactionId, correlation: regenerated.correlation };
      }
      message = regenerated.text;
      standInReason = regenerated.standInReason;
      continue;
    }
    if (choice === "commitAndPush") {
      return { kind: "confirmed", message };
    }
    return { kind: "declined" };
  }
}

/**
 * Generate a suggested structured commit message, using whichever model is
 * actually configured for the Publish stage. Copilot models get a direct
 * chat-completion call; CLI providers (Claude Code, Codex, …) have no simple
 * text-completion surface, so they run through the same text-only agentic
 * runner stage chat uses (runner.run to a run-log file, no edit permissions),
 * with the run recorded as a normal Publish-stage run log. Falls back to a
 * deterministic subject only when no model is configured, the resolved
 * runner is unavailable, or the run fails/returns nothing usable. The caller
 * always shows this suggestion to the user for review/edit/accept before it
 * is ever committed.
 */
type CommitMessageResultV1 =
  | { kind: "refused" }
  /** `standInReason` is set when `text` is the stand-in, saying why the AI message couldn't be written. */
  | { kind: "message"; text: string; standInReason?: string; standInOperationId?: string }
  | { kind: "questionsPosted"; interactionId: InteractionIdV1; correlation: ActionCorrelationV1 };

/**
 * Item 2 / Step 57a completion fix (review, 2026-09-29): record a
 * `commitPushMetadata.v1` invocation's outcome onto the shared `dispatchProbe`
 * object `reviewCommitMessage`'s confirmation loop threads through every
 * `generate()` call — the initial attempt AND every "Regenerate" click.
 * STICKY once a timeout/cancellation trigger is recorded: a later,
 * successful Regenerate attempt must never erase an EARLIER invocation's
 * terminal trigger, because that earlier invocation's process may still be
 * `stillRunning`/`unconfirmedSpawn` even though the user has since moved on
 * to a fresh generation that happened to complete. Without this, the single
 * mutable slot both call sites used to write unconditionally would let the
 * last call's "completed" outcome mask an earlier deadline/cancellation,
 * losing the `heldAfterTimeoutV1` trigger `invokeCommitPushRowV1`'s caller
 * needs for safe admission release.
 */
function recordCommitMetadataDispatchProbeOutcomeV1(
  dispatchProbe: { coordinatorOutcome?: TaskActionOutcomeV1 } | undefined,
  outcome: TaskActionOutcomeV1
): void {
  if (!dispatchProbe) {
    return;
  }
  if (dispatchProbe.coordinatorOutcome && deriveAdmissionReleaseTriggerV1(dispatchProbe.coordinatorOutcome)) {
    return;
  }
  dispatchProbe.coordinatorOutcome = outcome;
}

async function buildCommitMessage(
  repoRoot: string,
  taskFolderUri: vscode.Uri,
  workspaceUri: vscode.Uri,
  taskName: string,
  files: string[],
  cancellationToken: vscode.CancellationToken,
  chatViewProvider?: ChatViewProvider,
  /** See `reviewCommitPushMessageV1`'s `coordinatorOperationId` param — passed straight through. */
  coordinatorOperationId?: OperationIdV1,
  /**
   * Item 2 / Step 57a (review fix, 2026-09-29): this CHILD `commitPushMetadata.v1`
   * invocation's own outcome, read back so the top-level `invokeCommitPushRowV1`
   * caller can tell a deadline/cancellation here apart from the row's own
   * "completed" outcome — the `try`/`catch` below silently falls back to the
   * deterministic `fallback` subject on ANY non-"completed"/"questions"
   * outcome, including a timeout or cancellation whose process may still be
   * running, so the top-level result alone can no longer be trusted for
   * release safety once that happens. See `reviewCommitPushMessageV1`'s
   * matching param. Recorded via `recordCommitMetadataDispatchProbeOutcomeV1`
   * (sticky once a trigger is recorded), not written directly — this same
   * object is shared across every "Regenerate" attempt in the caller's
   * confirmation loop.
   */
  dispatchProbe?: { coordinatorOutcome?: TaskActionOutcomeV1 }
): Promise<CommitMessageResultV1> {
  if (isLegacyAiRouteDisabledV0("commitPushMetadata.v1")) {
    return standInCommitMessageV1(taskName, "the AI commit message is switched off");
  }
  // A viewer window never runs AI, so the runner writes the message. Before every local check:
  // the viewer needs no Publish model of its own.
  if (isViewerHostV1()) {
    return requestCommitMessageFromRunnerV1(taskFolderUri, taskName, files, cancellationToken);
  }

  const requested = await requestCommitMessageV1({
    repoRoot,
    taskFolderUri,
    workspaceUri,
    taskName,
    files,
    cancellationToken,
    parentOperationId: coordinatorOperationId,
    onOutcome: (outcome) => recordCommitMetadataDispatchProbeOutcomeV1(dispatchProbe, outcome),
  });
  if (requested.kind === "written") {
    return { kind: "message", text: composeCommitMessageV1(requested.subject, requested.body) };
  }
  if (requested.kind === "failed") {
    return standInCommitMessageV1(taskName, requested.reason, requested.operationId);
  }

  const outcome = requested.outcome;
  if (!chatViewProvider) {
    return standInCommitMessageV1(taskName, QUESTION_INSTEAD_OF_MESSAGE_V1, outcome.correlation.operationId);
  }
  try {
    // Plan §6.1/§10.2 point 4: structured questions route to Chat With
    // AI, never silently dropped, and this attempt ends here instead of
    // falling back to a placeholder message the caller could commit
    // without realizing clarification was needed. Answering/Resuming in
    // Chat completes a linked replacement operation (resumeSemantics:
    // "replacementOperation") and notifies the user to start a fresh
    // Commit and Push, seeded with the resumed message, once it's ready.
    const orchestrator = getProductionActionConversationOrchestratorV1();
    const record = await orchestrator.getRecord({
      operationId: outcome.correlation.operationId,
      interactionId: outcome.interactionId,
      taskBindingId: outcome.correlation.taskBindingId,
      chatDocumentId: outcome.correlation.chatDocumentId,
      sourceAttemptId: outcome.correlation.attemptId,
    });
    if (record) {
      await chatViewProvider.askInteraction({
        canonicalId: taskFolderUri.fsPath,
        taskFolderPath: taskFolderUri.fsPath,
        stage: record.stage,
        taskName,
        interactionId: record.interactionId,
        operationId: record.correlation.operationId,
        actionKey: record.correlation.actionKey,
        sourceAttemptId: record.correlation.attemptId,
        // safe: this call site only loads a record already known (via a
        // "questions" outcome or an existing unresolved interaction) to
        // carry posted questions — never invocationPending.
        questions: record.questions!,
        binding: {
          taskBindingId: record.correlation.taskBindingId,
          chatDocumentId: record.correlation.chatDocumentId,
        },
      });
    }
    return { kind: "questionsPosted", interactionId: outcome.interactionId, correlation: outcome.correlation };
  } catch (error) {
    return standInCommitMessageV1(
      taskName,
      `the model's question couldn't be shown: ${getErrorMessage(error)}`,
      outcome.correlation.operationId
    );
  }
}

const QUESTION_INSTEAD_OF_MESSAGE_V1 = "the model asked a question instead of writing a message";

/** The one stand-in message, with why it stands in. */
function standInCommitMessageV1(
  taskName: string,
  reason: string,
  operationId?: string
): Extract<CommitMessageResultV1, { kind: "message" }> {
  return {
    kind: "message",
    text: `chore: complete ${taskName} changes for publish`.slice(0, 72),
    standInReason: reason.replace(/\s+/g, " ").trim().replace(/\.+$/, ""),
    ...(operationId !== undefined ? { standInOperationId: operationId } : {}),
  };
}

function composeCommitMessageV1(subject: string, body: string): string {
  return body ? `${subject}\n\n${body}` : subject;
}

/** Why a metadata outcome that wrote no message wrote none. */
function describeNoCommitMessageV1(outcome: TaskActionOutcomeV1): string {
  if (outcome.kind === "cancelled") {
    return "the request was cancelled";
  }
  if (outcome.kind === "questions") {
    return QUESTION_INSTEAD_OF_MESSAGE_V1;
  }
  return describeTaskActionFailureV1(outcome);
}

function outcomeOperationIdV1(outcome: TaskActionOutcomeV1): string | undefined {
  return (outcome as { correlation?: { operationId?: string } }).correlation?.operationId;
}

type CommitMessageRequestResultV1 =
  | { kind: "written"; subject: string; body: string }
  | { kind: "failed"; reason: string; operationId?: string }
  | { kind: "questions"; outcome: Extract<TaskActionOutcomeV1, { kind: "questions" }> };

/**
 * Ask the Publish stage's model for a commit message about `files`, in this window. Shared by the
 * local path and the handler that answers a viewer's request, so both write
 * `runs/commit-metadata-<time>.json` the same way. Never throws.
 */
async function requestCommitMessageV1(args: {
  repoRoot: string;
  taskFolderUri: vscode.Uri;
  workspaceUri: vscode.Uri;
  taskName: string;
  files: string[];
  cancellationToken: vscode.CancellationToken;
  parentOperationId?: OperationIdV1;
  onOutcome?: (outcome: TaskActionOutcomeV1) => void;
}): Promise<CommitMessageRequestResultV1> {
  const { repoRoot, taskFolderUri, workspaceUri, taskName, files, cancellationToken } = args;
  let diffError: string | undefined;
  let operationId: string | undefined;
  const failed = (reason: string): CommitMessageRequestResultV1 => ({
    kind: "failed",
    reason: diffError === undefined ? reason : `${reason} (the diff couldn't be read either: ${diffError})`,
    ...(operationId !== undefined ? { operationId } : {}),
  });

  let diffText = "";
  try {
    const diff = await runGitCommand(repoRoot, "diff", ["HEAD", "--no-color", "--", ...files]);
    diffText = diff.stdout;
  } catch (error) {
    // diffText stays empty: the model is still asked, and a later failure names this one too.
    diffError = getErrorMessage(error);
  }

  const commitMessageInstructions =
    "Write a git commit message for the diff below, in standard subject-plus-body form, using the Conventional Commits format:\n" +
    "- Line 1 (subject): must follow `type(scope): summary` (scope is optional — omit the parentheses entirely when there is no clear scope); `type` must be exactly one of feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert; the summary is imperative mood, describing the feature-level intent or behavior of the change (what it does and why), not abstract planning language; no quotes, no trailing period; the entire subject line (including the type/scope prefix) must be at most 72 characters.\n" +
    "- For a non-trivial change, follow with a blank line and a short body (2-6 plain-text lines, wrapped at ~72 characters) explaining the intent behind the change — what problem it solves or what capability it adds — in terms of behavior, not implementation mechanics.\n" +
    "- Never render the subject or body as a list or enumeration of changed files or filenames — the diff already shows exactly what changed; describe what the change accomplishes instead.\n" +
    "- For a trivial change, return the subject line alone.\n" +
    "Return only the commit message — no markdown fences, no commentary.\n\n";

  try {
    const { modelId } = await resolveFreshModelForStage(taskFolderUri, "publish");
    if (!modelId) return failed("no model is set up for the Publish stage");

    const rootId = ensureWorkflowTaskFolderRootV1(taskFolderUri.fsPath);
    const verifiedBindingId = getVerifiedTaskBindingIdV1(rootId);
    if (!verifiedBindingId) return failed("this task's ownership couldn't be verified");
    // commitPushMetadata.v1 promotes into runs/ through createFileExclusive,
    // which never creates missing parents (see ensureTaskRunsDirectoryV1).
    // A task reaching Publish has effectively always run a stage that
    // created runs/ already, so this has never actually bitten here — but
    // the write has no business depending on that, and the same omission
    // did break Rename Task with AI outright.
    if (!(await ensureTaskRunsDirectoryV1(rootId))) return failed("the task's runs/ folder couldn't be created");

    const chatIdentity = await readChatDocumentIdentityV1(taskFolderUri.fsPath, taskFolderUri.fsPath);
    const chatDocumentId = chatIdentity?.documentId ?? allocateHex128IdV1();

    const coordinator = createProductionTaskActionCoordinatorV1({
      workspaceCwd: workspaceUri.fsPath,
      resolveStagePrimaryModel: () => ({ modelId, stage: "publish" }),
      taskDisplayName: taskName,
      taskFolderPath: taskFolderUri.fsPath,
    });

    const targetLocator = { rootId, relativePath: `runs/commit-metadata-${Date.now()}.json` };
    const validatedInput: CommitPushMetadataActionInputV1 = {
      prompt: commitMessageInstructions + diffText.slice(0, 12000),
      targetLocator,
    };

    const outcome = await coordinator.executeAction({
      actionKey: COMMIT_PUSH_METADATA_ACTION_KEY_V1,
      taskBinding: { taskBindingId: verifiedBindingId, chatDocumentId },
      taskStatus: "active",
      taskStage: "publish",
      rawInput: validatedInput,
      cancellationToken,
      // Opens a CHILD lease on this same task binding instead of
      // self-deadlocking against commitPush.v1's own held lease (see
      // commitPushRowV1.ts and TaskActionRequestV1.parentOperationId).
      parentOperationId: args.parentOperationId,
    });
    args.onOutcome?.(outcome);
    operationId = outcomeOperationIdV1(outcome);

    if (outcome.kind === "questions") {
      return { kind: "questions", outcome };
    }
    if (outcome.kind !== "completed") {
      return failed(describeNoCommitMessageV1(outcome));
    }
    const readResult = await getWorkflowFileStoreV1().readFileBounded(targetLocator, 64 * 1024);
    if (readResult.kind !== "ok") {
      return failed(`the model's answer couldn't be read (${readResult.kind})`);
    }
    const parsed = JSON.parse(readResult.value.bytes.toString("utf8")) as { subject?: string; body?: string };
    if (!parsed.subject) {
      return failed("the model's answer couldn't be read (it has no subject)");
    }
    return { kind: "written", subject: parsed.subject.trim(), body: parsed.body ? parsed.body.trim() : "" };
  } catch (error) {
    return failed(getErrorMessage(error));
  }
}

/**
 * A viewer's commit message: the runner writes it, and this window keeps the confirmation, the
 * commit and the push. Every way of not getting one is a stand-in with its reason.
 */
async function requestCommitMessageFromRunnerV1(
  taskFolderUri: vscode.Uri,
  taskName: string,
  files: string[],
  cancellationToken: vscode.CancellationToken
): Promise<CommitMessageResultV1> {
  const standIn = (reason: string): CommitMessageResultV1 => standInCommitMessageV1(taskName, reason);
  if (files.length > MAX_RELAYED_COMMIT_MESSAGE_FILES_V1) {
    return standIn("the change has too many files to send to the runner");
  }
  if (cancellationToken.isCancellationRequested) {
    return standIn("the request was cancelled");
  }
  let listener: vscode.Disposable | undefined;
  try {
    const cancelled = new Promise<undefined>((resolve) => {
      listener = cancellationToken.onCancellationRequested(() => resolve(undefined));
    });
    const forwarded = await Promise.race([
      forwardToRunnerV1(WRITE_COMMIT_MESSAGE_COMMAND_V1, taskFolderUri.fsPath, { files }),
      cancelled,
    ]);
    if (forwarded === undefined) {
      return standIn("the request was cancelled");
    }
    if (!forwarded.ok) {
      // Only a window with no forwarder yet fails without saying why.
      const reason = forwarded.reason ?? "this window has no connection to the runner yet";
      return standIn(
        reason.includes("cannot be run through the relay")
          ? "the runner refused the command (it may be running an older version)"
          : `the runner didn't write it: ${reason}`
      );
    }
    const result = (forwarded.result ?? {}) as { subject?: unknown; body?: unknown; reason?: unknown };
    if (typeof result.reason === "string" && result.reason.trim().length > 0) {
      return standIn(result.reason);
    }
    // An empty body is a subject-only message, which the model is asked to return for a trivial change.
    const subject = typeof result.subject === "string" ? result.subject.trim() : "";
    if (subject.length === 0 || subject.length > 72 || typeof result.body !== "string") {
      return standIn("the runner's answer wasn't a usable commit message");
    }
    return { kind: "message", text: composeCommitMessageV1(subject, result.body.trim()) };
  } catch (error) {
    return standIn(`the runner couldn't be asked: ${getErrorMessage(error)}`);
  } finally {
    listener?.dispose();
  }
}

/**
 * The runner's side of a viewer's commit message request. It only writes the message: it never
 * stages, commits or pushes. It takes no work admission of its own (the viewer's Commit & Push
 * already holds the task's) and passes no `parentOperationId` (leases are per window, and this
 * window doesn't know the viewer's operation).
 *
 * @internal exported for testing
 */
export async function writeCommitMessageForViewerV1(
  inventory: TaskInventory,
  arg: { canonicalId?: string; taskFolderPath?: string; files?: unknown } | undefined
): Promise<{ subject: string; body: string } | { reason: string }> {
  assertLegacyAiRouteAllowedV0("commitPushMetadata.v1");
  try {
    if (!arg?.taskFolderPath) {
      return { reason: "the request named no task" };
    }
    const resolvedTask = await resolveTaskContext(
      inventory,
      { canonicalId: arg.canonicalId, taskFolderPath: arg.taskFolderPath },
      { allowPaused: true }
    );
    if (!resolvedTask) {
      return { reason: "the runner doesn't know this task" };
    }
    const repoRoot = await resolveGitRepo(resolvedTask.taskFolderPath);
    if (!repoRoot) {
      return { reason: "the runner found no git repository for this task" };
    }
    const sent = Array.isArray(arg.files) ? arg.files.filter((f): f is string => typeof f === "string") : [];
    const files = stripSensitiveTaskFiles(sent, repoRoot, resolvedTask.taskFolderPath);
    // With no paths, `git diff HEAD --` would cover the whole tree.
    if (files.length === 0) {
      return { reason: "no files were sent to write a message about" };
    }
    const taskFolderUri = vscode.Uri.file(resolvedTask.taskFolderPath);
    const taskName = await resolveTaskTitle(taskFolderUri, resolvedTask.folderName, resolvedTask.progress);
    const cancellation = new vscode.CancellationTokenSource();
    try {
      const requested = await requestCommitMessageV1({
        repoRoot,
        taskFolderUri,
        workspaceUri: resolvedTask.workspaceFolder ?? taskFolderUri,
        taskName,
        files,
        cancellationToken: cancellation.token,
      });
      if (requested.kind === "written") {
        return { subject: requested.subject, body: requested.body };
      }
      if (requested.kind === "failed") {
        return { reason: requested.reason };
      }
      // Nobody can answer a question asked here: settle it rather than leave it open.
      const { correlation, interactionId } = requested.outcome;
      await getProductionActionConversationOrchestratorV1().cancel({
        operationId: correlation.operationId,
        interactionId,
        taskBindingId: correlation.taskBindingId,
        chatDocumentId: correlation.chatDocumentId,
        sourceAttemptId: correlation.attemptId,
      });
      return { reason: QUESTION_INSTEAD_OF_MESSAGE_V1 };
    } finally {
      cancellation.dispose();
    }
  } catch (error) {
    return { reason: getErrorMessage(error) };
  }
}

/** Put a stand-in's reason in the task's run log. A failed write never stops the commit. */
async function logCommitMessageStandInV1(
  taskFolderUri: vscode.Uri,
  result: Extract<CommitMessageResultV1, { kind: "message" }>
): Promise<void> {
  try {
    await writeRunLog(
      taskFolderUri,
      "commit-message",
      "publish",
      "# Commit message stand-in\n\n" +
        `Reason: ${result.standInReason}\n` +
        `Window role: ${resolveEnsembleHostRoleV1()}\n\n` +
        `Stand-in message:\n\n${result.text}\n`,
      result.standInOperationId !== undefined ? { operationId: result.standInOperationId } : undefined
    );
  } catch (error) {
    console.warn("Could not write the commit message stand-in log", error);
  }
}

/**
 * Resume a pending `commitPushMetadata.v1` Chat interaction as part of THIS
 * (already token-acquired, already index/lint-validated) Commit and Push
 * attempt, instead of generating fresh content. Calls `resumeInteraction`'s
 * `onSettled` exactly once, on every path, so the caller that kicked off
 * this whole attempt (`resumeCommitPushMetadataInteractionV1`) always learns
 * the outcome even when this attempt goes on to fail, get cancelled, or have
 * its result declined in the modal preview.
 */
async function resumeCommitMessage(
  taskFolderUri: vscode.Uri,
  workspaceUri: vscode.Uri,
  taskName: string,
  cancellationToken: vscode.CancellationToken,
  taskStatus: string | undefined,
  chatViewProvider: ChatViewProvider | undefined,
  resumeInteraction: CommitPushMetadataResumeRequestV1,
  /** See `reviewCommitPushMessageV1`'s `coordinatorOperationId` param — passed straight through. */
  coordinatorOperationId?: OperationIdV1,
  /** See `buildCommitMessage`'s matching param — this function's own CHILD `commitPushMetadata.v1` resume outcome. */
  dispatchProbe?: { coordinatorOutcome?: TaskActionOutcomeV1 }
): Promise<CommitMessageResultV1> {
  const { ref, resumeIdempotencyId, onSettled } = resumeInteraction;

  const model = await resolveFreshModelForStage(taskFolderUri, "publish");
  if (!model.modelId) {
    onSettled({ ok: false, reason: "no model is configured for publish stage" });
    return standInCommitMessageV1(taskName, "no model is set up for the Publish stage");
  }
  const modelId = model.modelId;
  const coordinator = createProductionTaskActionCoordinatorV1({
    workspaceCwd: workspaceUri.fsPath,
    resolveStagePrimaryModel: () => ({ modelId, stage: "publish" }),
    taskDisplayName: taskName,
    taskFolderPath: taskFolderUri.fsPath,
  });
  const orchestrator = getProductionActionConversationOrchestratorV1();

  const interactionRef = {
    operationId: ref.operationId,
    interactionId: ref.interactionId,
    taskBindingId: ref.taskBindingId,
    chatDocumentId: ref.chatDocumentId,
    sourceAttemptId: ref.sourceAttemptId,
  };

  const outcome = await coordinator.resumeAction({
    interaction: interactionRef,
    taskBinding: { taskBindingId: ref.taskBindingId, chatDocumentId: ref.chatDocumentId },
    taskStatus: taskStatus ?? "active",
    taskStage: "publish",
    resumeIdempotencyId,
    cancellationToken,
    // Same nested-lease reasoning as buildCommitMessage's executeAction call:
    // this fresh commitPush.v1 invocation's own operationId, so this nested
    // commitPushMetadata.v1 Resume opens a CHILD lease instead of
    // self-deadlocking against the lease this row's own execute holds.
    parentOperationId: coordinatorOperationId,
  });
  recordCommitMetadataDispatchProbeOutcomeV1(dispatchProbe, outcome);

  // v1 fixes item 24: the saved question already reads "settled" from the Resume that used it, so the
  // refusal itself decides. No confirmation and no commit for this attempt.
  if (outcome.kind === "failed" && outcome.code === "interactionAlreadySettled") {
    onSettled({ ok: false, reason: "This question was already answered and used. Start Commit & Push again." });
    return { kind: "refused" };
  }

  if (outcome.kind === "questions" && chatViewProvider) {
    const record = await orchestrator.getRecord(interactionRef);
    if (record) {
      await chatViewProvider.askInteraction({
        canonicalId: taskFolderUri.fsPath,
        taskFolderPath: taskFolderUri.fsPath,
        stage: record.stage,
        taskName,
        interactionId: record.interactionId,
        operationId: record.correlation.operationId,
        actionKey: record.correlation.actionKey,
        sourceAttemptId: record.correlation.attemptId,
        // safe: see the other askInteraction call site's comment above.
        questions: record.questions!,
        binding: {
          taskBindingId: record.correlation.taskBindingId,
          chatDocumentId: record.correlation.chatDocumentId,
        },
      });
    }
  }

  const after = await orchestrator.loadInteraction(interactionRef);
  const settlement =
    after.kind === "ok" &&
    after.record.state === "settled" &&
    (after.record.settlement === "resumed" || after.record.settlement === "supersededByReplacementOperation")
      ? after.record.settlement
      : undefined;

  if (settlement === undefined) {
    onSettled({ ok: false, reason: `Resume did not settle the interaction: ${describeResumeNotSettledV1(outcome)}` });
    return outcome.kind === "questions"
      ? { kind: "questionsPosted", interactionId: outcome.interactionId, correlation: outcome.correlation }
      : standInCommitMessageV1(
          taskName,
          `the saved question couldn't be resumed: ${describeResumeNotSettledV1(outcome)}`,
          outcomeOperationIdV1(outcome)
        );
  }
  onSettled({ ok: true, settlement });

  if (outcome.kind === "questions") {
    return { kind: "questionsPosted", interactionId: outcome.interactionId, correlation: outcome.correlation };
  }

  let unreadable = "";
  if (outcome.kind === "completed" && after.kind === "ok") {
    try {
      const snapshot = JSON.parse(after.record.inputSnapshot.canonicalJson) as {
        targetLocator?: { rootId: string; relativePath: string };
      };
      if (snapshot.targetLocator) {
        const fileStore = getWorkflowFileStoreV1();
        const readResult = await fileStore.readFileBounded(snapshot.targetLocator, 64 * 1024);
        if (readResult.kind === "ok") {
          const parsed = JSON.parse(readResult.value.bytes.toString("utf8")) as {
            subject?: string;
            body?: string;
          };
          if (parsed.subject) {
            return {
              kind: "message",
              text: composeCommitMessageV1(parsed.subject.trim(), parsed.body ? parsed.body.trim() : ""),
            };
          }
        }
      }
    } catch (error) {
      unreadable = `: ${getErrorMessage(error)}`;
    }
  }
  return standInCommitMessageV1(
    taskName,
    outcome.kind === "completed" ? `the model's answer couldn't be read${unreadable}` : describeNoCommitMessageV1(outcome),
    outcomeOperationIdV1(outcome)
  );
}

/**
 * Explicit Resume for a `commitPushMetadata.v1` question (plan §10.2 point
 * 5). This action's row declares `resumeSemantics: "replacementOperation"`
 * (its process-global token was released when the question was first
 * posted, and there is no live modal to feed a message into), so Resume
 * must start a genuinely fresh, linked PUBLIC Commit and Push operation —
 * its own token acquisition, index/privacy checks, and lint — and only run
 * the metadata attempt itself once that validation has passed, inside that
 * fresh operation's own `reviewCommitMessage` step. This function is a thin
 * wrapper around the public `commitAndPushTask` entry point: it never
 * generates metadata ahead of time and never hands off to a separate,
 * later-clicked button.
 */
export async function resumeCommitPushMetadataInteractionV1(
  inventory: TaskInventory,
  chatViewProvider: ChatViewProvider,
  ref: ChatInteractionRefV1,
  resumeIdempotencyId: string,
  currentTaskStore?: CurrentTaskStore,
  extensionContext?: vscode.ExtensionContext
): Promise<ChatInteractionResumeResultV1> {
  const ownedTask = inventory.getTaskByBindingId(ref.taskBindingId);
  if (!ownedTask) {
    return { ok: false, reason: "the task that asked this question could not be found" };
  }

  let settled: ChatInteractionResumeResultV1 | undefined;
  const resumeInteraction: CommitPushMetadataResumeRequestV1 = {
    ref,
    resumeIdempotencyId,
    onSettled: (result) => {
      settled = result;
    },
  };

  const entryOutcome = await commitAndPushTask(
    inventory,
    { taskFolderPath: ownedTask.taskFolderPath, resumeInteraction },
    currentTaskStore,
    undefined,
    extensionContext,
    chatViewProvider
  );

  if (settled) {
    return settled;
  }
  if (entryOutcome && entryOutcome.kind === "duplicateRejected") {
    return {
      ok: false,
      reason: "Commit and Push is already in progress. Please wait for it to finish, then resume again.",
    };
  }
  return {
    ok: false,
    reason: "Commit and Push ended before the metadata attempt could resume. Please try again.",
  };
}

/**
 * Check if there are any changes to commit (optionally scoped to a folder).
 */
async function hasChangesToCommit(
  repoRoot: string,
  scopePath?: string
): Promise<boolean> {
  try {
    const args = ["--porcelain"];
    if (scopePath) {
      args.push("--", scopePath);
    }
    const { stdout } = await runGitCommand(repoRoot, "status", args);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** A single change record from `git status --porcelain=v2 -z`. */
interface PorcelainV2Entry {
  status: string;
  /** Current (destination) path. For renames/copies this is the new path. */
  path: string;
  /** Original path, present only for rename/copy entries. */
  origPath?: string;
}

/**
 * Parse git status --porcelain=v2 -z --untracked-files=all output.
 *
 * Porcelain v2 reports rename/copy changes as a single atomic record
 * (`2 ...`) carrying both the destination path and, as the following
 * NUL-delimited field, the original path — unlike v1, which reports the two
 * endpoints as independent tokens with no structural link between them. That
 * distinction matters here: callers decide inclusion (task-folder scoping,
 * run-artifact exclusion) per record, and a rename must be kept as one unit
 * so both endpoints are staged together rather than a rename being silently
 * split into an orphaned delete on one side of a scope boundary.
 *
 * Record shapes (fields are space-separated; the -z format still uses NUL
 * only to separate whole records, and — for renames only — to separate the
 * trailing origPath from its record):
 *   1 XY sub mH mI mW hH hI path                  (ordinary changed entry)
 *   2 XY sub mH mI mW hH hI X score path\0origPath (rename or copy)
 *   u XY sub m1 m2 m3 mW h1 h2 h3 path             (unmerged)
 *   ? path                                        (untracked)
 *   ! path                                         (ignored)
 */
export function parsePorcelainV2Z(output: string): PorcelainV2Entry[] {
  const tokens = output.split("\0").filter((t) => t.length > 0);
  const results: PorcelainV2Entry[] = [];

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    i++;

    if (token.startsWith("1 ")) {
      const fields = token.split(" ");
      const status = fields[1] ?? "";
      const filePath = fields.slice(8).join(" ");
      if (filePath) results.push({ status, path: filePath });
    } else if (token.startsWith("2 ")) {
      const fields = token.split(" ");
      const status = fields[1] ?? "";
      const filePath = fields.slice(9).join(" ");
      const origPath = i < tokens.length ? tokens[i] : undefined;
      if (origPath !== undefined) i++;
      if (filePath) results.push({ status, path: filePath, origPath });
    } else if (token.startsWith("u ")) {
      const fields = token.split(" ");
      const status = fields[1] ?? "";
      const filePath = fields.slice(10).join(" ");
      if (filePath) results.push({ status, path: filePath });
    } else if (token.startsWith("? ")) {
      results.push({ status: "??", path: token.slice(2) });
    } else if (token.startsWith("! ")) {
      results.push({ status: "!!", path: token.slice(2) });
    }
  }

  return results;
}

/**
 * Chat-transcript basenames (chatHistoryStore.ts). Under the transcript
 * staging policy (Option A — never-stage, non-overridable), these must never
 * be staged by Commit and Push through any path: they are plaintext
 * prompt/response content, unlike run artifacts which can be opted back in.
 */
const SENSITIVE_TASK_FILE_BASENAMES = new Set([
  CHAT_HISTORY_FILENAME,
  CHAT_HISTORY_CORRUPT_FILENAME,
]);

/**
 * Repo-relative path of the task ROOT (the parent directory holding every
 * task folder, e.g. "plans"), not just the current task's own folder. Chat
 * transcripts must be excluded for every task under this root — not only
 * the current one — since default-mode staging would otherwise sweep a
 * sibling task's transcript in as an ordinary "source change" outside this
 * task's own folder. Returns undefined when the task root can't be
 * expressed as a repo-relative path (e.g. configured outside the repo), in
 * which case no entry can match it and sensitivity filtering is a no-op.
 */
function taskRootRelativeFor(repoRoot: string, taskFolderPath: string): string | undefined {
  const taskRoot = path.resolve(taskFolderPath, "..");
  const relative = repoRelativePathV1(repoRoot, taskRoot);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined;
  }
  return relative;
}

function isUnderTaskRoot(entryPath: string, taskRootRelative: string): boolean {
  return (
    taskRootRelative === "" ||
    entryPath === taskRootRelative ||
    entryPath.startsWith(taskRootRelative + "/")
  );
}

/**
 * True when `entryPath` is a chat-transcript file (or its quarantine copy)
 * for some task under `taskRootRelative`. Scoped to the task root so a file
 * that happens to share a transcript's basename elsewhere in the repo is
 * never matched.
 */
function isSensitiveTaskFile(entryPath: string, taskRootRelative: string | undefined): boolean {
  if (taskRootRelative === undefined) return false;
  if (!isUnderTaskRoot(entryPath, taskRootRelative)) return false;
  return SENSITIVE_TASK_FILE_BASENAMES.has(path.basename(entryPath));
}

/**
 * Final gate: strips chat-transcript files — this task's or any sibling
 * task's — from a staging list immediately before it is shown to the user
 * or staged with `git add`. Re-applied here regardless of which path above
 * built `scopedFiles`, catching any entry whose OWN path matches a
 * transcript basename.
 *
 * This is necessarily a basename check over a flat path list, so it cannot
 * by itself catch a transcript renamed to an innocuous destination path
 * (the rename's origin information isn't in this list — it was already
 * discarded when `scopedFiles` was flattened). That case is caught earlier,
 * in `getChangedFiles`, which still has each rename/copy record's origin
 * path available and treats the whole record as sensitive if either
 * endpoint is: see the "destSensitive || origSensitive" check there. Both
 * layers are needed; this one alone is not sufficient for renames.
 */
export function stripSensitiveTaskFiles(
  scopedFiles: string[],
  repoRoot: string,
  taskFolderPath: string
): string[] {
  const taskRootRelative = taskRootRelativeFor(repoRoot, taskFolderPath);
  return scopedFiles.filter((f) => {
    // §2.4 rule 5: private/workflow-control paths (the §2.2 classifier's
    // shape contract — locks, creation-intents, sentinels, atomic temps,
    // chat transcripts by basename, workflow-runtime families) are never
    // staged by this command through any list-building path.
    if (isWorkflowPrivatePathV1(f)) {
      return false;
    }
    return !isSensitiveTaskFile(f, taskRootRelative);
  });
}

/**
 * Read the CURRENT git index (§10.2 step 1 / §2.4 rule 4): every porcelain-v2
 * record whose staged (X) column reports index content — ordinary staged
 * changes, staged renames/copies (both endpoints), staged deletions, and
 * unmerged entries (whose index slots hold conflict content). Untracked and
 * ignored records carry no index content and are excluded.
 */
export async function collectStagedIndexRecordsV1(repoRoot: string): Promise<PorcelainV2Entry[]> {
  // `--untracked-files=no`: untracked entries carry no INDEX content, and
  // enumerating them is unbounded work on large repos (resolveGitRepo can
  // legitimately resolve to a huge ancestor repository) — the index gate
  // needs exactly the staged records.
  const { stdout } = await runGitCommand(repoRoot, "status", [
    "--porcelain=v2",
    "-z",
    "--untracked-files=no",
  ]);
  return parsePorcelainV2Z(stdout).filter((entry) => {
    const stagedColumn = entry.status.charAt(0);
    return stagedColumn !== "" && stagedColumn !== "." && stagedColumn !== "?" && stagedColumn !== "!";
  });
}

/**
 * §2.4's index-content rule over already-staged records: a record is
 * forbidden when EITHER endpoint (destination, or a rename/copy origin) is a
 * private/workflow-control path per the §2.2 classifier, or a chat
 * transcript under the task root. Rename tainting must use both endpoints —
 * a transcript `git mv`'d to an innocuous destination still carries its
 * content into the index. Callers BLOCK on any hit (§2.4 rule 4: content
 * someone already put in the index is refused, never silently dropped) —
 * contrast with `getChangedFiles`, whose exclusions merely OMIT paths from
 * the staging proposals this command builds itself.
 */
export function findForbiddenStagedRecordsV1(
  entries: readonly PorcelainV2Entry[],
  repoRoot: string,
  taskFolderPath: string
): PorcelainV2Entry[] {
  const taskRootRelative = taskRootRelativeFor(repoRoot, taskFolderPath);
  return entries.filter(
    (entry) =>
      isWorkflowPrivatePathV1(entry.path) ||
      (entry.origPath !== undefined && isWorkflowPrivatePathV1(entry.origPath)) ||
      isSensitiveTaskFile(entry.path, taskRootRelative) ||
      (entry.origPath !== undefined && isSensitiveTaskFile(entry.origPath, taskRootRelative))
  );
}

/**
 * Get the list of changed files scoped to the implemented source changes
 * (default mode: everything OUTSIDE the task folder) or the entire repo,
 * task folder included (include-task-folder mode).
 *
 * Returns:
 *  - scopedFiles: files to be staged and shown in the preview
 *  - repoFiles:   all changed files in the repo (for display of what's excluded)
 *  - runArtifactPaths: run-artifact files under the task folder, excluded by
 *    default but eligible for the "Include Run Artifacts" override
 *  - sensitiveFilePaths: chat-transcript files, excluded in EVERY mode
 *    (including includeTaskFolder) — never eligible for that override. A
 *    rename/copy record is classified here using BOTH its endpoints (see the
 *    "destSensitive || origSensitive" check below), since this is the one
 *    place where a rename's origin path is still available; the later
 *    `stripSensitiveTaskFiles` gate only sees a flattened path list.
 */
export async function getChangedFiles(
  repoRoot: string,
  taskFolderPath: string,
  includeTaskFolder: boolean
): Promise<{
  scopedFiles: string[];
  repoFiles: string[];
  runArtifactPaths: string[];
  sensitiveFilePaths: string[];
  /**
   * Private/workflow-control paths per the §2.2 classifier
   * (`isWorkflowPrivatePathV1`) — locks, creation-intents records, sentinels,
   * atomic-temp debris, workflow-runtime families. Excluded (omitted) from
   * every staging proposal in every mode (§2.4 rule 5), like
   * `sensitiveFilePaths` but for control records rather than transcripts;
   * surfaced to the user so an unexpectedly shrinking commit is explainable.
   */
  excludedControlPaths: string[];
}> {
  try {
    const { stdout } = await runGitCommand(repoRoot, "status", [
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
    ]);

    const allEntries = parsePorcelainV2Z(stdout);

    // Compute the task folder relative to the repo root
    const taskRelative = repoRelativePathV1(repoRoot, taskFolderPath);
    const taskRootRelative = taskRootRelativeFor(repoRoot, taskFolderPath);

    // Identify run-artifact paths (runs/ and context-pack.md under the task folder)
    const runArtifactPaths: string[] = [];
    const sensitiveFilePaths: string[] = [];
    const excludedControlPaths: string[] = [];
    const scopedFiles: string[] = [];
    const repoFiles: string[] = [];

    for (const entry of allEntries) {
      // A rename/copy is one logical change with two path endpoints. Scope
      // and count it as a single unit anchored on the destination path so it
      // can never be split across the task-folder boundary — e.g. only the
      // deletion half staged while the addition half is excluded (or vice
      // versa), which would corrupt the rename into an orphaned add/delete.
      repoFiles.push(entry.path);

      // Chat transcripts are excluded in every mode, for every task under
      // the task root — never included by includeTaskFolder, and never
      // eligible for the run-artifact override below. Checked against BOTH
      // endpoints of a rename/copy: content survives a `git mv` to an
      // innocuous-looking destination path (e.g. moving chat-v1.json out of
      // the task root, or to a non-transcript basename inside it), so
      // checking only entry.path would let transcript content reach staging
      // under a new name. Either endpoint being sensitive taints the whole
      // record — neither endpoint may enter scopedFiles/runArtifactPaths.
      if (
        isSensitiveTaskFile(entry.path, taskRootRelative) ||
        (entry.origPath !== undefined && isSensitiveTaskFile(entry.origPath, taskRootRelative))
      ) {
        sensitiveFilePaths.push(entry.path);
        if (entry.origPath !== undefined && entry.origPath !== entry.path) {
          sensitiveFilePaths.push(entry.origPath);
        }
        continue;
      }

      // §2.4 rule 5: private/workflow-control paths (the §2.2 classifier)
      // are omitted from every proposal in every mode. Same either-endpoint
      // tainting as transcripts above — a control record renamed to an
      // innocuous destination still carries its content. Omit (not block):
      // these proposals are built by this command itself, and stray control
      // debris (a crashed .ensemble-*.lock, an atomic-temp leftover) must
      // not dead-end publishing — blocking is reserved for content already
      // in the INDEX (findForbiddenStagedRecordsV1) and post-add divergence.
      if (
        isWorkflowPrivatePathV1(entry.path) ||
        (entry.origPath !== undefined && isWorkflowPrivatePathV1(entry.origPath))
      ) {
        excludedControlPaths.push(entry.path);
        if (entry.origPath !== undefined && entry.origPath !== entry.path) {
          excludedControlPaths.push(entry.origPath);
        }
        continue;
      }

      // Determine if this file is inside the task folder
      const isInTaskFolder =
        entry.path === taskRelative ||
        entry.path.startsWith(taskRelative + "/");

      // Default mode stages the implemented source — everything OUTSIDE the
      // task folder. The task folder holds planning metadata, not the code
      // changes, so it is excluded unless the caller opts in.
      if (!includeTaskFolder && isInTaskFolder) {
        continue;
      }

      // Check for run artifacts (runs/ directory and context-pack.md)
      const isRunArtifact =
        entry.path.startsWith(taskRelative + "/runs/") ||
        entry.path === taskRelative + "/context-pack.md" ||
        entry.path === taskRelative + "/pr-description.md";

      if (isRunArtifact) {
        runArtifactPaths.push(entry.path);
        // Run artifacts are always excluded from the staged set here. The
        // "Include Run Artifacts" flow opts in separately by re-fetching and
        // filtering, rather than via this function.
        continue;
      }

      scopedFiles.push(entry.path);
      // Stage both rename endpoints together: `git add` on the destination
      // alone would record only an addition, leaving the vacated origPath
      // untracked-removed rather than committed as part of the same rename.
      if (entry.origPath) {
        scopedFiles.push(entry.origPath);
      }
    }

    return {
      scopedFiles: scopedFiles.filter((f) => f.length > 0),
      repoFiles: repoFiles.filter((f) => f.length > 0),
      runArtifactPaths,
      sensitiveFilePaths,
      excludedControlPaths,
    };
  } catch {
    return {
      scopedFiles: [],
      repoFiles: [],
      runArtifactPaths: [],
      sensitiveFilePaths: [],
      excludedControlPaths: [],
    };
  }
}

/**
 * Extract first H1 from markdown content
 */
function extractFirstH1(content: string): string | undefined {
  const match = /^# (.+)$/m.exec(content);
  return match?.[1]?.trim();
}

// The stage-AI drafting placeholder shown in a blank task.md before the user
// (or AI) fills in real content. If a task somehow reaches Publish with this
// still as its H1, it must never surface as if it were a real task title.
const TASK_DESCRIPTION_PLACEHOLDER =
  /^describe the work you want to do here/i;

/** The normalized, display-name-first task label for Commit and Push text. */
function commitPushTaskLabel(resolvedTask: ResolvedTaskContext): string {
  return formatNotificationTaskLabelV1(resolvedTask.progress.displayName, resolvedTask.taskFolderPath);
}

/**
 * bugs4 item 34: a Commit & Push that ends before it opens its tracked operation
 * (stage not eligible, binding unverifiable, rejected before `execute`) has no
 * "Ended" line, so the notification would be its only trace. Say in the task chat
 * that nothing was committed, why, and what to do next. `retryHelps` is false when
 * running the same command again cannot change the outcome (the card then
 * recommends nothing). Never throws: an unreachable chat must not change the
 * run's outcome, so the notification stays as the pointer.
 */
/**
 * The admission-busy refusal happens before the task is resolved, so only the
 * candidate folder path is known (and may be absent, in which case there is no
 * task chat to post to and the notification stays the only trace).
 */
/** @internal exported for testing */
export async function postCommitPushBusyInChatV1(
  candidateFolderPath: string | undefined,
  refusalText: string
): Promise<void> {
  if (candidateFolderPath === undefined) {
    return;
  }
  await offerActionInChatV1({
    taskFolderPath: candidateFolderPath,
    actionLabel: "Commit & Push again",
    command: "vs-code-ai-helper.commitAndPushTask",
    args: [{ taskFolderPath: candidateFolderPath }],
    noticeText: `Commit & Push did not start, so nothing was committed. ${refusalText}`,
    actionConsequence: "Starts Commit & Push again. It will be refused again while the other action still holds the task.",
    recommend: {
      target: "none",
      reasoning: "Another action holds this task right now; wait for it to finish, then choose Commit & Push again.",
    },
    doNothingOption: {
      label: "Not now",
      consequence: "Does nothing. Nothing is committed and the working tree and index stay as they are.",
    },
  }).catch(() => undefined);
}

/** @internal exported for testing */
export async function postCommitPushNotStartedInChatV1(
  resolvedTask: ResolvedTaskContext,
  reason: string,
  nextStep: string,
  retryHelps: boolean
): Promise<void> {
  const text = `Commit & Push did not start, so nothing was committed. ${reason}`;
  await offerActionInChatV1({
    taskFolderPath: resolvedTask.taskFolderPath,
    taskLabel: commitPushTaskLabel(resolvedTask),
    actionLabel: "Commit & Push again",
    command: "vs-code-ai-helper.commitAndPushTask",
    args: [{ taskFolderPath: resolvedTask.taskFolderPath }],
    noticeText: text,
    actionConsequence: `Starts Commit & Push again. ${nextStep}`,
    ...(retryHelps
      ? {}
      : { recommend: { target: "none" as const, reasoning: `Running it again cannot change this until: ${nextStep}` } }),
    doNothingOption: {
      label: "Not now",
      consequence: "Does nothing. Nothing is committed and the working tree and index stay as they are.",
    },
  }).catch(() => undefined);
}

/**
 * Resolve a human-readable task title for user-facing text (e.g. the
 * deterministic commit-message fallback), preferring task.md's H1 over the
 * raw folder slug so that title reads as the feature-level intent of the
 * task rather than an internal identifier. Falls back to `folderName` when
 * task.md is missing, has no H1, or its H1 is still the unfilled drafting
 * placeholder.
 *
 * Normal AI drafting (`draftTaskWithAI.ts`) never emits an H1 into task.md —
 * it stores its generated summary as `progress.displayName` instead (with
 * `nameIsDefault` flipped to `false` once that summary replaces the
 * generated folder-name label). So the H1 check alone misses that case and
 * falls through to the raw folder slug (e.g. "task_1"). Prefer the H1 when
 * present, otherwise fall back to `progress.displayName` when it has been
 * established as a real (non-default) label, and only then to `folderName`.
 */
async function resolveTaskTitle(
  taskFolderUri: vscode.Uri,
  folderName: string,
  progress?: Pick<TaskProgress, "displayName" | "nameIsDefault">
): Promise<string> {
  try {
    const taskFileUri = vscode.Uri.joinPath(taskFolderUri, TASK_FILENAME);
    const taskBytes = await vscode.workspace.fs.readFile(taskFileUri);
    const taskContent = new TextDecoder().decode(taskBytes);
    const h1 = extractFirstH1(taskContent);
    // The template's own headings name no task.
    if (h1 && !TASK_DESCRIPTION_PLACEHOLDER.test(h1) && !/^task( description)?$/i.test(h1.trim())) {
      return h1;
    }
  } catch {
    // No task.md or unreadable — fall through to the displayName/folder name.
  }
  const displayName = progress?.displayName?.trim();
  if (
    displayName &&
    progress?.nameIsDefault !== true &&
    !TASK_DESCRIPTION_PLACEHOLDER.test(displayName)
  ) {
    return displayName;
  }
  return folderName;
}

/**
 * Extract first non-empty paragraph from a section
 */
function extractFirstParagraph(content: string): string | undefined {
  const lines = content.split(/\r?\n/);
  let paragraph = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && !trimmed.startsWith("#")) {
      paragraph += (paragraph ? " " : "") + trimmed;
    } else if (paragraph.length > 0) {
      break;
    }
  }
  return paragraph.length > 0 ? paragraph : undefined;
}

/**
 * Extract section body from markdown content
 */
function extractSectionBody(
  content: string,
  sectionHeader: string
): string | undefined {
  const headerIndex = content.indexOf(sectionHeader);
  if (headerIndex === -1) {
    return undefined;
  }

  const afterHeader = content.slice(headerIndex + sectionHeader.length);
  const nextHeaderMatch = /^## /m.exec(afterHeader);
  const sectionEnd = nextHeaderMatch
    ? headerIndex + sectionHeader.length + nextHeaderMatch.index
    : content.length;

  return content
    .slice(headerIndex + sectionHeader.length, sectionEnd)
    .trim();
}

/**
 * Label prepended to the PR "Testing" section when its text came from the
 * low-level plan's own `## Testing` section rather than from anything the run
 * reported about itself. Kept as a named constant so the label's exact
 * wording is pinnable in a test and greppable at the decision site.
 *
 * @internal exported for testing
 */
export const PR_TESTING_PLANNED_FALLBACK_LABEL_V1 =
  "Planned testing (from the plan — not verified by this run):";

/**
 * Generate PR description from task artifacts
 *
 * @internal exported for testing
 */
export async function generatePRDescription(
  taskFolderPath: string,
  folderName: string,
  changedFiles: string[]
): Promise<string> {
  const taskFileUri = vscode.Uri.file(path.join(taskFolderPath, TASK_FILENAME));
  const taskFolderUri = vscode.Uri.file(taskFolderPath);
  const implementationArtifact = await resolveImplementationArtifact(
    taskFolderUri
  );
  const lowLevelPlanUri = getLowLevelPlanUri(taskFolderUri);

  // A PR describes what the run DID, and that now lives in impl-summary.md —
  // plan-final.md keeps the checklist of what was planned. Reading only the
  // plan of record here wrote PR text from planned prose instead of delivered
  // work. A summary stamped unusable is skipped, so the fallback still
  // describes something real.
  const readImplementationNotes = async (): Promise<string | undefined> => {
    for (const uri of [
      getImplementationSummaryUri(taskFolderUri),
      implementationArtifact.uri,
    ]) {
      try {
        const text = new TextDecoder().decode(
          await vscode.workspace.fs.readFile(uri)
        );
        if (text.trim().length > 0 && !isUnusableImplementationSummaryV1(text)) {
          return text;
        }
      } catch {
        // Missing or unreadable — try the next source.
      }
    }
    return undefined;
  };
  const implementationNotes = await readImplementationNotes();
  // A checklist-backed summary opens with an echo of plan-final.md, and
  // create-implementation.md guarantees that echoed document has its OWN
  // "## Verification" section. extractSectionBody takes the FIRST match, so
  // section lookups must run against the run-owned region or the PR reports
  // the plan's intended verification steps instead of what the round verified.
  // No fallback to the whole document when the split finds no run-owned
  // region. `own` is empty precisely when the artifact has no summary of its
  // own — an echo-only response, or plan-final.md standing in because the task
  // predates impl-summary.md — and falling back put the echoed plan's sections
  // straight back in view, so the PR reported PLANNED verification as
  // delivered work. That is the identical failure that retired the overview
  // extraction (see the note at the top of this function): a plain
  // "not available" beats a confident lie about what was tested.
  const runOwnedNotes = implementationNotes
    ? splitSummaryAtEchoV1(implementationNotes).own
    : undefined;
  // NO overview extraction. Three attempts at recovering the run's one-or-two
  // sentence lead-in from the response all failed the same way: filtering
  // checkbox lines left the `<!-- Generated by ... -->` signature as the first
  // paragraph; a reverse prose-block scan returned the echoed plan's goal
  // statement; tracking headings as boundaries still let the echoed
  // `## Verification` section's prose through. Each fix moved the failure
  // without removing it, because the job has no reliable signal — a response
  // that omits the overview is indistinguishable from one whose overview is
  // ordinary prose sitting among the plan's own.
  //
  // Every version got this wrong in the same direction: describing PLANNED
  // verification as delivered work. `## Files Changed` is written by the run,
  // about the run, and always real — so the PR is built from that instead.

  // Read task.md
  let taskTitle = folderName;
  let summary = "No summary provided.";
  try {
    const taskBytes = await vscode.workspace.fs.readFile(taskFileUri);
    const taskContent = new TextDecoder().decode(taskBytes);
    taskTitle = extractFirstH1(taskContent) ?? folderName;

    const taskDescBody =
      extractSectionBody(taskContent, "## Task Description");
    if (taskDescBody) {
      summary = extractFirstParagraph(taskDescBody) ?? summary;
    } else {
      const draftBody = extractSectionBody(taskContent, "## Draft with AI");
      if (draftBody) {
        summary = extractFirstParagraph(draftBody) ?? summary;
      }
    }
  } catch {
    // ignore
  }

  // Implementation summary
  let implementationSummary = "Implementation summary not available.";
  if (implementationNotes) {
    // "## Files Changed" is what a run summary actually emits; "##
    // Implementation" is the older shape a plan-of-record document used.
    // Both are sections the run wrote about itself, so neither can report the
    // plan's intentions as delivered work.
    // Run-owned region only — `?? implementationNotes` here was the same
    // whole-document fallback by another name, and it reached the plan's
    // sections whenever the split found no summary of its own.
    const implSection =
      extractSectionBody(runOwnedNotes ?? "", "## Implementation") ??
      extractSectionBody(runOwnedNotes ?? "", "## Files Changed");
    if (implSection) {
      implementationSummary = extractFirstParagraph(implSection) ?? implSection;
    }
  }

  // Testing summary
  let testingSummary = "Testing summary not available.";
  // Run-owned region: the echoed checklist carries the PLAN's Verification
  // section, and a first-match lookup would report planned steps as if the
  // round had run them.
  const testingSection = runOwnedNotes
    ? extractSectionBody(runOwnedNotes, "## Testing") ??
      extractSectionBody(runOwnedNotes, "## Verification")
    : undefined;
  if (testingSection) {
    testingSummary = extractFirstParagraph(testingSection) ?? testingSection;
  } else {
    try {
      const lowLevelBytes = await vscode.workspace.fs.readFile(lowLevelPlanUri);
      const lowLevelContent = new TextDecoder().decode(lowLevelBytes);
      const testingSection = extractSectionBody(
        lowLevelContent,
        "## Testing"
      );
      if (testingSection) {
        // This fallback reads the low-level PLAN's own `## Testing` section —
        // planned testing, written before any run existed. Emitting it
        // unlabeled presented the plan's intentions under the PR's "Testing"
        // heading as if the run had executed them, the same misrepresentation
        // that retired the overview extraction above. The fallback itself is
        // kept (a PR with no run-owned testing section is still better
        // pointing at the plan than saying nothing), but the label travels
        // with the text so the reader can tell planned from delivered.
        testingSummary =
          `${PR_TESTING_PLANNED_FALLBACK_LABEL_V1}\n` +
          (extractFirstParagraph(testingSection) ?? testingSection);
      }
    } catch {
      // ignore
    }
  }

  const parts: string[] = [];
  parts.push(`# ${taskTitle}`);
  parts.push("");
  parts.push("## Summary");
  parts.push("");
  parts.push(summary);
  parts.push("");
  parts.push("## Implementation");
  parts.push("");
  parts.push(implementationSummary);
  parts.push("");
  parts.push("## Testing");
  parts.push("");
  parts.push(testingSummary);
  parts.push("");
  parts.push("## Changed Files");
  parts.push("");
  if (changedFiles.length > 0) {
    for (const file of changedFiles) {
      parts.push(`- ${file}`);
    }
  } else {
    parts.push("- (no changes)");
  }
  parts.push("");

  return parts.join("\n");
}

/**
 * Save relevant dirty documents before git operations.
 * In default (source-only) mode, only saves documents outside the task
 * folder plus the always-relevant task/plan artifacts. In
 * include-task-folder mode, saves any dirty document in the repo.
 */
async function saveDirtyDocuments(
  taskFolderPath: string,
  repoRoot: string,
  includeTaskFolder: boolean
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const taskFileUri = vscode.Uri.file(path.join(taskFolderPath, TASK_FILENAME));
  const taskFolderUri = vscode.Uri.file(taskFolderPath);
  const implementationArtifact = await resolveImplementationArtifact(
    taskFolderUri
  );
  const lowLevelPlanUri = getLowLevelPlanUri(taskFolderUri);

  const relevantPaths = new Set([
    taskFileUri.fsPath,
    implementationArtifact.uri.fsPath,
    // The run summary is a task artifact like the others: a round opens it in
    // an editor, so unsaved edits to it must be flushed before the commit that
    // is supposed to include them.
    getImplementationSummaryUri(taskFolderUri).fsPath,
    lowLevelPlanUri.fsPath,
  ]);

  const dirtyDocs = vscode.workspace.textDocuments.filter((doc) => {
    if (!doc.isDirty) {
      return false;
    }
    if (relevantPaths.has(doc.uri.fsPath)) {
      return true;
    }
    // In default (source-only) mode: only save files outside the task folder
    if (!includeTaskFolder) {
      return (
        isFileInFolder(doc.uri.fsPath, repoRoot) &&
        !isFileInFolder(doc.uri.fsPath, taskFolderPath)
      );
    }
    // In include-task-folder mode: save any dirty file in the repo
    return isFileInFolder(doc.uri.fsPath, repoRoot);
  });

  for (const doc of dirtyDocs) {
    const saved = await doc.save();
    if (!saved || doc.isDirty) {
      return {
        ok: false,
        detail: `Could not save ${path.basename(doc.uri.fsPath)}. Please save all files before committing.`,
      };
    }
  }

  return { ok: true };
}

/**
 * Stable outcome returned when the process-global Commit/Push guard (below)
 * rejects a duplicate invocation. Modeled after the coordinator outcome
 * union's `duplicateRejected` shape (plan §3.7 / §10.1) without pulling in
 * the rest of that union, which nothing else in the codebase produces yet.
 */
export interface CommitPushDuplicateRejectedV1 {
  readonly kind: "duplicateRejected";
  readonly code: "operationAlreadyRunning";
}

/**
 * Process-global (NOT per-task) nonblocking token guarding the two public
 * Commit/Push entry points end to end. Acquired as the very first statement
 * in each public callback — before argument normalization, task resolution,
 * or any other read — so a duplicate click is rejected before touching the
 * task, workspace, lint, prompts, or git index, regardless of which task it
 * targets. Deliberately global rather than keyed per task: both commands
 * stage/commit/push against one repository working tree and index at a
 * time, so an overlapping run against a *different* task is exactly as
 * unsafe as a second click on the same one.
 *
 * This is separate from — and sits in front of — the per-task exclusive
 * tracked-operation lock `commitPushRowV1.ts`'s `executeCommitPushV1` opens
 * directly (via `taskOperations.begin`/`taskOperations.end`), which continues
 * to guard against a *different* operation (e.g. a stage AI action) running
 * concurrently on the same task, and supplies the Notifications-row/cancel/
 * nesting plumbing the flow relies on.
 */
let commitPushTokenHeld = false;

function acquireCommitPushToken(): boolean {
  if (commitPushTokenHeld) {
    return false;
  }
  commitPushTokenHeld = true;
  return true;
}

function releaseCommitPushToken(): void {
  commitPushTokenHeld = false;
}

function rejectDuplicateCommitPush(): CommitPushDuplicateRejectedV1 {
  NotificationRouter.showInformation(
    "Commit and Push is already in progress. Please wait for it to finish."
  );
  return { kind: "duplicateRejected", code: "operationAlreadyRunning" };
}

/**
 * Commit and push the current task — the coordinator-owned sequence of
 * steps below (plan §3.8/§10.1/§10.2), containing all of the actual
 * behavior. None of these steps acquire or release the process-global token
 * themselves: only the two exported entry points below do that, so a caller
 * that already holds the token (the composite flow in
 * `completeCommitAndPushTask`) can invoke `invokeCommitPushRowV1` directly,
 * borrowing the held token, without a self-rejection.
 *
 * ⚠️ RISK NOTICE (IMPORTANT — READ BEFORE MODIFYING):
 *
 * Default mode: stages the implemented source changes — every changed file
 * OUTSIDE the task folder. The task folder holds planning metadata
 * (task.md, plan.md, run logs), not the code changes being shipped, so it
 * is excluded from the default staged set.
 * Include-task-folder mode: also stages changes inside the task folder
 * (requires explicit opt-in), still excluding run artifacts unless the
 * user separately opts into those too.
 *
 * Run artifacts (runs/, context-pack.md) contain full AI prompts and
 * file contents. They are excluded from the default staged set.
 *
 * This command does NOT roll back local commits if push fails.
 * If push fails, the local commit is kept and the user is shown how to undo.
 *
 * See DISCLAIMER.md §4 for the full risk disclosure.
 */
/**
 * The specific stopping point behind a `{ kind: "notCompleted" }` result
 * (plan §3.8's "the coordinator owns ... detailed outcomes"). Every
 * non-success exit from the coordinator-native steps below (staging-scope
 * resolution, confirmation, save, PR description, commit-message review,
 * staging/commit, and push) sets one of these — instead of leaving
 * `commitPush.v1` (`commitPushRowV1.ts`) unable to distinguish
 * "the user declined a prompt" from "git rejected the push" beyond a single
 * generic `commitPush.notCompleted` code. The user-facing explanation for
 * each reason is shown exactly once, from `commitPushRowV1.ts`'s
 * `presentCommitPushCoreResultV1` (plan §3.8: "the coordinator owns ...
 * presentation") — none of the coordinator-native step functions below show
 * their own notification for a reason they set.
 */
export type CommitAndPushNotCompletedReasonV1 =
  | "ineligibleStage"
  | "noGitRepository"
  | "gitIndexReadFailed"
  | "privateContentStaged"
  | "gitNotReady"
  | "checksDeclined"
  | "checksNoLongerCurrent"
  | "fixWithAiUnavailable"
  | "taskFolderChangesDeclined"
  | "runArtifactsDeclined"
  | "viewedFullFileList"
  | "userCancelled"
  | "saveFailed"
  | "commitMessageCancelled"
  | "gitCommitFailed"
  | "pushFailed"
  | "unexpectedError";

/**
 * `commitPush.v1`'s completion signal — set to `{ kind: "completed" }` or
 * `{ kind: "noChanges" }` ONLY at the two genuinely-terminal-success points
 * below ("nothing to commit" and "push succeeded"); every other exit from
 * this function sets `{ kind: "notCompleted", reason }` with the specific
 * `CommitAndPushNotCompletedReasonV1` for that exit, rather than a single
 * undifferentiated failure signal.
 *
 * `detail` (present on `completed` and `notCompleted`) is the exact
 * user-facing text for that stopping point — a caught error's message, a
 * git-readiness reason, the resolved push destination, .... None of the
 * coordinator-native steps that build this result show their own
 * notification (plan §3.8: "the coordinator owns ... presentation");
 * `executeCommitPushV1` (`commitPushRowV1.ts`) presents it exactly once, via
 * `presentCommitPushCoreResultV1`, once the terminal result is known.
 */
export type CommitAndPushCoreResultV1 =
  | { readonly kind: "completed"; readonly detail?: string }
  | { readonly kind: "noChanges" }
  | { readonly kind: "notCompleted"; readonly reason: CommitAndPushNotCompletedReasonV1; readonly detail?: string }
  | {
      /**
       * The commit-message step returned structured questions instead of a
       * message to review (fresh generation or Resume) — distinct from
       * `notCompleted`'s `"commitMessageCancelled"` reason, which is the
       * user explicitly dismissing the confirmation modal. Carries the real
       * metadata attempt's correlation/interactionId (not this Commit/Push
       * attempt's own) so `commitPushRowV1.ts` can map it straight to the
       * standard `{ kind: "questions" }` coordinator outcome — the question
       * already reached Chat With AI before this result was set.
       */
      readonly kind: "questionsPosted";
      readonly interactionId: InteractionIdV1;
      readonly correlation: ActionCorrelationV1;
    };

/**
 * Shared task resolution for the Commit/Push flow (resolution order matches
 * `resolveTaskContext`'s own contract: explicit task arg, then the
 * persisted current-task canonical ID). Factored out so `commitPush.v1`
 * (`commitPushRowV1.ts`) can resolve the SAME task the SAME way — with
 * identical not-found messaging — before invoking the coordinator, without
 * that pre-check and the row's own sealed task binding ever drifting
 * apart. Shows the appropriate not-found message itself and returns
 * `undefined` on failure; malformed explicit args are hard failures (no
 * redirect to an unrelated task).
 */
async function resolveCommitPushTargetTaskV1(
  inventory: TaskInventory,
  explicitArg?: CommitAndPushTaskArg,
  currentTaskStore?: CurrentTaskStore,
  /**
   * 2026-09-10 review completion blocker ("publish/complete actions" route,
   * narrowed further) — see `ResolveTaskOptions.onResolvedCandidate`'s own
   * doc comment. Threaded through only by `commitAndPushTask`, which holds
   * an admission handle to upgrade; other callers of this shared resolver
   * (`commitPushRowV1.ts`) already run under a task-scoped lock with
   * admission already live and pass nothing here.
   */
  onResolvedCandidate?: (candidate: TaskWithProgress) => Promise<void>
): Promise<ResolvedTaskContext | undefined> {
  const resolverArg = normalizeArg(explicitArg);
  const resolvedTask = await resolveTaskContext(inventory, resolverArg, {
    allowPaused: true,
    onResolvedCandidate,
  }, currentTaskStore);
  if (!resolvedTask) {
    // If an explicit arg was supplied but resolution failed, the task is gone;
    // a clear error was already shown by resolveTaskContext. If no arg and no
    // persisted task, guide the user.
    if (resolverArg) {
      NotificationRouter.showError(
        "The task could not be found. It may have been deleted or moved. " +
          "Please refresh the Tasks panel and try again."
      );
    } else {
      NotificationRouter.showInformation(
        "Select a completed task in the Tasks panel to commit and push, " +
          "or invoke this command from that task's completed row."
      );
    }
    return undefined;
  }
  return resolvedTask;
}

/**
 * §10.2 step 1 / §2.4 rule 4, factored out as its own coordinator-native
 * step (plan §3.8: "The coordinator owns ... sequencing"). Index/privacy
 * checks run FIRST — before git readiness, lint, staging, and every prompt.
 * Content someone already put in the INDEX is refused outright (block, no
 * index mutation): unlike the staging proposals this command builds itself
 * (where control paths are merely omitted — see getChangedFiles), staged
 * private content would be published verbatim by the eventual commit, and
 * no later filter of OUR proposal list can un-stage it.
 *
 * `commitPushRowV1.ts`'s `executeCommitPushV1` calls this SAME function
 * itself, before ever opening the tracked "Commit and Push" operation — a
 * genuine, distinct, coordinator-owned first step with its own outcome,
 * rather than the whole flow being one opaque delegated call.
 * `resolveCommitPushStagingScopeV1` below also calls this exact function
 * again, under the per-task lock the coordinator already opened by that
 * point, immediately before it actually needs the result — the
 * coordinator's copy is a fast, lock-free pre-check for real sequencing and
 * fast rejection (skipping the tracked-operation UI row entirely for a
 * privacy-blocked attempt), not a replacement for the lock-protected,
 * authoritative recheck that actually gates the git work (§7.7's
 * "revalidate immediately before mutation" philosophy, applied here).
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export async function checkCommitPushIndexPrivacyV1(
  resolvedTask: ResolvedTaskContext
): Promise<
  | { readonly ok: true; readonly repoRoot: string }
  | {
      readonly ok: false;
      readonly reason: "noGitRepository" | "gitIndexReadFailed" | "privateContentStaged";
      // The exact user-facing text for this stopping point (plan §3.8: "the
      // coordinator owns ... presentation") — `executeCommitPushV1` shows
      // this itself, exactly once, via `presentCommitPushCoreResultV1`;
      // this function performs no notification/UI side effect of its own.
      readonly detail: string;
    }
> {
  const repoRoot = await resolveGitRepo(resolvedTask.taskFolderPath);
  if (!repoRoot) {
    return {
      ok: false,
      reason: "noGitRepository",
      detail:
        "Commit and push failed: Could not find git repository. Make sure the task is inside a git repository.",
    };
  }
  let stagedIndexRecords: PorcelainV2Entry[];
  try {
    stagedIndexRecords = await collectStagedIndexRecordsV1(repoRoot);
  } catch (error) {
    // Fail CLOSED: publishing without having verified the index would
    // defeat the §2.4 gate entirely.
    return {
      ok: false,
      reason: "gitIndexReadFailed",
      detail: `Commit and push failed: could not read the git index (${getErrorMessage(error)}).`,
    };
  }
  const forbiddenStaged = findForbiddenStagedRecordsV1(
    stagedIndexRecords,
    repoRoot,
    resolvedTask.taskFolderPath
  );
  if (forbiddenStaged.length > 0) {
    const channel = getCommitPreviewChannel();
    channel.clear();
    channel.appendLine("=== Ensemble: Commit and Push blocked — private/workflow-control content in the git index ===");
    channel.appendLine("");
    channel.appendLine("These staged entries are Ensemble-private or workflow-control paths and must never be committed:");
    for (const record of forbiddenStaged) {
      const rename = record.origPath !== undefined ? `  (from ${renderPath(record.origPath)})` : "";
      channel.appendLine(`  ${renderPath(record.path)}${rename}`);
    }
    channel.appendLine("");
    channel.appendLine("Unstage them (git restore --staged <path>) and run Commit and Push again.");
    channel.show(true);
    return {
      ok: false,
      reason: "privateContentStaged",
      detail:
        `Commit and push blocked: ${forbiddenStaged.length} private/workflow-control file(s) are already staged in the git index. ` +
        "See 'Ensemble: Commit Preview' for the list — unstage them and retry.",
    };
  }
  return { ok: true, repoRoot };
}

export type CommitPushCompletionChecksResultV1 =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "checksDeclined" | "fixWithAiUnavailable">;
    };

/**
 * bugs5 Step 10: the chat line that says why the checks run again before Commit & Push, with how
 * long the last run took when that is known. Exported for direct unit testing.
 */
export function describeCommitPushFreshRunV1(
  reason: string,
  minutes: number | undefined,
  /** When the checks last passed and what has changed since. */
  sinceLastPass?: string
): string {
  const duration = minutes !== undefined ? ` The last run took about ${minutes} min.` : "";
  const since = sinceLastPass ? ` ${sinceLastPass}` : "";
  return `Running the Publish Checks again before committing: ${reason}.${duration}${since}`;
}

/** bugs5 Step 10: the label of the run-the-checks choice, with the last run's length when known. */
export function describeRunChecksNowLabelV1(minutes: number | undefined): string {
  return minutes !== undefined ? `Run the checks now (about ${minutes} min, based on the last run)` : "Run the checks now";
}

/** A durable chat line (kept in chat-v1.json) about the checks Commit & Push relies on. */
async function postCommitPushChecksLineV1(resolvedTask: ResolvedTaskContext, text: string): Promise<void> {
  try {
    await appendChatMessageV1(
      resolvedTask.taskFolderPath,
      { role: "assistant", kind: "outcome", text, stage: "publish", at: new Date().toISOString() },
      resolvedTask.taskFolderPath
    );
  } catch {
    // The progress line already carries it; the chat copy is best-effort.
  }
}

/** The recorded-pass decision for the tree as it is right now. */
async function decideCurrentCommitPushChecksReuseV1(
  resolvedTask: ResolvedTaskContext,
  decide: typeof decideCommitPushChecksReuseV1 = decideCommitPushChecksReuseV1
): Promise<Awaited<ReturnType<typeof decideCommitPushChecksReuseV1>>> {
  const taskFolderUri = vscode.Uri.file(resolvedTask.taskFolderPath);
  const scopeFolder = resolvePublishScopeFolder(taskFolderUri, resolvedTask.progress).folder;
  return decide({
    taskFolderUri,
    scopeFolder,
    headCommitSha: await resolveHeadCommitSha(scopeFolder),
    currentCommands: resolveCurrentPublishCommandPlanV1(scopeFolder),
  });
}

/**
 * Whether a recorded pass matches the tree right now, whoever produced it: what
 * a stopped attempt may promise about the next one.
 *
 * @internal exported for testing
 */
export async function isCommitPushRecordedPassReusableNowV1(
  resolvedTask: ResolvedTaskContext,
  decide?: typeof decideCommitPushChecksReuseV1
): Promise<boolean> {
  return (await decideCurrentCommitPushChecksReuseV1(resolvedTask, decide)).reuse;
}

/**
 * Re-check, after the owner confirmed, that a recorded pass used in place of a
 * fresh run still matches the commit, files, scope and commands. The
 * confirmation no longer expires, so it can be answered long after the checks
 * were skipped.
 *
 * @internal exported for testing
 */
export async function revalidateReusedCommitPushChecksV1(
  resolvedTask: ResolvedTaskContext,
  decide?: typeof decideCommitPushChecksReuseV1
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  if (!commitPushChecksWereReusedV1(resolvedTask.taskFolderPath)) {
    return { ok: true };
  }
  const again = await decideCurrentCommitPushChecksReuseV1(resolvedTask, decide);
  if (again.reuse) {
    return { ok: true };
  }
  noteCommitPushChecksReusedV1(resolvedTask.taskFolderPath, false);
  return {
    ok: false,
    detail:
      `Commit and push stopped before staging anything: ${again.reason} since the checks were skipped, ` +
      "so the recorded Publish Checks result no longer covers what would be committed. Nothing was committed or pushed; " +
      "choose Commit & Push again — the checks will run again.",
  };
}

export interface CommitPushTreeReaderV1 {
  head(scopeFolder: string): Promise<string | undefined>;
  fingerprint(scopeFolder: string): Promise<string | undefined>;
  /** Identity of the verification command set as configured right now. */
  commandIdentity(scopeFolder: string): Promise<string | undefined>;
}

const REAL_COMMIT_PUSH_TREE_READER_V1: CommitPushTreeReaderV1 = {
  head: resolveHeadCommitSha,
  fingerprint: computeTreeFingerprintV1,
  commandIdentity: (scopeFolder) =>
    Promise.resolve(computeCommandIdentityV1(resolveCurrentPublishCommandPlanV1(scopeFolder) ?? undefined)),
};

/**
 * The commit, working-tree fingerprint and command set a set of checks covers.
 * Taken BEFORE the checks start and kept as their identity: a snapshot taken
 * after them would adopt whatever the tree became while they ran (or while the
 * scope check ran) as the "checked" baseline.
 */
export async function captureCommitPushCheckedTreeV1(
  resolvedTask: ResolvedTaskContext,
  reader: CommitPushTreeReaderV1 = REAL_COMMIT_PUSH_TREE_READER_V1
): Promise<CommitPushCheckedTreeV1> {
  const scopeFolder = resolvePublishScopeFolder(vscode.Uri.file(resolvedTask.taskFolderPath), resolvedTask.progress).folder;
  return {
    scopeFolder,
    headCommitSha: await reader.head(scopeFolder),
    treeFingerprint: await reader.fingerprint(scopeFolder),
    commandIdentity: await reader.commandIdentity(scopeFolder),
  };
}

/**
 * The last gate before `git add`: the checks this attempt relied on (it ran
 * them, or reused a recorded pass) must still describe the commit and files
 * about to be staged. Document saves and the commit-message review run between
 * the confirmation and staging and can take as long as the owner likes, so
 * neither the confirmation-time check nor the check itself is enough. Nothing is
 * gated when the owner published over failing checks (no pass was relied on).
 *
 * @internal exported for testing
 */
export async function verifyCommitPushCheckedTreeBeforeStagingV1(
  resolvedTask: ResolvedTaskContext,
  reader: CommitPushTreeReaderV1 = REAL_COMMIT_PUSH_TREE_READER_V1,
  decide?: typeof decideCommitPushChecksReuseV1
): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> {
  const checked = commitPushCheckedTreeV1(resolvedTask.taskFolderPath);
  if (checked === undefined) {
    return { ok: true };
  }
  const stopped = (why: string): { readonly ok: false; readonly detail: string } => {
    noteCommitPushChecksReusedV1(resolvedTask.taskFolderPath, false);
    return {
      ok: false,
      detail:
        `Commit and push stopped before staging anything: ${why} since the checks passed, so their result no longer ` +
        "covers what would be committed. Nothing was committed or pushed; choose Commit & Push again — the checks will run again.",
    };
  };
  // An identity that was never captured cannot be compared, and a comparison
  // that cannot be made is not waived: the pass is not tied to any tree.
  if (checked.headCommitSha === undefined) {
    return stopped("the commit the checks covered was not identified, so the pass cannot be tied to what would be committed,");
  }
  if (checked.treeFingerprint === undefined) {
    return stopped("the files the checks covered were not identified, so the pass cannot be tied to what would be committed,");
  }
  const head = await reader.head(checked.scopeFolder);
  if (head === undefined) {
    return stopped("the current commit could not be read, so it cannot be matched to the checked one,");
  }
  if (head !== checked.headCommitSha) {
    return stopped("the commit changed");
  }
  const fingerprint = await reader.fingerprint(checked.scopeFolder);
  if (fingerprint === undefined) {
    return stopped("the files could not be re-read, so they cannot be matched to the checked ones,");
  }
  if (fingerprint !== checked.treeFingerprint) {
    return stopped("files changed");
  }
  // The command set that authorised the pass, fresh run or reused: a changed
  // verification setting or script during the wait invalidates it either way.
  // Unknown on either side is not "unchanged": two unreadable identities would
  // otherwise compare equal and authorise a pass tied to no command set.
  if (checked.commandIdentity === undefined) {
    return stopped("the verification commands the checks ran were not identified, so the pass cannot be tied to them,");
  }
  const commandIdentity = await reader.commandIdentity(checked.scopeFolder);
  if (commandIdentity === undefined) {
    return stopped("the current verification commands could not be read, so they cannot be matched to the checked ones,");
  }
  if (commandIdentity !== checked.commandIdentity) {
    return stopped("the verification commands changed");
  }
  const recorded = await revalidateReusedCommitPushChecksV1(resolvedTask, decide);
  return recorded.ok ? { ok: true } : recorded;
}

/**
 * §10.2's failing-checks decision (Publish Anyway / Fix with AI / Cancel,
 * plan C3) as its own coordinator-native step: `commitPushRowV1.ts`'s
 * `executeCommitPushV1` opens the "Commit and Push" tracked operation
 * itself and calls this function DIRECTLY, before it ever calls into any of
 * the remaining save/PR-description/commit-message/staging/commit/push
 * steps below — genuine sequencing ownership of this step, not just
 * admission/leasing wrapped around one opaque delegated call. Runs under
 * `op`, the SAME handle the coordinator opened and will end, so the
 * Notifications row and its nested "Completion checks"/"Fix with AI"
 * children present exactly as they did when this loop used to run inside a
 * single delegated core call.
 *
 * Unlike the index/privacy and git-readiness checks (cheap, side-effect-free
 * reads that are safely re-run as an "authoritative revalidation immediately
 * before mutation", §7.7, by `resolveCommitPushStagingScopeV1`/
 * `confirmCommitPushScopeV1` below), this step cannot also be re-run later
 * in the sequence — it can execute a real test/build suite and drives its
 * own interactive modal, so running it twice would double-run expensive
 * work or double-prompt the user. It therefore runs exactly ONCE, here, and
 * every step below starts from its result.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export async function runCommitPushCompletionChecksV1(
  inventory: TaskInventory,
  resolvedTask: ResolvedTaskContext,
  extensionContext: vscode.ExtensionContext | undefined,
  op: TaskOperationHandle,
  lockKey: string
): Promise<CommitPushCompletionChecksResultV1> {
  // Always run fresh checks immediately before a commit. Persisted payloads
  // are informational and may be stale after files were edited. Registered
  // as a child (C1 publish model) so the Publish stage row spins while the
  // pre-commit checks run. Every run — passing, failing, or a post-fix
  // rerun — is also recorded in publish-review.md's managed Completion
  // Checks section by runCompletionLint itself (completionLint.ts), so the
  // artifact always reflects the latest result whatever the user decides
  // below; the Publish Anyway branch only layers the override annotation on
  // top of that record.
  // checkPublishPreflight now checks read-only git readiness (repo,
  // branch, remote — via checkGitPublishReadiness) before it ever runs
  // the lint. A git-readiness failure can't be fixed by "Fix with AI" or
  // meaningfully overridden by "Publish Anyway" (there is nowhere to
  // push), so it's surfaced directly by executeCommitPushV1's own pre-check
  // instead of going through the failing-checks modal below, which is
  // reserved for lint/test failures.
  // Set once this attempt has started its own check run.
  let checksRanOnce = false;
  // Set when the owner answers "Not now" to the run-the-checks card; nothing has run or changed.
  let checksRunDeclined = false;
  // The commit, files and command set each check run starts from. The last run's
  // identity is the one the pass is tied to, so files the checks themselves
  // changed (or anything edited while they ran) cannot become the "checked" tree.
  let checkedIdentity: CommitPushCheckedTreeV1 | undefined;
  // A stop cause or reuse note left by an earlier attempt must not colour this one.
  clearCommitPushStopStateV1(resolvedTask.taskFolderPath);
  const runChecks = async (): Promise<CompletionLintResult> => {
    checkedIdentity = await captureCommitPushCheckedTreeV1(resolvedTask);
    // bugs3 Step 17: a passing Publish Checks result recorded for exactly this
    // commit, working tree, scope and command set stands in for a fresh run (the
    // reported case re-ran a 12-minute `verify` a minute after it passed). A
    // result that is missing, failing, stale or different runs fresh, and says why.
    // Asked again after Fix with AI: the fix round records its own complete run,
    // so its pass is reused when it still matches.
    const reuse = await decideCurrentCommitPushChecksReuseV1(resolvedTask);
    if (reuse.reuse) {
      noteCommitPushChecksReusedV1(resolvedTask.taskFolderPath, true);
      op.report(reuse.message);
      await postCommitPushChecksLineV1(resolvedTask, reuse.message);
      // The chat line is a write into the task folder; the pass is tied to the tree as it is now.
      checkedIdentity = await captureCommitPushCheckedTreeV1(resolvedTask);
      return reuse.result;
    }
    const scopeFolder = resolvePublishScopeFolder(
      vscode.Uri.file(resolvedTask.taskFolderPath),
      resolvedTask.progress
    ).folder;
    op.report(`Running the checks fresh: ${reuse.reason}.`);
    // bugs5 Step 10: said in the chat history, before any check starts, so the owner (and a
    // later session reading chat-v1.json) can see why the 20-35 minutes are being spent.
    const lastRun = readPublishChecksOutcomeV1(resolvedTask.taskFolderPath);
    const minutes = estimateChecksMinutesV1(lastRun);
    const sinceLastPass = await describeSinceLastPublishPassV1(vscode.Uri.file(resolvedTask.taskFolderPath), scopeFolder);
    await postCommitPushChecksLineV1(resolvedTask, describeCommitPushFreshRunV1(reuse.reason, minutes, sinceLastPass));
    // Choosing Fix with AI already asked for the checks to run again, so only the first pass asks.
    if (!checksRanOnce) {
      // bugs5 Step 10: the owner chooses whether to spend that time now, or stops with nothing touched.
      const runNow = await askCommitPushInChatV1({
        taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
        decisionKey: "commitPushRunChecksNow",
        whatHappened:
          `${commitPushTaskLabel(resolvedTask)}: the recorded Publish Checks can't be used because ${reuse.reason}. ` +
          sinceLastPass,
        whyUserNeeded:
          "Commit & Push needs passing checks on the files it will commit. Running them takes a while, so it asks first.",
        options: [
          {
            optionId: "runChecksNow",
            label: describeRunChecksNowLabelV1(minutes),
            consequence: "Runs the Publish Checks now, then asks you to confirm the commit.",
            recordedNext: "running the Publish Checks now; the commit confirmation follows if they pass",
          },
          { optionId: "cancel", ...COMMIT_PUSH_NOT_NOW_V1 },
        ],
        recommendation: { optionId: "runChecksNow", reasoning: "Nothing is committed unless the checks pass on these files." },
        token: op.token,
        answerWhenUnavailable: "runChecksNow",
      });
      if (runNow !== "runChecksNow") {
        checksRunDeclined = true;
        return {
          runAt: new Date().toISOString(),
          passed: false,
          summary: "The checks were not run.",
          issueCount: 0,
          failedChecks: [],
          missingScripts: [],
        };
      }
    }
    checksRanOnce = true;
    // Still before any check starts: the identity must not include the chat line just written.
    checkedIdentity = await captureCommitPushCheckedTreeV1(resolvedTask);
    const completeRun = await beginCompletePublishRunV1(scopeFolder);
    const preflight = (await runTrackedOperation(
      lockKey,
      { parent: op, label: "Completion checks", stage: "publish", kind: "completion-checks" },
      () => checkPublishPreflight(vscode.Uri.file(resolvedTask.taskFolderPath), resolvedTask.progress.implReviewFiles, { persist: true })
    ))!;
    if (preflight.lintPayload) {
      // Both managed sections of publish-review.md must come from the same
      // run. The preflight refreshes Completion Checks (through
      // runCompletionLint) but nothing here recomputed the Scope Check, so a
      // pre-commit report paired fresh check results with a scope answer
      // from whenever Run Publish Checks last ran — before the files being
      // committed were edited. That is the same two-runs-one-document
      // failure the artifact split (now reversed) once existed to remove,
      // reappearing inside one section of the unified document instead.
      //
      // Deliberately inside this branch: an absent lintPayload means the checks
      // did not run (git-readiness race, or runCompletionLint threw), so
      // Completion Checks was not refreshed either. Refreshing only the scope
      // half there would create the same mismatch in the other direction.
      await runPublishScopeCheck(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        resolvedTask.progress
      );
      await recordCompletePublishRunV1(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        completeRun,
        preflight.lintPayload,
        { token: op.token }
      );
      return preflight.lintPayload;
    }
    // checkPublishPreflight omits lintPayload when either the read-only
    // git readiness check failed (already handled by executeCommitPushV1's
    // own pre-check — this is a narrow same-task race, e.g. the branch
    // changed between the two checks) or runCompletionLint itself threw
    // (e.g. a tooling failure). Surface that through the same failing-checks
    // modal instead of letting the exception abort the whole commit flow.
    return {
      runAt: new Date().toISOString(),
      passed: false,
      summary: preflight.ok === false ? preflight.reason : "Completion checks failed.",
      issueCount: 1,
      failedChecks: [],
      missingScripts: [],
    };
  };
  let lintPayload = await runChecks();
  if (checksRunDeclined) {
    return { ok: false, reason: "checksDeclined" };
  }
  // Failing checks surface a three-way decision (C3): Publish Anyway,
  // Fix with AI, or Cancel (the modal's dismiss affordance). Fix with AI
  // runs the linting-fixes flow — editor autofixes plus the configured
  // Publish-stage agent fed the failing lint/test output — nested under
  // this operation, then checks re-run before publishing can continue, so
  // a fix pass that didn't resolve everything re-surfaces this decision.
  while (!lintPayload.passed) {
    const summary = lintPayload.summary ? ` (${lintPayload.summary})` : "";
    const choice = await askCommitPushInChatV1({
      taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
      decisionKey: "commitPushCompletionChecksFailed",
      whatHappened:
        `${commitPushTaskLabel(resolvedTask)}: completion checks failed${summary}.\n\n` +
        "Publish Anyway records the failing checks in the Publish review. " +
        "Fix with AI applies automatic and AI fixes using the failing check output, then re-runs the checks.",
      whyUserNeeded:
        "Publishing over failing checks is a real override with an audit trail, and fixing them runs AI edits.",
      options: [
        {
          optionId: "publishAnyway",
          label: "Publish Anyway",
          consequence: "Records the failing checks in the Publish review and continues publishing.",
          recordedNext: "recording the failing checks in the Publish review and continuing to publish",
        },
        {
          optionId: "fixWithAi",
          label: "Fix with AI",
          consequence: "Runs automatic and AI fixes from the failing output, then re-runs the checks.",
          recordedNext: "running the fixes, then the checks again; this card is offered again if they still fail",
        },
        {
          optionId: "cancel",
          ...COMMIT_PUSH_NOT_NOW_V1,
        },
      ],
      recommendation: {
        optionId: "fixWithAi",
        reasoning: "Fixing the checks first keeps the published result verified.",
      },
      token: op.token,
    });
    if (choice === "publishAnyway") {
      // The override lives here, in the publish flow (C3): task completion
      // is ungated and never records overrides — publishing over failing
      // checks is the decision worth an audit trail in publish-review.md.
      await upsertCompletionChecksReportV1(
        vscode.Uri.file(resolvedTask.taskFolderPath),
        lintPayload,
        { reason: "user chose Publish Anyway despite failing checks" }
      );
      noteCommitPushCheckedTreeV1(resolvedTask.taskFolderPath, undefined);
      return { ok: true };
    }
    if (choice !== "fixWithAi") {
      return { ok: false, reason: "checksDeclined" };
    }
    if (!extensionContext) {
      // Programmatic invocation without an ExtensionContext: the fix flow
      // needs prompt templates and the AI-consent state, so point at the
      // standalone command instead of failing partway through. Text shown by
      // `executeCommitPushV1` via `presentCommitPushCoreResultV1`, not here
      // (plan §3.8: "the coordinator owns ... presentation").
      return { ok: false, reason: "fixWithAiUnavailable" };
    }
    await runLintingFixes(
      inventory,
      extensionContext.extensionUri,
      { taskFolderPath: resolvedTask.taskFolderPath },
      extensionContext,
      op
    );
    lintPayload = await runChecks();
  }
  // The checks passed: remember the commit, files and commands they started from
  // (not a fresh snapshot of whatever the tree is now), so staging can confirm
  // nothing moved while they ran or while the owner reviewed and confirmed.
  noteCommitPushCheckedTreeV1(resolvedTask.taskFolderPath, checkedIdentity);
  return { ok: true };
}

/**
 * The read-only file lists `resolveCommitPushStagingScopeV1` resolves before
 * anything is staged, committed, or pushed — threaded through
 * `confirmCommitPushScopeV1` and the remaining save/PR-description/
 * commit-message/staging/commit steps below so each coordinator-native step
 * operates on the SAME resolved scope rather than silently re-deriving its
 * own (which could drift if git state changes between steps, or
 * double-prompt the user for "Include Task Folder" / "Include Run
 * Artifacts" a second time).
 */
export interface CommitPushResolvedScopeV1 {
  readonly scopedFiles: string[];
  readonly repoFiles: string[];
  readonly runArtifactPaths: string[];
  readonly sensitiveFilePaths: string[];
  readonly excludedControlPaths: string[];
  readonly includeTaskFolder: boolean;
}

/**
 * `resolveCommitPushStagingScopeV1`'s result (plan §3.8/§10.2's "staging-
 * scope decisions" step, now a distinct coordinator-native step
 * `commitPushRowV1.ts`'s `executeCommitPushV1` calls directly instead of it
 * living opaquely inside a single delegated call). `repoRoot` travels
 * alongside the resolved scope so downstream steps never re-resolve it from
 * a fresh `checkCommitPushIndexPrivacyV1` call — that repo identity was
 * already established here, as this step's own revalidation (§7.7).
 */
export type CommitPushScopeResultV1 =
  | { readonly kind: "noChanges" }
  | {
      readonly kind: "notCompleted";
      readonly reason: CommitAndPushNotCompletedReasonV1;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail?: string;
    }
  | { readonly kind: "scoped"; readonly repoRoot: string; readonly scope: CommitPushResolvedScopeV1 };

/**
 * `confirmCommitPushScopeV1`'s result. `gitReadiness` is the successful
 * branch/push-destination read this step performs as its own revalidation
 * (§7.7) immediately before building the confirmation preview — threaded
 * into `pushCommitPushV1` below so the push step never needs to re-derive it
 * a third time. `scope` carries `scopedFiles` after the
 * final pre-preview `stripSensitiveTaskFiles` gate (§2.4's invariant "gate A"
 * — reapplied here regardless of which path built the scope).
 */
export type CommitPushConfirmResultV1 =
  | {
      readonly kind: "confirmed";
      readonly gitReadiness: Extract<GitPublishReadiness, { ok: true }>;
      readonly scope: CommitPushResolvedScopeV1;
    }
  | {
      readonly kind: "notCompleted";
      readonly reason: CommitAndPushNotCompletedReasonV1;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail?: string;
    };

/**
 * §10.2's staging-scope resolution as its own coordinator-native step (plan
 * §3.8: "the coordinator owns ... sequencing ... and presentation") —
 * `commitPushRowV1.ts`'s `executeCommitPushV1` calls this directly, before
 * `confirmCommitPushScopeV1` and the remaining save/PR-description/
 * commit-message/staging/commit/push steps below, instead of this work
 * living inside one opaque delegated call. Handles the
 * pre-existing-staged-changes prompt, the default (outside-task-folder)
 * scope, and the "Include Task Folder Changes" / "Include Run Artifacts"
 * fallback prompts when the default scope is empty. Never stages, commits,
 * or pushes anything — every git call here is read-only.
 *
 * Runs its own revalidation of the index/privacy and git-readiness checks
 * (§7.7 "revalidate immediately before mutation") exactly once — not a NEW
 * extra revalidation on top of the coordinator's early pre-checks in
 * `executeCommitPushV1`, just the authoritative recheck at the point where
 * the real (lock-protected, `op`-scoped) work begins.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export async function resolveCommitPushStagingScopeV1(
  resolvedTask: ResolvedTaskContext,
  token?: vscode.CancellationToken
): Promise<CommitPushScopeResultV1> {
  const indexCheck = await checkCommitPushIndexPrivacyV1(resolvedTask);
  if (!indexCheck.ok) {
    return { kind: "notCompleted", reason: indexCheck.reason };
  }
  const repoRoot = indexCheck.repoRoot;

  const gitReadinessCheck = await checkGitPublishReadiness(resolvedTask.taskFolderPath);
  if (!gitReadinessCheck.ok) {
    return {
      kind: "notCompleted",
      reason: "gitNotReady",
      detail: `Commit and push failed: ${gitReadinessCheck.reason}`,
    };
  }

  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushScopeResultV1> => {
      NotificationRouter.emitProgressSummary(
        `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
        taskOperations.rootOperationIdFor(resolvedTask.taskFolderPath)
      );
      try {
        // Handle pre-existing staged changes. When EVERYTHING that changed
        // is already staged, commit/push proceeds without raising an error
        // (the staged files are part of the porcelain status and flow into
        // the preview and commit). When only SOME changes are staged, the
        // user chooses: commit everything together, or cancel and handle
        // the existing staged changes manually.
        const { stdout: stagedOutput } = await runGitCommand(
          repoRoot,
          "diff",
          ["--cached", "--name-only"]
        );
        const preStagedFiles = stagedOutput.trim().split(/\r?\n/).filter(Boolean);
        if (preStagedFiles.length > 0) {
          const { stdout: unstagedOutput } = await runGitCommand(
            repoRoot,
            "diff",
            ["--name-only"]
          );
          const { stdout: untrackedOutput } = await runGitCommand(
            repoRoot,
            "ls-files",
            ["--others", "--exclude-standard"]
          );
          const hasUnstagedChanges =
            unstagedOutput.trim().length > 0 || untrackedOutput.trim().length > 0;
          if (hasUnstagedChanges) {
            // bugs5 Step 8: name what "Commit Everything Together" would add, so the owner can see it.
            const unstagedList = buildCommitPushUnstagedListV1({
              unstagedOutput,
              untrackedOutput,
              taskFolderRelative: repoRelativePathV1(repoRoot, resolvedTask.taskFolderPath),
            });
            const choice = await askCommitPushInChatV1({
              taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
              decisionKey: "commitPushExistingStagedChanges",
              token,
              whatHappened:
                `${commitPushTaskLabel(resolvedTask)} — this repository already has ${preStagedFiles.length} staged change(s) alongside unstaged changes.\n\n` +
                "Commit everything together (staged and unstaged changes in one commit), " +
                "or choose Not now to handle the existing staged changes manually first." +
                describeCommitPushUnstagedListV1(unstagedList),
              whyUserNeeded:
                "Committing pre-staged changes together with this task's changes is a choice only you can make.",
              options: [
                {
                  optionId: "commitEverything",
                  label: "Commit Everything Together",
                  consequence: "Stages and commits both the pre-staged and unstaged changes in one commit.",
                  recordedNext: "continuing to the final confirmation",
                },
                {
                  optionId: "cancel",
                  ...COMMIT_PUSH_NOT_NOW_V1,
                },
              ],
              recommendation: {
                optionId: "commitEverything",
                reasoning: "Continue when the pre-staged changes belong with this commit.",
              },
            });
            if (choice !== "commitEverything") {
              return {
                kind: "notCompleted",
                reason: "userCancelled",
                detail: "Commit and push cancelled — handle the existing staged changes manually, then retry.",
              };
            }
          }
        }

        // Determine staging scope: default to the implemented source changes
        // (everything OUTSIDE the task folder), since that's what "commit
        // and push" is meant to ship. The task folder holds planning
        // metadata (task.md, plan.md, run logs), not the code changes.
        progress.report({ message: "Collecting changed files..." });
        let includeTaskFolder = false;
        let { scopedFiles, repoFiles, runArtifactPaths, sensitiveFilePaths, excludedControlPaths } =
          await getChangedFiles(repoRoot, resolvedTask.taskFolderPath, includeTaskFolder);

        if (scopedFiles.length === 0) {
          // No source changes — everything that changed lives inside the
          // task folder. Offer to include it, or bail out if nothing changed.
          const hasRepoChanges = await hasChangesToCommit(repoRoot);
          if (!hasRepoChanges) {
            return { kind: "noChanges" };
          }

          const choice = await askCommitPushInChatV1({
            taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
            decisionKey: "commitPushIncludeTaskFolder",
            token,
            whatHappened:
              `${commitPushTaskLabel(resolvedTask)} — no source code changes found outside the task folder.\n\n` +
              "Only the task's planning files (in the task folder) have changed. " +
              "Include the task folder in this commit instead?",
            whyUserNeeded:
              "The task folder holds planning metadata, not source changes, so including it is your choice.",
            options: [
              {
                optionId: "includeTaskFolder",
                label: "Include Task Folder Changes",
                consequence: "Stages the task folder's planning files in this commit.",
                recordedNext: "including the task folder's planning files and continuing",
              },
              {
                optionId: "cancel",
                ...COMMIT_PUSH_NOT_NOW_V1,
              },
            ],
            recommendation: {
              optionId: "includeTaskFolder",
              reasoning: "Include them when the planning records belong with this commit.",
            },
          });
          if (choice !== "includeTaskFolder") {
            return { kind: "notCompleted", reason: "taskFolderChangesDeclined" };
          }
          includeTaskFolder = true;
          ({ scopedFiles, repoFiles, runArtifactPaths, sensitiveFilePaths, excludedControlPaths } =
            await getChangedFiles(repoRoot, resolvedTask.taskFolderPath, includeTaskFolder));

          if (scopedFiles.length === 0) {
            // All task-folder changes were run artifacts
            const artifactChoice = await askCommitPushInChatV1({
              taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
              decisionKey: "commitPushIncludeRunArtifacts",
              token,
              whatHappened:
                `${commitPushTaskLabel(resolvedTask)} — the only changes in the task folder are run artifacts ` +
                "(runs/, context-pack.md). " +
                "These are excluded from the default staged set because they " +
                "contain AI prompts and file contents.\n\n" +
                "Include run artifacts in this commit?",
              whyUserNeeded:
                "Run artifacts contain AI prompts and file contents, so publishing them is your call.",
              options: [
                {
                  optionId: "includeRunArtifacts",
                  label: "Include Run Artifacts",
                  consequence: "Stages the task's run artifacts in this commit.",
                  recordedNext: "including the run artifacts and continuing",
                },
                {
                  optionId: "cancel",
                  ...COMMIT_PUSH_NOT_NOW_V1,
                },
              ],
              recommendation: {
                optionId: "cancel",
                reasoning: "Leave run artifacts out unless they are needed in the repository.",
              },
            });
            if (artifactChoice === "includeRunArtifacts") {
              const taskRelative = path
                .relative(repoRoot, resolvedTask.taskFolderPath)
                .replace(/\\/g, "/");
              // Chat transcripts are never eligible for this override — even
              // though they live under the task folder like run artifacts,
              // the transcript staging policy (Option A) never stages them.
              // Filtered against `sensitiveFilePaths` (this same
              // getChangedFiles call's classification), not a basename
              // re-check: a transcript renamed to an innocuous basename still
              // inside the task folder carries a destination path that
              // getChangedFiles has already tagged as sensitive because its
              // rename origin was a transcript, but whose own basename would
              // pass a plain SENSITIVE_TASK_FILE_BASENAMES check.
              // Workflow-control paths are equally ineligible for the
              // run-artifact override (§2.4 rule 5 applies in every mode).
              const sensitivePathSet = new Set([...sensitiveFilePaths, ...excludedControlPaths]);
              scopedFiles.push(...repoFiles.filter((f) => {
                if (!(f === taskRelative || f.startsWith(taskRelative + "/"))) return false;
                return !sensitivePathSet.has(f);
              }));
            } else {
              return { kind: "notCompleted", reason: "runArtifactsDeclined" };
            }
          }
        }

        return {
          kind: "scoped",
          repoRoot,
          scope: { scopedFiles, repoFiles, runArtifactPaths, sensitiveFilePaths, excludedControlPaths, includeTaskFolder },
        };
      } catch (error) {
        if (error instanceof vscode.CancellationError) {
          throw error;
        }
        return {
          kind: "notCompleted",
          reason: "unexpectedError",
          detail: `Commit and push failed: ${getErrorMessage(error)}`,
        };
      }
    }
  );
}

/**
 * §10.2's final preview-and-confirmation step as its own coordinator-native
 * step, run directly by `commitPushRowV1.ts`'s `executeCommitPushV1` after
 * `resolveCommitPushStagingScopeV1` and before the remaining save/
 * PR-description/commit-message/staging/commit/push steps below. This is
 * the flow's critical safety gate — staging and pushing are NOT reversible
 * once changes reach a shared remote — so nothing here mutates the working
 * tree or index; it only re-derives the
 * branch/push-destination for display and asks the user to confirm.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export async function confirmCommitPushScopeV1(
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  scope: CommitPushResolvedScopeV1,
  token?: vscode.CancellationToken
): Promise<CommitPushConfirmResultV1> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (): Promise<CommitPushConfirmResultV1> => {
      try {
        // Get current branch and push destination for the confirm dialog,
        // through the same read-only checkGitPublishReadiness the automatic
        // Publish-entry preflight (publishPreflight.ts) already ran before
        // scheduling this command — so manual and automatic publishing can
        // never drift on what "repo/branch/remote ready" means, mirroring
        // the completion-lint preflight sharing above.
        const gitReadiness = await checkGitPublishReadiness(resolvedTask.taskFolderPath);
        if (!gitReadiness.ok) {
          throw new Error(gitReadiness.reason);
        }
        const currentBranch = gitReadiness.currentBranch;
        const pushDestination = gitReadiness.pushDestination;
        const hasUpstream = gitReadiness.hasUpstream;
        const singleRemote = gitReadiness.singleRemote;
        if (!hasUpstream && !singleRemote) {
          // Unreachable in practice — checkGitPublishReadiness already
          // returns ok:false for this case above — but kept as a defensive
          // guard so a future readiness-contract change fails loud instead
          // of silently attempting an ambiguous push below.
          throw new Error(
            `Push target is ambiguous: ${pushDestination}. ` +
              `Set an upstream manually with: git push -u <remote> ${currentBranch}`
          );
        }

        // Final gate (the invariant): re-applied here regardless of which
        // path built `scope.scopedFiles` — default fetch, include-task-folder
        // re-fetch, or the run-artifact override re-add — so no chat
        // transcript can reach the preview the user is about to confirm.
        const scopedFiles = stripSensitiveTaskFiles(scope.scopedFiles, repoRoot, resolvedTask.taskFolderPath);
        const nextScope: CommitPushResolvedScopeV1 = { ...scope, scopedFiles };

        // ----------------------------------------------------------------
        // ⚠️  CONFIRMATION DIALOG with file preview and push destination
        //
        // This is the critical safety gate. Staging and pushing are NOT
        // reversible once changes reach a shared remote.
        // ----------------------------------------------------------------
        const MAX_PREVIEW_FILES = 15;
        const previewFiles = scopedFiles.slice(0, MAX_PREVIEW_FILES);
        const remaining = scopedFiles.length - previewFiles.length;

        const scopeLabel = scope.includeTaskFolder
          ? "all repository changes, including the task folder"
          : "source changes only (task folder excluded by default)";

        const fileList = previewFiles
          .map((f) => {
            const isRunArtifact = scope.runArtifactPaths.includes(f);
            const marker = isRunArtifact ? " ⚠ (run artifact — contains AI prompts)" : "";
            return `  • ${renderPath(f)}${marker}`;
          })
          .join("\n");
        const moreNote =
          remaining > 0 ? `\n  … and ${remaining} more file(s)` : "";

        const notStagedCount = scope.repoFiles.length - scopedFiles.length;
        const repoExtra =
          !scope.includeTaskFolder && notStagedCount > 0
            ? `\n\n(${notStagedCount} file(s) changed in the task folder — not staged by default)`
            : "";
        const sensitiveExtra =
          scope.sensitiveFilePaths.length > 0
            ? `\n\n(${scope.sensitiveFilePaths.length} chat transcript file(s) excluded — plaintext prompt/response content, never staged by this command)`
            : "";
        const controlExtra =
          scope.excludedControlPaths.length > 0
            ? `\n\n(${scope.excludedControlPaths.length} workflow-control/private file(s) excluded — Ensemble runtime records, never staged by this command)`
            : "";

        const confirmMessage =
          `⚠️ Commit and push ${commitPushTaskLabel(resolvedTask)} — please review carefully\n\n` +
          `Scope: ${scopeLabel}\n` +
          `Branch: ${currentBranch}\n` +
          `Destination: ${pushDestination}\n\n` +
          `Files to be staged (${scopedFiles.length} total):\n` +
          fileList +
          moreNote +
          repoExtra +
          sensitiveExtra +
          controlExtra +
          `\n\nPushing is outward-facing and largely irreversible.\n` +
          `Run artifacts (runs/, context-pack.md) contain AI prompts and file contents.\n` +
          `See DISCLAIMER.md §4-5 for full risk details.\n\n` +
          `Proceed?`;

        // bugs4 item 34: "View Full List" shows the list and asks the SAME confirmation
        // again, in this same run — the admission and the check results carry over, so
        // nothing re-runs and Commit & Push / Cancel stay one click away.
        let fullListShown = false;
        let confirmed: string | undefined;
        for (;;) {
          confirmed = await askCommitPushInChatV1({
            taskFolderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
            decisionKey: "commitPushFinalScopeConfirmation",
            token,
            whatHappened: fullListShown
              ? buildFullListConfirmMessageV1({
                  title: `Commit and push ${commitPushTaskLabel(resolvedTask)} — please review carefully`,
                  scopeLabel,
                  currentBranch,
                  pushDestination,
                  scopedFiles: scopedFiles.map((f) => {
                    const isRunArtifact = scope.runArtifactPaths.includes(f);
                    return `${renderPath(f)}${isRunArtifact ? " ⚠ (run artifact — contains AI prompts)" : ""}`;
                  }),
                  trailer: `${repoExtra}${sensitiveExtra}${controlExtra}`,
                })
              : confirmMessage,
            whyUserNeeded:
              "Pushing is outward-facing and largely irreversible; nothing is staged or pushed until you confirm.",
            options: [
              {
                optionId: "commitAndPush",
                label: "Commit & Push",
                consequence: "Stages these files, commits them, and pushes the branch.",
                recordedNext: "staging, committing and pushing now",
              },
              ...(fullListShown
                ? []
                : [
                    {
                      optionId: "viewFullList",
                      label: "View Full List",
                      consequence:
                        "Shows every file in this chat (and in the Commit Preview output channel), then asks this same question again. Nothing is committed and the checks do not run again.",
                      recordedNext: "showing the list; the confirmation is offered again",
                    },
                  ]),
              {
                optionId: "cancel",
                ...COMMIT_PUSH_NOT_NOW_V1,
              },
            ],
            recommendation: {
              optionId: "commitAndPush",
              reasoning: "Proceed once the scope, branch, destination, and files look right.",
            },
          });
          if (confirmed !== "viewFullList") {
            break;
          }
          fullListShown = true;
          // Also mirror the list to the output channel, as before.
          const channel = getCommitPreviewChannel();
          channel.clear();
          channel.appendLine("=== Ensemble: Commit Preview — Full File List ===");
          channel.appendLine("");
          channel.appendLine(`Scope: ${scopeLabel}`);
          channel.appendLine(`Branch: ${currentBranch}`);
          channel.appendLine(`Destination: ${pushDestination}`);
          channel.appendLine("");
          channel.appendLine(`Files to be staged (${scopedFiles.length} total):`);
          for (const f of scopedFiles) {
            const isRunArtifact = scope.runArtifactPaths.includes(f);
            const marker = isRunArtifact
              ? "  [run artifact — contains AI prompts and file contents]"
              : "";
            channel.appendLine(`  ${renderPath(f)}${marker}`);
          }
          if (!scope.includeTaskFolder && notStagedCount > 0) {
            channel.appendLine("");
            channel.appendLine("Not staged (inside task folder, excluded by default):");
            const taskRelative = path
              .relative(repoRoot, resolvedTask.taskFolderPath)
              .replace(/\\/g, "/");
            for (const f of scope.repoFiles) {
              const inTaskFolder = f === taskRelative || f.startsWith(taskRelative + "/");
              if (inTaskFolder) {
                channel.appendLine(`  ${renderPath(f)}`);
              }
            }
          }
          if (scope.sensitiveFilePaths.length > 0) {
            channel.appendLine("");
            channel.appendLine("Excluded — chat transcripts (plaintext prompt/response content, never staged by this command):");
            for (const f of scope.sensitiveFilePaths) {
              channel.appendLine(`  ${renderPath(f)}`);
            }
          }
          if (scope.excludedControlPaths.length > 0) {
            channel.appendLine("");
            channel.appendLine("Excluded — workflow-control/private files (Ensemble runtime records, never staged by this command):");
            for (const f of scope.excludedControlPaths) {
              channel.appendLine(`  ${renderPath(f)}`);
            }
          }
          channel.appendLine("");
          channel.appendLine("The same confirmation is asked again in the task chat; nothing has been committed.");
          channel.show(true);
        }

        if (confirmed !== "commitAndPush") {
          return { kind: "notCompleted", reason: "userCancelled" };
        }

        // The confirmation may have waited as long as the owner was away. A
        // recorded passing result used to skip the checks only stands if it still
        // matches the tree now; otherwise nothing is staged and the owner is told.
        const stillCurrent = await revalidateReusedCommitPushChecksV1(resolvedTask);
        if (!stillCurrent.ok) {
          return { kind: "notCompleted", reason: "checksNoLongerCurrent", detail: stillCurrent.detail };
        }

        return { kind: "confirmed", gitReadiness, scope: nextScope };
      } catch (error) {
        if (error instanceof vscode.CancellationError) {
          throw error;
        }
        return {
          kind: "notCompleted",
          reason: "unexpectedError",
          detail: `Commit and push failed: ${getErrorMessage(error)}`,
        };
      }
    }
  );
}

/**
 * §10.2's "save" step (plan §3.8) as its own coordinator-native function —
 * `commitPushRowV1.ts`'s `executeCommitPushV1` calls this directly,
 * immediately after `confirmCommitPushScopeV1` accepts, instead of this work
 * living opaquely inside one delegated "core" call. Saves dirty documents
 * relevant to the resolved staging scope; never stages, commits, or pushes.
 *
 * Emits the flow's progress-summary line once, here, at the start of the
 * remaining (post-confirmation) sequence — the same point the former single
 * delegated call used to emit it from, before this step existed on its own.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export type CommitPushSaveResultV1 =
  | { readonly kind: "saved" }
  | {
      readonly kind: "notCompleted";
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "saveFailed" | "unexpectedError">;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail?: string;
    };

export async function saveCommitPushDocumentsV1(
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  includeTaskFolder: boolean
): Promise<CommitPushSaveResultV1> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushSaveResultV1> => {
      NotificationRouter.emitProgressSummary(
        `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
        taskOperations.rootOperationIdFor(resolvedTask.taskFolderPath)
      );
      try {
        progress.report({ message: "Saving open files..." });
        const saved = await saveDirtyDocuments(
          resolvedTask.taskFolderPath,
          repoRoot,
          includeTaskFolder
        );
        if (!saved.ok) {
          return { kind: "notCompleted", reason: "saveFailed", detail: saved.detail };
        }
        return { kind: "saved" };
      } catch (error) {
        if (error instanceof vscode.CancellationError) {
          throw error;
        }
        return {
          kind: "notCompleted",
          reason: "unexpectedError",
          detail: `Commit and push failed: ${getErrorMessage(error)}`,
        };
      }
    }
  );
}

/**
 * §10.2's "PR description" step as its own coordinator-native function,
 * called directly by `executeCommitPushV1` right after
 * `saveCommitPushDocumentsV1` succeeds. Generates `pr-description.md` from
 * task artifacts and writes it atomically (temp file + rename), then
 * reapplies the §2.4 sensitive/control-path gate to `scopedFiles` — the
 * true invariant point immediately before the commit-message review's modal
 * preview (whose acceptance is what actually stages these files). Nothing
 * rebuilds `scopedFiles` between here and the eventual `git add`, but this
 * call is what makes that a property of the code rather than an assumption.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export type CommitPushPrDescriptionResultV1 =
  | { readonly kind: "generated"; readonly scopedFiles: string[] }
  | {
      readonly kind: "notCompleted";
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "unexpectedError">;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail?: string;
    };

export async function generateCommitPushPrDescriptionV1(
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  scopedFiles: string[]
): Promise<CommitPushPrDescriptionResultV1> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushPrDescriptionResultV1> => {
      try {
        progress.report({ message: "Generating PR description..." });
        const prDescription = await generatePRDescription(
          resolvedTask.taskFolderPath,
          resolvedTask.folderName,
          scopedFiles
        );
        const prDescPath = path.join(
          resolvedTask.taskFolderPath,
          "pr-description.md"
        );
        const prDescUri = vscode.Uri.file(prDescPath);

        // Write PR description atomically
        const tempPath = prDescPath + ".tmp";
        const tempUri = vscode.Uri.file(tempPath);
        await vscode.workspace.fs.writeFile(
          tempUri,
          new TextEncoder().encode(prDescription)
        );
        await vscode.workspace.fs.rename(tempUri, prDescUri, {
          overwrite: true,
        });

        // Final gate, reapplied immediately before the commit-message
        // review's modal confirmation preview (whose acceptance performs
        // the actual `git add`, in stageAndCommitCommitPushV1).
        const gatedScopedFiles = stripSensitiveTaskFiles(scopedFiles, repoRoot, resolvedTask.taskFolderPath);
        return { kind: "generated", scopedFiles: gatedScopedFiles };
      } catch (error) {
        if (error instanceof vscode.CancellationError) {
          throw error;
        }
        return {
          kind: "notCompleted",
          reason: "unexpectedError",
          detail: `Commit and push failed: ${getErrorMessage(error)}`,
        };
      }
    }
  );
}

/**
 * §10.2's "commit message review" step as its own coordinator-native
 * function, called directly by `executeCommitPushV1` right after
 * `generateCommitPushPrDescriptionV1` succeeds. Generated from the
 * configured Publish-stage model when possible, always shown to the user in
 * a modal preview to review, regenerate, or accept before anything is
 * staged or committed — staging, commit, and push all happen AFTER the user
 * confirms the message here (stage-after-confirm); cancelling or dismissing
 * the dialog leaves the index untouched. May instead return structured
 * questions (routed to Chat With AI by `buildCommitMessage`/
 * `resumeCommitMessage` themselves) that this attempt must end on rather
 * than falling back to a placeholder message the caller could commit
 * without realizing clarification was needed.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export type CommitPushMessageReviewResultV1 =
  | { readonly kind: "confirmed"; readonly message: string }
  | { readonly kind: "questionsPosted"; readonly interactionId: InteractionIdV1; readonly correlation: ActionCorrelationV1 }
  | {
      readonly kind: "notCompleted";
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "commitMessageCancelled" | "unexpectedError">;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail?: string;
    };

export async function reviewCommitPushMessageV1(
  op: TaskOperationHandle,
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  scopedFiles: string[],
  runArtifactPaths: string[],
  pushDestination: string,
  explicitArg: CommitAndPushTaskArg | undefined,
  chatViewProvider: ChatViewProvider | undefined,
  // The commitPush.v1 ROW's own coordinator operationId (commitPushRowV1.ts).
  // Threaded down to reviewCommitMessage's nested commitPushMetadata.v1
  // invocation so it opens a CHILD lease on this same task binding instead
  // of self-deadlocking against this row's own held lease. Undefined only
  // for a hypothetical caller outside the commitPush.v1 row (none exists in
  // production today), in which case the nested call falls back to a plain
  // top-level acquire — unchanged prior behavior.
  coordinatorOperationId: OperationIdV1 | undefined,
  /** See `buildCommitMessage`'s matching param — passed straight through to `reviewCommitMessage`. */
  dispatchProbe?: { coordinatorOutcome?: TaskActionOutcomeV1 }
): Promise<CommitPushMessageReviewResultV1> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushMessageReviewResultV1> => {
      try {
        progress.report({ message: "Generating commit message..." });
        const commitTaskTitle = await resolveTaskTitle(
          vscode.Uri.file(resolvedTask.taskFolderPath),
          resolvedTask.folderName,
          resolvedTask.progress
        );
        const reviewResult = await reviewCommitMessage(
          repoRoot,
          vscode.Uri.file(resolvedTask.taskFolderPath),
          commitTaskTitle,
          scopedFiles,
          runArtifactPaths,
          pushDestination,
          resolvedTask.workspaceFolder ?? vscode.Uri.file(resolvedTask.taskFolderPath),
          op.token!,
          resolvedTask.progress.status,
          chatViewProvider,
          extractResumeInteraction(explicitArg),
          coordinatorOperationId,
          dispatchProbe
        );
        if (reviewResult.kind === "questionsPosted") {
          // No "cancelled" notification here — buildCommitMessage/
          // resumeCommitMessage already warned the user and routed the
          // question to Chat With AI. This is a genuine `questions` outcome,
          // not a decline: carry the metadata attempt's own
          // correlation/interactionId so commitPushRowV1.ts can map it to
          // the standard coordinator `questions` outcome.
          return {
            kind: "questionsPosted",
            interactionId: reviewResult.interactionId,
            correlation: reviewResult.correlation,
          };
        }
        // "refused": a used Resume, already reported through the resume's own `onSettled`.
        if (reviewResult.kind === "declined" || reviewResult.kind === "refused") {
          return { kind: "notCompleted", reason: "commitMessageCancelled" };
        }
        return { kind: "confirmed", message: reviewResult.message };
      } catch (error) {
        if (error instanceof vscode.CancellationError) {
          // A genuine mid-flight cancellation (e.g. the operation's token
          // fired while awaiting a provider call). Rethrown to the caller
          // (executeCommitPushV1), which ends the operation as cancelled.
          throw error;
        }
        return {
          kind: "notCompleted",
          reason: "unexpectedError",
          detail: `Commit and push failed: ${getErrorMessage(error)}`,
        };
      }
    }
  );
}

/**
 * §10.2's "staging and commit" step as its own coordinator-native function,
 * called directly by `executeCommitPushV1` right after
 * `reviewCommitPushMessageV1` returns a confirmed message. Stages exactly
 * `scopedFiles`, re-verifies the index for private/workflow-control content
 * that may have slipped in since the confirmation preview (§2.4 rule 7,
 * rolling staging back via `git reset` on a hit), then commits. Never
 * pushes — `pushCommitPushV1` is a separate step so a commit failure can
 * never reach the push step at all.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export type CommitPushStageAndCommitResultV1 =
  | { readonly kind: "committed" }
  | {
      readonly kind: "notCompleted";
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "gitCommitFailed" | "checksNoLongerCurrent">;
      // See `checkCommitPushIndexPrivacyV1`'s `detail` field — same contract.
      readonly detail: string;
    };

export async function stageAndCommitCommitPushV1(
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  scopedFiles: string[],
  confirmedMessage: string
): Promise<CommitPushStageAndCommitResultV1> {
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushStageAndCommitResultV1> => {
      // Final freshness gate: before anything is staged, and outside the try below so
      // a refusal never runs its `git reset` over changes the owner had staged already.
      const stillChecked = await verifyCommitPushCheckedTreeBeforeStagingV1(resolvedTask);
      if (!stillChecked.ok) {
        return { kind: "notCompleted", reason: "checksNoLongerCurrent", detail: stillChecked.detail };
      }
      progress.report({ message: "Staging changes..." });
      try {
        if (scopedFiles.length > 0) {
          await runGitCommand(repoRoot, "add", ["--", ...scopedFiles]);
        }
        // §2.4 rule 7: re-read the INDEX after staging and verify no
        // private/workflow-control content slipped in — e.g. a path that
        // changed shape between the proposal build and the add, or
        // pre-staged records swept in by the "Commit Everything Together"
        // path. A hit rolls the staging back (the catch below runs
        // `git reset`) and aborts before any commit exists.
        const postAddForbidden = findForbiddenStagedRecordsV1(
          await collectStagedIndexRecordsV1(repoRoot),
          repoRoot,
          resolvedTask.taskFolderPath
        );
        if (postAddForbidden.length > 0) {
          throw new Error(
            `staging was rolled back — ${postAddForbidden.length} private/workflow-control file(s) reached the git index ` +
              `(first: ${postAddForbidden[0]!.path}). Unstage or remove them and retry.`
          );
        }
        progress.report({ message: "Creating commit..." });
        await runGitCommand(repoRoot, "commit", ["-m", confirmedMessage]);
      } catch (error) {
        // Undo any staging performed above so a retry starts clean.
        try {
          await runGitCommand(repoRoot, "reset", []);
        } catch {
          // Best effort.
        }
        return {
          kind: "notCompleted",
          reason: "gitCommitFailed",
          detail: `Commit failed: ${getErrorMessage(error)}`,
        };
      }
      // The commit just advanced HEAD: any review artifact whose recorded
      // reviewed-commit predates it is now stale, and must say so at the top
      // rather than only in a trailing HTML comment (review freshness
      // follow-up — see utils/reviewFreshness.ts). Best-effort: the commit
      // already landed, so a courtesy marker must never fail it.
      await refreshStaleReviewBannersForTaskV1(resolvedTask.taskFolderPath);
      return { kind: "committed" };
    }
  );
}

/**
 * §10.2's "push" step as its own coordinator-native function, called
 * directly by `executeCommitPushV1` right after
 * `stageAndCommitCommitPushV1` succeeds. Push failure keeps the local
 * commit — it is never rolled back automatically, since that would mutate
 * the user's git history without explicit instruction; the user is told how
 * to undo manually.
 *
 * @internal exported for the commitPush.v1 row and for testing
 */
export type CommitPushPushResultV1 = {
  /** Short ID of the commit that was (or was not) pushed; "" when it could not be read. */
  readonly commit: string;
  readonly branch: string;
  /** `<remote>/<branch>` the push was aimed at. */
  readonly destination: string;
} & (
  | {
      readonly kind: "completed";
      // The exact success text (plan §3.8: "the coordinator owns ...
      // presentation") — `executeCommitPushV1` shows this itself, exactly
      // once, via `presentCommitPushCoreResultV1`; this function performs no
      // notification/UI side effect of its own.
      readonly detail: string;
    }
  | {
      readonly kind: "notCompleted";
      readonly reason: Extract<CommitAndPushNotCompletedReasonV1, "pushFailed">;
      readonly detail: string;
      readonly failure: PushFailureTextV1;
    }
);

export async function pushCommitPushV1(
  resolvedTask: ResolvedTaskContext,
  repoRoot: string,
  gitReadiness: Extract<GitPublishReadiness, { ok: true }>
): Promise<CommitPushPushResultV1> {
  const { pushDestination, hasUpstream, singleRemote, currentBranch } = gitReadiness;
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: `Committing and pushing ${commitPushTaskLabel(resolvedTask)}...`,
      cancellable: false,
    },
    async (progress): Promise<CommitPushPushResultV1> => {
      progress.report({ message: "Pushing to remote..." });
      const commit = await runGitCommand(repoRoot, "rev-parse", ["--short", "HEAD"])
        .then(({ stdout }) => stdout.trim())
        .catch(() => "");
      const destination = hasUpstream ? pushDestination : `${singleRemote}/${currentBranch}`;
      const pushed = { commit, branch: currentBranch, destination };
      // English error text whatever the system language, so it can be recognised.
      const pushEnv = { LC_ALL: "C" };
      try {
        if (hasUpstream) {
          await runGitCommand(repoRoot, "push", [], pushEnv);
        } else if (singleRemote) {
          await runGitCommand(repoRoot, "push", ["-u", singleRemote, currentBranch], pushEnv);
        }
        return {
          ...pushed,
          kind: "completed",
          detail: `Successfully committed and pushed ${commitPushTaskLabel(resolvedTask)} to ${pushDestination}`,
        };
      } catch (error) {
        // Push failed after commit was created — keep the local commit.
        // Do NOT automatically roll back: this mutates the user's git
        // history without their explicit instruction.
        const remote = await describeUpstreamRemoteV1(repoRoot, currentBranch, singleRemote);
        const failure = describePushFailureV1({
          errorText: getErrorMessage(error),
          remoteName: remote.remoteName,
          remoteUrl: remote.remoteUrl,
          branch: hasUpstream ? remote.remoteBranch : currentBranch,
        });
        return {
          ...pushed,
          kind: "notCompleted",
          reason: "pushFailed",
          failure,
          detail:
            `Push failed: ${failure.reason}. Your local commit was kept — it has NOT been rolled back automatically.\n\n` +
            `Next: ${failure.nextStep}`,
        };
      }
    }
  );
}

/**
 * Invoke the `commitPush.v1` registry row (plan §3.8/§10.1/§10.2) for an
 * ALREADY-RESOLVED task — used by every call site below, so eligibility and
 * settlement logging run through the coordinator exactly once per
 * invocation, regardless of which public entry point (or internal composite
 * step) is driving it. The row's `execute` passes THIS exact `resolvedTask`
 * straight through its coordinator-native steps (never re-resolving one),
 * so the task the coordinator bound its correlation/eligibility check to is
 * guaranteed to be the task actually acted on. Every outcome except a
 * pre-`execute` rejection (ineligible stage/status, or duplicate lease) has
 * already had its specific reason shown to the user exactly once, by
 * `presentCommitPushCoreResultV1` from inside `executeCommitPushV1`
 * (`commitPushRowV1.ts`) — the coordinator's own presentation step, not any
 * of the coordinator-native step functions above, none of which show a
 * notification of their own for a reason they set. This helper only surfaces
 * a message for the pre-`execute` cases nothing has said anything about yet.
 */
/** @internal exported for testing */
export async function invokeCommitPushRowV1(
  resolvedTask: ResolvedTaskContext,
  services: Omit<CommitPushServicesV1, "resolvedTask">,
  /**
   * Item 2 / Step 57a completion fix (2026-09-29 review): an out-param the
   * caller (commitAndPushTask/completeCommitAndPushTask, which manage their
   * own admission release) can supply to read back this row's coordinator
   * outcome once it settles, so it can be recorded via
   * `recordAdmissionReleaseTriggerV1` before their terminal safe release —
   * mirroring `runImplementationWithAI`'s own `dispatchProbe`. This is the
   * TOP-level `commitPush.v1` row's own outcome (the admission-holding
   * invocation). A nested `commitPushMetadata.v1` commit-message-generation
   * call (`buildCommitMessage`/`resumeCommitMessage`) that itself times out
   * or is cancelled is a separate, CHILD coordinator invocation under the
   * same lease — `services.dispatchProbe` (Step 57a review fix, 2026-09-29)
   * reads that child outcome back, and below, when the child was cut off by
   * a deadline/cancellation, ITS outcome is what gets recorded here instead
   * of the top-level row's own outcome: the row still falls back to a
   * deterministic commit message and reports "completed" in that case, which
   * would otherwise mask a provider process from the child invocation that
   * may still be running.
   */
  dispatchProbe?: { coordinatorOutcome?: TaskActionOutcomeV1 }
): Promise<void> {
  const derivedBinding = deriveTaskBindingV1(resolvedTask.progress);
  if (!derivedBinding.ok) {
    NotificationRouter.showError(
      `${commitPushTaskLabel(resolvedTask)} — commit and push failed: this task's ownership binding could not be verified. ` +
        `The task's progress file needs recovery.`
    );
    await postCommitPushNotStartedInChatV1(
      resolvedTask,
      "This task's ownership binding could not be verified, so it cannot be tied to its own files.",
      "Recover the task's progress file first; the same attempt fails until then.",
      false
    );
    return;
  }
  const metadataDispatchProbe: { coordinatorOutcome?: TaskActionOutcomeV1 } = {};
  const outcome = await invokeLifecycleRowV1({
    actionKey: COMMIT_PUSH_ACTION_KEY_V1,
    taskFolderPath: resolvedTask.taskFolderPath,
    taskBindingId: derivedBinding.binding.bindingId,
    chatDocumentIdentitySeed: resolvedTask.canonicalId,
    workspaceCwd: resolvedTask.workspaceFolder?.fsPath ?? path.dirname(resolvedTask.taskFolderPath),
    taskStatus: resolvedTask.progress.status ?? "active",
    taskStage: resolvedTask.progress.currentStage,
    rawInput: { taskFolderPath: resolvedTask.taskFolderPath },
    taskDisplayName: resolvedTask.progress.displayName,
    // The row's `execute` (commitPushRowV1.ts) must act on this EXACT
    // resolved/bound task, never re-resolve one from mutable current-task
    // state — see the coordinator-native step functions' header comments
    // above (saveCommitPushDocumentsV1 onward).
    services: { ...services, resolvedTask, dispatchProbe: metadataDispatchProbe },
  });
  if (dispatchProbe) {
    // The child's outcome is strictly the more urgent one for release
    // safety when it was itself cut off by a deadline/cancellation — see
    // this function's `dispatchProbe` param doc comment above.
    const childOutcome = metadataDispatchProbe.coordinatorOutcome;
    dispatchProbe.coordinatorOutcome =
      childOutcome && deriveAdmissionReleaseTriggerV1(childOutcome) ? childOutcome : outcome;
  }
  if (outcome.kind === "completed") {
    return;
  }
  if (outcome.kind === "questions") {
    // Not a failure: commit-message generation returned structured
    // questions. The question already reached Chat With AI and the
    // "answer in Chat With AI, then start Commit and Push again" warning
    // was already shown from inside reviewCommitMessage/buildCommitMessage
    // (commitAndPushTask.ts's `generate` helper) at the exact point this
    // outcome was produced — nothing more to show here, and definitely not
    // the generic "could not start" error below.
    return;
  }
  if (outcome.kind === "cancelled" && outcome.code === "userCancelled") {
    // The coordinator-native step that produced this outcome already showed
    // "Commit and push cancelled." via NotificationRouter at the exact
    // point that produced this outcome (commitPushRowV1.ts's `userCancelled`
    // mapping) — nothing more to show.
    return;
  }
  if (outcome.kind === "failed" && outcome.code.startsWith("commitPush.") && outcome.code !== "commitPush.servicesUnavailable") {
    // The coordinator-native step that produced this outcome already showed
    // the specific reason for every `commitPush.<CommitAndPushNotCompletedReasonV1>`
    // code (see that type's header) — this just recognizes the whole family
    // instead of one now-retired exact string, so a caller doesn't ALSO get
    // the generic "could not start" message below on top of the real one.
    return;
  }
  if (outcome.kind === "failed" && outcome.code === "actionNotEligibleForStage") {
    // The row's real, coordinator-owned stage eligibility (commitPushRowV1.ts)
    // rejected this before any of the coordinator-native steps ever ran —
    // same user-facing message those steps used to show internally after
    // their own now-redundant (but still present, defense-in-depth) stage
    // check.
    const stageName = STAGE_DISPLAY_NAMES[resolvedTask.progress.currentStage];
    NotificationRouter.showWarning(
      `${commitPushTaskLabel(resolvedTask)} — task is at stage "${stageName}" — must be completed before committing and pushing.`
    );
    await postCommitPushNotStartedInChatV1(
      resolvedTask,
      `The task is at "${stageName}", and Commit & Push only runs once the task has reached Publish.`,
      "Finish the current stage (or Complete & Move On) until the task is at Publish, then choose Commit & Push.",
      false
    );
    return;
  }
  // A pre-execute rejection (ineligible task status, or another coordinator
  // action already holding this task's lease) — nothing has told the user
  // anything yet.
  // chat1 Steps 18 and 19: plain words, never the bare outcome code. A task another action holds gets
  // the one holder warning (what holds it, since when, what to do) instead of a generic error.
  const held = buildTaskHeldRefusalMessageV1({
    outcome,
    taskFolderPath: resolvedTask.taskFolderPath,
    canonicalId: resolvedTask.canonicalId,
    progress: resolvedTask.progress,
    folderName: resolvedTask.folderName,
    attemptedAction: "Commit & Push",
    attemptedVerb: "commit and push",
  });
  if (held !== undefined) {
    showTaskHeldRefusalWarningV1(held, resolvedTask);
    await postCommitPushNotStartedInChatV1(
      resolvedTask,
      "Another action already holds the task.",
      "Wait for the other action to finish or stop it, then choose Commit & Push again.",
      true
    );
    return;
  }
  const detail = describeTaskActionFailureV1(outcome);
  NotificationRouter.showError(`${commitPushTaskLabel(resolvedTask)} — commit and push could not start: ${detail}.`);
  await postCommitPushNotStartedInChatV1(
    resolvedTask,
    `The task was not eligible to start (${detail}): its status does not allow it, or another action already holds the task.`,
    "Wait for the other action to finish or resume the task, then choose Commit & Push again.",
    true
  );
}

/**
 * Commit and push the current task (public command entry point).
 *
 * Acquires the process-global Commit/Push token before anything else — a
 * duplicate invocation is rejected immediately, before argument
 * normalization, task resolution, lint, prompts, staging, commit, or push
 * setup. See the coordinator-native step functions above (checked via
 * `commitPushRowV1.ts`'s `executeCommitPushV1`) for the actual behavior;
 * both public entries reach them through the `commitPush.v1` registry row.
 */
export async function commitAndPushTask(
  inventory: TaskInventory,
  explicitArg?: CommitAndPushTaskArg,
  currentTaskStore?: CurrentTaskStore,
  parentOperation?: TaskOperationHandle,
  extensionContext?: vscode.ExtensionContext,
  chatViewProvider?: ChatViewProvider
): Promise<CommitPushDuplicateRejectedV1 | void> {
  if (!acquireCommitPushToken()) {
    return rejectDuplicateCommitPush();
  }
  // ── Early work admission (v1 fixes item 1, Part 1a, "publish/complete
  // actions" route) ── acquired right after the process-global token, before
  // the startup barrier below (this command's first awaited setup step),
  // whenever the target folder is known synchronously — either directly from
  // `explicitArg` (see `extractSynchronousCommitPushFolderPathV1`'s doc
  // comment for why this command needs its own admission rather than
  // inheriting one) or, for a canonicalId-only/true no-arg invocation, via
  // `peekTaskFolderPathSynchronouslyV1`'s in-memory inventory/current-task
  // lookup (2026-09-09 review completion blocker: those two shapes used to
  // fall through to "late" admission AFTER `waitUntilReady()`/task
  // resolution, leaving the setup-phase watchdog race open). The peek is a
  // best-effort guess, corrected below once `resolveCommitPushTargetTaskV1`
  // returns the authoritative target.
  //
  // 2026-09-10 review completion blocker (narrowed further): the
  // resolution-in-flight stand-down (`beginTargetResolutionV1`) used to start
  // only around `resolveCommitPushTargetTaskV1` further below — AFTER this
  // early guessed-target admission had already been awaited. The guess can be
  // wrong or absent (true no-arg invocation, cold current-task-store cache),
  // and while this await was outstanding the watchdog was still free to
  // pause whatever the eventual real target turns out to be, since the
  // same-process stand-down had not begun yet. Starting it here closes that
  // gap; `endTargetResolutionV1()` (in the inner `finally` below, once
  // resolution completes) balances this call on every path, including the
  // early-refusal return immediately below.
  const taskRootCandidatePathsV1 = resolveTaskRootCandidates().map((candidate) => candidate.absolutePath);
  const targetResolutionHandle = await beginTargetResolutionV1(taskRootCandidatePathsV1);
  // 2026-09-11 review completion blocker (`b5a1f851...-0`): a real filesystem
  // write error protecting this resolution window must fail dispatch before
  // setup, same as a per-task admission write error already does — never
  // silently fall through to same-process-only protection.
  if (targetResolutionHandle.writeFailedRootPaths.length > 0) {
    NotificationRouter.showError(describeTargetResolutionWriteFailureV1(targetResolutionHandle));
    await endTargetResolutionV1(targetResolutionHandle);
    releaseCommitPushToken();
    return;
  }
  // 2026-09-14 review architectural blocker (`b5a1f851...-0`): see
  // `chatWithStage.ts`'s identical call site.
  if (targetResolutionHandle.unprotectedRootPaths.length > 0) {
    NotificationRouter.showError(describeTargetResolutionUnprotectedRootsV1(targetResolutionHandle));
    await endTargetResolutionV1(targetResolutionHandle);
    releaseCommitPushToken();
    return;
  }
  // 2026-09-11 review architectural blocker (`d620c877...-1`): `earlyFolderPath`
  // is a raw, unvalidated caller-supplied path (or a best-effort in-memory
  // peek) — this now goes through the same shared
  // `acquireEarlyWorkAdmissionForCandidatePathV1` helper every other early-
  // admission route uses, instead of acquiring bookkeeping directly against
  // an unvalidated path (validation-before-bookkeeping, plus containment
  // observability against `taskRootCandidatePathsV1`). `resolveCommitPushTargetTaskV1`
  // below remains the sole authoritative ownership/workspace-binding check.
  const earlyFolderPath =
    extractSynchronousCommitPushFolderPathV1(explicitArg) ??
    peekTaskFolderPathSynchronouslyV1(inventory, normalizeArg(explicitArg), currentTaskStore);
  const early = await acquireEarlyWorkAdmissionForCandidatePathV1({
    candidatePath: earlyFolderPath,
    purpose: "admission",
    commandId: "commitAndPushTask",
    taskRootCandidatePaths: taskRootCandidatePathsV1,
  });
  if (early && early.outcome !== "acquired") {
    await endTargetResolutionV1(targetResolutionHandle);
    NotificationRouter.showWarning(describeWorkAdmissionRefusalForUserV1(early));
    await postCommitPushBusyInChatV1(earlyFolderPath, describeWorkAdmissionRefusalForUserV1(early));
    offerBusyRefusalChoicesOnceV1(early);
    releaseCommitPushToken();
    return;
  }
  let handle: WorkAdmissionHandleV1 | undefined = early?.outcome === "acquired" ? early.handle : undefined;
  let heartbeat = handle
    ? setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1)
    : undefined;
  // Item 2 / Step 57: the pre-invocation candidate-switch releases below are
  // unconditional and immediate — nothing could have been spawned yet under
  // that claim. Only the TERMINAL release in the outer `finally` (after
  // `invokeCommitPushRowV1`'s commit-message metadata provider invocation
  // may have run) goes through the shared safe-release bookkeeping
  // (`releaseAdmissionSafelyV1` below).
  const releaseCurrentAdmissionV1 = async (): Promise<void> => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (handle) {
      const toRelease = handle;
      handle = undefined;
      await toRelease.release();
    }
  };
  const safeReleaseStateV1 = createSafeAdmissionReleaseStateV1();
  const onAdmissionHeldV1 = createAdmissionHeldNotifierV1();
  const onAdmissionReleasedV1 = (): void => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    handle = undefined;
  };
  async function heartbeatTickV1(): Promise<void> {
    if (!handle) {
      return;
    }
    await handle.heartbeat();
    if (safeReleaseStateV1.releaseRequested && !safeReleaseStateV1.released) {
      await trySafeAdmissionReleaseV1(safeReleaseStateV1, handle, onAdmissionHeldV1, onAdmissionReleasedV1);
    }
  }
  const releaseAdmissionSafelyV1 = async (): Promise<void> => {
    await requestSafeAdmissionReleaseV1(safeReleaseStateV1, handle, onAdmissionHeldV1, onAdmissionReleasedV1);
  };
  // Item 2 / Step 57a completion fix: read back by invokeCommitPushRowV1's
  // own dispatchProbe param so this function's terminal
  // recordAdmissionReleaseTriggerV1 call (right before its safe release) can
  // settle the held marker's operationId/trigger against this round's ACTUAL
  // coordinator outcome instead of leaving them unset.
  const commitPushDispatchProbeV1: { coordinatorOutcome?: TaskActionOutcomeV1 } = {};
  try {
    // Duplicate rejection stays first (the token check above reads no task
    // state); after that, block on the startup gate's classification pass
    // before the core's first task-state read (plan §1.4).
    //
    // 2026-09-10 review completion blocker (narrowed further): per-task
    // admission cannot protect a target that is not yet known — the peek
    // above can miss a refresh-discovered actual target entirely (its guess
    // predates the refresh that first reveals such a target). The watchdog's
    // whole pause pass stays stood down (via `beginTargetResolutionV1`, now
    // called BEFORE the early guessed-target admission acquisition above —
    // see that call site's own comment) through this barrier plus resolution
    // below. `endTargetResolutionV1()` in the `finally` immediately below
    // balances that single `beginTargetResolutionV1()` call.
    let resolvedTask: Awaited<ReturnType<typeof resolveCommitPushTargetTaskV1>>;
    try {
      await TaskCreationStartupReconcilerV1.waitUntilReady();
      // 2026-09-10 review completion blocker ("publish/complete actions"
      // route, narrowed further): upgrade admission the INSTANT
      // `resolveTaskContext` (inside `resolveCommitPushTargetTaskV1`) settles
      // on its final candidate, rather than waiting for it to fully return —
      // see `ResolveTaskOptions.onResolvedCandidate`'s doc comment for why a
      // real target can otherwise go unprotected for the length of
      // resolveTaskContext's own awaited `inventory.refresh()` plus every line
      // after it. The block below the call remains as a defense-in-depth
      // no-op for the ordinary case where this already ran.
      const admitCandidateV1 = async (candidate: TaskWithProgress): Promise<void> => {
        if (handle && handle.taskFolderPath !== candidate.taskFolderPath) {
          await releaseCurrentAdmissionV1();
        }
        if (!handle) {
          const late = await acquireWorkAdmissionV1({
            taskFolderPath: candidate.taskFolderPath,
            purpose: "admission",
            commandId: "commitAndPushTask",
          });
          if (late.outcome === "acquired") {
            handle = late.handle;
            heartbeat = setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1);
          }
        }
      };
      resolvedTask = await resolveCommitPushTargetTaskV1(inventory, explicitArg, currentTaskStore, admitCandidateV1);
    } finally {
      await endTargetResolutionV1(targetResolutionHandle);
    }
    if (!resolvedTask) {
      return;
    }
    // The early guess above can target the wrong task when it came from the
    // peek rather than a direct explicit-arg folder path (stale cache, or a
    // persisted current-task pointer resolution itself corrected). Release
    // it and fall through to ordinary late acquisition for the real target.
    if (handle && handle.taskFolderPath !== resolvedTask.taskFolderPath) {
      await releaseCurrentAdmissionV1();
    }
    if (!handle) {
      const late = await acquireWorkAdmissionV1({
        taskFolderPath: resolvedTask.taskFolderPath,
        purpose: "admission",
        commandId: "commitAndPushTask",
      });
      if (late.outcome !== "acquired") {
        const lateBusyWithTaskName = describeWorkAdmissionRefusalForUserV1(
          late,
          notificationTaskDisplayNameV1(resolvedTask.progress.displayName, resolvedTask.taskFolderPath)
        );
        NotificationRouter.showWarning(lateBusyWithTaskName);
        await postCommitPushBusyInChatV1(resolvedTask.taskFolderPath, lateBusyWithTaskName);
        offerBusyRefusalChoicesOnceV1(
          late,
          notificationTaskDisplayNameV1(resolvedTask.progress.displayName, resolvedTask.taskFolderPath)
        );
        return;
      }
      handle = late.handle;
      heartbeat = setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1);
    }
    // 2026-09-10 review completion blocker (new): check the reconciliation
    // result rather than discarding it — a genuine `userPaused` or
    // `unreadable` outcome must stop this command here, the same way
    // `completeCommitAndPushTask`'s first reconciliation already does. The
    // pre-reconciliation `resolvedTask.progress.status` snapshot alone can't
    // tell a real user pause apart from a watchdog pause this call just
    // reversed.
    const commitPushReconcileOutcome = await reconcileWatchdogPauseAgainstAdmissionV1(
      vscode.Uri.file(resolvedTask.taskFolderPath)
    );
    if (
      commitPushReconcileOutcome.outcome === "userPaused" ||
      commitPushReconcileOutcome.outcome === "unreadable"
    ) {
      NotificationRouter.showWarning(
        `${commitPushTaskLabel(resolvedTask)} — Commit and Push is only available for tasks that are not paused. Resume the task first.`
      );
      await postCommitPushNotStartedInChatV1(
        resolvedTask,
        "The task is paused, and Commit & Push only runs on a task that is not paused.",
        "Resume the task first, then choose Commit & Push.",
        false
      );
      return;
    }
    await invokeCommitPushRowV1(
      resolvedTask,
      {
        inventory,
        explicitArg,
        parentOperation,
        extensionContext,
        chatViewProvider,
      },
      commitPushDispatchProbeV1
    );
  } finally {
    recordAdmissionReleaseTriggerV1(safeReleaseStateV1, commitPushDispatchProbeV1.coordinatorOutcome);
    await releaseAdmissionSafelyV1();
    releaseCommitPushToken();
  }
}

/**
 * Combined complete + commit + push command.
 * Marks the task completed, selects the next task, and commits/pushes the completed task.
 *
 * Acquires the same process-global Commit/Push token as `commitAndPushTask`
 * before anything else, then — holding that token — calls
 * `invokeCommitPushRowV1` directly rather than the public `commitAndPushTask`
 * command, so it never tries (and fails) to acquire a token it already
 * holds.
 */
export async function completeCommitAndPushTask(
  inventory: TaskInventory,
  explicitArg?: CommitAndPushTaskArg,
  currentTaskStore?: CurrentTaskStore,
  extensionContext?: vscode.ExtensionContext,
  chatViewProvider?: ChatViewProvider
): Promise<CommitPushDuplicateRejectedV1 | void> {
  if (!acquireCommitPushToken()) {
    return rejectDuplicateCommitPush();
  }
  // ── Early work admission (v1 fixes item 1, Part 1a, "publish/complete
  // actions" route) — see `commitAndPushTask`'s own admission block and
  // `extractSynchronousCommitPushFolderPathV1`'s doc comment. This composite
  // command's setup (stage transition, completion, next-task selection) all
  // runs inside the single `runTrackedOperation` root below, so admission is
  // held across the whole function, released only in the outer `finally`.
  //
  // 2026-09-09 review completion blocker: a canonicalId-only/true no-arg
  // invocation used to acquire admission only AFTER `waitUntilReady()` and
  // `resolveTaskContext` below resolved with `allowPaused: false` — meaning a
  // watchdog pause landing during that unprotected setup window would fail
  // resolution itself (the task now reads as paused) before ever reaching the
  // point where holding admission would have reversed it. Peeking the likely
  // target synchronously, via the same in-memory inventory/current-task
  // lookup `commitAndPushTask` uses — including `peekTaskFolderPathSynchronouslyV1`'s
  // unique-active-task mirror of `resolveTaskContext`'s own step 3 (2026-09-10:
  // closes the no-persisted-pointer/stale-pointer/paused-pointer redirect case
  // too, not only the populated-pointer cache hit) — closes this for every
  // case `resolveTaskContext` can unambiguously resolve; a genuine cold-cache
  // miss with no unique active-task fallback still falls through to late
  // acquisition below, same as before.
  //
  // 2026-09-10 review completion blocker (narrowed further): the
  // resolution-in-flight stand-down (`beginTargetResolutionV1`) used to start
  // only around `resolveTaskContext` further below — AFTER this early
  // guessed-target admission had already been awaited. The guess can be
  // wrong or absent (true no-arg invocation, cold current-task-store cache),
  // and while this await was outstanding the watchdog was still free to
  // pause whatever the eventual real target turns out to be, since the
  // same-process stand-down had not begun yet. Starting it here closes that
  // gap; `endTargetResolutionV1()` (in the inner `finally` below, once
  // resolution completes) balances this call on every path, including the
  // early-refusal return immediately below.
  const taskRootCandidatePathsV1 = resolveTaskRootCandidates().map((candidate) => candidate.absolutePath);
  const targetResolutionHandle = await beginTargetResolutionV1(taskRootCandidatePathsV1);
  // 2026-09-11 review completion blocker (`b5a1f851...-0`): a real filesystem
  // write error protecting this resolution window must fail dispatch before
  // setup, same as a per-task admission write error already does — never
  // silently fall through to same-process-only protection.
  if (targetResolutionHandle.writeFailedRootPaths.length > 0) {
    NotificationRouter.showError(describeTargetResolutionWriteFailureV1(targetResolutionHandle));
    await endTargetResolutionV1(targetResolutionHandle);
    releaseCommitPushToken();
    return;
  }
  // 2026-09-14 review architectural blocker (`b5a1f851...-0`): see
  // `chatWithStage.ts`'s identical call site.
  if (targetResolutionHandle.unprotectedRootPaths.length > 0) {
    NotificationRouter.showError(describeTargetResolutionUnprotectedRootsV1(targetResolutionHandle));
    await endTargetResolutionV1(targetResolutionHandle);
    releaseCommitPushToken();
    return;
  }
  // 2026-09-11 review architectural blocker (`d620c877...-1`): route through
  // the shared early-admission helper (validation-before-bookkeeping plus
  // containment observability) instead of acquiring directly against an
  // unvalidated raw/peeked path — see the sibling call site above for the
  // full rationale.
  const earlyFolderPath =
    extractSynchronousCommitPushFolderPathV1(explicitArg) ??
    peekTaskFolderPathSynchronouslyV1(inventory, normalizeArg(explicitArg), currentTaskStore);
  const early = await acquireEarlyWorkAdmissionForCandidatePathV1({
    candidatePath: earlyFolderPath,
    purpose: "admission",
    commandId: "completeCommitAndPushTask",
    taskRootCandidatePaths: taskRootCandidatePathsV1,
  });
  if (early && early.outcome !== "acquired") {
    await endTargetResolutionV1(targetResolutionHandle);
    NotificationRouter.showWarning(describeWorkAdmissionRefusalForUserV1(early));
    await postCommitPushBusyInChatV1(earlyFolderPath, describeWorkAdmissionRefusalForUserV1(early));
    offerBusyRefusalChoicesOnceV1(early);
    releaseCommitPushToken();
    return;
  }
  let handle: WorkAdmissionHandleV1 | undefined = early?.outcome === "acquired" ? early.handle : undefined;
  let heartbeat = handle
    ? setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1)
    : undefined;
  // Item 2 / Step 57: the pre-invocation candidate-switch releases below are
  // unconditional and immediate — nothing could have been spawned yet under
  // that claim. Only the TERMINAL release in the outer `finally` (after
  // `invokeCommitPushRowV1`'s commit-message metadata provider invocation
  // may have run) goes through the shared safe-release bookkeeping
  // (`releaseAdmissionSafelyV1` below).
  const releaseCurrentAdmissionV1 = async (): Promise<void> => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (handle) {
      const toRelease = handle;
      handle = undefined;
      await toRelease.release();
    }
  };
  const safeReleaseStateV1 = createSafeAdmissionReleaseStateV1();
  const onAdmissionHeldV1 = createAdmissionHeldNotifierV1();
  const onAdmissionReleasedV1 = (): void => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    handle = undefined;
  };
  async function heartbeatTickV1(): Promise<void> {
    if (!handle) {
      return;
    }
    await handle.heartbeat();
    if (safeReleaseStateV1.releaseRequested && !safeReleaseStateV1.released) {
      await trySafeAdmissionReleaseV1(safeReleaseStateV1, handle, onAdmissionHeldV1, onAdmissionReleasedV1);
    }
  }
  const releaseAdmissionSafelyV1 = async (): Promise<void> => {
    await requestSafeAdmissionReleaseV1(safeReleaseStateV1, handle, onAdmissionHeldV1, onAdmissionReleasedV1);
  };
  // Item 2 / Step 57a completion fix: shared by both invokeCommitPushRowV1
  // call sites below (only one of which ever actually dispatches, per that
  // branch's own control flow), read back so this function's terminal
  // recordAdmissionReleaseTriggerV1 call settles the held marker's
  // operationId/trigger against this round's ACTUAL coordinator outcome.
  const commitPushDispatchProbeV1: { coordinatorOutcome?: TaskActionOutcomeV1 } = {};
  try {
    // Duplicate rejection stays first (the token check above reads no task
    // state); after that, block on the startup gate's classification pass
    // before this callback's first task-state read (plan §1.4).
    //
    // 2026-09-10 review completion blocker (narrowed further): per-task
    // admission cannot protect a target that is not yet known — the peek
    // above can miss a refresh-discovered actual target entirely (its guess
    // predates the refresh that first reveals such a target). The watchdog's
    // whole pause pass stays stood down (via `beginTargetResolutionV1`, now
    // called BEFORE the early guessed-target admission acquisition above —
    // see that call site's own comment) through this barrier plus resolution
    // below. `endTargetResolutionV1()` in the `finally` immediately below
    // balances that single `beginTargetResolutionV1()` call.
    const resolverArg = normalizeArg(explicitArg);
    // 2026-09-10 review completion blocker ("publish/complete actions"
    // route, narrowed further): this call used to pass `allowPaused: false`,
    // so a watchdog-provenance pause landing on the real target during
    // resolveTaskContext's OWN resolution (its internal `inventory.refresh()`,
    // discovering a task the early guess above could not have known about —
    // see `ResolveTaskOptions.onResolvedCandidate`'s doc comment) made
    // resolution itself report "not found", before this command ever got a
    // chance to acquire admission and reverse that pause — exactly the trap
    // this task exists to close. Resolving with `allowPaused: true` instead,
    // and reconciling a watchdog pause the INSTANT the candidate is settled
    // (via the hook, before resolveTaskContext's own `allowPaused` gate would
    // otherwise apply), closes that gap. `reconcileOutcome` records whether
    // reconciliation actually cleared a watchdog pause, so a GENUINE user
    // pause (or a quota park, which also sets `status: "paused"`) still
    // correctly reports "no active task" below — the in-memory
    // `resolvedTask.progress.status` snapshot predates any reversal write,
    // so it alone can't be trusted to tell the two apart.
    let reconcileOutcome: WorkAdmissionPauseReconciliationV1 | undefined;
    const admitCandidateV1 = async (candidate: TaskWithProgress): Promise<void> => {
      if (handle && handle.taskFolderPath !== candidate.taskFolderPath) {
        await releaseCurrentAdmissionV1();
      }
      if (!handle) {
        const late = await acquireWorkAdmissionV1({
          taskFolderPath: candidate.taskFolderPath,
          purpose: "admission",
          commandId: "completeCommitAndPushTask",
        });
        if (late.outcome === "acquired") {
          handle = late.handle;
          heartbeat = setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1);
        }
      }
      if (handle) {
        reconcileOutcome = await reconcileWatchdogPauseAgainstAdmissionV1(vscode.Uri.file(candidate.taskFolderPath));
      }
    };
    let resolvedTask: Awaited<ReturnType<typeof resolveTaskContext>>;
    try {
      await TaskCreationStartupReconcilerV1.waitUntilReady();
      resolvedTask = await resolveTaskContext(inventory, resolverArg, {
        allowPaused: true,
        onResolvedCandidate: admitCandidateV1,
      }, currentTaskStore);
    } finally {
      await endTargetResolutionV1(targetResolutionHandle);
    }

    // 2026-09-10 review completion blocker (new): `resolvedTask.progress.status`
    // is the snapshot `resolveTaskContext` read BEFORE `admitCandidateV1` ran
    // its reconciliation — if a GENUINE user pause landed in that narrow gap
    // (between the read and reconciliation observing it), the snapshot still
    // says "active" even though reconciliation just found the task paused by
    // a user. `reconcileOutcome`, when present, is a FRESH read taken at
    // reconciliation time and must win over the stale snapshot: `userPaused`
    // means genuinely paused right now regardless of what the snapshot says;
    // `unreadable` means the state could not be confirmed at all and must be
    // treated the same as "could not resolve". Only when reconciliation never
    // ran at all (`reconcileOutcome === undefined` — admission itself could
    // not be acquired for this candidate) does the snapshot remain the only
    // available signal.
    // v1 fixes item 1, Part 1b step 13 ("audit every pause-sensitive read ...
    // command self-checks"): the fallback branch (reconciliation never ran —
    // admission itself could not be acquired) used to trust the raw `status`
    // field directly, which wrongly reports "still paused" for a watchdog
    // pause a revocation has already advanced the fence past but whose
    // on-disk `status` some later admission acquisition has not yet repaired.
    // The resolver's fence check is independent of admission acquisition, so
    // it applies here exactly as well as it would have with a live marker.
    const stillGenuinelyPaused =
      !!resolvedTask &&
      (reconcileOutcome
        ? reconcileOutcome.outcome === "userPaused" || reconcileOutcome.outcome === "unreadable"
        : await isEffectivelyPausedV1(resolvedTask.taskFolderPath, resolvedTask.progress));

    if (!resolvedTask || stillGenuinelyPaused) {
      if (resolverArg) {
        NotificationRouter.showError(
          "The task could not be found. It may have been deleted or moved. " +
            "Please refresh the Tasks panel and try again."
        );
      } else {
        NotificationRouter.showInformation(
          "No active task found to complete, commit, and push."
        );
      }
      return;
    }

    // The early guess above can target the wrong task when it came from the
    // peek rather than a direct explicit-arg folder path. Release it and fall
    // through to ordinary late acquisition for the real target.
    if (handle && handle.taskFolderPath !== resolvedTask.taskFolderPath) {
      await releaseCurrentAdmissionV1();
    }

    if (!handle) {
      const late = await acquireWorkAdmissionV1({
        taskFolderPath: resolvedTask.taskFolderPath,
        purpose: "admission",
        commandId: "completeCommitAndPushTask",
      });
      if (late.outcome !== "acquired") {
        NotificationRouter.showWarning(
          describeWorkAdmissionRefusalForUserV1(
            late,
            notificationTaskDisplayNameV1(resolvedTask.progress.displayName, resolvedTask.taskFolderPath)
          )
        );
        offerBusyRefusalChoicesOnceV1(
          late,
          notificationTaskDisplayNameV1(resolvedTask.progress.displayName, resolvedTask.taskFolderPath)
        );
        return;
      }
      handle = late.handle;
      heartbeat = setInterval(() => void heartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1);
    }
    // 2026-09-10 review completion blocker (narrowed further): this second
    // reconciliation — run after the late re-acquisition above corrects a
    // wrong early guess — discarded its result too, so a genuine user pause
    // (or unreadable progress) landing between the first check above and this
    // point could still let the command continue. Same fix as the first
    // check: a fresh `userPaused`/`unreadable` outcome here must win over
    // continuing, not just over the stale pre-reconciliation snapshot.
    const secondReconcileOutcome = await reconcileWatchdogPauseAgainstAdmissionV1(
      vscode.Uri.file(resolvedTask.taskFolderPath)
    );
    if (
      secondReconcileOutcome.outcome === "userPaused" ||
      secondReconcileOutcome.outcome === "unreadable"
    ) {
      NotificationRouter.showInformation(
        "No active task found to complete, commit, and push."
      );
      return;
    }

    // Check stage eligibility: must be at final review stage (impl-low-review) or completed
    if (resolvedTask.progress.currentStage !== "impl-low-review") {
      if (resolvedTask.progress.currentStage === "publish") {
        // Already completed: borrow the token this callback already holds
        // and route through the commitPush.v1 row directly.
        await invokeCommitPushRowV1(
          resolvedTask,
          {
            inventory,
            explicitArg,
            extensionContext,
            chatViewProvider,
          },
          commitPushDispatchProbeV1
        );
        return;
      }
      NotificationRouter.showWarning(
        `${commitPushTaskLabel(resolvedTask)} — "Complete, Commit and Push" is only available when the task is at the final review stage (Implementation: Low-Level Review) or completed.`
      );
      await postCommitPushNotStartedInChatV1(
        resolvedTask,
        'Complete, Commit and Push is only available at the final review stage (Implementation: Low-Level Review) or once the task is completed.',
        "Move the task to that stage, then choose Complete, Commit and Push.",
        false
      );
      return;
    }

    // One root operation guards the ENTIRE composite — lint, advance, complete,
    // next-task selection, and the commit/push itself (registered below as a
    // child of this root, so it never contends for the lock this root holds).
    const lockKey = resolvedTask.taskFolderPath;
    const completeTaskLabel = commitPushTaskLabel(resolvedTask);
    await runTrackedOperation(
      lockKey,
      { label: "Complete, Commit and Push", taskName: resolvedTask.progress.displayName ?? resolvedTask.folderName, kind: "complete-commit-push" },
      async (op) => {
      // 1. Transition stage to "publish", then persist completion — both
      // through the coordinator's lifecycle rows (§10.2's transfer: the
      // strict progress stack and the exhaustive field policy own these
      // writes, never the permissive patch). Completion does not run lint or
      // test checks here — the commitPush.v1 row invoked below owns those —
      // but its lifecycle row does require the stage artifact, so a missing
      // Publish review cannot be silently completed.
      const workspaceCwd =
        resolvedTask.workspaceFolder?.fsPath ?? path.dirname(resolvedTask.taskFolderPath);
      // Plan §3.9: the task-binding identity is the digest derived from this
      // task's persisted ownership + taskFolder, never the raw canonical
      // folder path — the same derivation every provider row uses for the
      // same task, so leases and audit records key on one identity per task
      // regardless of which action touches it. Derived once and reused for
      // both lifecycle calls below (ownership does not change across a stage
      // transition).
      const derivedBinding = deriveTaskBindingV1(resolvedTask.progress);
      if (!derivedBinding.ok) {
        NotificationRouter.showError(
          `${completeTaskLabel}: could not complete — its ownership binding could not be verified. ` +
            `The task's progress file needs recovery.`
        );
        return;
      }
      const taskBindingId = derivedBinding.binding.bindingId;
      // v1 fixes item 1, Part 1b step 13 ("audit every pause-sensitive read ...
      // advancement gates"): the lifecycle row's own eligibility check
      // (`eligibility.statuses: ["active"]`, `taskActionCoordinatorV1.ts`'s
      // `eligibilityFailure`) reads whatever `taskStatus` is passed here
      // verbatim — it never re-derives it. The self-checks above already
      // refuse a GENUINE pause, but a watchdog pause whose fence a revocation
      // has already advanced past can still read "paused" on disk (repair is
      // best-effort and may not have landed yet), which would otherwise trip
      // `actionNotEligibleForStatus` here even though this command already
      // proved the task is not really paused. Shared, dedicated-tested
      // computation (`resolveEffectiveStageTaskStatusV1`) — same fix as
      // reviewActions.ts's `advanceStageViaNextStageRowV1`, which uses the
      // identical function rather than reimplementing it.
      const effectiveStageTaskStatus = await resolveEffectiveStageTaskStatusV1(
        resolvedTask.taskFolderPath,
        resolvedTask.progress
      );
      const stageOutcome = await invokeLifecycleRowV1({
        actionKey: NEXT_STAGE_ACTION_KEY_V1,
        taskFolderPath: resolvedTask.taskFolderPath,
        taskBindingId,
        chatDocumentIdentitySeed: resolvedTask.canonicalId,
        workspaceCwd,
        taskStatus: effectiveStageTaskStatus,
        taskStage: resolvedTask.progress.currentStage,
        rawInput: {
          taskFolderPath: resolvedTask.taskFolderPath,
          // The eligibility check above pinned the stage to impl-low-review;
          // the row re-validates it as a CAS against the freshly re-read
          // progress (mirroring the retired advanceStage compare-and-set).
          expectedSourceStage: "impl-low-review",
          targetStage: "publish",
        },
        taskDisplayName: resolvedTask.progress.displayName,
      });
      if (stageOutcome.kind !== "completed") {
        // chat1 Steps 18 and 19: a task another action holds gets the one holder warning.
        if (reportCompleteCommitPushHeldV1(stageOutcome, resolvedTask, op)) {
          return;
        }
        const detail = describeTaskActionFailureV1(stageOutcome);
        NotificationRouter.showWarning(
          `${completeTaskLabel}: could not persist completion (${detail}).`
        );
        return;
      }

      // Completing this command is a lifecycle transition, not merely reaching
      // Publish. Persist completion (status + completedAt + the completedStages
      // tick the markTaskDone policy column owns) before selecting another
      // task so the one active-task invariant remains true across refreshes
      // and reloads.
      const doneOutcome = await invokeLifecycleRowV1({
        actionKey: MARK_TASK_DONE_ACTION_KEY_V1,
        taskFolderPath: resolvedTask.taskFolderPath,
        taskBindingId,
        chatDocumentIdentitySeed: resolvedTask.canonicalId,
        workspaceCwd,
        // The nextStage row above just landed the task at active/publish —
        // exactly markTaskDone's eligibility gate.
        taskStatus: "active",
        taskStage: "publish",
        rawInput: { taskFolderPath: resolvedTask.taskFolderPath },
        taskDisplayName: resolvedTask.progress.displayName,
      });
      if (doneOutcome.kind !== "completed") {
        if (reportCompleteCommitPushHeldV1(doneOutcome, resolvedTask, op)) {
          return;
        }
        const detail = describeTaskActionFailureV1(doneOutcome);
        NotificationRouter.showError(
          `${completeTaskLabel}: could not persist completion (${detail}). Please try again.`
        );
        return;
      }

      // 2. Refresh inventory
      await inventory.refresh();

      // 3. Select next active task deterministically
      if (currentTaskStore) {
        const nextCanonicalId = selectNextTask(inventory, resolvedTask.canonicalId);
        if (nextCanonicalId) {
          await currentTaskStore.set(nextCanonicalId);
        } else {
          await currentTaskStore.clear();
        }
      }

      // 4. Run commit & push (the core, not the public command — this
      // callback already holds the process-global token) as a child of this
      // composite's root operation — still under the same exclusive lock, so
      // no second invocation can start between completion and the
      // commit/push handoff.
      const completedTask: IncompleteTask = {
        folderUri: vscode.Uri.file(resolvedTask.taskFolderPath),
        folderName: resolvedTask.folderName,
        progress: {
          ...resolvedTask.progress,
          currentStage: "publish", // Since it was just advanced
        },
        canonicalId: resolvedTask.canonicalId,
      };
      await invokeCommitPushRowV1(
        { ...resolvedTask, progress: completedTask.progress },
        {
          inventory,
          explicitArg: { task: completedTask },
          parentOperation: op,
          extensionContext,
          chatViewProvider,
        },
        commitPushDispatchProbeV1
      );
      }
    );
  } finally {
    recordAdmissionReleaseTriggerV1(safeReleaseStateV1, commitPushDispatchProbeV1.coordinatorOutcome);
    await releaseAdmissionSafelyV1();
    releaseCommitPushToken();
  }
}

/**
 * Register the commitAndPushTask command.
 */
export function registerCommitAndPushTaskCommand(
  context: vscode.ExtensionContext,
  inventory: TaskInventory,
  currentTaskStore?: CurrentTaskStore,
  chatViewProvider?: ChatViewProvider
): void {
  const disposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.commitAndPushTask",
    (arg?: CommitAndPushTaskArg) =>
      commitAndPushTask(inventory, arg, currentTaskStore, undefined, context, chatViewProvider)
  );
  // The Tasks-tree inline button's own command id. VS Code appends the
  // keybinding of a button's command to its tooltip ("Commit and Push
  // (Ctrl+Shift+Alt+P)"); the keybinding stays on `commitAndPushTask`, so
  // the inline button targets this keybinding-free alias instead. Same
  // handler, same arguments.
  const inlineDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.commitAndPushTaskInline",
    (arg?: CommitAndPushTaskArg) =>
      commitAndPushTask(inventory, arg, currentTaskStore, undefined, context, chatViewProvider)
  );
  const completeDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.completeCommitAndPushTask",
    (arg?: CommitAndPushTaskArg) =>
      completeCommitAndPushTask(inventory, arg, currentTaskStore, context, chatViewProvider)
  );
  // Relay only: deliberately in neither package.json nor the "Run on Runner" picker.
  const writeMessageDisposable = vscode.commands.registerCommand(
    WRITE_COMMIT_MESSAGE_COMMAND_V1,
    (arg?: { canonicalId?: string; taskFolderPath?: string; files?: unknown }) =>
      writeCommitMessageForViewerV1(inventory, arg)
  );
  context.subscriptions.push(disposable, inlineDisposable, completeDisposable, writeMessageDisposable);
}
