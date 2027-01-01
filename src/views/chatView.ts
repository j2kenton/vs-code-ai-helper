import * as vscode from "vscode";
import * as crypto from "crypto";
import { isViewerHostV1 } from "../state/hostRoleV1";
import { sendGlobalAssistantFromViewerV1, VIEWER_DECISION_EFFECT_COMMANDS_V1 } from "../services/viewerForwardingV1";
import * as path from "path";
import { normalizePath } from "../utils/taskRoot";
import { GLOBAL_ASSISTANT_CANONICAL_ID } from "../utils/chatHistoryConstants";
import { isReviewStage, STAGE_DISPLAY_NAMES, TaskProgress, TaskStage } from "../types/taskProgress";
import type { TaskActionOutcomeV1 } from "../types/taskActionOutcomeV1";
import {
  countPendingDecisionsForStageRowV1,
  countUnresolvedInteractionsV1,
  describeReviewStageScoreV1,
} from "./taskTreeProvider";
import { buildStageNavV1, isNavigableStageV1, StageNavV1 } from "./chatStageNavV1";
import { isTaskStatusHiddenFromDecisionsV1 } from "../services/hostDecisionMirrorV1";
import { resolveHeadCommitSha } from "../utils/gitRepoInfo";
import { notifyDesktop } from "../utils/desktopNotifier";
import { formatTaskNameForDisplay, taskKey, taskOperations } from "../utils/taskOperations";
import { readPublishChecksOutcomeV1 } from "../utils/publishChecksOutcomeV1";
import {
  endedBeforeStartLineV1,
  isLivePublishChecksRunV1,
  startingLineV1,
  stillStartingLineV1,
} from "../utils/startupAnnouncerLinesV1";
import { operationChatLabelV1 } from "../utils/stepLabelsV1";
import { logChatStatusToNotificationsV1 } from "../utils/chatStatusLogV1";
import { isConversationEntryV1 } from "./chatTranscriptFilterV1";
import { parseChatMarkdownV1 } from "../utils/chatMarkdownV1";
import { buildStatusGroupsV1 } from "./chatStatusGroupsV1";
import { readStatusExpandedIdsV1, saveStatusExpandChoiceV1 } from "./chatStatusExpandStateV1";
import {
  CHAT_ROW_FILTER_KEY_V1,
  CHAT_ROW_KINDS_V1,
  chatPaneFilterPayloadV1,
  countChatRowsV1,
  normalizeChatRowFilterV1,
  type ChatRowKindV1,
} from "./chatPaneFilterV1";
import { buildChatSyncNoticeV1, type ChatSyncNoticeV1, type CurrentChatPlaceSourceV1 } from "./chatSyncNoticeV1";
import {
  cardViewFromDecisionV1,
  cardViewFromSettlementV1,
  formSettlementV1,
  interactionSettlementV1,
  trimmedCardViewV1,
  type ChatCardViewV1,
} from "./chatCardLifecycleV1";
import {
  CARD_EXPAND_CHOICES_KEY_V1,
  forgetStaleCardExpandChoicesV1,
  isCardExpandedV1,
  readCardExpandChoicesV1,
  saveCardExpandChoiceV1,
} from "./chatCardExpandStateV1";
import { NotificationRouter, getNotificationRouterStatus } from "../utils/notificationRouter";
import { assertLegacyAiRouteAllowedV0 } from "../services/legacyAiActionSafetyGateV0";
import {
  appendChatInteraction,
  appendChatMessageV1,
  appendChatAnswerToPendingQuestionV1,
  AppendChatAnswerResultV1,
  CHAT_HISTORY_FILENAME,
  ChatDocumentInteractionV1,
  ChatHistoryRecoveryErrorV1,
  ChatMessage,
  LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
  loadTranscriptWithMigration,
  onDidChangeChatHistoryV1,
  OpenPlanItemsFormV1,
  readChatDocumentIdentityV1,
  readChatInteractions,
  readOpenPlanItemsFormsV1,
  recordChatInteractionAnswers,
  resetChatHistoryV1,
  resolveOrPrepareChatDocumentIdentityV1,
  settleChatInteraction,
} from "../utils/chatHistoryStore";
import { applyOpenPlanItemsFormSubmissionV1, dismissOpenPlanItemsFormV1 } from "../commands/decideOpenPlanItemsV1";
import { stripAttributionHeaders } from "../utils/fileUtils";
import { stripMoveOnSummaryV1 } from "../utils/moveOnSummaryV1";
import { writeRunLog } from "../utils/runLog";
import { formatDisplayTimestampPairV1, formatTimeHHmm, formatTimestampForDisplay } from "../utils/timeFormat";
import { buildRunStripV1, runStripChangedV1, type RunStripV1 } from "./chatRunStripV1";
import {
  appendOwnerEvidenceThenV1,
  OWNER_EVIDENCE_ANSWER_MARKER_V1,
  OwnerEvidenceSubmissionErrorV1,
} from "../utils/ownerEvidenceV1";
import { isChatFreeTextQuestionV1, settleChatFreeTextQuestionV1 } from "../utils/chatFreeTextV1";
import { describeResumeFailureWithStoredAnswerV1 } from "../utils/storedAnswerResumeV1";
import { offerActionInChatV1 } from "../utils/chatActionOfferV1";
import type { TaskOperationSnapshot } from "../utils/taskOperations";
import {
  decodeStructuredAnswersArrayV1,
  DEFAULT_TEXT_ANSWER_MAX_LENGTH_V1,
  QuestionOptionV1,
  StructuredAnswerV1,
  StructuredQuestionV1,
  validateStructuredAnswersV1,
} from "../types/structuredQuestionV1";
import {
  WorkflowDecisionOptionEffectV1,
  WorkflowDecisionOptionV1,
  WorkflowDecisionV1,
  isWorkflowDecisionCommandResultV1,
  type WorkflowDecisionCommandResultV1,
} from "../types/workflowDecisionV1";
import { AI_MODELS_NOT_OPENED_MESSAGE_V1 } from "../commands/configureStepModels";

/** An option running this only opens a view: it answers nothing, so its card stays. */
const OPEN_AI_MODELS_COMMAND_V1 = "vs-code-ai-helper.openAiModels";
import {
  armDeferredOptionRunV1,
  decideHeldDispatchV1,
  describeDeferredOptionHeldV1,
  describeDeferredOptionOutcomeV1,
  HELD_ANSWER_PAUSED_REASON_V1,
  type DeferredRunOutcomeV1,
} from "../utils/deferredOptionRunV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { OperationEndedLineTrackerV1 } from "../utils/operationEndedLineV1";
import { releaseOperationTerminalLineV1 } from "../utils/terminalLineEmitterV1";
import {
  holdDispatchingOptionsWhileOperationLiveV1,
  liveOperationBlockingOptionV1,
} from "../commands/fastForwardResumeSuffixV1";
import { ENSEMBLE_DISMISS_BUTTON_CSS_V1 } from "./sharedButtonStylesV1";
import {
  IDLE_RECONCILE_DISMISSALS_STATE_KEY_V1,
  idleReconcileGenerationV1,
  recordIdleReconcileDismissalV1,
  shouldBuildIdleReconcileCardV1,
  type IdleReconcileDismissalsV1,
} from "../utils/idleReconcileCardV1";
import {
  hasOpenStopCardForStageV1,
  isLatchClearedOfferV1,
  LATCH_CLEARED_OFFER_KEY_V1,
} from "../utils/stopCardReplacementV1";
import { trackedFilesHaveUncommittedChangesV1 } from "../utils/idleReconcileGitV1";
import {
  APPLY_OPTION_ID_V1,
  HELD_CARD_STAYS_OPEN_NOTE_V1,
  buildHeldTicksAnswerOptionsV1,
  offeredTickItemsOfV1,
} from "../commands/verifiedTicksHeldOptionsV1";
import {
  clearDecisionAnnouncedAsInformationOnlyV1,
  markDecisionAnnouncedAsInformationOnlyV1,
  renotifyHeldDecisionsV1,
} from "../utils/heldDecisionRenotifyV1";
import { describeLiveTaskOperationV1, getLiveTaskOperationV1 } from "../utils/liveTaskOperationLookupV1";
import {
  acquireOrAdoptWorkAdmissionV1,
  authorizeWorkAdmissionHandoffV1,
  hasLiveWorkAdmissionBestEffortV1,
  revokeWorkAdmissionHandoffV1,
  WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1,
  WorkAdmissionHandleV1,
  createSafeAdmissionReleaseStateV1,
  requestSafeAdmissionReleaseV1,
  trySafeAdmissionReleaseV1,
  recordAdmissionReleaseTriggerV1,
} from "../state/workAdmissionV1";
import { describeWorkAdmissionRefusalForUserV1 } from "../utils/busyAdmissionTextV1";
import { offerBusyRefusalChoicesInChatV1 } from "../utils/busyRefusalChoicesV1";
import { createAdmissionHeldNotifierV1 } from "../commands/releaseStuckAdmissionMarkers";
import { deriveApplicableVerifiedTicksV1 } from "../commands/applyReviewerVerifiedTicks";
import { decidePostReviewActionV1, IMPL_REVIEW_STAGES_V1 } from "../utils/reviewRouting";
import { ESCALATION_DECISION_KEYS_V1 } from "../utils/reviewEscalation";
import {
  currentActorNameV1,
  describeCardDismissalV1,
  describeWaitingCommandDismissWarningV1,
  describeQuestionSettlementV1,
  describeSettledDecisionRefusalV1,
  dismissPendingQuestionV1,
  retireQuestionIfWaiterGoneV1,
} from "../utils/cardLifecycleV1";
import {
  readEffectivePlanChecklistProgressForDisplayV1,
  readEffectivePlanChecklistProgressV1,
} from "../utils/effectiveReviewProgress";
import { formatChecklistPercentV1, truncateChecklistItemTextV1 } from "../utils/implementationChecklist";
import { renderHandoffFieldLineV1 } from "../types/handoffGuidanceV1";
import { isWaitingForHumanV1 } from "../utils/taskWatchdogV1";
import { SchedulingIntentStoreV1 } from "../state/schedulingIntentV1";
import { setChatRevealHandlerV1 } from "./chatRevealV1";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import {
  formatNotificationTaskLabelV1,
  notificationTaskDisplayNameV1,
} from "../utils/notificationTaskContextV1";
import { PaneFilterV1, toggledChoicesV1 } from "./paneFilterMenuV1";

export type { ChatMessage };

/**
 * Interaction ref plus the source correlation a webview Answer/Resume/Cancel
 * control acts against (plan §5.4/§6.1). `interactionId` is validated by the
 * services below against the durable transaction it names. `taskBindingId`
 * and `chatDocumentId` are the CURRENT task-local Chat document's own
 * authoritative binding (chatHistoryStore.ts's `readChatDocumentIdentityV1`)
 * — derived server-side by `resolveInteractionRef` below, never trusted from
 * the webview message itself — so a stale or foreign operation/interaction
 * pair (e.g. one left over from a document that was Reset, or one that never
 * belonged to this task) is rejected against the durable transaction's own
 * recorded binding, not only its interaction id. `sourceAttemptId` is the
 * mirrored interaction's own recorded question-time attempt (read from its
 * `ChatDocumentInteractionV1` record, also by `resolveInteractionRef`) — the
 * full task/document/source-attempt tuple `InteractionRefV1` requires
 * (plan §3.1 / AC-ID-03).
 */
export interface ChatInteractionRefV1 {
  readonly operationId: string;
  readonly interactionId: string;
  readonly taskBindingId: string;
  readonly chatDocumentId: string;
  readonly sourceAttemptId: string;
}

/** How often a dispatched action's "still preparing" state is checked. */
const STARTUP_ANNOUNCER_POLL_MS_V1 = 2_000;

/** Reports a decision-dispatched action that holds the task before it has registered an operation. */
interface StartupAnnouncerV1 {
  start(): void;
  tick(): void;
  stop(): void;
}

/** The bare client-supplied selector a webview interaction message carries — see `resolveInteractionRef`. */
interface ChatInteractionClientRefV1 {
  readonly operationId: string;
  readonly interactionId: string;
}

export type ChatInteractionServiceResultV1 =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type ChatInteractionResumeResultV1 =
  | {
      readonly ok: true;
      readonly settlement: "resumed" | "supersededByReplacementOperation";
      /**
       * Step 57a: the raw coordinator outcome from this Resume's dispatch,
       * when one was made — carried back so the caller's terminal
       * `recordAdmissionReleaseTriggerV1` call (right before its safe
       * release) can classify a deadline/cancellation settlement. `undefined`
       * on a Resume handler that never called `coordinator.resumeAction`
       * (e.g. Commit and Push's metadata resume, which settles through its
       * own callback).
       */
      readonly coordinatorOutcome?: TaskActionOutcomeV1;
    }
  | { readonly ok: false; readonly reason: string; readonly coordinatorOutcome?: TaskActionOutcomeV1 };

/**
 * The production Chat interaction transaction/coordinator surface Chat With
 * AI's structured Answer/Resume/Cancel controls act through (plan §5.4/§6.1).
 * Optional and set only once wired from extension.ts — `resume` in
 * particular requires the action coordinator, which nothing in production
 * constructs yet (pending the Generate Plan cohort landing); until then
 * Resume surfaces a clear "not available yet" message instead of silently
 * doing nothing. Answer and Cancel need only the durable transaction store
 * (already production-ready) and work as soon as `setInteractionServices` is
 * called.
 */
/**
 * A resolution carried out on behalf of another window (hostRelayV1.ts): the
 * conversation to acknowledge it in, and whether the option's effect is being
 * handed back for that window to run instead of running here.
 */
export interface RelayedResolutionContextV1 {
  readonly identity: ChatIdentity;
  readonly skipEffect: boolean;
}

export interface RelayedResolutionOutcomeV1 {
  readonly ok: boolean;
  readonly message?: string;
  /** True only when the store moved the decision out of `pending`. */
  readonly transitioned?: boolean;
  /** An effect for the answering window to run (viewerForwardingV1.ts). */
  readonly viewerEffect?: { readonly command: string; readonly args?: readonly unknown[] };
}

export interface ChatInteractionServicesV1 {
  submitAnswers(
    ref: ChatInteractionRefV1,
    rawAnswers: unknown,
    answerIdempotencyId: string
  ): Promise<ChatInteractionServiceResultV1>;
  cancel(ref: ChatInteractionRefV1): Promise<ChatInteractionServiceResultV1>;
  resume?(
    ref: ChatInteractionRefV1,
    resumeIdempotencyId: string,
    /**
     * Single-use same-process work-admission handoff token (2026-09-09
     * review completion blocker), minted by `resumeInteraction` below the
     * instant it has itself acquired durable admission for this task BEFORE
     * its own first await — i.e. before `readChatInteractions`, before this
     * service's `loadInteraction` await, and before any Resume handler's own
     * setup. Present only when that early acquisition succeeded; a handler
     * that needs admission (currently `resumeEditPreflightInteractionV1`)
     * adopts the SAME marker via `acquireOrAdoptWorkAdmissionV1` instead of
     * racing its own genesis, closing the setup-phase watchdog-pause race
     * across the whole chatView.ts → extension.ts → handler boundary. Absent
     * or unconsumed, a handler falls back to its own acquisition, exactly as
     * before this token existed.
     */
    admissionHandoffTokenV1?: string
  ): Promise<ChatInteractionResumeResultV1>;
  /**
   * Validates a Chat Send BEFORE the user's message is appended to the
   * transcript (plan §5.4/AC-CHAT-TX-02) — resolves the target task so a
   * stale/deleted reference is rejected without ever persisting a message
   * for a send `chatWithStage` would only reject moments later anyway.
   * Optional: when unset, Send proceeds straight to append (matches
   * pre-wiring behavior, and the "global" assistant target, which has no
   * task to validate).
   */
  validateSend?(target: ChatTarget, text: string): Promise<ChatInteractionServiceResultV1>;
  /**
   * A viewer window (hostRoleV1.ts) answers a workflow decision by handing it
   * to the runner that raised it. Unset everywhere else: the decision is
   * resolved and its effect run in this window.
   */
  resolveWorkflowDecision?(
    decisionId: string,
    optionId: string
  ): Promise<{
    readonly ok: boolean;
    readonly message?: string;
    /** An effect the runner handed back to run here (viewerForwardingV1.ts). */
    readonly viewerEffect?: { readonly command: string; readonly args?: readonly unknown[] };
  } | undefined>;
  /**
   * Resolve a task's current lifecycle status from the shared inventory.
   * Used by render() to hide (never delete) the stored conversation of a
   * completed/archived task; resume/reopen flips the status back to active
   * and the history reappears automatically. Optional: when unset (tests,
   * pre-wiring), every conversation renders as before. Returning undefined
   * (unknown task) also renders normally rather than hiding history on a
   * lookup miss.
   */
  getTaskStatus?(canonicalId: string): string | undefined;
}

export interface ChatTarget {
  canonicalId: string;
  taskFolderPath: string;
  stage: TaskStage;
  /** User-facing task name; falls back to the folder's date/task-ID code. */
  taskName?: string;
  /**
   * "global" marks the task-section global assistant, which has its own
   * fully separate history (stored in a dedicated folder, not any task's)
   * and is labeled as a global assistant rather than a task/stage chat.
   */
  kind?: "stage" | "global";
}

/** The identity fields an append/transcript operation is anchored to. */
type ChatIdentity = Pick<ChatTarget, "canonicalId" | "taskFolderPath">;

interface SendMessage {
  type: "send";
  text: string;
}

function isSendMessage(value: unknown): value is SendMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return candidate.type === "send" && typeof candidate.text === "string";
}

function isReadyMessage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  return (value as Record<string, unknown>).type === "ready";
}

function isOpenDecisionEvidenceMessageV1(value: unknown): value is { type: "openDecisionEvidence"; filePath: string } {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return candidate.type === "openDecisionEvidence" && typeof candidate.filePath === "string";
}

/**
 * The webview's bound reply control for ONE pending legacy question (Part 10
 * item 13e) — distinct from `SendMessage`, whose target is the shared,
 * general-purpose chat box that must never be interpreted as an answer.
 */
interface AnswerQuestionMessage {
  type: "answerQuestion";
  questionAt: string;
  text: string;
}

function isAnswerQuestionMessage(value: unknown): value is AnswerQuestionMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === "answerQuestion" &&
    typeof v.questionAt === "string" &&
    v.questionAt.length > 0 &&
    typeof v.text === "string"
  );
}

/** Dismiss one pending question card (bugs3 Step 8); records the dismissal, runs nothing. */
interface DismissQuestionMessage {
  type: "dismissQuestion";
  questionAt: string;
}

function isDismissQuestionMessage(value: unknown): value is DismissQuestionMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.type === "dismissQuestion" && typeof v.questionAt === "string" && v.questionAt.length > 0;
}

/**
 * The option id a decision card's Dismiss button resolves with. It is not one
 * of the card's own options: `resolveWorkflowDecision` recognises it before
 * any option lookup, so it relays to the runner like any other answer and
 * dispatches nothing.
 */
export const DISMISS_DECISION_OPTION_ID_V1 = "__dismiss__";

/** chat1 Step 15: what a card says inside itself when Dismiss left it open. */
export const CARD_DISMISS_STILL_OPEN_REASON_V1 =
  "Dismiss did not go through, so the card is still open. Try again, or check the Notifications view for the reason.";

interface InteractionActionMessage {
  /**
   * `confirmInteraction` is the single commit path behind the Confirm button:
   * submit the answers, then resume the action, in ONE handler invocation.
   *
   * It replaces a webview that posted `submitInteractionAnswers` and
   * `resumeInteraction` as two separate messages from one click, while a
   * second button (`Save Answers`) posted the submit on its own. Two buttons
   * that both submit meant the natural reading of the labels — save, then
   * resume — submitted the same answers twice and failed the second with
   * `interactionAlreadySettled` (observed 2026-08-19, jester
   * `2026-08-19_task_1` runs 002/003). One message, one commit path, no way
   * to submit twice from the UI.
   */
  type:
    | "submitInteractionAnswers"
    | "cancelInteraction"
    | "resumeInteraction"
    | "confirmInteraction";
  operationId: string;
  interactionId: string;
  /** Present only for "submitInteractionAnswers" and "confirmInteraction". */
  answers?: unknown;
}

/** A local-only interaction's option/effect pair, resolved while settling the
 * answer but deliberately not yet run — see
 * `settleLocalOnlyInteractionAnswersV1`'s doc comment for why running it must
 * wait until the settling `runQueued` call has fully resolved. */
interface LocalInteractionPendingEffectV1 {
  readonly stage: TaskStage;
  readonly option: QuestionOptionV1;
  readonly effect: WorkflowDecisionOptionEffectV1;
}

/** RC3 item 5, Step 10: the open-items form's single Apply message. */
interface SubmitOpenPlanItemsFormMessage {
  type: "submitOpenPlanItemsForm";
  formId: string;
  answers: unknown;
}

function isSubmitOpenPlanItemsFormMessage(value: unknown): value is SubmitOpenPlanItemsFormMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return v.type === "submitOpenPlanItemsForm" && typeof v.formId === "string" && v.formId.length > 0;
}

function isInteractionActionMessage(value: unknown): value is InteractionActionMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    (v.type === "submitInteractionAnswers" ||
      v.type === "cancelInteraction" ||
      v.type === "resumeInteraction" ||
      v.type === "confirmInteraction") &&
    typeof v.operationId === "string" &&
    v.operationId.length > 0 &&
    typeof v.interactionId === "string" &&
    v.interactionId.length > 0
  );
}

/**
 * The webview's single commit path for a `WorkflowDecisionV1` card: choosing
 * an option and pressing Confirm posts exactly this one message (task:
 * "Replace hidden notification decision buttons with explained, selectable
 * decisions" — PART 2 applies the SAME single-commit-path and acknowledgement
 * rules PART 0 established for structured questions, so the two decision
 * surfaces do not diverge).
 */
interface ResolveWorkflowDecisionMessage {
  type: "resolveWorkflowDecision";
  decisionId: string;
  optionId: string;
}

function isResolveWorkflowDecisionMessage(value: unknown): value is ResolveWorkflowDecisionMessage {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.type === "resolveWorkflowDecision" &&
    typeof v.decisionId === "string" &&
    v.decisionId.length > 0 &&
    typeof v.optionId === "string" &&
    v.optionId.length > 0
  );
}

export interface StageChatQuestion extends ChatTarget {
  question: string;
}

/**
 * A structured-question interaction to raise in Chat With AI (plan §6.1),
 * as opposed to StageChatQuestion's free-text legacy `role: "question"`
 * record. Two kinds of caller post one: a real coordinator-tracked action
 * whose provider returned `questions` (Resume settles it through
 * `ChatInteractionServicesV1`), and a caller with no backing operation at
 * all — `actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1` (2026-08-30 review
 * blocker on Part 10's no-context escalation fallback, `reviewEscalation.ts`)
 * — which settles entirely within `chatView.ts` (see
 * `LOCAL_ONLY_INTERACTION_ACTION_KEY_V1`'s doc comment) and supplies
 * `optionEffects` for the command each option should run.
 */
export interface StructuredChatQuestion extends ChatTarget {
  interactionId: string;
  operationId: string;
  actionKey: string;
  /** The question-time source attempt that produced these questions (plan §5.1) — required on every new interaction. */
  sourceAttemptId: string;
  questions: readonly StructuredQuestionV1[];
  /**
   * The operation's authoritative, coordinator-derived binding (plan §3.1),
   * passed straight through to `appendChatInteraction`'s required `binding`
   * param — every real coordinator-tracked caller already has this in hand
   * (`record.correlation`) and MUST supply it (plan §3.1 / AC-ID-03), so the
   * durable transaction and the task-local mirror can never disagree about
   * which task/document they belong to (see chatHistoryStore.ts's module
   * header and `appendChatInteraction`'s own binding checks). Omitted only by
   * a caller with no coordinator operation to derive it from
   * (`actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1`), in which case
   * `askInteraction` resolves it itself via
   * `resolveOrPrepareChatDocumentIdentityV1`.
   */
  binding?: {
    readonly taskBindingId: string;
    readonly chatDocumentId: string;
  };
  /** See `ChatDocumentInteractionV1.optionEffects` — set only alongside `actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1`. */
  optionEffects?: Readonly<Record<string, WorkflowDecisionOptionEffectV1>>;
}

function sameIdentity(a: ChatIdentity | undefined, b: ChatIdentity | undefined): boolean {
  if (!a || !b) return a === b;
  return a.canonicalId === b.canonicalId && a.taskFolderPath === b.taskFolderPath;
}

/**
 * Best-effort `displayName` lookup for a notification label — a fresh read,
 * not a fabricated one: an unreadable/missing progress file yields
 * `undefined`, and `formatNotificationTaskLabelV1` falls back to the
 * reformatted folder name exactly as it does for any other unresolved task.
 */
async function resolveChatTaskDisplayNameV1(taskFolderPath: string): Promise<string | undefined> {
  const read = await readTaskProgressStrictV1(vscode.Uri.file(taskFolderPath)).catch(() => undefined);
  return read && read.ok ? read.decoded.progress.displayName : undefined;
}

/**
 * Full-identity match for `render()`'s own async-boundary staleness guards.
 * `sameIdentity` (task+folder only) is right for callers deciding whether to
 * re-render or refocus at all — a stage switch within the same task there is
 * harmless because a subsequent `render()` call reads `this.target` fresh.
 * `render()` itself is different: "Stage chats are fully isolated" (its own
 * opening comment), and it computes stage-specific data (transcript, the
 * implementation percentage vs. the review score, scheduling posture) against
 * a `target` captured once at the top, across several `await`s. Guarding
 * those awaits with task-level `sameIdentity` alone let a same-task stage
 * switch slip through undetected, so a stale stage's label/score could still
 * be appended and published under the newly-selected stage's identity
 * (2026-09-06 review, completion blocker). `kind` is compared too since the
 * global assistant and a stage chat can share no canonicalId/folder in
 * practice but the comparison should not rely on that.
 */
function sameRenderTarget(a: ChatTarget | undefined, b: ChatTarget | undefined): boolean {
  if (!a || !b) return a === b;
  return sameIdentity(a, b) && a.stage === b.stage && (a.kind ?? "stage") === (b.kind ?? "stage");
}

/** One chat, by its folder: a card's own target can spell the same task's path differently. */
function chatKeyV1(target: ChatTarget): string {
  return JSON.stringify([target.kind ?? "stage", normalizePath(target.taskFolderPath), target.stage]);
}

/**
 * The set of transcript indices holding a `question` entry that is still
 * genuinely awaiting an answer (Part 4 of "Actionable Hand-offs"). A
 * question's persisted `pending` flag is never rewritten once set (module
 * comment on `ChatMessage.pending`), and settlement is defined as "the user
 * answers THAT question through its own bound reply control" — not "any
 * later entry exists" and, per Part 10 item 13e, not "any later `user`
 * entry exists" either.
 *
 * **Revised, wf "stage chat as a record of work" Part 10 item 13e (review
 * blocker, 2026-08-29).** An earlier version of this function settled the
 * MOST RECENT unanswered question on the arrival of ANY `role: "user"` entry
 * — including a plain message typed into the shared chat-send box that had
 * nothing to do with the question. That let an ordinary chat turn be
 * silently interpreted as an answer, and made two simultaneously pending
 * questions ambiguous about which one a reply addressed. A question is now
 * settled only by a `role: "user"` entry carrying `answersQuestionAt` equal
 * to the question's own `at` — set exclusively by
 * `ChatViewProvider.answerQuestion`, the question's dedicated bound control
 * (webview `renderInteractions`'s per-question reply form), never by the
 * shared send box. A message with no `answersQuestionAt` therefore settles
 * nothing, however many questions are pending.
 */
function computeAwaitingQuestionIndices(entries: readonly ChatMessage[]): ReadonlySet<number> {
  const awaiting = new Set<number>();
  // Keyed by the question's stable `id` when it has one (every question
  // created after the 2026-08-29 fix), falling back to `at` only for
  // questions persisted before `id` existed — see `ChatMessage.id`'s doc
  // comment for why `at` alone is collision-prone.
  const pendingIndexByKey = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (entry.role === "question" && entry.pending === true) {
      awaiting.add(i);
      pendingIndexByKey.set(entry.id ?? entry.at, i);
      continue;
    }
    if (entry.role === "user" && entry.answersQuestionAt !== undefined) {
      const index = pendingIndexByKey.get(entry.answersQuestionAt);
      if (index !== undefined) {
        awaiting.delete(index);
      }
    }
  }
  return awaiting;
}

/**
 * bugs5 Step 7: the chat's "Recorded" line for a choice that says what happens next:
 * `Recorded: "Commit Everything Together" — continuing to the final confirmation.` Exported for
 * direct unit testing.
 */
export function describeRecordedChoiceV1(label: string, recordedNext: string): string {
  const next = recordedNext.trim().replace(/[.\s]+$/, "");
  return `Recorded: "${label}" — ${next}.`;
}

/**
 * bugs5 Step 1: whether the owner can do anything with this card: at least one enabled option
 * whose effect is not `doNothing`. Judge it on the viewed record (after
 * `holdDispatchingOptionsWhileOperationLiveV1`), so an option held back by a running operation
 * does not count.
 */
export function hasActionableOptionV1(
  decision: Pick<WorkflowDecisionV1, "options"> & Partial<Pick<WorkflowDecisionV1, "gating" | "awaited">>
): boolean {
  // A command that is awaiting the answer in-process acts on it itself, so every option on its card
  // has a `doNothing` effect and is still the owner's real choice (Commit & Push, a round-limit gate).
  const answeredByWaitingCommand =
    decision.awaited !== undefined || (decision.gating?.waitingCommand?.trim().length ?? 0) > 0;
  return decision.options.some(
    (option) => option.disabled !== true && (answeredByWaitingCommand || option.effect.kind !== "doNothing")
  );
}

/**
 * bugs5 Step 1: the heading a decision card shows. "For information" when nothing on it can be
 * chosen right now; "<Command> is waiting for your answer" when a running command awaits it;
 * otherwise "Decision needed" or "Optional". Shared by the webview title, the copy text and the
 * notification so they cannot drift apart. Exported for direct unit testing.
 */
export function decisionHeadingV1(
  decision: Pick<WorkflowDecisionV1, "gating" | "options"> & Partial<Pick<WorkflowDecisionV1, "awaited">>
): string {
  if (!hasActionableOptionV1(decision)) {
    return "For information";
  }
  const waiting = decision.gating?.waitingCommand?.trim();
  if (waiting) {
    return `${waiting} is waiting for your answer`;
  }
  return isBlockingDecisionV1(decision) ? "Decision needed" : "Optional";
}

/**
 * bugs4 item 17 / Step 15: whether a decision is headlined "Decision needed". It must be
 * awaited (gating says so, or is unknown) AND offer a real choice: at least two options,
 * one of which is a harmless "Not now" (a `doNothing` effect) whose consequence says what
 * happens if nothing is done. Anything less is a notice with a button ("Optional"), never
 * a "Decision needed". Exported for direct unit testing.
 */
export function isBlockingDecisionV1(
  decision: Pick<WorkflowDecisionV1, "gating" | "options"> & Partial<Pick<WorkflowDecisionV1, "awaited">>
): boolean {
  // bugs5 Step 1: judged on the viewed record. A card with nothing the owner can actually do
  // (every non-"Not now" option is unavailable) asks for no decision.
  if (!hasActionableOptionV1(decision)) {
    return false;
  }
  // bugs5 Step 1: a running command is waiting on this answer, so it is blocking by definition.
  if (decision.gating?.waitingCommand !== undefined && decision.gating.waitingCommand.trim().length > 0) {
    return true;
  }
  if (decision.options.length < 2) {
    return false;
  }
  const hasStatedNotNow = decision.options.some(
    (option) => option.effect.kind === "doNothing" && option.consequence.trim().length > 0
  );
  if (!hasStatedNotNow) {
    return false;
  }
  return (
    decision.gating === undefined ||
    decision.gating.holdsTaskPaused === true ||
    decision.gating.unblocksProgress === true
  );
}

/**
 * bugs4 item 17: the idle "checklist is flagged unreliable" card offers exactly one
 * action. A card headed "Decision needed" must offer a real choice, so a single action
 * is shown as a notice with a button: it is not marked as blocking, and the panel
 * headlines it "Optional" instead. Exported for direct unit testing.
 */
export function buildIdleReconcileDecisionV1(target: ChatTarget): WorkflowDecisionV1 {
  return {
    decisionId: `idle-reconcile:${encodeURIComponent(target.taskFolderPath)}:${encodeURIComponent(target.canonicalId)}`,
    decisionKey: "reconcilePlanChecklist",
    taskCanonicalId: target.canonicalId,
    stage: target.stage,
    state: "pending",
    createdAt: new Date().toISOString(),
    recommendation: { kind: "none", reasoning: "Marking reconciled restores plan completeness gating." },
    whatHappened:
      "This task's plan checklist is flagged unreliable, so completeness gating is stood down. The task is idle.",
    whyUserNeeded:
      "Marking the checklist reconciled restores gating for stage advancement. Leaving it as it is changes nothing else.",
    gating: {
      holdsTaskPaused: false,
      unblocksProgress: false,
      detail: "Nothing waits on this: the flag stays until you mark the checklist reconciled.",
    },
    options: [
      {
        optionId: "reconcile",
        label: "Mark checklist reconciled",
        resumeKind: "unpause",
        consequence: "Clears the unreliable-checklist flag without dispatching a stage action.",
        effect: {
          kind: "command",
          command: "vs-code-ai-helper.reconcilePlanChecklistConfirmed",
          args: [{ taskFolderPath: target.taskFolderPath, canonicalId: target.canonicalId }],
        },
      },
    ],
  };
}

/** Plain text a decision card puts on the clipboard: everything the card
 * shows that a person would want to paste elsewhere, one item per line. The
 * webview cannot import host code, so this is built here and posted as
 * `copyText`. Exported for direct unit testing. */
export function buildDecisionCopyTextV1(
  decision: Pick<WorkflowDecisionV1, "whatHappened" | "whyUserNeeded" | "options" | "recommendation" | "evidence"> &
    Partial<Pick<WorkflowDecisionV1, "gating" | "awaited">>,
  gatingLine: string,
  isBlockingDecision: boolean
): string {
  const lines = [
    // bugs5 Step 1: "For information" / "<Command> is waiting…" come from the shared heading.
    hasActionableOptionV1(decision) && decision.gating?.waitingCommand === undefined
      ? isBlockingDecision
        ? "Decision needed"
        : "Optional"
      : decisionHeadingV1({ gating: decision.gating, options: decision.options, awaited: decision.awaited }),
    decision.whatHappened,
    decision.whyUserNeeded,
    gatingLine,
  ];
  for (const item of decision.evidence ?? []) {
    lines.push(`${item.label}: ${item.detail}`);
  }
  for (const option of decision.options) {
    const recommended =
      option.disabled !== true &&
      decision.recommendation.kind === "option" &&
      decision.recommendation.optionId === option.optionId;
    lines.push(
      `- ${option.label}${recommended ? " (Recommended)" : ""} — ${option.consequence}` +
        (option.disabled === true
          ? ` (unavailable: ${option.disabledReason ?? "this option cannot run right now"})`
          : "")
    );
  }
  return lines.join("\n");
}

/** Plain text an interaction card puts on the clipboard: each question's
 * prompt (with its required/optional marker), help text and option labels.
 * Exported for direct unit testing. */
export function buildInteractionCopyTextV1(
  interaction: Pick<ChatDocumentInteractionV1, "questions">
): string {
  const lines: string[] = ["Needs your reply"];
  for (const question of interaction.questions) {
    lines.push(`${question.prompt}${question.required ? " *" : " (optional)"}`);
    if (question.helpText) {
      lines.push(question.helpText);
    }
    if (question.kind !== "text") {
      for (const option of question.options) {
        lines.push(`- ${option.label}`);
      }
    }
  }
  return lines.join("\n");
}

const ANSWERED_TEXT_SUMMARY_MAX_CHARS_V1 = 120;

/**
 * One-line summary of an interaction's recorded answers for the read-only
 * "Answered: …" card (RC10 item 1): a single choice gives the option label,
 * a multiple choice the labels joined with ", ", free text is cut to 120
 * characters with "…", skipped answers are left out and questions are joined
 * with "; ". Returns `undefined` unless every required question has a
 * recorded answer, so a card never claims "Answered" for answers that did not
 * land. Exported for direct unit testing.
 */
export function describeInteractionAnswersV1(interaction: {
  readonly questions: readonly StructuredQuestionV1[];
  readonly answers?: readonly StructuredAnswerV1[];
}): string | undefined {
  const answers = interaction.answers ?? [];
  const parts: string[] = [];
  for (const question of interaction.questions) {
    const answer = answers.find((a) => a.questionId === question.questionId);
    if (!answer || answer.state !== "answered") {
      if (question.required) {
        return undefined;
      }
      continue;
    }
    if (answer.kind === "text") {
      parts.push(
        answer.value.length > ANSWERED_TEXT_SUMMARY_MAX_CHARS_V1
          ? `${answer.value.slice(0, ANSWERED_TEXT_SUMMARY_MAX_CHARS_V1)}…`
          : answer.value
      );
    } else if (question.kind !== "text") {
      const ids = answer.kind === "singleChoice" ? [answer.selectedOptionId] : answer.selectedOptionIds;
      parts.push(ids.map((id) => question.options.find((o) => o.optionId === id)?.label ?? id).join(", "));
    }
  }
  return parts.join("; ");
}

/** chat1 Step 8: a card's one-line title: its heading plus the first line of what happened, kept short. */
export function decisionCardTitleV1(headingText: string, whatHappened: string): string {
  const firstLine = (stripMoveOnSummaryV1(whatHappened).split(/\r?\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  const cut = firstLine.length > 90 ? `${firstLine.slice(0, 87).trimEnd()}…` : firstLine;
  return cut.length > 0 ? `${headingText}: ${cut}` : headingText;
}

/**
 * chat1 Step 8: the finished decisions of one task's stage that the chat keeps showing, read-only and
 * collapsed. A withdrawn or replaced record is left out when a fresher record of the same card exists,
 * because that one is what the owner sees; every other finished record stays.
 */
export function settledDecisionsForTimelineV1(
  all: readonly WorkflowDecisionV1[],
  stage: TaskStage
): WorkflowDecisionV1[] {
  const forStage = all.filter((decision) => decision.stage === stage);
  return forStage.filter((decision) => {
    if (decision.state === "pending") return false;
    if (decision.state !== "withdrawn" && decision.state !== "superseded") return true;
    const created = Date.parse(decision.createdAt);
    return !forStage.some(
      (other) =>
        other.decisionId !== decision.decisionId &&
        other.decisionKey === decision.decisionKey &&
        Date.parse(other.createdAt) > created
    );
  });
}

/** The card fields every card kind carries to the page: the view plus whether it is shown expanded. */
export interface ChatCardPayloadV1 extends ChatCardViewV1 {
  readonly expanded: boolean;
}

/** Merge durable transcript records and workspace-state decision cards by
 * their recorded time. A decision anchor wins over its `createdAt` fallback
 * and sits immediately after the message that announced it. */
function buildChatTimelineV1<
  T extends { readonly at: string; readonly decisionId?: string },
  D extends { readonly decisionId: string; readonly createdAt: string }
>(entries: readonly T[], decisions: readonly D[]): Array<{ type: "message"; value: T } | { type: "decision"; value: D }> {
  const anchorAt = new Map<string, string>();
  for (const entry of entries) {
    if (entry.decisionId) anchorAt.set(entry.decisionId, entry.at);
  }
  const ordered = [
    ...entries.map((value, index) => ({ type: "message" as const, value, at: value.at, order: index * 2 })),
    ...decisions.map((value, index) => ({
      type: "decision" as const,
      value,
      at: anchorAt.get(value.decisionId) ?? value.createdAt,
      order: anchorAt.has(value.decisionId) ? entries.findIndex((entry) => entry.decisionId === value.decisionId) * 2 + 1 : index * 2 + 1,
    })),
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order);
  const timeline: Array<{ type: "message"; value: T } | { type: "decision"; value: D }> = [];
  for (const item of ordered) {
    if (item.type === "message") {
      timeline.push({ type: "message", value: item.value });
    } else {
      timeline.push({ type: "decision", value: item.value });
    }
  }
  return timeline;
}

/**
 * Notification demotion for a posted `WorkflowDecisionV1` (task: "Replace
 * hidden notification decision buttons with explained, selectable
 * decisions"). The notification only ANNOUNCES that a decision is waiting
 * and where to find it — it carries a single "Review decision in Chat"
 * action that opens Chat With AI on the decision's task/stage, where the
 * full explained choice (what happened, why, options with consequences, a
 * recommendation) renders. It is never itself the decision surface.
 *
 * Callers already have the `ChatTarget` in scope from computing the decision
 * itself (the decision record only carries `taskCanonicalId`/`stage`, not
 * `taskFolderPath` or a display name), so it is passed in rather than
 * re-derived here.
 */
export function notifyPendingWorkflowDecision(postedDecision: WorkflowDecisionV1, target: ChatTarget): void {
  if (!getNotificationRouterStatus()) return;
  const taskLabel = target.taskName ?? target.taskFolderPath;
  const stageName = STAGE_DISPLAY_NAMES[target.stage];
  // bugs5 Step 1: judged on the record as the owner sees it, so an option held back by a running
  // operation does not make the announcement a "Decision needed" with nothing to choose.
  const decision = holdDispatchingOptionsWhileOperationLiveV1(postedDecision);
  if (!hasActionableOptionV1(decision)) {
    // Held back only by a running operation: the answer comes back when it ends. A card with no
    // actionable option to begin with has nothing to come back.
    const heldByOperation = hasActionableOptionV1(postedDecision);
    NotificationRouter.showInformation(
      `For information — ${taskLabel} (${stageName}): ${decision.whatHappened}` +
        (heldByOperation
          ? " Nothing can be chosen on this card right now; it is raised again as a decision if it still applies when the running work ends."
          : ""),
      undefined,
      undefined,
      undefined,
      {
        command: "vs-code-ai-helper.openWorkflowDecision",
        title: "Review decision in Chat",
        args: [target],
      }
    );
    if (heldByOperation) {
      markDecisionAnnouncedAsInformationOnlyV1(decision.decisionId, target);
    }
    return;
  }
  clearDecisionAnnouncedAsInformationOnlyV1(decision.decisionId);
  // A record predating the `gating` field (or one from a call site that
  // regresses and omits it) is treated as blocking — absence is never
  // positive evidence, so an unknown gating state must not downgrade a
  // notification that might genuinely be holding the task paused.
  const isBlocking = isBlockingDecisionV1(decision);
  const actionCommand = {
    command: "vs-code-ai-helper.openWorkflowDecision",
    title: "Review decision in Chat",
    args: [target],
  };
  // The fact reported is always `whatHappened` — `gating.detail` says
  // whether answering moves anything forward, which is a claim ABOUT the
  // decision, not a substitute for the decision's own content. Swapping the
  // body for `gating.detail` on the non-blocking path would silently drop
  // the actual fact (e.g. which continuation was scheduled) behind a generic
  // "this doesn't block anything" line — the same "absence is never positive
  // evidence" failure this contract exists to prevent, just relocated to the
  // headline instead of the gating field itself. So the non-blocking path
  // states BOTH: `whatHappened` for the fact, then `gating.detail` for why
  // it does not need urgent attention — the plan's explicit contract for
  // this surface.
  if (isBlocking) {
    NotificationRouter.showWarning(
      `${decision.gating?.waitingCommand?.trim() ? decisionHeadingV1(decision) : "Decision needed"} — ${taskLabel} (${stageName}): ${decision.whatHappened}`,
      undefined,
      undefined,
      undefined,
      actionCommand
    );
  } else if (decision.gating?.holdsTaskPaused === true) {
    // A single-action card is not headed "Decision needed" (bugs4 item 17), but one that holds the
    // task paused is still a warning: it must not be downgraded to an info notice.
    NotificationRouter.showWarning(
      `Action needed — ${taskLabel} (${stageName}): ${decision.whatHappened}`,
      undefined,
      undefined,
      undefined,
      actionCommand
    );
  } else {
    const detail = decision.gating?.detail;
    const body = detail ? `${decision.whatHappened} ${detail}` : decision.whatHappened;
    NotificationRouter.showInformation(
      `Optional — ${taskLabel} (${stageName}): ${body}`,
      undefined,
      undefined,
      undefined,
      actionCommand
    );
  }
}

/** Memento key the last-open chat target is persisted under, so the panel
 * reopens on the same conversation instead of always resetting to the
 * Global Assistant across window reloads. */
const LAST_CHAT_TARGET_KEY = "vs-code-ai-helper.chatView.lastTarget";

/** A workspace-scoped, persistent conversation surface for the active task.
 * Transcripts are persisted to `chat-v1.json` inside each task folder (see
 * chatHistoryStore.ts) so they travel with the task, with a lazy one-time
 * migration from the legacy per-workspace Memento transcript. */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "vs-code-ai-helper.chatView";
  private view?: vscode.WebviewView;
  private target?: ChatTarget;
  /**
   * Resolves the default chat target when none has been chosen yet: the
   * global assistant. Installed from extension.ts (the resolver lives with
   * the openGeneralAssistant command) so the panel is usable immediately
   * instead of showing a "select a task first" blocked state.
   */
  private defaultTargetFactory?: () => Promise<ChatTarget | undefined>;
  /**
   * One write/read queue per task folder, so a slow or failing operation on
   * one task can never stall or lose a message for another. Reads
   * (transcript/render) are chained through the same queue as writes so a
   * lazy migration can never race a concurrent append for the same task.
   *
   * Strictly FIFO, with no reentrancy shortcut (2026-09-02 review blocker): a
   * folder-wide "is a queued op currently executing" flag was tried here to
   * let a call nested inside a running `op()` (e.g. `append()`, reached via
   * `runLocalInteractionOptionEffectV1`) skip the queue and avoid
   * deadlocking against its own not-yet-resolved outer entry. That flag could
   * not tell a genuinely nested call apart from an unrelated, independently
   * arriving call for the same folder while `op()` was merely suspended on an
   * `await` — both saw the folder "active" and both bypassed the queue,
   * letting two concurrent operations run truly concurrently against the same
   * folder's state (observed: two overlapping interaction confirmations both
   * reading the pre-settlement record and both running a command effect).
   * The actual nested call this existed for
   * (`settleLocalOnlyInteractionAnswersV1` → the option effect) has instead
   * been restructured to run its effect AFTER its queued call resolves,
   * removing the only genuine nesting case — so `runQueued` no longer needs,
   * and must not regain, a reentrancy bypass.
   */
  private queues = new Map<string, Promise<void>>();
  /**
   * RC10 item 1, display only: interactions (`operationId:interactionId`)
   * whose Confirm is being processed. While a key is here and its required
   * questions all have recorded answers, the card renders as answered
   * ("Answered: B · Resuming…") although the durable record stays
   * `unresolved` until the resumed round settles it. Nothing persists.
   */
  private readonly confirmingInteractionsV1 = new Set<string>();
  /** Tracks which tasks already showed the "could not save" warning, so a
   * run of write failures surfaces one notice, not one per message. Cleared
   * the next time a write for that task succeeds. */
  private warnedTasks = new Set<string>();
  private readonly operationsSub: vscode.Disposable;
  /** bugs5 Step 1: re-announces cards that a running operation held back, once it ends. */
  private readonly heldDecisionsSub: vscode.Disposable;
  private readonly decisionsSub: vscode.Disposable;
  private readonly chatHistorySub: vscode.Disposable;
  /** Set only once wired from extension.ts (see ChatInteractionServicesV1's doc comment). */
  private interactionServices?: ChatInteractionServicesV1;
  /**
   * The reusable decision contract's store (task: "Replace hidden
   * notification decision buttons with explained, selectable decisions").
   * Backed by the same Memento as this provider — any other module can
   * independently construct `new WorkflowDecisionStoreV1(context.workspaceState)`
   * and post/resolve against the same underlying records, mirroring how
   * `PendingOperationsStore` is re-constructed per call site rather than
   * threaded through as a single shared instance.
   */
  readonly workflowDecisionStore: WorkflowDecisionStoreV1;
  /**
   * The scheduling-intent ledger's store (task "Actionable Hand-offs", PART
   * 6), backed by the same Memento as `workflowDecisionStore`. Drives the
   * chat panel's "what happens next" header line — the second of the two
   * required always-present surfaces (the task-tree tooltip is the first,
   * `taskTreeProvider.ts`).
   */
  private readonly schedulingIntentStore: SchedulingIntentStoreV1;
  private readonly schedulingIntentSub: vscode.Disposable;
  // A resolution made on behalf of another window carries its context as a
  // PARAMETER (RelayedResolutionContextV1), never instance state: the runner
  // drains relayed requests concurrently, so two answers in flight would
  // cross a single slot — running one decision's effect nowhere and
  // acknowledging it against the other's task (verification review,
  // 2026-09-17).
  /** Decision ids whose answer is in flight to the runner (hostRelayV1.ts). */
  private readonly decisionsBeingAnsweredV1 = new Set<string>();
  /**
   * Whether a decision id belongs to another window (the runner), so its
   * answer must be relayed rather than recorded here. extension.ts installs
   * this in a viewer (hostDecisionMirrorV1.ts); unset everywhere else.
   */
  private isRemoteDecisionV1: ((decisionId: string) => boolean) | undefined;

  /**
   * The last `taskOperations` signature this panel rendered for its current
   * target (RC2 item 11, Step 43) — everything `render()` actually reads off
   * `taskOperations.getTaskOperations(target.canonicalId)` to compute `busy`,
   * `busyLabel` (RC3 item 8) and `waitingForUser`. `taskOperations.onDidChange`
   * fires for every task's every activity tick with no payload identifying
   * which task changed, so without this the panel re-ran its full render
   * pipeline (transcript read, interaction read, webview repaint) on every
   * tick of every OTHER task's round too. Comparing this signature lets a
   * change that does not affect what this panel shows — another task's
   * operation, or this task's operation reporting the same activity twice —
   * skip the render entirely, while any real change (new/ended operation,
   * a different `detail`/`waitingForUser`) still repaints immediately.
   */
  private lastOperationsSignatureV1: string | undefined;
  /**
   * chat1 Step 6: the live run strip. It is posted as its own `runStrip` message, at most once a
   * second, and never through a full render (RC2 item 11): progress ticks change only this line.
   */
  private lastRunStripV1: RunStripV1 | undefined;
  private lastRunStripPostAtV1 = 0;
  private runStripPostTimerV1: ReturnType<typeof setTimeout> | undefined;
  private operationTraceWriteQueueV1: Promise<void> = Promise.resolve();
  /**
   * Coalesces renders requested by the four reactive subscriptions below
   * (RC2 item 11, Step 44): if one of these events fires while a render it
   * triggered is still in flight (the transcript/interactions read is async),
   * a second full render pipeline no longer starts concurrently — it is
   * folded into a single follow-up render once the in-flight one finishes,
   * so a burst of events during a round costs at most one render "in
   * progress" plus one "queued", never one per event.
   *
   * A write THIS instance makes itself (append/ask/answerQuestion/etc., all
   * going through `persistAppend`/`appendChatMessageV1`) fires
   * `chatHistorySub` synchronously as part of settling — which schedules a
   * reactive render through this same mechanism — before the writing method
   * gets a chance to render directly afterward. `renderAfterOwnWriteV1` below
   * is what those call sites use instead of a bare `await this.render()`: it
   * folds into that already-scheduled reactive render rather than starting a
   * second, fully redundant render pass for the exact write that triggered
   * it. When no reactive render was triggered by the write (e.g. it failed
   * before reaching `persistDocument`, or this instance isn't showing the
   * write's target), this falls back to a plain direct render, exactly as
   * before.
   *
   * Checking `reactiveRenderInFlightV1` alone is not enough: if the reactive
   * render this write's synchronous event scheduled has ALREADY fully
   * settled by the time the writing method reaches this helper (a real gap
   * on a path like `resolveWorkflowDecision`, which awaits further appends
   * and a dispatched command between its own write and this call), the flag
   * reads false and the naive check would start a second, fully redundant
   * render for data a render already reflects (implementation review,
   * 2026-09-28 — narrowed Step 44 blocker). Fixed with a generation counter:
   * every `scheduleReactiveRenderV1()` call — from ANY source, not only this
   * write — bumps `reactiveRenderRequestGenerationV1`, and each loop
   * iteration records that counter's value as of when IT STARTED into
   * `reactiveRenderCompletedGenerationV1` once it finishes; the loop only
   * exits once nothing more was requested during its own run, so by the time
   * `reactiveRenderInFlightV1` flips back to false, completed always equals
   * requested. Each call site therefore captures the counter's value
   * immediately before its own write (`ownWriteGenerationV1`/
   * `sinceGenerationV1` below) and passes it to `renderAfterOwnWriteV1`,
   * which compares it against the CURRENT counter: unchanged means this
   * write's synchronous fire never happened (the fallback case — force a
   * direct render), changed means it did, and waits only until the
   * completed generation catches up to what was current right after the
   * fire — correct no matter how long the caller takes to get here, and
   * never blocked on an unrelated later event that happens to still be
   * in flight.
   */
  private reactiveRenderInFlightV1 = false;
  private reactiveRenderQueuedV1 = false;
  private reactiveRenderSettledV1: Promise<void> = Promise.resolve();
  /** Bumped by every `scheduleReactiveRenderV1()` call — see the doc comment above. */
  private reactiveRenderRequestGenerationV1 = 0;
  /** The highest request generation a completed render (reactive or direct) reflects. */
  private reactiveRenderCompletedGenerationV1 = 0;

  private scheduleReactiveRenderV1(): void {
    this.reactiveRenderRequestGenerationV1++;
    if (this.reactiveRenderInFlightV1) {
      this.reactiveRenderQueuedV1 = true;
      return;
    }
    this.reactiveRenderInFlightV1 = true;
    this.reactiveRenderSettledV1 = (async (): Promise<void> => {
      for (;;) {
        const targetGenerationV1 = this.reactiveRenderRequestGenerationV1;
        await this.render().catch(() => undefined);
        this.reactiveRenderCompletedGenerationV1 = targetGenerationV1;
        if (!this.reactiveRenderQueuedV1) break;
        this.reactiveRenderQueuedV1 = false;
      }
      this.reactiveRenderInFlightV1 = false;
    })();
  }

  /**
   * See `reactiveRenderInFlightV1`'s doc comment. `sinceGenerationV1` is the
   * request-generation counter's value captured by the caller immediately
   * before its own write (synchronously, before any other await) — the
   * write's own `chatHistorySub` fire, if it happens at all, always bumps
   * the counter past this snapshot.
   */
  private async renderAfterOwnWriteV1(sinceGenerationV1: number): Promise<void> {
    if (this.reactiveRenderRequestGenerationV1 === sinceGenerationV1) {
      // This write's own event never fired (it failed before reaching
      // `persistDocument`, or this instance isn't showing its target) — no
      // render is queued or in flight on its behalf, so fall back to a
      // plain direct render exactly as before Step 44's coalescing.
      await this.render();
      this.reactiveRenderCompletedGenerationV1 = Math.max(
        this.reactiveRenderCompletedGenerationV1,
        this.reactiveRenderRequestGenerationV1
      );
      return;
    }
    const targetGenerationV1 = this.reactiveRenderRequestGenerationV1;
    for (;;) {
      if (this.reactiveRenderCompletedGenerationV1 >= targetGenerationV1) {
        return;
      }
      if (this.reactiveRenderInFlightV1) {
        await this.reactiveRenderSettledV1;
        continue;
      }
      await this.render();
      this.reactiveRenderCompletedGenerationV1 = this.reactiveRenderRequestGenerationV1;
      return;
    }
  }

  /** The signature `operationsSub` compares against, scoped to `this.target`. */
  private computeOperationsSignatureV1(): string {
    if (!this.target) { return ""; }
    const ops = taskOperations.getTaskOperations(this.target.canonicalId);
    // Exactly the operation fields the panel still shows. Since ui14 the chat
    // no longer shows run status (label, stage, model, detail), only whether
    // an operation is waiting for the user, so progress `detail` updates must
    // not re-render it (RC2 item 11). `startedAt` distinguishes a genuinely
    // new operation reusing a timing slot; it never changes for an existing
    // one, so it costs nothing here.
    return JSON.stringify(ops.map((op) => [op.id, op.state, op.waitingForUser, op.startedAt]));
  }

  /** The strip for this panel's task: what is running now, or undefined when nothing is. */
  private currentRunStripV1(): RunStripV1 | undefined {
    const target = this.target;
    if (!target || target.kind === "global") return undefined;
    return buildRunStripV1(taskOperations.getTaskOperations(target.canonicalId), target.stage, (epochMs) =>
      formatTimeHHmm(new Date(epochMs))
    );
  }

  /** Post the strip if it changed, at most once a second; a burst of ticks costs one trailing post. */
  private scheduleRunStripPostV1(): void {
    if (!this.view || this.runStripPostTimerV1 !== undefined) return;
    const wait = Math.max(0, this.lastRunStripPostAtV1 + 1000 - Date.now());
    this.runStripPostTimerV1 = setTimeout(() => {
      this.runStripPostTimerV1 = undefined;
      const strip = this.currentRunStripV1();
      if (!this.view || !runStripChangedV1(this.lastRunStripV1, strip)) return;
      this.lastRunStripV1 = strip;
      this.lastRunStripPostAtV1 = Date.now();
      void this.view.webview.postMessage({ type: "runStrip", runStrip: strip ?? null });
    }, wait);
    this.runStripPostTimerV1.unref?.();
  }

  /** The search (session-only, one chat) and the filter (remembered, every chat); see chatPaneFilterV1.ts. */
  private searchQueryV1 = "";
  private rowFilterV1: ReadonlySet<ChatRowKindV1>;
  /** The page's number for the last typing in its search box, sent back so the page can tell an older answer. */
  private searchEditV1 = 0;
  private focusSearchWhenReadyV1 = false;
  private readonly rowFilterChangedV1 = new vscode.EventEmitter<void>();
  /** What the filter menu needs (paneFilterMenuV1.ts). */
  readonly filterMenu: PaneFilterV1 = {
    isShown: (kind) => (this.rowFilterV1 as ReadonlySet<string>).has(kind),
    isNarrowed: () => this.rowFilterV1.size < CHAT_ROW_KINDS_V1.length,
    toggle: async (kind) => {
      const all = CHAT_ROW_KINDS_V1.map((row) => row.kind);
      const shown = toggledChoicesV1(this.rowFilterV1, kind, all);
      await this.setRowFilterV1(all.filter((each) => shown.has(each)));
      await this.applyPaneFilterV1();
    },
  };
  readonly onDidChangeRowFilter = this.rowFilterChangedV1.event;
  /** How many rows of each kind the last paint held, for the filter list. */
  private rowCountsV1: Readonly<Record<ChatRowKindV1, number>> | undefined;

  /** Where the work is, and what the "Not in sync" headline last said; see chatSyncNoticeV1.ts. */
  private currentPlaceSourceV1: CurrentChatPlaceSourceV1 | undefined;
  private currentPlaceSubV1: { dispose(): void } | undefined;
  private currentPlaceGenerationV1 = 0;
  private lastSyncNoticeV1: string | undefined;

  constructor(private readonly state: vscode.Memento) {
    this.rowFilterV1 = normalizeChatRowFilterV1(state.get<unknown>(CHAT_ROW_FILTER_KEY_V1));
    setChatRevealHandlerV1((decisionId) => this.revealForOwnerCardV1(decisionId));
    this.workflowDecisionStore = new WorkflowDecisionStoreV1(state);
    this.schedulingIntentStore = new SchedulingIntentStoreV1(state);
    // Same rationale as `decisionsSub` below: a ledger write from anywhere
    // else sharing this Memento (the tree provider's chokepoint writes, a
    // recovery sweep) must not leave an already-open panel showing a stale
    // "what happens next" line.
    this.schedulingIntentSub = this.schedulingIntentStore.onDidChange(() => {
      if (!this.target || !this.view) return;
      this.scheduleReactiveRenderV1();
    });
    // taskOperations is a module singleton that outlives this provider, so the
    // subscription must be released on dispose. Only re-render when there is a
    // target to render — operations on other tasks must not rebuild this view.
    // The registry fires this for EVERY task's every activity tick with no
    // indication of which task changed, so the signature check below (RC2
    // item 11, Step 43) is what actually excludes other tasks' operations
    // (and repeat ticks that report the same activity) from triggering a
    // full render here.
    this.operationsSub = taskOperations.onDidChange(() => {
      if (!this.target || !this.view) return;
      // chat1 Step 6: progress ticks update only the strip, in place.
      this.scheduleRunStripPostV1();
      const signature = this.computeOperationsSignatureV1();
      if (signature === this.lastOperationsSignatureV1) return;
      this.lastOperationsSignatureV1 = signature;
      this.scheduleReactiveRenderV1();
    });
    // bugs5 Step 1: the same operation-end signal `deferredOptionRunV1` listens to. A card that was
    // announced "For information" (its only action held back) is announced as "Decision needed"
    // once, when that action is available again and the card is still pending.
    this.heldDecisionsSub = taskOperations.onDidEnd(() => {
      // Let the registry finish removing the ended operation before the live state is read.
      const timer = setTimeout(() => {
        renotifyHeldDecisionsV1<ChatTarget>({
          getViewedPending: (decisionId) => this.workflowDecisionStore.get(decisionId),
          hasActionableOption: hasActionableOptionV1,
          notify: notifyPendingWorkflowDecision,
        });
      }, 250);
      timer.unref?.();
    });
    // A decision resolved (or posted) from anywhere else — another window,
    // an automated dispatch, a different provider instance sharing this same
    // Memento — must not leave THIS panel showing a stale card for a record
    // that has already settled elsewhere (Part 4: rendered state must be
    // derived from persisted state, re-derived whenever the store changes).
    this.decisionsSub = this.workflowDecisionStore.onDidChange(() => {
      if (!this.target || !this.view) return;
      this.scheduleReactiveRenderV1();
    });
    // The persisted chat store's own change signal (Part 4.1's other half):
    // `actions/rows/chatSendRowV1.ts` and `globalAssistantSendRowV1.ts` write
    // chat-v1.json directly through `writeChatHistory`, bypassing this
    // provider's own append()/ask() methods (which already call render()
    // themselves after writing). Without this subscription, a write from one
    // of those row actions — or from a second provider instance sharing the
    // same task — left an already-open panel on the SAME target stale until
    // some unrelated trigger (a task-operation or decision change) happened
    // to re-render it. Scoped to `this.target` exactly like the other two.
    this.chatHistorySub = onDidChangeChatHistoryV1((change) => {
      if (!this.target || !this.view) return;
      if (!sameIdentity(this.target, change)) return;
      this.scheduleReactiveRenderV1();
    });
  }

  /**
   * bugs4 item 20: open the section if it is closed, collapsed or hidden, and scroll to the card,
   * without taking keyboard focus. An already-visible view is only scrolled. When the view has not
   * been resolved yet, the contributed `.open` command shows it without focusing it (never `.focus`).
   */
  private async revealForOwnerCardV1(decisionId: string): Promise<void> {
    if (this.view) {
      if (!this.view.visible) this.view.show(true);
    } else {
      await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.open`);
    }
    void this.view?.webview.postMessage({ type: "scrollToDecision", decisionId });
  }

  /** Open the chat and put the cursor in its search box. */
  async searchChat(): Promise<void> {
    this.focusSearchWhenReadyV1 = this.view === undefined;
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    if (!this.focusSearchWhenReadyV1) void this.view?.webview.postMessage({ type: "focusSearch" });
  }

  /** What was typed in the page's search box. */
  private async searchTypedV1(query: string, edit: number): Promise<void> {
    this.searchQueryV1 = query.trim();
    this.searchEditV1 = edit;
    await this.applyPaneFilterV1();
  }

  /** The filter as a checkbox list, for the Command Palette; the search box has it as a menu. */
  async chooseChatFilter(): Promise<void> {
    const counts = this.rowCountsV1;
    const picked = await vscode.window.showQuickPick(
      CHAT_ROW_KINDS_V1.map(({ kind, label, detail }) => ({
        label,
        description: counts ? `${counts[kind]} here, ${detail}` : detail,
        picked: this.rowFilterV1.has(kind),
        rowKind: kind,
      })),
      { canPickMany: true, title: "Filter chat by type", placeHolder: "Select what to show in the chat" }
    );
    if (!picked) return;
    await this.setRowFilterV1(picked.map((item) => item.rowKind));
    await this.applyPaneFilterV1();
  }

  /** The search box's own clear button does this too. */
  async clearChatSearch(): Promise<void> {
    this.searchQueryV1 = "";
    await this.applyPaneFilterV1();
  }

  /** "Show everything", which the page offers when nothing matches. */
  private async clearChatSearchAndFilter(): Promise<void> {
    this.searchQueryV1 = "";
    await this.setRowFilterV1([]);
    await this.applyPaneFilterV1();
  }

  /**
   * The owner is about to look at a row of this kind, so nothing may hide it: drop the search, and a
   * filter that leaves the kind out.
   */
  async showRowKindV1(kind: ChatRowKindV1): Promise<void> {
    const filterHidesIt = !this.rowFilterV1.has(kind);
    if (this.searchQueryV1.length === 0 && !filterHidesIt) return;
    this.searchQueryV1 = "";
    if (filterHidesIt) await this.setRowFilterV1([]);
    await this.applyPaneFilterV1();
  }

  private async setRowFilterV1(kinds: readonly ChatRowKindV1[]): Promise<void> {
    this.rowFilterV1 = normalizeChatRowFilterV1(kinds);
    this.rowFilterChangedV1.fire();
    try {
      await this.state.update(CHAT_ROW_FILTER_KEY_V1, [...this.rowFilterV1]);
    } catch {
      // The filter still applies now; only remembering it across a reload is lost.
    }
  }

  /** Wire the current task and stage, which the "Not in sync" headline compares the open chat with. */
  setCurrentPlaceSourceV1(source: CurrentChatPlaceSourceV1): void {
    this.currentPlaceSubV1?.dispose();
    this.currentPlaceSourceV1 = source;
    this.currentPlaceSubV1 = source.onDidChange(() => {
      this.currentPlaceGenerationV1 += 1;
      void this.refreshSyncNoticeV1();
    });
  }

  /** The headline for this chat. Never throws: without an answer there is no headline. */
  private async readSyncNoticeV1(target: ChatTarget | undefined): Promise<ChatSyncNoticeV1 | undefined> {
    const source = this.currentPlaceSourceV1;
    if (!source || !target || target.kind === "global") return undefined;
    try {
      for (let tries = 1; ; tries += 1) {
        const generation = this.currentPlaceGenerationV1;
        const place = await source.read();
        // When the current task or stage moved during the read, the answer may be the old one.
        if (generation === this.currentPlaceGenerationV1 || tries === 3) return buildChatSyncNoticeV1(target, place);
      }
    } catch {
      return undefined;
    }
  }

  /** Repaint only the headline, and only when it says something else. */
  private async refreshSyncNoticeV1(): Promise<void> {
    if (!this.view || !this.target) return;
    const target = this.target;
    const generation = this.currentPlaceGenerationV1;
    const syncNotice = (await this.readSyncNoticeV1(target)) ?? null;
    // A newer change repaints it itself, and a chat opened meanwhile paints its own.
    if (generation !== this.currentPlaceGenerationV1 || !sameRenderTarget(target, this.target)) return;
    const said = JSON.stringify(syncNotice);
    if (said === this.lastSyncNoticeV1) return;
    this.lastSyncNoticeV1 = said;
    void this.view?.webview.postMessage({ type: "syncNotice", syncNotice });
  }

  /** The headline's button: open the chat of the current task, at its current stage. */
  private async openCurrentPlaceV1(): Promise<void> {
    const place = await this.currentPlaceSourceV1?.read();
    // The work moved, or ended, between the paint and the press: only the headline needs correcting.
    if (!buildChatSyncNoticeV1(this.target, place) || !place) {
      await this.refreshSyncNoticeV1();
      return;
    }
    await this.open({
      canonicalId: place.canonicalId,
      taskFolderPath: place.taskFolderPath,
      stage: place.stage,
      taskName: place.taskName,
    });
  }

  /** Tell the page what to show. */
  private applyPaneFilterV1(): Promise<void> {
    void this.view?.webview.postMessage({
      type: "paneFilter",
      paneFilter: chatPaneFilterPayloadV1(this.searchQueryV1, this.rowFilterV1),
      searchEdit: this.searchEditV1,
    });
    return Promise.resolve();
  }

  dispose(): void {
    setChatRevealHandlerV1(undefined);
    this.operationsSub.dispose();
    this.heldDecisionsSub.dispose();
    this.decisionsSub.dispose();
    this.chatHistorySub.dispose();
    this.schedulingIntentSub.dispose();
    this.currentPlaceSubV1?.dispose();
    if (this.runStripPostTimerV1 !== undefined) {
      clearTimeout(this.runStripPostTimerV1);
      this.runStripPostTimerV1 = undefined;
    }
  }

  setDefaultTargetFactory(factory: () => Promise<ChatTarget | undefined>): void {
    this.defaultTargetFactory = factory;
  }

  /** Wire the production Chat interaction services (plan §5.4/§6.1); see ChatInteractionServicesV1. */
  /**
   * Whether this decision's answer is still on its way to the runner.
   *
   * The in-flight mark is dropped as soon as the record stops being one of
   * the runner's (`isRemoteDecisionV1`), because that is the point at which
   * its resolution has actually reached us. Keeping it any longer would hide
   * a LATER decision with the same id: a recurring standing condition is
   * re-posted in place, keeping its original `decisionId`
   * (`WorkflowDecisionStoreV1.post`), so a permanent mark would make that
   * card invisible in this window for the rest of the session.
   */
  private isAnswerInFlightV1(decision: WorkflowDecisionV1): boolean {
    if (!this.decisionsBeingAnsweredV1.has(decision.decisionId)) {
      return false;
    }
    if (this.isRemoteDecisionV1?.(decision.decisionId) === false) {
      this.decisionsBeingAnsweredV1.delete(decision.decisionId);
      return false;
    }
    return true;
  }

  /**
   * Put a message the send could not deliver back in the input box, so the
   * user still has what they typed (a viewer's send is only persisted once
   * the runner accepts it — see `chatWithStageInViewerV1`).
   */
  restoreUnsentDraftV1(text: string): void {
    void this.view?.webview.postMessage({ type: "restoreDraft", text });
  }

  /** See `isRemoteDecisionV1`. */
  configureRemoteDecisionPredicateV1(predicate: ((decisionId: string) => boolean) | undefined): void {
    this.isRemoteDecisionV1 = predicate;
  }

  setInteractionServices(services: ChatInteractionServicesV1): void {
    this.interactionServices = services;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = this.html();
    view.webview.onDidReceiveMessage(async (message: unknown) => {
      if (isReadyMessage(message)) {
        // The webview's own script just finished installing its message
        // listener — it may have missed the render() this method already
        // triggered below (e.g. after being torn down and recreated), which
        // is exactly what left the panel stuck on "Loading chat…". Send the
        // current state now that we know someone is listening.
        void this.render();
        if (this.focusSearchWhenReadyV1) {
          this.focusSearchWhenReadyV1 = false;
          void view.webview.postMessage({ type: "focusSearch" });
        }
        return;
      }
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "searchChat") {
        const { query, edit } = message as { query?: unknown; edit?: unknown };
        if (typeof query === "string" && typeof edit === "number") await this.searchTypedV1(query, edit);
        return;
      }
      // chat1 Step 6: the strip's two links. Notifications has no way to select one row, so the link
      // focuses the view; Stop is the cancel the Notifications row uses, for an operation of this task.
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "showRunInNotifications") {
        await vscode.commands.executeCommand("vs-code-ai-helper.statusView.focus");
        return;
      }
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === "stopRunFromStrip" &&
        typeof (message as { operationId?: unknown }).operationId === "string"
      ) {
        const operationId = (message as { operationId: string }).operationId;
        if (
          this.target &&
          taskOperations.getTaskOperations(this.target.canonicalId).some((op) => op.id === operationId)
        ) {
          await vscode.commands.executeCommand("vs-code-ai-helper.cancelOperation", { id: operationId });
        }
        return;
      }
      // chat1 Step 13: the owner expanded or collapsed one card. The page already toggled; this saves the
      // choice with the state the card was in, so a re-render or a window reload shows the same.
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === "toggleCard" &&
        typeof (message as { cardId?: unknown }).cardId === "string" &&
        typeof (message as { expanded?: unknown }).expanded === "boolean" &&
        typeof (message as { state?: unknown }).state === "string"
      ) {
        const toggle = message as { cardId: string; expanded: boolean; state: string };
        const knownStates = ["open", "answered", "dismissed", "withdrawn", "retired"];
        if (toggle.cardId.length <= 300 && knownStates.includes(toggle.state)) {
          await saveCardExpandChoiceV1(this.state, {
            cardId: toggle.cardId,
            state: toggle.state as ChatCardViewV1["state"],
            expanded: toggle.expanded,
          });
        }
        return;
      }
      // chat2: the owner expanded or collapsed a status row or one of its lines.
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === "toggleStatusRow" &&
        typeof (message as { id?: unknown }).id === "string" &&
        typeof (message as { expanded?: unknown }).expanded === "boolean"
      ) {
        const toggle = message as { id: string; expanded: boolean };
        if (toggle.id.length <= 300) {
          await saveStatusExpandChoiceV1(this.state, toggle.id, toggle.expanded);
        }
        return;
      }
      // The "Show everything" button the page shows when the search and filter leave nothing.
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "clearChatSearchAndFilter") {
        await this.clearChatSearchAndFilter();
        return;
      }
      // The "Not in sync" headline's button. It opens whatever is current now, not what was painted.
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "openCurrentPlace") {
        await this.openCurrentPlaceV1();
        return;
      }
      // The stage arrows under the composer (chatStageNavV1.ts): open the neighbouring stage's chat
      // of the same task. Only a real stage of a stage chat; the global assistant has no stages.
      if (
        message &&
        typeof message === "object" &&
        (message as { type?: unknown }).type === "openStage" &&
        this.target &&
        this.target.kind !== "global"
      ) {
        const stage = (message as { stage?: unknown }).stage;
        // The click names the task its buttons were painted for. A click that lands after the panel
        // switched task (before the new buttons painted) must not open the other task's stage.
        const canonicalId = (message as { canonicalId?: unknown }).canonicalId;
        if (isNavigableStageV1(stage) && stage !== this.target.stage && canonicalId === this.target.canonicalId) {
          await this.open({ ...this.target, stage });
        }
        return;
      }
      if (isOpenDecisionEvidenceMessageV1(message) && this.target) {
        const candidate = path.resolve(message.filePath);
        const relative = path.relative(path.resolve(this.target.taskFolderPath), candidate);
        if (relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
          try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(candidate));
            await vscode.window.showTextDocument(document, { preview: true });
          } catch (error) {
            console.warn("Could not open workflow decision evidence", error);
          }
        }
        return;
      }
      if (isResolveWorkflowDecisionMessage(message)) {
        if (message.optionId === DISMISS_DECISION_OPTION_ID_V1) {
          await this.reportCardDismissV1(message.decisionId, async () => {
            await this.resolveWorkflowDecision(message.decisionId, message.optionId);
            return this.workflowDecisionStore.get(message.decisionId)?.state === "pending"
              ? CARD_DISMISS_STILL_OPEN_REASON_V1
              : undefined;
          });
        } else {
          await this.resolveWorkflowDecision(message.decisionId, message.optionId);
        }
        return;
      }
      if (isAnswerQuestionMessage(message)) {
        if (this.target) {
          await this.answerQuestion(this.target, message.questionAt, message.text, this.target.stage);
        }
        return;
      }
      if (isDismissQuestionMessage(message)) {
        if (this.target) {
          const target = this.target;
          await this.reportCardDismissV1(`question:${message.questionAt}`, async () =>
            (await this.dismissQuestionCard(target, message.questionAt, target.stage))
              ? undefined
              : CARD_DISMISS_STILL_OPEN_REASON_V1
          );
        }
        return;
      }
      if (message && typeof message === "object" && (message as { type?: unknown }).type === "dismissOpenPlanItemsForm" && typeof (message as { formId?: unknown }).formId === "string") {
        const formId = (message as { formId: string }).formId;
        await this.reportCardDismissV1(`form:${formId}`, async () => {
          await this.dismissOpenPlanItemsForm(formId);
          return undefined;
        });
        return;
      }
      if (isSubmitOpenPlanItemsFormMessage(message)) {
        await this.submitOpenPlanItemsForm(message.formId, message.answers);
        return;
      }
      if (isInteractionActionMessage(message)) {
        const clientRef: ChatInteractionClientRefV1 = {
          operationId: message.operationId,
          interactionId: message.interactionId,
        };
        if (message.type === "submitInteractionAnswers") {
          await this.submitInteractionAnswers(clientRef, message.answers);
        } else if (message.type === "cancelInteraction") {
          await this.reportCardDismissV1(`interaction:${clientRef.operationId}:${clientRef.interactionId}`, () =>
            this.cancelInteraction(clientRef)
          );
        } else if (message.type === "confirmInteraction") {
          // Resume ONLY on a confirmed submit: resuming an action whose
          // answer never landed would run it against a question it has no
          // answer for. `submitInteractionAnswers` has already reported the
          // reason to the user (and the transcript) on every false path.
          // The submission is acknowledged IMMEDIATELY (inside
          // submitInteractionAnswers, before Resume — a potentially
          // long-running provider-backed round — is even invoked below), so
          // the user is never left staring at silence while a slow round
          // runs. `resumeInteraction`'s own message then reports only the
          // resume outcome, not a second "answer submitted" claim.
          const confirmKey = `${clientRef.operationId}:${clientRef.interactionId}`;
          const confirmTarget = this.target;
          this.confirmingInteractionsV1.add(confirmKey);
          try {
            if (
              await this.submitInteractionAnswers(
                clientRef,
                message.answers,
                "Recorded: your answer was submitted. Resuming…"
              )
            ) {
              await this.resumeInteraction(clientRef, "Resumed — the action is continuing.");
            }
          } finally {
            this.confirmingInteractionsV1.delete(confirmKey);
            if (confirmTarget && sameIdentity(this.target, confirmTarget)) {
              await this.render();
            }
          }
        } else {
          await this.resumeInteraction(clientRef);
        }
        return;
      }
      if (!isSendMessage(message) || !this.target) return;
      // Captured before any await, so a target switch mid-send still writes
      // to (and, if still current, renders) the task the message was sent to.
      const target = this.target;
      const text = message.text.trim();
      if (!text) return;
      // What the owner just sent, and its reply, must be visible.
      await this.showRowKindV1("message");
      if (target.kind !== "global") {
        // Concrete webview route of the Chat Send action family (plan §1.3):
        // consult the gate BEFORE appending the user message, so a disabled
        // route rejects without mutating the transcript (the downstream
        // chatWithStage handler would only throw after this write).
        try {
          // A viewer's send runs on the runner (chatWithStage forwards it),
          // where this same gate is consulted.
          if (!isViewerHostV1()) {
            assertLegacyAiRouteAllowedV0("chatSend.v1");
          }
        } catch (error) {
          NotificationRouter.showError(
            `${formatNotificationTaskLabelV1(target.taskName, target.taskFolderPath)} — ${error instanceof Error ? error.message : String(error)}`
          );
          return;
        }
        // Plan §5.4/AC-CHAT-TX-02: validate the send BEFORE the user message
        // is persisted, so a stale/deleted task reference is rejected without
        // ever mutating chat-v1.json for a send chatWithStage would only
        // reject moments later anyway.
        if (this.interactionServices?.validateSend) {
          const validated = await this.interactionServices.validateSend(target, text);
          if (!validated.ok) {
            NotificationRouter.showWarning(
              `${formatNotificationTaskLabelV1(target.taskName, target.taskFolderPath)} — ${validated.reason}`
            );
            return;
          }
        }
        // chatWithStage itself persists the user message (plan
        // §5.4/AC-CHAT-TX-02) once every precondition it independently
        // checks — consent, workspace/model/runner availability, task
        // ownership binding — has passed, so a failure there never leaves
        // an unanswerable message in chat-v1.json. Do not also append here.
        await vscode.commands.executeCommand("vs-code-ai-helper.chatWithStage", {
          ...target,
          message: text,
          // One identity per typed send: if the task turns out to be paused,
          // the message is kept under it and "Resume and send" never writes
          // or sends it twice (bugs2 finding 8).
          sendId: crypto.randomBytes(16).toString("hex"),
        });
      } else {
        // The global assistant has its own send path — it is not a task or
        // stage chat, chatWithStage cannot resolve its synthetic folder, and
        // globalAssistantSend does not persist the user message itself. Same
        // reasoning as the stage branch above: consult the gate BEFORE
        // appending, so a disabled route rejects without mutating the
        // transcript instead of leaving an unanswerable message behind an
        // unhandled rejection from the command dispatch below.
        // A viewer's send runs on the runner, so it is forwarded before this window's gate refuses it.
        if (isViewerHostV1()) {
          await this.append("user", text, target.stage, target);
          await sendGlobalAssistantFromViewerV1(text, (line) => this.append("assistant", line, target.stage, target));
          return;
        }
        try {
          assertLegacyAiRouteAllowedV0("globalAssistantSend.v1");
        } catch (error) {
          const taskLabel = "Global Assistant";
          NotificationRouter.showError(
            `${taskLabel} — ${error instanceof Error ? error.message : String(error)}`
          );
          return;
        }
        await this.append("user", text, target.stage, target);
        await vscode.commands.executeCommand("vs-code-ai-helper.globalAssistantSend", {
          message: text,
        });
      }
    });
    // retainContextWhenHidden keeps the webview's DOM/script state alive
    // across a hide/show cycle (e.g. switching to Source Control and back),
    // but the underlying transcript on disk can still have changed while
    // hidden — re-render on regaining visibility so the panel doesn't keep
    // showing a stale snapshot (or, worse, appear stuck "loading" forever
    // if the very first render raced the webview's readiness).
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        void this.render();
      }
    });
    void this.render();
  }

  /** Chats with a reply that arrived while another chat was open; see `showReplyV1`. */
  private readonly unseenReplyChatsV1 = new Set<string>();

  async open(target: ChatTarget): Promise<void> {
    // The owner is about to look at that reply, so a remembered filter must not hide it.
    if (this.unseenReplyChatsV1.delete(chatKeyV1(target))) await this.showRowKindV1("message");
    // A search belongs to the chat it was typed in.
    if (this.searchQueryV1.length > 0 && !sameRenderTarget(this.target, target)) {
      this.searchQueryV1 = "";
      await this.applyPaneFilterV1();
    }
    this.target = target;
    // A fresh target's first operationsSub event must compare against ITS
    // OWN current signature, not the previous target's (or `undefined`,
    // which would never equal a real signature and so treat the very next
    // operations event — for ANY task — as a change worth rendering again,
    // even though `open()` below already renders unconditionally).
    this.lastOperationsSignatureV1 = this.computeOperationsSignatureV1();
    // Best-effort: a Memento write failing must never block opening the chat.
    try {
      await this.state.update(LAST_CHAT_TARGET_KEY, target);
    } catch {
      // Ignore — the panel just won't restore this target next time.
    }
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    void this.render();
  }

  /**
   * A reply was saved in `target`'s chat: show it, unless the owner has opened another chat since. The
   * panel then stays where it is, by the same rule as `ask`, and Notifications says that the reply
   * arrived: a successful chat reply is otherwise left to the panel to show (operationTaxonomy.ts).
   * The reply itself reaches the open panel through the chat file's own change signal.
   *
   * `askedAtStage` is the stage whose chat the owner answered from, where the reply can be saved under
   * another one: someone still in that chat is taken to the reply.
   */
  async showReplyV1(target: ChatTarget, askedAtStage: TaskStage = target.stage): Promise<void> {
    const shown = this.target === undefined ? undefined : chatKeyV1(this.target);
    if (shown === undefined || shown === chatKeyV1(target) || shown === chatKeyV1({ ...target, stage: askedAtStage })) {
      await this.open(target);
      return;
    }
    this.unseenReplyChatsV1.add(chatKeyV1(target));
    const isGlobal = target.kind === "global";
    NotificationRouter.showInformation(
      isGlobal
        ? "Global Assistant — The AI replied in its chat."
        : `${formatNotificationTaskLabelV1(target.taskName, target.taskFolderPath)} — The AI replied in the ${STAGE_DISPLAY_NAMES[target.stage]} chat.`,
      undefined,
      undefined,
      undefined,
      isGlobal
        ? { command: "vs-code-ai-helper.openGeneralAssistant", title: "Open Chat" }
        : {
            // Without a message this command only opens the chat.
            command: "vs-code-ai-helper.chatWithStage",
            title: "Open Chat",
            args: [{ canonicalId: target.canonicalId, taskFolderPath: target.taskFolderPath, stage: target.stage }],
          }
    );
  }

  /**
   * `vs-code-ai-helper.openChatData` (plan §5.1's recovery UX): reveal the
   * current target's `chat-v1.json` in the editor so a `chatRecoveryRequired`
   * state (or any other question about what's persisted) can be inspected
   * directly. Never mutates the file.
   */
  async openChatDataForCurrentTarget(): Promise<void> {
    if (!this.target) {
      NotificationRouter.showWarning("Open a chat conversation first.");
      return;
    }
    const target = this.target;
    const uri = vscode.Uri.file(path.join(target.taskFolderPath, CHAT_HISTORY_FILENAME));
    try {
      await vscode.window.showTextDocument(uri);
    } catch (error) {
      NotificationRouter.showWarning(
        `${formatNotificationTaskLabelV1(target.taskName, target.taskFolderPath)} — Could not open ${CHAT_HISTORY_FILENAME}. (${error instanceof Error ? error.message : String(error)})`
      );
    }
  }

  /**
   * `vs-code-ai-helper.resetChatHistory` (plan §5.1's recovery UX): after
   * explicit confirmation, clears every unresolved interaction for the
   * current target (settling each as `resetByChatRecovery`) once a verified
   * pre-reset snapshot has been written to private storage. Preserves the
   * document id and display transcript. Never invokes a provider.
   */
  async resetHistoryForCurrentTarget(): Promise<void> {
    if (!this.target) {
      NotificationRouter.showWarning("Open a chat conversation first.");
      return;
    }
    const identity = this.target;
    const taskLabel = formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath);
    const confirmed = await vscode.window.showWarningMessage(
      `${taskLabel} — Reset Chat History clears this conversation's unresolved questions, after saving a private recovery ` +
        "snapshot. This cannot be undone from Chat With AI. Continue?",
      { modal: true },
      "Reset Chat History"
    );
    if (confirmed !== "Reset Chat History") {
      return;
    }
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    await this.runQueued(identity.taskFolderPath, async () => {
      try {
        const result = await resetChatHistoryV1(identity.taskFolderPath, identity.canonicalId);
        if (!result.ok) {
          NotificationRouter.showWarning(`${taskLabel} — Could not reset chat history: ${result.reason}`);
        }
      } catch (error) {
        NotificationRouter.showWarning(
          `${taskLabel} — Could not reset chat history. (${error instanceof Error ? error.message : String(error)})`
        );
      }
    });
    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
  }

  /** The persisted last-open target, or undefined if none was saved or it no
   * longer resolves to a real task (the global assistant is always valid —
   * it isn't tied to any task folder). Used by `render()` to restore the
   * previous conversation instead of always defaulting to the global
   * assistant when the view is (re)created. */
  private async loadPersistedTarget(): Promise<ChatTarget | undefined> {
    const persisted = this.state.get<ChatTarget>(LAST_CHAT_TARGET_KEY);
    if (!persisted) return undefined;
    if (persisted.kind === "global") return persisted;
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(persisted.taskFolderPath));
      return persisted;
    } catch {
      return undefined;
    }
  }

  /**
   * A question is always appended to `question`'s own transcript, regardless
   * of what's currently open — see `append`. The view itself is only
   * switched/focused onto `question`'s task when doing so wouldn't yank the
   * user away from a different task they've since switched to: either
   * nothing is open yet, or the currently open task already is this one. If
   * some other task is current, this must not steal focus back to `question`
   * — that would silently render the answer/question against the wrong task
   * from the user's point of view (see chatWithStage.ts, whose stage runs
   * capture the target task before any await, so a response can complete
   * well after the user has moved on to a different task's chat).
   *
   * `forceOpen` overrides that guard for callers where retargeting is the
   * explicit point of the call — e.g. a newly drafted task's blocking open
   * questions must actually surface in Chat With AI, not just persist unseen
   * in a transcript the user isn't looking at.
   *
   * Every NEW question raised through this method also raises an internal
   * Notifications entry — centralized here (rather than left to each caller
   * to remember) so no question producer can silently skip it. By default
   * that's a warning ("Waiting for user feedback": work can continue
   * without an answer). Pass `notify: { blocking: true }` for questions
   * that genuinely halt progress until answered — those raise an error
   * ("Can't proceed without user feedback") instead. `blockedReason` lets a
   * caller fold in why it's blocked (e.g. a round-limit or escalation
   * reason) without duplicating the notification call itself.
   *
   * Pass `notify: false` for `vs-code-ai-helper.postStageQuestion` (the
   * notification's own "Open Chat" action) re-invoking ask() on an
   * already-raised question — re-notifying every time the user clicks
   * through to the question they were already told about would spam a
   * fresh Notifications entry on every click.
   */
  async ask(
    question: StageChatQuestion,
    forceOpen = false,
    notify: { blocking?: boolean; blockedReason?: string } | false = {}
  ): Promise<void> {
    if (forceOpen) await this.showRowKindV1("openCard");
    if (forceOpen || !this.target || sameIdentity(this.target, question)) {
      await this.open(question);
    }
    await this.append("question", question.question, question.stage, question, true);
    notifyDesktop("Ensemble — question", question.question);
    if (notify !== false) {
      this.notifyWaitingForFeedback(question, notify, {
        command: "vs-code-ai-helper.postStageQuestion",
        title: "Open Chat",
        args: [question],
      });
    }
  }

  /**
   * Post a structured-question interaction (plan §6.1) — the universal AI
   * question flow's Chat-side entry point, alongside the legacy free-text
   * `ask()` above. Never invokes a provider; the coordinator settles the
   * interaction only on the user's explicit Resume (via resumeInteraction).
   */
  async askInteraction(
    question: StructuredChatQuestion,
    forceOpen = false,
    notify: { blocking?: boolean; blockedReason?: string } | false = {}
  ): Promise<void> {
    if (forceOpen) await this.showRowKindV1("openCard");
    if (forceOpen || !this.target || sameIdentity(this.target, question)) {
      await this.open(question);
    }
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    await this.runQueued(question.taskFolderPath, async () => {
      let binding = question.binding;
      if (!binding) {
        const identity = await resolveOrPrepareChatDocumentIdentityV1(question.taskFolderPath, question.canonicalId);
        binding = { taskBindingId: identity.taskBindingId, chatDocumentId: identity.documentId };
      }
      await appendChatInteraction(question.taskFolderPath, question.canonicalId, {
        interactionId: question.interactionId,
        operationId: question.operationId,
        actionKey: question.actionKey,
        sourceAttemptId: question.sourceAttemptId,
        stage: question.stage,
        questions: question.questions,
        postedAt: new Date().toISOString(),
        binding,
        ...(question.optionEffects !== undefined ? { optionEffects: question.optionEffects } : {}),
      });
    });
    if (sameIdentity(this.target, question)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
    notifyDesktop(
      "Ensemble — question",
      question.questions.length === 1 ? question.questions[0]!.prompt : `${question.questions.length} questions to answer`
    );
    if (notify !== false) {
      this.notifyWaitingForFeedback(question, notify);
    }
  }

  private notifyWaitingForFeedback(
    question: ChatTarget,
    { blocking, blockedReason }: { blocking?: boolean; blockedReason?: string },
    /** Absent for a structured interaction: it has no free-text-question reopen command to point at. */
    actionCommand?: { command: string; title: string; args: unknown[] }
  ): void {
    // Guarded rather than assumed-initialized: production always has
    // NotificationRouter up by the time a chat question can be raised, but
    // this keeps ask() safe to call from any context (e.g. tests) that
    // hasn't wired one up.
    if (!getNotificationRouterStatus()) return;
    const taskLabel = question.taskName ?? question.taskFolderPath;
    const stageName = STAGE_DISPLAY_NAMES[question.stage];
    if (blocking) {
      NotificationRouter.showError(
        `Can't proceed without user feedback — ${taskLabel}: ${blockedReason ?? `${stageName} needs your input.`}`,
        undefined,
        undefined,
        undefined,
        actionCommand
      );
    } else {
      NotificationRouter.showWarning(
        `Waiting for user feedback — ${taskLabel}: the ${stageName} stage asked a question.`,
        undefined,
        undefined,
        undefined,
        actionCommand
      );
    }
  }

  /**
   * Append a message to `identity`'s transcript (defaulting to the current
   * target). `identity` must be captured by the caller before any await —
   * see chatWithStage.ts, which captures the task at the start of a run so a
   * response completing after the user switched chats still lands in the
   * originating task's file rather than whatever is currently open.
   */
  async append(
    role: ChatMessage["role"],
    text: string,
    stage: TaskStage,
    identity: ChatIdentity | undefined = this.target,
    pending = false,
    /**
     * Stable identity for a user message whose send may be retried after the
     * task was paused (bugs2 finding 8): a retained message is written once
     * with this id, and a later "Resume and send" finds it by id instead of
     * writing the same text twice.
     */
    messageId?: string,
    /**
     * Marks this message as the terminal "Ended …" line of a tracked operation
     * (bugs3 Step 3), so reconciliation can recognise it after a reload.
     */
    endedOperationId?: string,
    /**
     * chat1 Step 3: tags a machine status line (`activity` for a start, `outcome` for an ending or
     * an acknowledgement) so the transcript never renders it as conversation. Absent on conversation.
     */
    kind?: "activity" | "outcome"
  ): Promise<void> {
    if (!identity) return;
    const message: ChatMessage = {
      role,
      text,
      stage,
      at: new Date().toISOString(),
      pending,
      ...(kind !== undefined ? { kind } : {}),
      ...(endedOperationId !== undefined ? { endedOperationId } : {}),
      // A question gets a stable id at creation so a reply can bind to THIS
      // question even if another one shares the same millisecond `at` (see
      // `ChatMessage.id`) — every other role has no reply channel to bind.
      ...(role === "question"
        ? { id: crypto.randomBytes(16).toString("hex") }
        : messageId !== undefined
          ? { id: messageId }
          : {}),
    };
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    const saved = await this.runQueued(identity.taskFolderPath, () => this.persistAppend(identity, message));
    if (!saved && endedOperationId !== undefined) {
      // The observer claimed this operation's terminal line before the save;
      // give the claim back so the round ledger can still post it once
      // storage recovers (bugs3 Step 3).
      releaseOperationTerminalLineV1(endedOperationId);
    }

    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
  }

  /**
   * chat1 Steps 3 and 5: write a status line ("Recorded: …", "Dismissed …", "Withdrawn: …") that is
   * not conversation. It is kept in the task's chat file tagged `kind: "outcome"`, so the transcript
   * never renders it as a turn, and logged to Notifications with the task named, so nothing is lost.
   */
  private async appendStatusLineV1(
    text: string,
    stage: TaskStage,
    identity: ChatIdentity | undefined = this.target,
    level: "info" | "warning" = "info"
  ): Promise<void> {
    if (!identity) return;
    await this.append("assistant", text, stage, identity, false, undefined, undefined, "outcome");
    void logChatStatusToNotificationsV1(identity.taskFolderPath, text, stage, level);
  }

  /**
   * Reply to ONE specific pending legacy free-text question — the bound
   * answer channel Part 10 item 13e requires: a question's own reply control
   * (never the shared chat-send box) is the only thing that can settle it.
   * `questionAt` is the target question message's own stable `id` (falling
   * back to its `at` value only for a question persisted before `id`
   * existed), exactly as rendered back by the webview; the parameter name is
   * kept for wire compatibility even though it may now carry an id rather
   * than a timestamp. `computeAwaitingQuestionIndices` settles ONLY the
   * question whose key matches this new message's `answersQuestionAt`, so an
   * ordinary `append("user", ...)` (the shared send box's path) never settles
   * anything.
   *
   * Genuinely open-ended free text only — an enumerated choice with its own
   * bound options now goes through `askInteraction`'s `singleChoice`
   * interaction (see `LOCAL_ONLY_INTERACTION_ACTION_KEY_V1`), not this
   * method, so there is no option/effect lookup here to race.
   */
  /**
   * Dismiss ONE pending question card (bugs3 Step 8): record who and when,
   * dispatch nothing and write nothing to `task.md`. When the task is paused
   * on the card, the transcript line names what will move it instead.
   */
  async dismissQuestionCard(identity: ChatIdentity | undefined, questionKey: string, stage: TaskStage): Promise<boolean> {
    if (!identity) return false;
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    const taskLabel = formatNotificationTaskLabelV1(
      await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
      identity.taskFolderPath
    );
    let closed: ChatMessage | undefined;
    try {
      closed = await dismissPendingQuestionV1(
        identity.taskFolderPath,
        identity.canonicalId,
        questionKey,
        currentActorNameV1()
      );
    } catch (error) {
      NotificationRouter.showWarning(
        `${taskLabel} — Could not dismiss the question (${error instanceof Error ? error.message : String(error)}). It is still open.`
      );
      return false;
    }
    if (!closed) {
      NotificationRouter.showInformation(`${taskLabel} — That question is no longer open, so there is nothing to dismiss.`);
    } else {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(identity.taskFolderPath)).catch(() => undefined);
      const status = read && read.ok ? read.decoded.progress.status : undefined;
      await this.appendStatusLineV1(
        describeCardDismissalV1("the question", {
          holdsTask: status === "paused",
          ...(status !== undefined ? { taskStatus: status } : {}),
          stage,
        }),
        stage,
        identity
      );
    }
    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
    return true;
  }

  /**
   * Dismiss a pending decision card on the owner's behalf (the Dismiss button).
   * Dispatches nothing, writes nothing to `task.md`, and — when the card was
   * what a paused task waited on — says what will move the task instead.
   */
  /** Remembered idle-reconcile dismissals, by task, for the flag's generation that was dismissed. */
  private readIdleReconcileDismissalsV1(): IdleReconcileDismissalsV1 {
    return this.state.get<IdleReconcileDismissalsV1>(IDLE_RECONCILE_DISMISSALS_STATE_KEY_V1, {});
  }

  private async recordIdleReconcileDismissalV1(
    taskFolderPath: string,
    progress: Parameters<typeof idleReconcileGenerationV1>[0]
  ): Promise<void> {
    await this.state.update(
      IDLE_RECONCILE_DISMISSALS_STATE_KEY_V1,
      recordIdleReconcileDismissalV1(
        this.readIdleReconcileDismissalsV1(),
        normalizePath(taskFolderPath),
        idleReconcileGenerationV1(progress)
      )
    );
  }

  /**
   * bugs5 Step 6: Dismiss on the idle "checklist is flagged unreliable" card. The card is not a
   * stored decision, so the dismissal is remembered for the flag's current generation: it stays
   * hidden after a reload, and comes back only when a round sets the flag again.
   */
  private async dismissIdleReconcileCardV1(
    taskFolderPath: string,
    canonicalId: string | undefined,
    stage: TaskStage | undefined
  ): Promise<void> {
    const read = await readTaskProgressStrictV1(vscode.Uri.file(taskFolderPath)).catch(() => undefined);
    if (read?.ok) {
      await this.recordIdleReconcileDismissalV1(taskFolderPath, read.decoded.progress);
    }
    const identity: ChatIdentity = { canonicalId: canonicalId ?? taskFolderPath, taskFolderPath };
    await this.appendStatusLineV1(
      `Dismissed "This task's plan checklist is flagged unreliable". Nothing was run and task.md was not changed. ` +
        "The card stays hidden until a round flags the checklist again.",
      stage ?? (read?.ok ? read.decoded.progress.currentStage : "impl"),
      identity
    );
  }

  private async dismissWorkflowDecisionV1(
    decisionId: string,
    ctx: RelayedResolutionContextV1 | undefined
  ): Promise<RelayedResolutionOutcomeV1> {
    const decision = this.workflowDecisionStore.get(decisionId);
    if (!decision) {
      const message = "This decision is no longer pending, so there is nothing to dismiss.";
      NotificationRouter.showInformation(message);
      return { ok: false, message };
    }
    if (decision.state !== "pending") {
      const message = describeSettledDecisionRefusalV1(decision);
      return { ok: true, message };
    }
    const result = await this.workflowDecisionStore.dismiss(decisionId, currentActorNameV1());
    if (result.kind !== "dismissed") {
      return { ok: true, message: "This decision was already closed." };
    }
    const read = await readTaskProgressStrictV1(vscode.Uri.file(decision.taskCanonicalId)).catch(() => undefined);
    const status = read && read.ok ? read.decoded.progress.status : undefined;
    // bugs5 Step 6: dismissing the real reconcile card must not make the idle one appear in its
    // place, so it records the same dismissal for the flag's current generation.
    if (decision.decisionKey === "reconcilePlanChecklist" && read?.ok) {
      await this.recordIdleReconcileDismissalV1(decision.taskCanonicalId, read.decoded.progress);
    }
    const identity = this.identityForDecision(decision, ctx);
    if (identity) {
      await this.appendStatusLineV1(
        describeCardDismissalV1(`"${truncateChecklistItemTextV1(stripMoveOnSummaryV1(decision.whatHappened), 80)}"`, {
          holdsTask: decision.gating?.holdsTaskPaused === true && status === "paused",
          ...(status !== undefined ? { taskStatus: status } : {}),
          stage: decision.stage,
          // bugs5 Step 9: dismissing a card a running command waits on ends that command; say so.
          ...(decision.gating?.waitingCommand !== undefined
            ? {
                waitingCommand: decision.gating.waitingCommand,
                ...(decision.gating.waitingNothingDone !== undefined
                  ? { waitingNothingDone: decision.gating.waitingNothingDone }
                  : {}),
              }
            : {}),
        }),
        decision.stage,
        identity
      );
    }
    await this.render();
    return { ok: true, transitioned: false };
  }

  async answerQuestion(
    identity: ChatIdentity | undefined,
    questionAt: string,
    text: string,
    stage: TaskStage
  ): Promise<void> {
    if (!identity) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    const outcome = await this.runQueued(identity.taskFolderPath, async () => {
      const transcript = await loadTranscriptWithMigration(
        identity.taskFolderPath,
        identity.canonicalId,
        this.state
      );
      const alreadyAnswered = transcript.some(
        (m) => m.role === "user" && m.answersQuestionAt === questionAt
      );
      if (alreadyAnswered) {
        return { kind: "alreadyAnswered" as const };
      }
      // A command-bound free-text question whose waiter is gone (reload or its
      // own timeout) would save the answer and do nothing with it: close it
      // with the reason instead. A viewer owns no waiters (the runner does).
      const askedQuestion = transcript.find((m) => m.role === "question" && (m.id ?? m.at) === questionAt);
      if (askedQuestion !== undefined && isViewerHostV1() && isChatFreeTextQuestionV1(askedQuestion.text)) {
        // The waiter behind a command-bound question lives in the runner's
        // process; a viewer cannot see whether it is still alive, and settling
        // it here reaches nobody. Saving the answer would look accepted and do
        // nothing, so the viewer refuses and points at the runner window.
        return { kind: "runnerOwned" as const };
      }
      if (askedQuestion !== undefined && !isViewerHostV1()) {
        try {
          const orphaned = await retireQuestionIfWaiterGoneV1(identity.taskFolderPath, identity.canonicalId, askedQuestion);
          if (orphaned !== undefined) {
            return { kind: "settled" as const, settlement: orphaned };
          }
        } catch {
          // Fall through to the guarded save, which refuses if the card closed meanwhile.
        }
      }
      const message: ChatMessage = {
        role: "user",
        text: transcript.some((m) => m.role === "question" && (m.id ?? m.at) === questionAt && m.text.includes(OWNER_EVIDENCE_ANSWER_MARKER_V1))
          ? text
          : trimmed,
        stage,
        at: new Date().toISOString(),
        answersQuestionAt: questionAt,
      };
      // bugs3 Step 8: the answer is saved only if the card is still pending,
      // in the same serialized update retirement and dismissal use, so a card
      // closed first always refuses the answer instead of saving it.
      let guarded: AppendChatAnswerResultV1;
      try {
        guarded = await appendChatAnswerToPendingQuestionV1(
          identity.taskFolderPath,
          identity.canonicalId,
          questionAt,
          message
        );
      } catch (error) {
        return { kind: "saveFailed" as const, detail: error instanceof Error ? error.message : String(error) };
      }
      if (guarded.kind === "settled") {
        return { kind: "settled" as const, settlement: guarded.settlement };
      }
      if (guarded.kind === "alreadyAnswered") {
        return { kind: "alreadyAnswered" as const };
      }
      if (guarded.kind === "missing") {
        return { kind: "missing" as const };
      }
      const matchedQuestion = transcript.find(
        (m) => m.role === "question" && (m.id ?? m.at) === questionAt
      );
      const sourceQuestion = matchedQuestion?.text.includes(OWNER_EVIDENCE_ANSWER_MARKER_V1)
        ? matchedQuestion
        : undefined;
      const blockerMarker = "\nBlocker: ";
      const blockerAt = sourceQuestion?.text.indexOf(blockerMarker) ?? -1;
      return {
        kind: "answered" as const,
        ...(matchedQuestion ? { questionText: matchedQuestion.text } : {}),
        ...(blockerAt >= 0 ? { ownerEvidenceBlocker: sourceQuestion!.text.slice(blockerAt + blockerMarker.length).trim() } : {}),
      };
    });

    if (outcome.kind === "runnerOwned") {
      const viewerTaskLabel = formatNotificationTaskLabelV1(
        await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
        identity.taskFolderPath
      );
      NotificationRouter.showInformation(
        `${viewerTaskLabel} — This question is waiting on an action running in the runner window, which this viewer cannot reach, so your answer was not saved. Answer it in the runner window.`
      );
      return;
    }

    if (outcome.kind === "settled" || outcome.kind === "saveFailed" || outcome.kind === "missing") {
      const taskLabel = formatNotificationTaskLabelV1(
        await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
        identity.taskFolderPath
      );
      if (outcome.kind === "settled") {
        NotificationRouter.showInformation(
          `${taskLabel} — That question is no longer open (${outcome.settlement.reason}), so your answer was not saved.`
        );
      } else if (outcome.kind === "missing") {
        NotificationRouter.showInformation(`${taskLabel} — That question is no longer available, so your answer was not saved.`);
      } else {
        NotificationRouter.showWarning(
          `${taskLabel} — Could not save your answer to the chat history (${outcome.detail}). Nothing was changed; try again.`
        );
      }
      if (sameIdentity(this.target, identity)) {
        await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
      }
      return;
    }

    if (outcome.kind === "answered" && outcome.questionText) {
      settleChatFreeTextQuestionV1(outcome.questionText, trimmed);
    }

    if (outcome.kind === "alreadyAnswered") {
      const taskLabel = formatNotificationTaskLabelV1(
        await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
        identity.taskFolderPath
      );
      NotificationRouter.showInformation(`${taskLabel} — This question was already answered.`);
    } else if (outcome.ownerEvidenceBlocker !== undefined) {
      try {
        await appendOwnerEvidenceThenV1(
          identity.taskFolderPath,
          outcome.ownerEvidenceBlocker,
          text,
          () => this.rerunOwnerEvidenceReviewV1(identity, stage, outcome.ownerEvidenceBlocker!)
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const writeFailed = error instanceof OwnerEvidenceSubmissionErrorV1 && error.phase === "write";
        await this.append(
          "assistant",
          writeFailed
            ? `The owner evidence answer was received but could not be written to task.md (${detail}). Your answer remains in this chat; edit task.md under ## Owner evidence or retry after fixing the write problem. The review has not been restarted.`
            : `Owner evidence was saved to task.md, but the review could not be restarted (${detail}). Use Keep iterating on the existing decision to re-run it.`,
          stage,
          identity
        );
        return;
      }
    }

    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
  }

  private async rerunOwnerEvidenceReviewV1(
    identity: ChatIdentity,
    stage: TaskStage,
    blocker: string
  ): Promise<void> {
    const supersededDecision = this.workflowDecisionStore.listPending().find((candidate) =>
      candidate.taskCanonicalId === identity.canonicalId &&
      candidate.stage === stage &&
      candidate.whatHappened.includes(blocker)
    );
    const started = await vscode.commands.executeCommand("vs-code-ai-helper.resumeAndRerunReview", {
      taskFolderPath: identity.taskFolderPath,
    }, { skipUnchangedTreeGuardV1: true });
    if (started !== true) {
      throw new Error("the stage review did not start");
    }
    if (supersededDecision) {
      await this.workflowDecisionStore.withdraw(supersededDecision.decisionId, "Owner evidence was submitted; the stage review is running again.");
    }
  }

  /**
   * Run the host-owned effect associated with an already validated structured
   * option and acknowledge the outcome in the transcript. The option remains
   * a plain `QuestionOptionV1`: effects are host routing metadata attached to
   * the local-only interaction, not a third question/answer protocol.
   *
   * Must be called AFTER the `runQueued` call that settled the interaction
   * has resolved (see `settleLocalOnlyInteractionAnswersV1`'s doc comment) —
   * never from inside that queued callback. Its own `append()` calls re-enter
   * `runQueued` for the same folder and must queue normally, not reentrantly.
   */
  private async runLocalInteractionOptionEffectV1(
    identity: ChatIdentity,
    stage: TaskStage,
    option: QuestionOptionV1,
    effect: WorkflowDecisionOptionEffectV1
  ): Promise<void> {
    const detail = option.description ? ` ${option.description}` : "";
    // bugs5 Step 7: an effect that says what it does next is recorded in those words.
    if (effect.recordedNext !== undefined) {
      await this.appendStatusLineV1(describeRecordedChoiceV1(option.label, effect.recordedNext) + detail, stage, identity);
      if (effect.kind === "doNothing") {
        return;
      }
    } else if (effect.kind === "doNothing") {
      await this.appendStatusLineV1(`Recorded: "${option.label}" — this does nothing further.${detail}`, stage, identity);
      return;
    } else {
      await this.appendStatusLineV1(`Recorded: "${option.label}" — applying now.${detail}`, stage, identity);
    }
    try {
      const result = await vscode.commands.executeCommand(effect.command, ...(effect.args ?? []));
      if (result === false) {
        await this.append(
          "assistant",
          `"${option.label}" did not complete — see the notification for why. The task may still be in its previous state.`,
          stage,
          identity
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const optionFailureMessage = `"${option.label}" could not be completed. (${message})`;
      const taskLabel = formatNotificationTaskLabelV1(
        await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
        identity.taskFolderPath
      );
      NotificationRouter.showWarning(`${taskLabel} — ${optionFailureMessage}`);
      await this.append("assistant", optionFailureMessage, stage, identity);
    }
  }

  /** Recent conversation is supplied to the runner so a response can safely
   * answer an AI's earlier clarification question rather than becoming an
   * unrelated one-shot prompt. When `stage` is given, only that stage's
   * messages are returned — every stage has a fully separate conversation. */
  async transcript(taskFolderPath: string, canonicalId: string, stage?: TaskStage): Promise<ChatMessage[]> {
    const all = await this.runQueued(taskFolderPath, () =>
      loadTranscriptWithMigration(taskFolderPath, canonicalId, this.state)
    );
    return stage === undefined ? all : all.filter((entry) => entry.stage === stage);
  }

  /**
   * Build the FULL, authoritative interaction ref an interaction service call
   * requires: the client-supplied operation/interaction selector plus the
   * CURRENT task-local Chat document's own binding, read fresh from disk
   * (never trusted from the webview message), plus the referenced
   * interaction's own recorded `sourceAttemptId` — the complete
   * task/document/source-attempt tuple `InteractionRefV1` requires (plan
   * §3.1 / AC-ID-03). Returns `undefined` when no Chat document exists at all
   * for this identity, when no mirrored interaction matches the client's
   * selector, or when that interaction predates `sourceAttemptId` (a legacy
   * mirror record) — the caller should treat any of these as "nothing to act
   * on" rather than send a partial, unvalidatable ref.
   */
  private async resolveInteractionRef(
    identity: ChatIdentity,
    clientRef: ChatInteractionClientRefV1
  ): Promise<ChatInteractionRefV1 | undefined> {
    const docIdentity = await readChatDocumentIdentityV1(identity.taskFolderPath, identity.canonicalId);
    if (!docIdentity) {
      return undefined;
    }
    const interactions = await readChatInteractions(identity.taskFolderPath, identity.canonicalId);
    const interaction = interactions.find(
      (i) => i.interactionId === clientRef.interactionId && i.operationId === clientRef.operationId
    );
    if (!interaction || interaction.sourceAttemptId === undefined) {
      return undefined;
    }
    return {
      operationId: clientRef.operationId,
      interactionId: clientRef.interactionId,
      taskBindingId: docIdentity.taskBindingId,
      chatDocumentId: docIdentity.documentId,
      sourceAttemptId: interaction.sourceAttemptId,
    };
  }

  /**
   * Submit typed answers for the current target's unresolved interaction
   * (plan §6.1's Answer control). When interaction services are wired, the
   * answers are validated and written through the durable transaction store
   * FIRST (plan §5.5: "writes through the transaction before the Chat
   * display state changes") — a rejection there leaves the task-local Chat
   * mirror untouched. Only once that succeeds (or when no durable store is
   * wired yet — matching Resume's "not available yet" degradation) does the
   * mirror get updated. A caller must not invoke a provider from answering
   * alone (plan product decisions); that only happens on explicit Resume.
   *
   * Every outcome is acknowledged in the transcript (contract field 7): a
   * decline (invalid answers, no matching question, a rejected/erroring
   * service call, a failed mirror write) leaves a visible "declined, because
   * X" trace rather than only a `NotificationRouter` entry, which can stack
   * or be dismissed unseen. `successMessage` is overridden by the
   * confirmInteraction path below so the acknowledgement that the ANSWER
   * landed posts immediately here — before Resume (a potentially long-running
   * provider-backed round) even starts — rather than being folded into
   * resumeInteraction's own message and deferred until that round finishes
   * (review-flagged, 2026-08-22: the immediate half of the acknowledgement
   * must not wait on the slow half).
   */
  /** Returns whether the answers were accepted, so a combined Confirm can
   * decide whether resuming is safe — resuming an action whose answer never
   * landed would run it against a question it has no answer for. */
  /** Forms whose Apply is being processed, so a fast double click is one submit. */
  private readonly openFormsInFlightV1 = new Set<string>();

  /**
   * RC3 item 5, Step 10: Apply on an in-chat open-items form. Deliberately NOT
   * run inside `runQueued`: applying can dispatch the stage's next action, and
   * holding the chat write queue for that would block every chat append.
   */
  private async dismissOpenPlanItemsForm(formId: string): Promise<void> {
    const identity = this.target;
    if (!identity || identity.kind === "global") return;
    const closed = await dismissOpenPlanItemsFormV1(identity.taskFolderPath, identity.canonicalId, formId, currentActorNameV1());
    if (closed) {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(identity.taskFolderPath));
      const status = read.ok ? read.decoded.progress.status : undefined;
      await this.appendStatusLineV1(describeCardDismissalV1("the open plan items form", {
        holdsTask: status === "paused", ...(status ? { taskStatus: status } : {}), stage: closed.stage,
      }), closed.stage, identity);
    } else {
      NotificationRouter.showInformation("This form is no longer open; nothing was dismissed.");
    }
    if (sameIdentity(this.target, identity)) await this.render();
  }

  private async submitOpenPlanItemsForm(formId: string, answers: unknown): Promise<void> {
    const identity = this.target;
    if (!identity || identity.kind === "global" || this.openFormsInFlightV1.has(formId)) return;
    this.openFormsInFlightV1.add(formId);
    try {
      const taskLabel = formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath);
      const result = await applyOpenPlanItemsFormSubmissionV1({
        taskFolderPath: identity.taskFolderPath,
        canonicalId: identity.canonicalId,
        displayName: identity.taskName,
        formId,
        answers,
      });
      if (result.kind === "rejected") {
        NotificationRouter.showWarning(`${taskLabel} — ${result.message}`);
        await this.append("assistant", `Could not apply: ${result.message} Your selections are kept.`, identity.stage, identity);
      } else if (result.kind === "applied") {
        await this.appendStatusLineV1(`Recorded: ${result.message}`, identity.stage, identity);
      } else {
        NotificationRouter.showInformation(`${taskLabel} — ${result.message}`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      NotificationRouter.showWarning(
        `${formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath)} — Could not apply the form. (${message})`
      );
    } finally {
      this.openFormsInFlightV1.delete(formId);
      if (sameIdentity(this.target, identity)) {
        await this.render();
      }
    }
  }

  private async submitInteractionAnswers(
    clientRef: ChatInteractionClientRefV1,
    rawAnswers: unknown,
    successMessage = "Recorded: your answer was submitted."
  ): Promise<boolean> {
    if (!this.target) return false;
    const identity = this.target;
    const taskLabel = formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath);
    const decoded = decodeStructuredAnswersArrayV1(rawAnswers);
    if (!decoded.ok) {
      const message = `Could not submit your answers: ${decoded.reason}`;
      NotificationRouter.showWarning(`${taskLabel} — ${message}`);
      await this.append("assistant", message, identity.stage, identity);
      return false;
    }
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    const result = await this.runQueued(identity.taskFolderPath, () =>
      this.doSubmitInteractionAnswers(identity, clientRef, decoded.answers)
    );
    if (!result.ok) {
      await this.append("assistant", result.message, identity.stage, identity);
    } else {
      await this.appendStatusLineV1(successMessage, identity.stage, identity);
      // Run OUTSIDE the queued call above (see
      // `settleLocalOnlyInteractionAnswersV1`'s doc comment): by this point
      // the interaction's "resumed" settlement has already landed, so a
      // concurrent duplicate submit queued behind it will see it is no
      // longer `"unresolved"` and skip re-running the effect.
      if (result.effectToRun) {
        await this.runLocalInteractionOptionEffectV1(
          identity,
          result.effectToRun.stage,
          result.effectToRun.option,
          result.effectToRun.effect
        );
      }
    }
    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
    return result.ok;
  }

  private async doSubmitInteractionAnswers(
    identity: ChatIdentity,
    clientRef: ChatInteractionClientRefV1,
    answers: readonly StructuredAnswerV1[]
  ): Promise<
    | { readonly ok: true; readonly effectToRun?: LocalInteractionPendingEffectV1 }
    | { readonly ok: false; readonly message: string }
  > {
    const taskLabel = formatNotificationTaskLabelV1(
      await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
      identity.taskFolderPath
    );
    const interactions = await readChatInteractions(identity.taskFolderPath, identity.canonicalId);
    const localRecord = interactions.find(
      (i) => i.interactionId === clientRef.interactionId && i.operationId === clientRef.operationId
    );
    if (!localRecord || localRecord.state !== "unresolved") {
      return { ok: false, message: `Could not submit answers: ${localRecord?.retirementReason ?? (localRecord?.dismissedBy ? `dismissed by ${localRecord.dismissedBy} at ${localRecord.dismissedAt}` : "this question is no longer open")}.` };
    }
    if (localRecord?.actionKey === LOCAL_ONLY_INTERACTION_ACTION_KEY_V1) {
      return this.settleLocalOnlyInteractionAnswersV1(identity, localRecord, answers);
    }
    if (!this.interactionServices) {
      return { ok: false, message: "Could not submit answers: the question's operation is unavailable. Try again when the runner is connected." };
    }
    if (this.interactionServices) {
      const ref = await this.resolveInteractionRef(identity, clientRef);
      if (!ref) {
        const message = "Could not submit answers: no matching question exists in this task's chat.";
        NotificationRouter.showWarning(`${taskLabel} — ${message}`);
        return { ok: false, message };
      }
      let result: ChatInteractionServiceResultV1;
      try {
        result = await this.interactionServices.submitAnswers(
          ref,
          answers,
          crypto.randomBytes(16).toString("hex")
        );
      } catch (error) {
        const message = `Could not submit answers. (${error instanceof Error ? error.message : String(error)})`;
        NotificationRouter.showWarning(`${taskLabel} — ${message}`);
        return { ok: false, message };
      }
      if (!result.ok) {
        const message = `Could not submit answers: ${result.reason}`;
        NotificationRouter.showWarning(`${taskLabel} — ${message}`);
        return { ok: false, message };
      }
    }
    try {
      await recordChatInteractionAnswers(
        identity.taskFolderPath,
        identity.canonicalId,
        clientRef.interactionId,
        answers
      );
    } catch (error) {
      NotificationRouter.showWarning(
        `${taskLabel} — Could not save your answers. (${error instanceof Error ? error.message : String(error)})`
      );
      const current = (await readChatInteractions(identity.taskFolderPath, identity.canonicalId)).find(
        (i) => i.interactionId === clientRef.interactionId && i.operationId === clientRef.operationId
      );
      if (current && current.state !== "unresolved") {
        return { ok: false, message: `Could not submit answers: ${current.retirementReason ?? (current.dismissedBy ? `dismissed by ${current.dismissedBy} at ${current.dismissedAt}` : `question is ${current.state}`)}.` };
      }
      // The transcript record failed, but the answer WAS accepted by the
      // interaction service above — so this is not a submission failure and
      // must not stop a combined Confirm from resuming. Reporting false here
      // would strand an action whose answer is already settled.
    }
    return { ok: true };
  }

  /**
   * Settle a `LOCAL_ONLY_INTERACTION_ACTION_KEY_V1` interaction entirely
   * within chatView.ts (2026-08-30 review blocker): there is no coordinator
   * operation behind it, so `ChatInteractionServicesV1` is never consulted —
   * validate the answers against the interaction's OWN persisted question set
   * (never trust the client's claim that they match), record them, settle the
   * interaction as `resumed` (there is no separate Resume step; see
   * `resumeInteraction`'s matching short-circuit), and — for a `singleChoice`
   * answer whose `selectedOptionId` has a recorded `optionEffects` entry —
   * return that option/effect pair for the caller to run.
   *
   * Runs inside the SAME `runQueued` callback `doSubmitInteractionAnswers` is
   * invoked from, and checks `record.state` (fresh, from the caller's own
   * lookup) before doing anything — a second submission for an already-
   * resolved interaction (a stale render still showing an enabled Confirm
   * button, or a double-click, including one arriving concurrently while this
   * call is still awaiting its own writes) is a no-op rather than
   * re-recording the answer and re-running the option's effect a second time.
   *
   * Deliberately does NOT run the effect itself (2026-09-02 review blocker):
   * `runLocalInteractionOptionEffectV1` calls `append()`, which re-enters
   * `runQueued` for this same folder. An earlier version ran the effect here,
   * which required a folder-wide reentrancy bypass in `runQueued` to avoid
   * deadlocking — but that bypass could not distinguish a genuinely nested
   * call (this one) from an unrelated concurrent submit for the same folder,
   * letting two overlapping confirmations both pass this method's `state !==
   * "unresolved"` check before either had written its settlement, and both
   * run the command effect. Returning the pending effect instead lets the
   * caller run it only AFTER this queued write (including the `"resumed"`
   * settlement) has fully landed, so `runQueued` can go back to being a
   * strict per-folder FIFO with no reentrancy case to get wrong.
   */
  private async settleLocalOnlyInteractionAnswersV1(
    identity: ChatIdentity,
    record: ChatDocumentInteractionV1,
    answers: readonly StructuredAnswerV1[]
  ): Promise<
    | { readonly ok: true; readonly effectToRun?: LocalInteractionPendingEffectV1 }
    | { readonly ok: false; readonly message: string }
  > {
    if (record.state !== "unresolved") {
      return { ok: false, message: `Could not submit answers: ${record.retirementReason ?? (record.dismissedBy ? `dismissed by ${record.dismissedBy} at ${record.dismissedAt}` : `question is ${record.state}`)}.` };
    }
    const taskLabel = formatNotificationTaskLabelV1(
      await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
      identity.taskFolderPath
    );
    const validation = validateStructuredAnswersV1(record.questions, answers);
    if (!validation.ok) {
      const message = `Could not submit your answers: ${validation.reason}`;
      NotificationRouter.showWarning(`${taskLabel} — ${message}`);
      return { ok: false, message };
    }
    try {
      await recordChatInteractionAnswers(identity.taskFolderPath, identity.canonicalId, record.interactionId, answers, true);
    } catch (error) {
      const message = `Could not save your answers. (${error instanceof Error ? error.message : String(error)})`;
      NotificationRouter.showWarning(`${taskLabel} — ${message}`);
      return { ok: false, message };
    }
    const singleChoiceAnswer = answers.find(
      (a): a is Extract<StructuredAnswerV1, { kind: "singleChoice"; state: "answered" }> =>
        a.kind === "singleChoice" && a.state === "answered"
    );
    if (singleChoiceAnswer) {
      const effect = record.optionEffects?.[singleChoiceAnswer.selectedOptionId];
      const question = record.questions.find(
        (q): q is Extract<StructuredQuestionV1, { kind: "singleChoice" }> => q.kind === "singleChoice"
      );
      const option = question?.options.find((o) => o.optionId === singleChoiceAnswer.selectedOptionId);
      if (effect && option) {
        return { ok: true, effectToRun: { stage: record.stage, option, effect } };
      }
    }
    return { ok: true };
  }

  /**
   * Cancel the current target's unresolved interaction (plan §6.1's Cancel
   * control). Never invokes a provider. Every outcome — success or a decline
   * (no matching question, the service refusing, or an unexpected error) —
   * is acknowledged in the transcript (contract field 7): the question card
   * simply vanishes from the panel otherwise, and a decline that only
   * reaches `NotificationRouter` reads identically to the click never
   * registering, which is exactly the ambiguity this task exists to close.
   */
  /**
   * chat1 Step 15: run one Dismiss and tell the page how it went. `run` returns the reason the card is
   * still open, or undefined when it is finished. On a failure the page enables the card's controls again
   * and shows the reason inside the card, so Dismiss never looks like it did nothing.
   */
  private async reportCardDismissV1(cardId: string, run: () => Promise<string | undefined>): Promise<void> {
    let reason: string | undefined;
    try {
      reason = await run();
    } catch (error) {
      reason = `Dismiss did not go through (${error instanceof Error ? error.message : String(error)}). The card is still open.`;
    }
    await this.view?.webview.postMessage({
      type: "cardActionResult",
      cardId,
      action: "dismiss",
      ok: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** Returns why the question is still open, or undefined when it was cancelled. */
  private async cancelInteraction(clientRef: ChatInteractionClientRefV1): Promise<string | undefined> {
    if (!this.target) return "There is no open chat to dismiss this question in.";
    const identity = this.target;
    const taskLabel = formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath);
    let cancelled = false;
    let declineMessage: string | undefined;
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    await this.runQueued(identity.taskFolderPath, async () => {
      try {
        const interactions = await readChatInteractions(identity.taskFolderPath, identity.canonicalId);
        const record = interactions.find(
          (i) => i.interactionId === clientRef.interactionId && i.operationId === clientRef.operationId
        );
        const isLocalOnly = record?.actionKey === LOCAL_ONLY_INTERACTION_ACTION_KEY_V1;
        if (!record || record.state !== "unresolved") {
          declineMessage = `Could not dismiss: ${record?.retirementReason ?? (record?.dismissedBy ? `dismissed by ${record.dismissedBy} at ${record.dismissedAt}` : "this question is no longer open")}.`;
          return;
        }
        if (!isLocalOnly && !this.interactionServices) {
          declineMessage = "Could not dismiss: the question's operation is unavailable. Try again when the runner is connected.";
          return;
        }
        if (this.interactionServices && !isLocalOnly) {
          const ref = await this.resolveInteractionRef(identity, clientRef);
          if (!ref) {
            declineMessage = "Could not cancel: no matching question exists in this task's chat.";
            NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
            return;
          }
          const result = await this.interactionServices.cancel(ref);
          if (!result.ok) {
            declineMessage = `Could not cancel: ${result.reason}`;
            NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
            return;
          }
        }
        await settleChatInteraction(
          identity.taskFolderPath,
          identity.canonicalId,
          clientRef.interactionId,
          "cancelled",
          { by: currentActorNameV1(), at: new Date().toISOString() }
        );
        cancelled = true;
      } catch (error) {
        declineMessage = `Could not cancel this question. (${error instanceof Error ? error.message : String(error)})`;
        NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
      }
    });
    if (cancelled) {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(identity.taskFolderPath)).catch(() => undefined);
      const status = read && read.ok ? read.decoded.progress.status : undefined;
      await this.appendStatusLineV1(
        `${describeCardDismissalV1("the question", { holdsTask: status === "paused", ...(status !== undefined ? { taskStatus: status } : {}), stage: identity.stage })} The action that asked it will not continue.`,
        identity.stage,
        identity
      );
    } else if (declineMessage) {
      await this.append("assistant", declineMessage, identity.stage, identity);
    }
    if (sameIdentity(this.target, identity)) {
      await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    }
    return cancelled ? undefined : (declineMessage ?? CARD_DISMISS_STILL_OPEN_REASON_V1);
  }

  /**
   * Resume the current target's unresolved interaction (plan §6.1's Resume
   * control). Requires the production action coordinator; until it is wired
   * (see ChatInteractionServicesV1's doc comment) this surfaces a clear
   * "not available yet" message rather than silently doing nothing — and,
   * like Cancel above, that refusal is also recorded in the transcript so it
   * is legible as "declined, because X" rather than a click that appeared to
   * do nothing.
   *
   * `successMessage` defaults to the standalone-Resume wording; the combined
   * Confirm path overrides it, since submitInteractionAnswers has already
   * posted its own "your answer was submitted" acknowledgement immediately —
   * repeating that claim here would be redundant.
   *
   * The provider round itself runs outside the chat queue (RC10 item 1): only
   * the interaction lookup and the settle write are queued, so the chat stays
   * readable and writable — including by a follow-up question the resumed
   * round raises — while the round runs.
   */
  private async resumeInteraction(
    clientRef: ChatInteractionClientRefV1,
    successMessage = "Recorded: your answer was submitted and the action is resuming.",
    explicitTarget?: ChatTarget,
    admissionHandoffTokenV1?: string
  ): Promise<boolean> {
    const unavailableIdentity = explicitTarget ?? this.target;
    if (!unavailableIdentity) return false;

    // ── Early work admission (2026-09-09 review completion blocker) ────────
    // The review found that no admission covered chatView.ts's own awaits
    // below (readChatInteractions/resolveInteractionRef) or extension.ts's
    // `loadInteraction` await inside the configured Resume service — both run
    // BEFORE resumeEditPreflightInteractionV1's own admission acquisition,
    // leaving the same setup-phase watchdog-pause race already closed for
    // fresh dispatches. `unavailableIdentity.taskFolderPath` is known
    // synchronously, before any await in this method, so admission is
    // acquired here first and threaded through as a single-use handoff token
    // (the same acquireOrAdoptWorkAdmissionV1 mechanism resumeTask.ts's
    // resumeThenDispatchV1 already uses) so a handler that needs it — today
    // only resumeEditPreflightInteractionV1 — adopts this SAME marker instead
    // of racing its own genesis.
    //
    // Neither `busy` nor `writeFailed` is safe to proceed through (2026-09-09
    // review completion blocker, re-review): this method's own admission call
    // is the ONLY thing that can protect readChatInteractions/
    // resolveInteractionRef here and `loadInteraction` in extension.ts, and it
    // is also the ONLY source of a handoff token a downstream resume handler
    // can adopt. It used to be assumed that every downstream handler enforces
    // its own admission check against a `busy` owner, matching
    // `resumeEditPreflightInteractionV1`'s contract — but
    // `resumeGeneratePlanInteractionV1` (and the other Chat-Resume action
    // handlers wired through `ChatInteractionServicesV1.resume`) call straight
    // into `coordinator.resumeAction` with no admission check of their own,
    // so a `busy` result here let Resume dispatch real, uncoordinated provider
    // work under an unrelated owner's marker — the single-owner violation the
    // review found. Refusing on any non-`acquired` outcome, before any further
    // await, closes that gap uniformly at this one shared boundary instead of
    // requiring every current and future resume handler to duplicate its own
    // admission check.
    // A VIEWER window (hostRoleV1.ts) forwards Resume to the runner, which
    // acquires admission for the task itself; holding it here for the whole
    // relayed round trip would make the runner's own acquisition refuse as
    // "busy, held by another host".
    const admission = isViewerHostV1()
      ? undefined
      : await acquireOrAdoptWorkAdmissionV1({
          taskFolderPath: unavailableIdentity.taskFolderPath,
          purpose: "admission",
          commandId: "chatResumeInteractionV1",
          handoffToken: admissionHandoffTokenV1,
        });
    if (admission !== undefined && admission.outcome !== "acquired") {
      const unavailableDisplayName = await resolveChatTaskDisplayNameV1(unavailableIdentity.taskFolderPath);
      const taskLabel = formatNotificationTaskLabelV1(unavailableDisplayName, unavailableIdentity.taskFolderPath);
      const declineMessage = `Could not resume: ${describeResumeFailureWithStoredAnswerV1(
        describeWorkAdmissionRefusalForUserV1(
          admission,
          notificationTaskDisplayNameV1(unavailableDisplayName, unavailableIdentity.taskFolderPath)
        )
      )}`;
      NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
      const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
      await this.append("assistant", declineMessage, unavailableIdentity.stage, unavailableIdentity);
      // bugs3 Step 12: Cancel and Wait as real choices on a chat card when a live
      // operation holds the task; the owner's rule keeps these buttons out of notifications.
      if (admission.outcome === "busy") {
        await offerBusyRefusalChoicesInChatV1(
          unavailableIdentity.taskFolderPath,
          admission,
          notificationTaskDisplayNameV1(unavailableDisplayName, unavailableIdentity.taskFolderPath)
        ).catch(() => false);
      }
      if (sameIdentity(this.target, unavailableIdentity)) {
        await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
      }
      return false;
    }
    const admissionHandle: WorkAdmissionHandleV1 | undefined =
      admission?.outcome === "acquired" ? admission.handle : undefined;
    // Item 2 / Step 57: this Resume dispatch can drive a real provider
    // invocation (`resume()` below), so the terminal release in the outer
    // `finally` must go through the shared safe-release bookkeeping instead
    // of unconditionally unlinking the marker — see `workAdmissionV1.ts`'s
    // `trySafeAdmissionReleaseV1` doc comment.
    const admissionSafeReleaseStateV1 = createSafeAdmissionReleaseStateV1();
    let admissionHeartbeat = admissionHandle
      ? setInterval(() => void admissionHeartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1)
      : undefined;
    const onAdmissionHeldV1 = createAdmissionHeldNotifierV1();
    const onAdmissionReleasedV1 = (): void => {
      if (admissionHeartbeat) {
        clearInterval(admissionHeartbeat);
        admissionHeartbeat = undefined;
      }
    };
    async function admissionHeartbeatTickV1(): Promise<void> {
      if (!admissionHandle) {
        return;
      }
      await admissionHandle.heartbeat();
      if (admissionSafeReleaseStateV1.releaseRequested && !admissionSafeReleaseStateV1.released) {
        await trySafeAdmissionReleaseV1(admissionSafeReleaseStateV1, admissionHandle, onAdmissionHeldV1, onAdmissionReleasedV1);
      }
    }
    // Step 57a: captured from `resume`'s result (whichever branch it takes)
    // so the outer `finally`'s `recordAdmissionReleaseTriggerV1` call below
    // can classify a deadline/cancellation settlement before the safe
    // release. Left `undefined` when `resume` never reached a coordinator
    // dispatch (an early decline below, or a Resume handler like Commit and
    // Push's that settles through its own callback). Declared here, above
    // the `try`, since a `let` inside `try { }` is not visible from its
    // paired `finally { }`.
    let coordinatorOutcomeV1: TaskActionOutcomeV1 | undefined;
    try {
      const interactions = await readChatInteractions(unavailableIdentity.taskFolderPath, unavailableIdentity.canonicalId);
      const localRecord = interactions.find(
        (i) => i.interactionId === clientRef.interactionId && i.operationId === clientRef.operationId
      );
      if (localRecord?.actionKey === LOCAL_ONLY_INTERACTION_ACTION_KEY_V1) {
        // Fully settled inside `settleLocalOnlyInteractionAnswersV1` — there is
        // no coordinator action to resume, and no second acknowledgement to add.
        return true;
      }
      if (!this.interactionServices?.resume) {
        NotificationRouter.showWarning(
          `${formatNotificationTaskLabelV1(unavailableIdentity.taskName, unavailableIdentity.taskFolderPath)} — Resume isn't available yet for this question — the action that asked it hasn't been migrated to the new Resume flow.`
        );
        await this.append(
          "assistant",
          "Not resumed: Resume isn't available yet for this question — the action that asked it hasn't been migrated to the new Resume flow.",
          unavailableIdentity.stage,
          unavailableIdentity
        );
        return false;
      }
      const identity = unavailableIdentity;
      const taskLabel = formatNotificationTaskLabelV1(identity.taskName, identity.taskFolderPath);
      const services = this.interactionServices;
      const resume = (
        r: ChatInteractionRefV1,
        id: string,
        admissionHandoffTokenV1?: string
      ): Promise<ChatInteractionResumeResultV1> => services.resume!(r, id, admissionHandoffTokenV1);
      let resumed = false;
      let declineMessage: string | undefined;
      const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
      // RC10 item 1: the provider round runs OUTSIDE the chat queue. Holding
      // `runQueued` for the whole round made every other write to this task's
      // chat (a follow-up question the round raises, a render, an append) wait
      // for the round itself, so a resumed round that asked again deadlocked.
      // Only the two short chat reads/writes around it are queued.
      try {
        const ref = await this.runQueued(identity.taskFolderPath, () => this.resolveInteractionRef(identity, clientRef));
        if (!ref) {
          declineMessage = "Could not resume: no matching question exists in this task's chat.";
          NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
        } else {
          // Minted immediately before the dispatch it authorizes, matching
          // authorizeWorkAdmissionHandoffV1's "about to make exactly one
          // specific dispatch" contract — and revoked in the inner `finally`
          // below the instant this one dispatch settles, so it can never be
          // replayed against a later, unrelated Resume for the same task.
          const admissionHandoffTokenV1 = admissionHandle
            ? authorizeWorkAdmissionHandoffV1(unavailableIdentity.taskFolderPath)
            : undefined;
          let result: ChatInteractionResumeResultV1;
          try {
            result = await resume(ref, crypto.randomBytes(16).toString("hex"), admissionHandoffTokenV1);
            coordinatorOutcomeV1 = result.coordinatorOutcome;
          } finally {
            if (admissionHandoffTokenV1) {
              revokeWorkAdmissionHandoffV1(unavailableIdentity.taskFolderPath);
            }
          }
          if (!result.ok) {
            // The answer was submitted before this Resume ran and is stored
            // durably; say so, and that pressing Confirm again re-uses it
            // (bugs2 finding 1), instead of leaving a dead-looking card.
            declineMessage = `Could not resume: ${describeResumeFailureWithStoredAnswerV1(result.reason)}`;
            NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
            void offerActionInChatV1({
              taskFolderPath: unavailableIdentity.taskFolderPath,
              actionLabel: "Resume with stored answer",
              command: "vs-code-ai-helper.resumeStoredInteraction",
              args: [
                {
                  taskFolderPath: unavailableIdentity.taskFolderPath,
                  canonicalId: unavailableIdentity.canonicalId,
                  interactionId: clientRef.interactionId,
                  operationId: clientRef.operationId,
                },
              ],
              noticeText: declineMessage,
              optional: true,
              taskLabel: identity.taskName,
            });
          } else {
            // A viewer's Resume ran on the runner, which settles the shared
            // mirror itself (extension.ts's relay executor) — so the record
            // is settled even if this window's wait for the answer times out.
            if (!isViewerHostV1()) {
              const settlement = result.settlement;
              await this.runQueued(identity.taskFolderPath, () =>
                settleChatInteraction(identity.taskFolderPath, identity.canonicalId, clientRef.interactionId, settlement)
              );
            }
            resumed = true;
          }
        }
      } catch (error) {
        declineMessage = `Could not resume this question. (${error instanceof Error ? error.message : String(error)})`;
        NotificationRouter.showWarning(`${taskLabel} — ${declineMessage}`);
      }
      if (resumed) {
        await this.appendStatusLineV1(successMessage, identity.stage, identity);
      } else if (declineMessage) {
        await this.append("assistant", declineMessage, identity.stage, identity);
      }
      if (sameIdentity(this.target, identity)) {
        await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
      }
      return resumed;
    } finally {
      recordAdmissionReleaseTriggerV1(admissionSafeReleaseStateV1, coordinatorOutcomeV1);
      await requestSafeAdmissionReleaseV1(admissionSafeReleaseStateV1, admissionHandle, onAdmissionHeldV1, onAdmissionReleasedV1);
    }
  }

  /**
   * The decision's own record carries only `taskCanonicalId` + `stage`, not
   * the `taskFolderPath` a transcript append needs — so the identity used to
   * acknowledge a resolution is `this.target` when it is still the exact
   * task/stage or Global Assistant conversation the decision belonged to. A
   * decision resolved after the user switched chats in the interim (a narrow
   * race) still resolves correctly in the store; it just has nowhere to
   * append a visible acknowledgement.
   */
  private identityForDecision(
    decision: WorkflowDecisionV1,
    ctx?: RelayedResolutionContextV1
  ): ChatIdentity | undefined {
    if (ctx?.identity) {
      // Resolving on behalf of another window (see
      // `resolveWorkflowDecisionForRelayV1`): the panel here is not what the
      // user clicked in — on a headless runner there is no panel at all, and
      // on one left open elsewhere it names a DIFFERENT task, which is where
      // every acknowledgement was landing (review, 2026-09-17).
      return ctx.identity;
    }
    return this.target &&
      this.target.canonicalId === decision.taskCanonicalId &&
      this.target.stage === decision.stage
      ? this.target
      : undefined;
  }

  /**
   * Item 6d (wf10 step 7) generalized into item 13c: a decision card's claim
   * is a snapshot taken when it was posted — if the state it describes
   * changes before the user answers (a later round's own echo, a hand edit, a
   * differently-sourced reconcile), the card is a silent no-op that still
   * reads as pending and actionable. `listPending` above already re-reads the
   * STORE fresh on every render (so a decision resolved elsewhere
   * disappears), but that only re-checks the record's `state`, not whether
   * its underlying claim is still true — a `"pending"` record stays
   * `"pending"` even after the fact it describes stops holding.
   *
   * Keyed by `decisionKey` → a side-effect-free "is this still true?"
   * predicate, so each card kind owns its own staleness check without this
   * function knowing their internals. A key with no registered predicate is
   * left alone (fresh) — this is the render-time SAFETY NET beneath the
   * event-driven `withdraw` calls at each invalidating transition (item 13,
   * Part 11's second bullet), not a replacement for them: those fire the
   * instant the transition happens; this catches whatever they miss (a
   * transition that predates this task, a race, a bug) on the next render.
   * Withdraws (never `dismiss`es — item 13c: a system-determined staleness
   * gets a recorded reason, distinct from a user declining to answer) via the
   * store, which also lets a caller distinguish the two in the record. A
   * derivation failure (I/O error) fails closed — the card stays pending
   * rather than being withdrawn on inconclusive evidence.
   */
  private readonly staleDecisionPredicates: Record<
    string,
    (target: ChatTarget, decision: WorkflowDecisionV1) => Promise<{ readonly stale: true; readonly reason: string } | { readonly stale: false }>
  > = {
    // Re-derives applicability fresh against the CURRENT plan-final.md on
    // every render, via the exact same `deriveApplicableVerifiedTicksV1` the
    // "Apply" command itself re-runs at accept-time (module doc comment
    // there) — so this can never disagree with what actually happens if the
    // user clicks Apply.
    applyReviewerVerifiedTicks: async (target, decision) => {
      const derived = await deriveApplicableVerifiedTicksV1(
        vscode.Uri.file(target.taskFolderPath),
        decision.stage
      ).catch(() => undefined);
      if (derived === undefined || derived.kind === "ok") {
        return { stale: false };
      }
      return { stale: true, reason: derived.message };
    },
    // f10 item 4: the "flag cleared, resume" offer says something false once the flag is set
    // again. Matched by its own opening words, so other offers sharing its key stay.
    [LATCH_CLEARED_OFFER_KEY_V1]: async (target, decision) => {
      if (!isLatchClearedOfferV1(decision)) {
        return { stale: false };
      }
      const read = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath)).catch(() => undefined);
      return read?.ok && read.decoded.progress.checklistProgressUnreliable === true
        ? { stale: true, reason: "the plan checklist is flagged unreliable again" }
        : { stale: false };
    },
    // Part 11 (transition-driven withdrawal, safety-net half): a "Keep this
    // round's changes" / "Revert this round's changes" card is only
    // defensible while there is still something restorable — see
    // `implementationRecoveryV1.ts`'s `offerRestoreOption` doc comment. If
    // `implRecovery` has since been cleared (the continuation landed, the
    // round was reviewed) or `pendingImplReviewFiles` is now empty, the
    // choice the card offers no longer applies to anything.
    restoreRejectedImplementationRound: async (target) => {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath)).catch(
        () => undefined
      );
      if (!read || !read.ok) {
        return { stale: false };
      }
      const progress = read.decoded.progress;
      if (!progress.implRecovery || (progress.pendingImplReviewFiles ?? []).length === 0) {
        return {
          stale: true,
          reason: "the round's quarantined changes have already been resolved (reviewed, continued, or restored)",
        };
      }
      return { stale: false };
    },
    // Part 11: a checklist-mutation proposal card is only answerable while
    // its own row is still `"pending"` — once the user (or the render-time
    // net elsewhere) has already discarded or adopted it, choosing an option
    // on a stale copy of the card would act on a proposal that no longer
    // exists in that state.
    checklistChangeProposed: async (target, decision) => {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath)).catch(
        () => undefined
      );
      if (!read || !read.ok) {
        return { stale: false };
      }
      const stillPending = (read.decoded.progress.checklistChangeProposals ?? []).some(
        (proposal) => proposal.stage === decision.stage && proposal.status === "pending"
      );
      if (!stillPending) {
        return { stale: true, reason: "this checklist-change proposal has already been revised or discarded" };
      }
      return { stale: false };
    },
    // Part 11 (transition-driven withdrawal, "a fresh review landing"):
    // `sterileRoundRouting` and `preImplementationRouting` both recommend
    // "Go to Review & Apply" from a snapshot of `decidePostReviewActionV1`
    // taken when the round that posted them finished. If a later review has
    // since cleared the blockers, ticked the checklist, or a continuation is
    // now owed, that recommendation no longer describes the current state —
    // re-running the SAME decision function fresh is the only way this can
    // never disagree with what actually happens if the user clicks through.
    sterileRoundRouting: async (target, decision) => this.staleReviewRoutingDecisionV1Impl(target, decision),
    preImplementationRouting: async (target, decision) => this.staleReviewRoutingDecisionV1Impl(target, decision),
    // 1.0.0 gate, Part 5 (B2, item 131): a "reconcile the plan checklist"
    // card is only answerable while `checklistProgressUnreliable` is still
    // set — `reconcilePlanChecklistConfirmedV1` ("Mark Plan Checklist
    // Reconciled") clears it directly, reachable from the Command Palette
    // or tree context menu independent of this card's own "reconcile"
    // option, so the latch can clear while a card posted earlier is still
    // pending. The event-driven withdraw at that command's own mutation
    // site (`reconcilePlanChecklist.ts`) is the immediate signal; this is
    // the safety net for whatever it misses.
    reconcilePlanChecklist: async (target) => {
      const read = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath)).catch(
        () => undefined
      );
      if (!read || !read.ok) {
        return { stale: false };
      }
      if (!read.decoded.progress.checklistProgressUnreliable) {
        return { stale: true, reason: "the plan checklist was already marked reconciled" };
      }
      return { stale: false };
    },
  };

  /** Shared staleness check for `sterileRoundRouting`/`preImplementationRouting` — see their predicates above. */
  private async staleReviewRoutingDecisionV1Impl(
    target: ChatTarget,
    _decision: WorkflowDecisionV1
  ): Promise<{ readonly stale: true; readonly reason: string } | { readonly stale: false }> {
    const folderUri = vscode.Uri.file(target.taskFolderPath);
    const read = await readTaskProgressStrictV1(folderUri).catch(() => undefined);
    if (!read || !read.ok) {
      return { stale: false };
    }
    const progress = read.decoded.progress;
    const remainingChecklistProgress = await readEffectivePlanChecklistProgressV1(folderUri).catch(
      () => undefined
    );
    const fresh = decidePostReviewActionV1({
      history: progress.reviewScoreHistory,
      stages: IMPL_REVIEW_STAGES_V1,
      hasUntickedChecklistItems: (remainingChecklistProgress?.remaining ?? 0) > 0,
      continuationOwed: progress.implRecovery !== undefined,
      pendingImplReviewFilesCount: progress.pendingImplReviewFiles?.length ?? 0,
    });
    if (fresh.action !== "apply-review" && fresh.action !== "both") {
      return {
        stale: true,
        reason: "the situation that prompted this recommendation has since changed — " + fresh.reason,
      };
    }
    return { stale: false };
  }

  /** `withdrawStaleDecisionsV1`, but a failure costs the check, not the panel. */
  private async withdrawStaleDecisionsSafelyV1(
    target: ChatTarget,
    decisions: readonly WorkflowDecisionV1[]
  ): Promise<readonly WorkflowDecisionV1[]> {
    try {
      return await this.withdrawStaleDecisionsV1(target, decisions);
    } catch (error) {
      console.error("Ensemble: the stale-decision check failed; showing the decisions as posted", error);
      return decisions;
    }
  }

  private async withdrawStaleDecisionsV1(
    target: ChatTarget,
    decisions: readonly WorkflowDecisionV1[]
  ): Promise<readonly WorkflowDecisionV1[]> {
    // Only the RUNNER's decisions stand down here (hostDecisionMirrorV1.ts):
    // withdrawing one is the runner's call, and the "Withdrawn" line it writes
    // goes into the shared transcript. A decision THIS window raised keeps its
    // staleness net — without that, a viewer-local card whose condition had
    // since cleared would render as live forever (verification review,
    // 2026-09-17).
    const runnerDecisions = decisions.filter((decision) => this.isRemoteDecisionV1?.(decision.decisionId) === true);
    const checkable = decisions.filter((decision) => this.isRemoteDecisionV1?.(decision.decisionId) !== true);
    const fresh: WorkflowDecisionV1[] = [];
    const stale: { decision: WorkflowDecisionV1; reason: string }[] = [];
    for (const decision of checkable) {
      const predicate = this.staleDecisionPredicates[decision.decisionKey];
      // A predicate that cannot read what it needs proves nothing: the
      // decision stays as posted rather than being withdrawn on a guess.
      const result = predicate
        ? await predicate(target, decision).catch(() => ({ stale: false as const }))
        : { stale: false as const };
      if (result.stale) {
        stale.push({ decision, reason: result.reason });
      } else {
        fresh.push(decision);
      }
    }
    for (const { decision, reason } of stale) {
      const result = await this.workflowDecisionStore.withdraw(decision.decisionId, reason).catch(() => undefined);
      if (result?.kind === "withdrawn") {
        // NOT `this.append()`: that also triggers `this.render()`, and this
        // whole method runs FROM WITHIN `render()` — a nested render call
        // here would be reentrant. `persistAppend` is the same write with no
        // render side effect; the new message simply appears on the NEXT
        // render (this pass already captured `entries` before calling here),
        // exactly like a decision resolved elsewhere mid-render would.
        const identity: ChatIdentity = { canonicalId: decision.taskCanonicalId, taskFolderPath: target.taskFolderPath };
        await this.runQueued(identity.taskFolderPath, () =>
          this.persistAppend(identity, {
            role: "assistant",
            text: `Withdrawn: ${reason}`,
            stage: decision.stage,
            at: new Date().toISOString(),
            pending: false,
            kind: "outcome",
          })
        ).catch(() => undefined);
        void logChatStatusToNotificationsV1(target.taskFolderPath, `Withdrawn: ${reason}`, decision.stage);
      }
    }
    // The runner's own render-time net still governs its decisions.
    return [...fresh, ...runnerDecisions];
  }

  /**
   * The webview's single commit path for a `WorkflowDecisionV1` card:
   * resolve the record in the store FIRST (single-flight — a second press of
   * an already-resolved control reports `alreadySettled` instead of
   * dispatching the option's effect twice), and only once that succeeds does
   * the option's command run. A `doNothing` option simply resolves.
   *
   * `alreadySettled` is presented as an informational notice, never a
   * warning/error — task: "an already-answered decision is not an error".
   *
   * Every resolution is also acknowledged directly in the transcript
   * (task: "a no-op option must acknowledge the click ... the user cannot
   * distinguish 'recorded, and it does nothing' from 'the click was lost'"),
   * because the decision card itself simply disappears from the panel the
   * moment it resolves — with no acknowledgement anywhere else, that read
   * exactly like the click being lost.
   *
   * The race outcomes (`missing`, `rejected`, `alreadySettled`) are no
   * exception (review-flagged, 2026-08-22): they used to be reported only
   * through `NotificationRouter`, which stacks and can be dismissed unseen —
   * the same acknowledgement gap this task exists to close for every other
   * decline path. `clickIdentity` is captured before the resolve() await so a
   * target switch mid-race still acknowledges the task the click actually
   * came from, not whatever is open when the store call returns.
   */
  /**
   * Resolve a decision on behalf of a VIEWER window (hostRelayV1.ts).
   *
   * Two things differ from a local click: the acknowledgement identity comes
   * from the decision's own record rather than this window's panel (there may
   * not be one), and an effect that belongs where the user is — a view to
   * open, a confirmation to answer — is handed back for the viewer to run
   * instead of being executed into an empty screen
   * (VIEWER_DECISION_EFFECT_COMMANDS_V1).
   */
  async resolveWorkflowDecisionForRelayV1(
    decisionId: string,
    optionId: string
  ): Promise<RelayedResolutionOutcomeV1> {
    const decision = this.workflowDecisionStore.get(decisionId);
    if (!decision) {
      return { ok: false, message: "the runner no longer has that decision" };
    }
    const option = decision.options.find((candidate) => candidate.optionId === optionId);
    // Opening AI Models answers nothing: an older viewer gets the command back and the card stays pending.
    if (option?.effect.kind === "command" && option.effect.command === OPEN_AI_MODELS_COMMAND_V1) {
      return {
        ok: true,
        transitioned: false,
        viewerEffect: { command: option.effect.command, ...(option.effect.args ? { args: option.effect.args } : {}) },
      };
    }
    const viewerEffect =
      option?.effect.kind === "command" && VIEWER_DECISION_EFFECT_COMMANDS_V1.has(option.effect.command)
        ? { command: option.effect.command, ...(option.effect.args ? { args: option.effect.args } : {}) }
        : undefined;
    const outcome = await this.resolveWorkflowDecision(decisionId, optionId, {
      // A canonical id IS the normalized task-folder path (taskRoot.ts).
      identity: { canonicalId: decision.taskCanonicalId, taskFolderPath: decision.taskCanonicalId },
      skipEffect: viewerEffect !== undefined,
    });
    // The effect is handed over only when the store actually TRANSITIONED: an
    // answer that was already settled (another window got there first),
    // missing or orphaned must not make the viewer run the effect a second
    // time — that is the single-flight contract `resolve` documents
    // (verification review, 2026-09-17).
    return { ...outcome, ...(viewerEffect && outcome.transitioned === true ? { viewerEffect } : {}) };
  }

  /** The card, the pause and any scheduled retry are left exactly as they were. */
  private async openAiModelsKeepingCardV1(
    decision: WorkflowDecisionV1,
    args: readonly unknown[] | undefined,
    ctx?: RelayedResolutionContextV1
  ): Promise<void> {
    let result: WorkflowDecisionCommandResultV1 | undefined;
    try {
      result = await vscode.commands.executeCommand<WorkflowDecisionCommandResultV1 | undefined>(
        OPEN_AI_MODELS_COMMAND_V1,
        ...(args ?? [])
      );
    } catch {
      result = { outcome: "refused", message: AI_MODELS_NOT_OPENED_MESSAGE_V1 };
    }
    const identity = this.identityForDecision(decision, ctx) ??
      { canonicalId: decision.taskCanonicalId, taskFolderPath: decision.taskCanonicalId };
    const line = result?.outcome === "refused"
      ? `${AI_MODELS_NOT_OPENED_MESSAGE_V1} The card is still open.`
      : "Opened AI Models. The card is still open: choose from it when you're ready.";
    await this.appendStatusLineV1(line, decision.stage, identity).catch(() => undefined);
    await this.render();
  }

  async resolveWorkflowDecision(
    decisionId: string,
    optionId: string,
    ctx?: RelayedResolutionContextV1
  ): Promise<RelayedResolutionOutcomeV1> {
    if (decisionId.startsWith("idle-reconcile:") || decisionId.startsWith("idle-reconcile-")) {
      let targetTaskFolderPath: string | undefined;
      let targetCanonicalId: string | undefined;
      if (decisionId.startsWith("idle-reconcile:")) {
        const parts = decisionId.split(":");
        targetTaskFolderPath = parts[1] ? decodeURIComponent(parts[1]) : undefined;
        targetCanonicalId = parts[2] ? decodeURIComponent(parts[2]) : undefined;
      }
      if (!targetTaskFolderPath) {
        const panelTarget = this.target && this.target.kind !== "global" ? this.target : undefined;
        const clickIdentity = ctx?.identity ?? panelTarget;
        targetTaskFolderPath = clickIdentity?.taskFolderPath;
        targetCanonicalId = clickIdentity?.canonicalId;
      }
      let outcomeOk = false;
      if (optionId === DISMISS_DECISION_OPTION_ID_V1 && targetTaskFolderPath) {
        await this.dismissIdleReconcileCardV1(targetTaskFolderPath, targetCanonicalId, this.target?.stage);
        await this.render();
        return { ok: true, transitioned: true };
      }
      if (optionId === "reconcile" && targetTaskFolderPath) {
        const commandResult = await vscode.commands.executeCommand("vs-code-ai-helper.reconcilePlanChecklistConfirmed", {
          taskFolderPath: targetTaskFolderPath,
          canonicalId: targetCanonicalId,
        });
        outcomeOk = commandResult === true;
      }
      await this.render();
      return { ok: outcomeOk, transitioned: outcomeOk };
    }
    // Handled before anything is saved or sent to the runner: it opens a view where the owner clicked.
    const clicked = this.workflowDecisionStore.get(decisionId);
    const clickedEffect = clicked?.options.find((candidate) => candidate.optionId === optionId)?.effect;
    if (clicked?.state === "pending" && clickedEffect?.kind === "command" && clickedEffect.command === OPEN_AI_MODELS_COMMAND_V1) {
      await this.openAiModelsKeepingCardV1(clicked, clickedEffect.args, ctx);
      return { ok: true, transitioned: false };
    }
    if (this.interactionServices?.resolveWorkflowDecision && this.isRemoteDecisionV1?.(decisionId) !== false) {
      // The runner raised it, so the runner resolves it and runs its effect
      // (hostDecisionMirrorV1.ts). A decision this window raised itself
      // (`isRemoteDecisionV1` false) is still resolved here.
      this.decisionsBeingAnsweredV1.add(decisionId);
      // Captured BEFORE the relay: answering transitions the decision out of
      // `pending` on the runner, and the next mirror refresh (watcher or the
      // 10-second timer) then drops the record from this window — so reading
      // it back after the relay to correct a failed follow-up was a race
      // whose loss left the transcript asserting "applying now" for ever
      // (verification review, 2026-09-18).
      const answered = this.workflowDecisionStore.get(decisionId);
      const answeredIdentityV1 =
        answered !== undefined ? { stage: answered.stage, taskCanonicalId: answered.taskCanonicalId } : undefined;
      await this.render();
      try {
        const relayed = await this.interactionServices.resolveWorkflowDecision(decisionId, optionId);
        // Only run the handed-back effect when the runner really recorded this
        // answer: `alreadySettled` means another window already applied it,
        // and running it again would be a second Commit & Push.
        if (relayed?.viewerEffect && relayed.ok !== false) {
          await this.runDecisionEffectV1(relayed.viewerEffect, decisionId, answeredIdentityV1);
        } else if (relayed?.message) {
          // e.g. "This decision was already submitted." — never silent.
          const relayedFolderPath = answered?.taskCanonicalId ?? ctx?.identity?.taskFolderPath;
          const taskLabel = relayedFolderPath
            ? formatNotificationTaskLabelV1(await resolveChatTaskDisplayNameV1(relayedFolderPath), relayedFolderPath)
            : undefined;
          NotificationRouter.showInformation(taskLabel ? `${taskLabel} — ${relayed.message}` : relayed.message);
        }
        if (relayed?.ok === false) {
          // It did not land: the card must come back, so the user can retry
          // rather than be left with a question that vanished unanswered.
          this.decisionsBeingAnsweredV1.delete(decisionId);
        }
        return { ok: relayed?.ok !== false, ...(relayed?.message ? { message: relayed.message } : {}) };
      } catch (error) {
        this.decisionsBeingAnsweredV1.delete(decisionId);
        throw error;
      } finally {
        await this.render();
      }
    }
    // bugs3 Step 8: Dismiss is not one of the card's options and never runs an
    // effect; a viewer reaches this through the relay above like any answer.
    if (optionId === DISMISS_DECISION_OPTION_ID_V1) {
      return this.dismissWorkflowDecisionV1(decisionId, ctx);
    }
    // On a relayed resolution the decision's own record is the identity for
    // EVERY branch, including the refusals: the runner's panel is not what
    // the user clicked in, and on a headless runner there is no panel at all.
    const panelTarget = this.target && this.target.kind !== "global" ? this.target : undefined;
    const clickIdentity = ctx?.identity ?? panelTarget;
    // The decision's own stage, not whatever the open panel shows: a refusal
    // belongs in the conversation the decision was raised in.
    const knownDecision = this.workflowDecisionStore.get(decisionId);
    const refusalStage = knownDecision?.stage ?? panelTarget?.stage;
    const ownWriteGenerationV1 = this.reactiveRenderRequestGenerationV1;
    // bugs5 Step 3: "Apply when Fast Forward next pauses". With an operation running the answer is
    // kept on the card (which stays open) and carried out when the task is free; with none running
    // it is simply Apply.
    if (knownDecision && buildHeldTicksAnswerOptionsV1(knownDecision).some((o) => o.optionId === optionId && o.runsWhenTaskFree)) {
      const live = getLiveTaskOperationV1(knownDecision.taskCanonicalId);
      if (live) {
        const identity = this.identityForDecision(knownDecision, ctx);
        if (identity) {
          await this.keepAnswerUntilTaskFreeV1(knownDecision, optionId, identity, describeLiveTaskOperationV1(live));
        }
        await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
        return { ok: true };
      }
      optionId = APPLY_OPTION_ID_V1;
    }
    const result = await this.workflowDecisionStore.resolve(decisionId, optionId);
    const clickTaskLabel = clickIdentity
      ? formatNotificationTaskLabelV1(
          await resolveChatTaskDisplayNameV1(clickIdentity.taskFolderPath),
          clickIdentity.taskFolderPath
        )
      : undefined;
    let outcome: RelayedResolutionOutcomeV1 = { ok: true };
    if (result.kind === "missing") {
      const message = "This decision is no longer pending — it may have already been resolved elsewhere.";
      outcome = { ok: false, message };
      NotificationRouter.showWarning(clickTaskLabel ? `${clickTaskLabel} — ${message}` : message);
      if (clickIdentity && refusalStage) await this.append("assistant", message, refusalStage, clickIdentity);
    } else if (result.kind === "rejected") {
      const message = `Could not record your choice: ${result.reason}`;
      outcome = { ok: false, message };
      NotificationRouter.showWarning(clickTaskLabel ? `${clickTaskLabel} — ${message}` : message);
      if (clickIdentity && refusalStage) await this.append("assistant", message, refusalStage, clickIdentity);
    } else if (result.kind === "alreadySettled") {
      // bugs3 Step 8: a retired or dismissed card refuses the answer with the
      // reason on record; only a card that was really answered says "submitted".
      const message = describeSettledDecisionRefusalV1(result.decision);
      outcome = { ok: true, message };
      const settledTaskLabel = formatNotificationTaskLabelV1(
        await resolveChatTaskDisplayNameV1(result.decision.taskCanonicalId),
        result.decision.taskCanonicalId
      );
      NotificationRouter.showInformation(`${settledTaskLabel} — ${message}`);
      const identity = this.identityForDecision(result.decision, ctx) ?? clickIdentity;
      if (identity) await this.append("assistant", message, result.decision.stage, identity);
    } else if (result.kind === "orphaned") {
      // The operation this decision was gating already ended (its cleanup
      // write failed, but the continuation is gone regardless) — review
      // blocker round 3. Refuse before dispatching anything, and say so
      // rather than leaving the click looking lost.
      const message =
        "This decision's operation has already ended, so this answer can no longer be applied. " +
        (result.restartGuidance ?? "It will clear on its own.");
      outcome = { ok: false, message };
      NotificationRouter.showInformation(clickTaskLabel ? `${clickTaskLabel} — ${message}` : message);
      if (clickIdentity && refusalStage) await this.append("assistant", message, refusalStage, clickIdentity);
    } else {
      const { decision, option } = result;
      outcome = { ok: true, transitioned: true };
      const identity = this.identityForDecision(decision, ctx);
      if (option.optionId === "checkAfterInstall") {
        // Keep the owner's deferred checks in the durable task run history as
        // well as the decision transcript. This is intentionally best-effort:
        // a log write must not prevent the existing nextStage effect.
        try {
          await writeRunLog(
            vscode.Uri.file(decision.taskCanonicalId),
            "owner-check",
            decision.stage,
            `# Owner checks deferred until after install\n\n` +
              `Decision: ${option.label}\n\n${option.consequence}\n`
          );
        } catch (error) {
          console.warn("Could not record deferred owner checks in the run log:", error);
        }
      }
      // RC2 item 8: an option whose resumeKind is "continue" resumes the task
      // through resumePausedTask (the resumeAndXxxV1 family in
      // resumeTask.ts), which withdraws every OTHER pending card whose
      // decisionKey is one of ESCALATION_DECISION_KEYS_V1 — NOT every card
      // with `gating.holdsTaskPaused: true` (several non-escalation decisions,
      // e.g. "quotaExhaustedDuringRun" and "providerChainExhausted", also set
      // that flag but are never withdrawn by resumePausedTask, since they
      // hold the pause a different way and are settled by their own answer).
      // Filtering by `holdsTaskPaused` alone let this confirmation claim a
      // closure that would not actually happen (implementation review,
      // 2026-09-28). Compute the real set now, before dispatching — the store
      // still lists them pending — so this SAME confirmation line names what
      // else it closed, rather than leaving the only trace a separate
      // "Withdrawn: …" line on the closed card's own thread (observed, RC1
      // 2026-09-26: one card's Apply silently made an unrelated plateau card
      // vanish).
      const closedByResumeV1: readonly WorkflowDecisionV1[] =
        option.resumeKind === "continue"
          ? this.workflowDecisionStore
              .listPending(decision.taskCanonicalId)
              .filter(
                (d) => d.decisionId !== decisionId && ESCALATION_DECISION_KEYS_V1.includes(d.decisionKey)
              )
          : [];
      if (identity) {
        const closedNote =
          closedByResumeV1.length > 0
            ? ` This also resumes the task, which closes: ${closedByResumeV1
                .map((d) => `"${truncateChecklistItemTextV1(stripMoveOnSummaryV1(d.whatHappened), 80)}"`)
                .join(", ")}.`
            : "";
        // bugs5 Step 7: "this does nothing further" is for choices that truly change nothing; a
        // choice that sets `recordedNext` is recorded in its own words.
        const ackText =
          option.recordedNext !== undefined
            ? `${describeRecordedChoiceV1(option.label, option.recordedNext)} ${option.consequence}${closedNote}`
            : option.effect.kind === "doNothing"
              ? `Recorded: "${option.label}" — this does nothing further. ${option.consequence}`
              : `Recorded: "${option.label}" — applying now. ${option.consequence}${closedNote}`;
        await this.appendStatusLineV1(ackText, decision.stage, identity);
      }
      if (option.effect.kind === "command" && ctx?.skipEffect !== true) {
        // bugs3 Step 2: the answer was accepted a few awaits ago. Read the live
        // operations state again with nothing awaited between this check and the
        // dispatch; if an operation started in the gap, put the card back
        // instead of running an effect that would collide with it.
        const collidingNow = liveOperationBlockingOptionV1({ ...decision, state: "pending" }, option);
        if (collidingNow) {
          await this.workflowDecisionStore.reopenResolved(decisionId, option.optionId);
          const heldMessage =
            `${describeLiveTaskOperationV1(collidingNow)} started just now, so "${option.label}" was not run. ` +
            "The card is back; choose it again when that ends.";
          outcome = { ok: false, message: heldMessage };
          NotificationRouter.showWarning(clickTaskLabel ? `${clickTaskLabel} — ${heldMessage}` : heldMessage);
          if (identity) await this.append("assistant", heldMessage, decision.stage, identity);
          await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
          return outcome;
        }
        // bugs4 item 26: an answer that would continue the task while a round still runs is held,
        // not run into that round. It is carried out when the task is free if the task is still
        // where it was; otherwise the chat says so and the card comes back.
        const runningNow = option.resumeKind === "continue" ? getLiveTaskOperationV1(decision.taskCanonicalId) : undefined;
        if (runningNow && identity) {
          await this.holdOptionUntilTaskFreeV1(decision, option, identity, describeLiveTaskOperationV1(runningNow));
          await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
          return outcome;
        }
        const operationTrace = identity ? this.traceDecisionOperationV1(identity, decision.stage) : undefined;
        // The dispatched command is awaited, and the action it arranges can sit in
        // admission and preflight for minutes before it registers an operation (the
        // reported four silent minutes). Watch for that gap while the command is in
        // flight, not only after it returns.
        const startupAnnouncer = identity ? this.createStartupAnnouncerV1(identity, decision.stage, option.label) : undefined;
        startupAnnouncer?.start();
        try {
          // Some dispatched commands (e.g. goToReviewAndApplyV1) report a
          // failed multi-step sequence by resolving `false` rather than
          // throwing — `setTaskStage` reports its own failures by
          // notification and then returns normally (see
          // goToReviewAndApplyV1.ts), so the only trustworthy signal here is
          // the resolved value. Treating only a thrown error as failure left
          // the "applying now" acknowledgement above standing uncorrected
          // even when the command it described did not actually happen.
          const result = await vscode.commands.executeCommand(
            option.effect.command,
            ...(option.effect.args ?? [])
          );
          if (result === false && identity) {
            await this.append(
              "assistant",
              `"${option.label}" did not complete — see the notification for why. The task may still be in ` +
                "its previous state.",
              decision.stage,
              identity
            );
          } else if (isWorkflowDecisionCommandResultV1(result) && identity) {
            // `refused`/`alreadyDone` render on THIS card's own thread — never
            // a new card — via the structured result protocol
            // (`WorkflowDecisionCommandResultV1`, RC2 items 8/9).
            if (result.outcome !== "done" && result.message) {
              await this.append("assistant", result.message, decision.stage, identity);
            }
            // bugs3 Step 2: the command declined because an operation holds
            // the task (it took admission itself, so this covers a run that
            // started after the check above). The answer was recorded before
            // it ran; put the card back so the choice is offered again.
            if (result.outcome === "refused" && result.reopenCard === true) {
              await this.workflowDecisionStore.reopenResolved(decisionId, option.optionId);
              outcome = { ok: false, message: result.message ?? `"${option.label}" was not run.` };
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const decisionTaskLabel = formatNotificationTaskLabelV1(
            await resolveChatTaskDisplayNameV1(decision.taskCanonicalId),
            decision.taskCanonicalId
          );
          NotificationRouter.showWarning(`${decisionTaskLabel} — "${option.label}" could not be completed. (${message})`);
          if (identity) {
            await this.append(
              "assistant",
              `"${option.label}" could not be completed. (${message})`,
              decision.stage,
              identity
            );
          }
        } finally {
          if (operationTrace && identity && startupAnnouncer) {
            this.releaseDecisionTraceWhenTaskIdleV1(operationTrace, identity, startupAnnouncer);
          } else {
            startupAnnouncer?.stop();
            operationTrace?.dispose();
          }
        }
      }
    }
    await this.renderAfterOwnWriteV1(ownWriteGenerationV1);
    return outcome;
  }

  /**
   * bugs4 item 26: holds an answered decision's effect while a round runs on the task, says so in
   * the chat, and carries it out when the task is free. Before running, the card's premise is
   * checked again (the task is still on the stage the card was raised at, and nothing else has
   * started); if it no longer holds, or the effect declines, the chat says why and the card is
   * offered again.
   */
  private async holdOptionUntilTaskFreeV1(
    decision: WorkflowDecisionV1,
    option: WorkflowDecisionOptionV1,
    identity: ChatIdentity,
    runningDescription: string
  ): Promise<void> {
    if (option.effect.kind !== "command") return;
    const effect = option.effect;
    const taskPath = decision.taskCanonicalId;
    const key = `${decision.decisionId}:${option.optionId}`;
    const armedNow = armDeferredOptionRunV1({
      key,
      isTaskBusy: () => getLiveTaskOperationV1(taskPath) !== undefined,
      subscribeToTaskFree: (listener) => taskOperations.onDidEnd(() => listener()),
      carryOut: async (): Promise<DeferredRunOutcomeV1> => {
        const read = await readTaskProgressStrictV1(vscode.Uri.file(taskPath)).catch(() => undefined);
        if (!read?.ok) {
          return { kind: "notCarriedOut", reason: "the task's progress file could not be read." };
        }
        // bugs6 item 29: Pause wins. A held answer never resumes a paused task by itself (for example after
        // the owner paused and then cancelled the round it waited for); the card comes back instead.
        if (decideHeldDispatchV1({ taskStatus: read.decoded.progress.status }).kind === "waitForOwner") {
          return { kind: "notCarriedOut", reason: HELD_ANSWER_PAUSED_REASON_V1 };
        }
        if (read.decoded.progress.currentStage !== decision.stage) {
          return {
            kind: "notCarriedOut",
            reason: `the task is now at ${STAGE_DISPLAY_NAMES[read.decoded.progress.currentStage]}, not ${STAGE_DISPLAY_NAMES[decision.stage]} where this card was raised.`,
          };
        }
        try {
          const result = await vscode.commands.executeCommand(effect.command, ...(effect.args ?? []));
          if (result === false) {
            return { kind: "notCarriedOut", reason: "the action did not complete (see the notification)." };
          }
          if (isWorkflowDecisionCommandResultV1(result) && result.outcome === "refused") {
            return { kind: "notCarriedOut", reason: result.message ?? "the action declined to run." };
          }
          return { kind: "done" };
        } catch (error) {
          return { kind: "notCarriedOut", reason: error instanceof Error ? error.message : String(error) };
        }
      },
      report: async (outcome): Promise<void> => {
        try {
          if (outcome.kind !== "done") {
            await this.workflowDecisionStore.reopenResolved(decision.decisionId, option.optionId);
          }
          await this.append("assistant", describeDeferredOptionOutcomeV1(option.label, outcome), decision.stage, identity);
          if (sameIdentity(this.target, identity)) await this.render();
        } catch {
          // The chat is best-effort here; the answer itself is already durable.
        }
      },
    });
    if (armedNow) {
      await this.append(
        "assistant",
        describeDeferredOptionHeldV1(runningDescription, option.label),
        decision.stage,
        identity
      );
    }
  }

  /**
   * bugs5 Step 3: accepts "Apply when Fast Forward next pauses" while an operation runs. The answer
   * is stored on the decision record (so a reload keeps it and a replacement card inherits it), the
   * card stays open, and the chat says so.
   */
  private async keepAnswerUntilTaskFreeV1(
    decision: WorkflowDecisionV1,
    optionId: string,
    identity: ChatIdentity,
    runningDescription: string
  ): Promise<void> {
    const option = buildHeldTicksAnswerOptionsV1(decision).find((candidate) => candidate.optionId === optionId);
    if (!option) return;
    const stored = await this.workflowDecisionStore.recordDeferredAnswer(decision.decisionId, {
      kind: "applyAndDispatch",
      optionId,
      acceptedAt: new Date().toISOString(),
      itemKeys: offeredTickItemsOfV1(decision),
    });
    if (!stored) return;
    await this.appendStatusLineV1(
      `Recorded: "${option.label}" — ${option.recordedNext ?? "your answer is kept"}. ${runningDescription} is running. ` +
        HELD_CARD_STAYS_OPEN_NOTE_V1,
      decision.stage,
      identity
    );
    this.armKeptAnswerV1(decision.decisionId, decision.taskCanonicalId, option.label, decision.stage, identity);
  }

  /**
   * bugs5 Steps 3 and 10: waits for the task to be free, then applies the ticks the kept answer
   * covers (those still offered by the card as it is now, which may be a newer review's) and
   * dispatches the next action as Apply does. Items on the card that the answer never saw are not
   * ticked: they get a fresh card. Also called on activation, because the waiter map is memory only.
   */
  private armKeptAnswerV1(
    decisionId: string,
    taskPath: string,
    optionLabel: string,
    stage: TaskStage,
    identity: ChatIdentity
  ): void {
    armDeferredOptionRunV1({
      key: `kept-answer:${decisionId}`,
      isTaskBusy: () => getLiveTaskOperationV1(taskPath) !== undefined,
      subscribeToTaskFree: (listener) => taskOperations.onDidEnd(() => listener()),
      carryOut: async (): Promise<DeferredRunOutcomeV1> => {
        const current = this.workflowDecisionStore.get(decisionId);
        const answer = current?.deferredAnswer;
        if (!current || current.state !== "pending" || !answer) {
          return { kind: "notCarriedOut", reason: "the card is no longer open." };
        }
        const offered = offeredTickItemsOfV1(current);
        const covered = answer.itemKeys.filter((item) => offered.includes(item));
        const apply = current.options.find((candidate) => candidate.optionId === APPLY_OPTION_ID_V1);
        if (covered.length === 0 || !apply || apply.effect.kind !== "command") {
          return { kind: "notCarriedOut", reason: "none of the items you answered for are on the card any more." };
        }
        const read = await readTaskProgressStrictV1(vscode.Uri.file(taskPath)).catch(() => undefined);
        if (!read?.ok || read.decoded.progress.currentStage !== current.stage) {
          return { kind: "notCarriedOut", reason: "the task is no longer at the stage this card was raised at." };
        }
        const firstArg = (apply.effect.args?.[0] ?? {}) as Record<string, unknown>;
        try {
          const result = await vscode.commands.executeCommand(apply.effect.command, {
            ...firstArg,
            offeredItems: covered,
          });
          if (result === false) {
            return { kind: "notCarriedOut", reason: "the action did not complete (see the notification)." };
          }
          if (isWorkflowDecisionCommandResultV1(result) && result.outcome === "refused") {
            return { kind: "notCarriedOut", reason: result.message ?? "the action declined to run." };
          }
        } catch (error) {
          return { kind: "notCarriedOut", reason: error instanceof Error ? error.message : String(error) };
        }
        await this.workflowDecisionStore.clearDeferredAnswer(decisionId, true);
        if (offered.length > covered.length) {
          // The newer review's other items were never answered: raise a fresh card for them.
          await Promise.resolve(
            vscode.commands.executeCommand("vs-code-ai-helper.applyReviewerVerifiedTicks", {
              taskFolderPath: taskPath,
              canonicalId: current.taskCanonicalId,
              reviewStage: current.stage,
            })
          ).catch(() => undefined);
        }
        return { kind: "done" };
      },
      report: async (outcome): Promise<void> => {
        try {
          if (outcome.kind !== "done") {
            await this.workflowDecisionStore.clearDeferredAnswer(decisionId);
          }
          await this.append("assistant", describeDeferredOptionOutcomeV1(optionLabel, outcome), stage, identity);
          if (sameIdentity(this.target, identity)) await this.render();
        } catch {
          // The chat is best-effort here; the answer itself is already durable.
        }
      },
    });
  }

  /** bugs5 Step 3: re-arms kept answers after a reload (the waiter map is memory only). */
  rearmKeptAnswersV1(): void {
    for (const decision of this.workflowDecisionStore.listWithPendingDeferredAnswer()) {
      if (decision.state !== "pending" || decision.deferredAnswer?.kind !== "applyAndDispatch") continue;
      // No panel is open at activation, so the identity comes from the record itself.
      const identity: ChatIdentity = { canonicalId: decision.taskCanonicalId, taskFolderPath: decision.taskCanonicalId };
      const option = buildHeldTicksAnswerOptionsV1(decision).find(
        (candidate) => candidate.optionId === decision.deferredAnswer?.optionId
      );
      this.armKeptAnswerV1(
        decision.decisionId,
        decision.taskCanonicalId,
        option?.label ?? "Apply when Fast Forward next pauses",
        decision.stage,
        identity
      );
    }
  }

  /**
   * bugs3 Step 12: a decision's dispatch (Move on → Publish Checks) can return
   * before the action it arranged has registered its operation: the task still
   * holds the admission claim the dispatch took, and the checks start after the
   * command resolves. Dropping the operation mirror at that moment left the run
   * with no "Started / Progress / Ended" lines in the chat. Keep it attached
   * until the task holds no admission claim and has no live operation (two
   * quiet polls in a row, so the gap between the claim and the operation does
   * not end it early), bounded so a stuck claim cannot hold it forever.
   */
  private releaseDecisionTraceWhenTaskIdleV1(
    trace: vscode.Disposable,
    identity: ChatIdentity,
    announcer: StartupAnnouncerV1
  ): void {
    const busy = (): boolean =>
      taskOperations.getTaskOperations(identity.canonicalId).length > 0 ||
      hasLiveWorkAdmissionBestEffortV1(identity.taskFolderPath);
    // The announcer that watched the awaited command carries on: its "preparing" state is
    // shared, so the same line is never said twice across the command's return.
    announcer.tick();
    if (!busy()) {
      announcer.stop();
      trace.dispose();
      return;
    }
    const maxMs = 6 * 60 * 60 * 1000;
    const startedAt = Date.now();
    let quietPolls = 0;
    const timer = setInterval(() => {
      announcer.tick();
      quietPolls = busy() ? 0 : quietPolls + 1;
      if (quietPolls >= 2 || Date.now() - startedAt > maxMs) {
        clearInterval(timer);
        announcer.stop();
        trace.dispose();
      }
    }, STARTUP_ANNOUNCER_POLL_MS_V1);
    timer.unref?.();
  }

  /**
   * bugs3 Step 12: says, in the chat and as one notification, that a decision's
   * dispatched action holds the task and is still preparing, from the moment the
   * claim exists and without waiting for the dispatched command to return. The
   * task holds the claim but the action has not registered its operation, so the
   * operation mirror has nothing to print; this fills that gap (the reported four
   * minutes between the claim and the first command), then a second line after 90 s.
   */
  private createStartupAnnouncerV1(identity: ChatIdentity, stage: TaskStage, actionName: string): StartupAnnouncerV1 {
    const startedAt = Date.now();
    let preparingLineSaid = false;
    let stillPreparingLineSaid = false;
    let preparingSince: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    const say = (text: string): void => {
      // chat1 Step 3: a start line is status, not conversation; the live strip shows it.
      void this.append("assistant", text, stage, identity, false, undefined, undefined, "activity").catch(
        () => undefined
      );
    };
    // bugs5 Step 18: a Publish Checks run that is going right now has started its commands even when
    // no task operation is registered for this announcer to see, so it is never "still starting".
    const publishChecksRunning = (): boolean =>
      isLivePublishChecksRunV1(readPublishChecksOutcomeV1(identity.taskFolderPath));
    const claimOnly = (): boolean =>
      taskOperations.getTaskOperations(identity.canonicalId).length === 0 &&
      hasLiveWorkAdmissionBestEffortV1(identity.taskFolderPath) &&
      !publishChecksRunning();
    // Whether the action ever registered an operation: once it has, the operation mirror owns
    // the Started / Progress / Ended lines. An action that said "preparing" and then released
    // the task without ever registering one (a preflight refusal) is closed here, so the chat
    // never ends on a Started line with no outcome.
    let operationSeen = false;
    let endedWithoutStartSaid = false;
    const noteOperation = (): void => {
      if (taskOperations.getTaskOperations(identity.canonicalId).length > 0 || publishChecksRunning()) {
        operationSeen = true;
      }
    };
    const changeListener = taskOperations.onDidChange(noteOperation);
    const tick = (): void => {
      noteOperation();
      if (!claimOnly()) {
        preparingSince = undefined;
        if (
          preparingLineSaid &&
          !operationSeen &&
          !endedWithoutStartSaid &&
          taskOperations.getTaskOperations(identity.canonicalId).length === 0 &&
          !hasLiveWorkAdmissionBestEffortV1(identity.taskFolderPath)
        ) {
          endedWithoutStartSaid = true;
          say(endedBeforeStartLineV1(actionName));
        }
        return;
      }
      preparingSince ??= Date.now();
      if (!preparingLineSaid) {
        preparingLineSaid = true;
        // The chat already shows this line, so no second notification repeats it.
        say(startingLineV1(actionName));
      } else if (!stillPreparingLineSaid && Date.now() - preparingSince >= 90_000) {
        stillPreparingLineSaid = true;
        say(stillStartingLineV1(actionName, (Date.now() - startedAt) / 60_000));
      }
    };
    return {
      start: () => {
        timer = setInterval(tick, STARTUP_ANNOUNCER_POLL_MS_V1);
        timer.unref?.();
      },
      tick,
      stop: () => {
        changeListener.dispose();
        if (timer !== undefined) {
          clearInterval(timer);
          timer = undefined;
        }
      },
    };
  }

  /**
   * Run a decision effect that belongs in THIS window (a view to open, a
   * confirmation to answer) once the other window has recorded the answer —
   * see `resolveWorkflowDecisionForRelayV1`.
   */
  private async runDecisionEffectV1(
    effect: { command: string; args?: readonly unknown[] },
    decisionId: string,
    /** The decision's stage/task as read BEFORE the answer was relayed — the
     * mirrored record is normally gone by now (see the caller). */
    capturedV1?: { readonly stage: WorkflowDecisionV1["stage"]; readonly taskCanonicalId: string }
  ): Promise<void> {
    // The runner has already written "applying now" against this decision, so
    // a failure HERE must correct that line exactly as a local click's failure
    // does — otherwise the transcript permanently claims something that never
    // happened, and the card is gone (verification review, 2026-09-17).
    const stored = this.workflowDecisionStore.get(decisionId);
    const decision =
      stored !== undefined ? { stage: stored.stage, taskCanonicalId: stored.taskCanonicalId } : capturedV1;
    const reportFailure = async (reason: string): Promise<void> => {
      const taskLabel = decision
        ? formatNotificationTaskLabelV1(await resolveChatTaskDisplayNameV1(decision.taskCanonicalId), decision.taskCanonicalId)
        : undefined;
      const failureMessage = `Your answer was recorded, but the follow-up did not complete: ${reason}`;
      NotificationRouter.showWarning(taskLabel ? `${taskLabel} — ${failureMessage}` : failureMessage);
      if (decision) {
        await this.append(
          "assistant",
          `The follow-up did not complete — ${reason}. The task may still be in its previous state.`,
          decision.stage,
          { canonicalId: decision.taskCanonicalId, taskFolderPath: decision.taskCanonicalId }
        ).catch(() => undefined);
      }
    };
    try {
      // Some commands report a failed sequence by resolving `false` rather
      // than throwing (see the local dispatch path above).
      const result = await vscode.commands.executeCommand(effect.command, ...(effect.args ?? []));
      if (result === false) {
        await reportFailure("see the notification for why");
      }
    } catch (error) {
      await reportFailure(error instanceof Error ? error.message : String(error));
    }
  }

  /** Resolves true when the message reached disk, false when persistence failed (contained). */
  private async persistAppend(identity: ChatIdentity, message: ChatMessage): Promise<boolean> {
    try {
      // Review-flagged (2026-08-23): this used to read a full transcript
      // snapshot via `loadTranscriptWithMigration` and then call
      // `writeChatHistory` with that snapshot plus `message` appended —
      // `writeChatHistory` writes its caller-supplied list verbatim, so any
      // message a DIFFERENT writer appended between the read and the write
      // (e.g. the scheduling-intent auto-start announcement) was silently
      // discarded. `appendChatMessageV1` instead re-reads the CURRENT
      // document inside the shared per-document queue and appends onto its
      // actual current messages, so no racing writer's message can be lost.
      // A first-time migration still runs (its own read has no queue to
      // race against a same-process appender before this document exists),
      // so touch it once to trigger migration, then append atomically.
      await loadTranscriptWithMigration(identity.taskFolderPath, identity.canonicalId, this.state);
      await appendChatMessageV1(identity.taskFolderPath, message, identity.canonicalId);
      this.warnedTasks.delete(identity.taskFolderPath);
      return true;
    } catch (error) {
      // A persistence failure must not surface as a chat-send failure, and
      // must not stop later messages for this (or any other) task from
      // being attempted — the queue this runs under already keeps advancing.
      if (!this.warnedTasks.has(identity.taskFolderPath)) {
        this.warnedTasks.add(identity.taskFolderPath);
        const taskLabel = formatNotificationTaskLabelV1(
          await resolveChatTaskDisplayNameV1(identity.taskFolderPath),
          identity.taskFolderPath
        );
        NotificationRouter.showWarning(
          `${taskLabel} — Could not save chat history to disk for this task. (${error instanceof Error ? error.message : String(error)})`
        );
      }
      return false;
    }
  }

  /** Mirror live operation events into the conversation that started them. */
  private traceDecisionOperationV1(identity: ChatIdentity, fallbackStage: TaskStage): vscode.Disposable {
    const known = new Map<string, { signature: string; snapshot: TaskOperationSnapshot; waiting: boolean }>();
    // chat1 Step 3: these are status lines, tagged at the source so the transcript never renders them
    // as conversation (`activity` for a start or resume, `outcome` for the ending). Notifications
    // already carries the running row and the end-of-operation entry for each of them.
    const queueMessage = (
      text: string,
      stage: TaskStage,
      kind: "activity" | "outcome",
      endedOperationId?: string
    ): void => {
      this.operationTraceWriteQueueV1 = this.operationTraceWriteQueueV1
        .then(() => this.append("assistant", text, stage, identity, false, undefined, endedOperationId, kind))
        .catch((error) => console.warn("Could not append operation progress to Chat:", error));
    };
    const signatureOf = (operation: TaskOperationSnapshot): string =>
      `${operation.activity ?? ""}\n${operation.detail ?? ""}\n${operation.waitingForUser}`;
    const labelFor = (operation: TaskOperationSnapshot): string => operationChatLabelV1(operation, fallbackStage);
    // One "Ended" line per logical operation, carrying its settled outcome
    // (bugs3 Step 3); nested same-label operations do not each post their own.
    const endedLines = new OperationEndedLineTrackerV1(taskKey(identity.canonicalId));
    for (const operation of taskOperations.getTaskOperations(identity.canonicalId)) {
      endedLines.register(operation);
      if (operation.waitingForUser) {
        known.set(operation.id, { signature: signatureOf(operation), snapshot: operation, waiting: true });
      } else {
        known.set(operation.id, { signature: signatureOf(operation), snapshot: operation, waiting: false });
      }
    }
    const onChange = taskOperations.onDidChange(() => {
      for (const operation of taskOperations.getTaskOperations(identity.canonicalId)) {
        const prior = known.get(operation.id);
        const signature = signatureOf(operation);
        const stage = operation.stage ?? fallbackStage;
        if (!prior) {
          endedLines.register(operation);
          known.set(operation.id, { signature, snapshot: operation, waiting: false });
          queueMessage(
            `Started ${labelFor(operation)} at ${formatTimestampForDisplay(new Date(operation.startedAt))}.`,
            stage,
            "activity"
          );
          continue;
        }
        if (prior.waiting && !operation.waitingForUser) {
          queueMessage(`Resumed ${labelFor(operation)}.`, stage, "activity");
        }
        if (prior.signature !== signature) {
          // chat1 Step 4: no per-tick "Progress:" line. The live strip and the running row in
          // Notifications show the latest progress; only the remembered state moves on.
          known.set(operation.id, { signature, snapshot: operation, waiting: operation.waitingForUser });
        }
      }
    });
    const onEnd = taskOperations.onDidEnd((operation) => {
      if (!known.has(operation.id)) return;
      const endedLine = endedLines.ended(operation);
      if (endedLine !== undefined) {
        queueMessage(endedLine, operation.stage ?? fallbackStage, "outcome", operation.id);
      }
      known.delete(operation.id);
    });
    return {
      dispose: (): void => {
        onChange.dispose();
        onEnd.dispose();
      },
    };
  }

  /** Chain `op` onto this task's queue so operations on one task's transcript
   * (writes and reads alike) never interleave with one another, while a
   * different task's queue is unaffected. A failed prior operation cannot
   * poison the queue for subsequent ones. Strictly FIFO — see the `queues`
   * field's doc comment for why a reentrancy bypass must not be reintroduced
   * here; every caller must run any operation nested inside `op()` (e.g. an
   * `append()` triggered by `op()`'s own result) AFTER this call's returned
   * promise resolves, never from within `op()` itself. */
  private runQueued<T>(taskFolderPath: string, op: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(taskFolderPath) ?? Promise.resolve();
    let result!: T;
    const next = previous.catch(() => undefined).then(async () => {
      result = await op();
    });
    this.queues.set(taskFolderPath, next);
    return next.then(() => result);
  }

  /**
   * Repaint the panel so its header shows the implementation checklist's
   * current percentage, when — and only when — the panel is showing THIS
   * task's Implementation chat. Resolves `true` when it repainted, `false`
   * when it did nothing (no view, no target, the global assistant, another
   * stage, another task). Never throws for a non-matching target.
   *
   * A pure repaint: it persists nothing — no chat-history write, no target
   * change, no appended message, no scheduling. That is what makes it safe
   * to call from a file watcher while a run is ticking boxes.
   */
  public async refreshImplementationProgressForTaskV1(taskFolderUri: vscode.Uri): Promise<boolean> {
    const target = this.target;
    if (
      !this.view ||
      !target ||
      target.kind === "global" ||
      target.stage !== "impl" ||
      normalizePath(target.taskFolderPath) !== normalizePath(taskFolderUri.fsPath)
    ) {
      return false;
    }
    await this.render();
    return true;
  }

  /**
   * Resume an unresolved chat interaction that has stored answers for a task (bugs2 finding 1).
   */
  public async resumeStoredInteractionForTaskV1(
    taskFolderPath: string,
    canonicalId?: string,
    interactionRef?: { interactionId: string; operationId: string },
    admissionHandoffTokenV1?: string
  ): Promise<boolean> {
    const interactions = await readChatInteractions(taskFolderPath, canonicalId ?? taskFolderPath);
    const candidate = interactionRef
      ? interactions.find(
          (i) => i.interactionId === interactionRef.interactionId && i.operationId === interactionRef.operationId
        )
      : interactions.find(
          (i) =>
            (i.state === "unresolved" || i.state === "orphanedTransaction") &&
            (i.answers?.length ?? 0) > 0
        );
    if (!candidate) {
      return false;
    }
    const target: ChatTarget = (this.target && this.target.taskFolderPath === taskFolderPath)
      ? this.target
      : {
          taskFolderPath,
          canonicalId: canonicalId ?? taskFolderPath,
          taskName: await resolveChatTaskDisplayNameV1(taskFolderPath),
          stage: candidate.stage ?? "impl",
        };
    return await this.resumeInteraction(
      {
        interactionId: candidate.interactionId,
        operationId: candidate.operationId,
      },
      undefined,
      target,
      admissionHandoffTokenV1
    );
  }

  /**
   * Paint the panel. Whatever happens, the webview gets a state message.
   *
   * Everything this method reads beyond the transcript is a secondary detail
   * — a decision card, a score in the header, a scheduling line — and none of
   * them is worth leaving the panel on "Loading chat…" for ever with no way
   * to tell why, which is exactly what one unguarded rejection did (seen live
   * 2026-09-18: every stage chat stuck on the placeholder). A failure now
   * names itself in the panel.
   */
  private async render(): Promise<void> {
    try {
      await this.renderInnerV1();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.error("Ensemble chat panel could not be rendered", error);
      const message = `This conversation could not be refreshed. (${reason}) What you see may be out of date.`;
      const taskLabel = this.target
        ? this.target.kind === "global"
          ? "Global Assistant"
          : formatNotificationTaskLabelV1(this.target.taskName, this.target.taskFolderPath)
        : undefined;
      // A banner, NOT a fresh empty state: see the webview's `renderFailed`
      // handler. Anything already painted for THIS conversation — the
      // transcript, a pending decision card, the waiting banner — stays usable.
      // The target travels with it so the panel can tell "this conversation
      // could not be refreshed" from "this conversation was never shown",
      // and never leaves another task's transcript on screen.
      const failedTarget = this.target;
      const syncNotice = (await this.readSyncNoticeV1(failedTarget)) ?? null;
      // When another chat was opened during that read, it paints itself; the failure is still reported below.
      if (sameRenderTarget(failedTarget, this.target)) {
        this.lastSyncNoticeV1 = JSON.stringify(syncNotice);
        await this.view?.webview.postMessage({
          type: "renderFailed",
          target: this.target,
          syncNotice,
          label:
            this.target && this.target.kind !== "global" && this.target.taskName !== undefined
              ? notificationTaskDisplayNameV1(this.target.taskName, this.target.taskFolderPath)
              : "Chat",
          errorMessage: message,
          unpaintedMessage: `This conversation could not be shown. (${reason}) Check the Notifications view for details.`,
        });
      }
      // "Check the Notifications view" was a lie while the only record of the
      // failure was console.error. Post it there, at most once every five
      // minutes per distinct reason, because render runs on a timer.
      // Keyed by reason, not a single slot: two failures alternating (two
      // stage chats failing differently as the user clicks between them)
      // defeated a one-slot cache and notified on every paint.
      const now = Date.now();
      for (const [seen, at] of this.renderFailureNoticesV1) {
        if (now - at > 5 * 60 * 1000) {
          this.renderFailureNoticesV1.delete(seen);
        }
      }
      if (!this.renderFailureNoticesV1.has(reason)) {
        this.renderFailureNoticesV1.set(reason, now);
        try {
          NotificationRouter.showError(taskLabel ? `${taskLabel} — ${message}` : message);
        } catch {
          // The router may not be initialized yet (activation order): the
          // panel's own banner has already gone out, which is what the user
          // actually looks at.
        }
      }
    }
  }

  /** Failed-paint reasons already reported to Notifications, and when. */
  private readonly renderFailureNoticesV1 = new Map<string, number>();

  private async renderInnerV1(): Promise<void> {
    // No target chosen yet: restore whatever conversation was last open
    // (e.g. after a window reload) before falling back to the global
    // assistant, so the panel is usable immediately either way. The
    // factory/restore can both legitimately come up empty; the panel then
    // keeps its empty state.
    if (!this.target) {
      try {
        const restored = await this.loadPersistedTarget();
        // Re-check: an open() may have landed while this resolved.
        if (restored && !this.target) {
          this.target = restored;
        }
      } catch {
        // Fall through to the default-target factory below.
      }
    }
    if (!this.target && this.defaultTargetFactory) {
      try {
        const fallback = await this.defaultTargetFactory();
        // Re-check: an open() may have landed while the factory resolved.
        if (fallback && !this.target) {
          this.target = fallback;
        }
      } catch {
        // Keep the empty state.
      }
    }
    // Captured before the (now async, file-backed) transcript read so a
    // target switch mid-read can be detected and the stale render dropped
    // instead of painting one task's history into another's view.
    const target = this.target;
    let entries: ChatMessage[] = [];
    let interactions: readonly ChatDocumentInteractionV1[] = [];
    let openPlanItemsForms: readonly OpenPlanItemsFormV1[] = [];
    let errorMessage: string | undefined;
    let emptyNotice: string | undefined;
    // A completed/archived task's conversation is hidden, not deleted: skip
    // the transcript read entirely and show an explanatory empty state. The
    // history file stays on disk, and resume/reopen (which flips the status
    // back to active) surfaces it again with no further work here.
    const taskStatus =
      target && target.kind !== "global"
        ? this.interactionServices?.getTaskStatus?.(target.canonicalId)
        : undefined;
    const historyHidden = taskStatus === "completed" || taskStatus === "archived";
    if (historyHidden) {
      emptyNotice = `This task is ${taskStatus}, so its chat is hidden. Resume or reopen the task to see the conversation again.`;
    } else if (target) {
      try {
        // Stage chats are fully isolated: a stage's view never shows another
        // stage's conversation. The global assistant's history lives in its
        // own dedicated folder, so it is separate by construction.
        entries = await this.transcript(
          target.taskFolderPath,
          target.canonicalId,
          target.kind === "global" ? undefined : target.stage
        );
        // Every unresolved structured-question interaction for this same
        // stage-isolated scope.  A question owns its answer channel, so two
        // pending questions must render two separate controls; selecting only
        // the newest one made the older question both invisible and impossible
        // to answer without using the unrelated stage-chat composer.
        interactions = (await readChatInteractions(
          target.taskFolderPath,
          target.canonicalId,
          target.kind === "global" ? undefined : target.stage
        ).catch(() => [] as ChatDocumentInteractionV1[]));
        // chat1 Step 9: settled interactions and forms stay in the chat as read-only, collapsed cards
        // (the page shows no inputs for them); only the unresolved ones wait on the owner.
        if (target.kind !== "global") {
          openPlanItemsForms = await readOpenPlanItemsFormsV1(target.taskFolderPath, target.canonicalId, target.stage).catch(
            () => [] as OpenPlanItemsFormV1[]
          );
        }
      } catch (error) {
        // A transcript that fails to read (e.g. corrupt and unquarantinable —
        // see chatHistoryStore's readChatHistory) must not crash render(), or
        // by extension append()/ask() callers that await it. Show it as
        // empty and warn once, mirroring persistAppend's own containment.
        const isRecovery = error instanceof ChatHistoryRecoveryErrorV1;
        if (!this.warnedTasks.has(target.taskFolderPath)) {
          this.warnedTasks.add(target.taskFolderPath);
          const taskLabel =
            target.kind === "global"
              ? "Global Assistant"
              : formatNotificationTaskLabelV1(target.taskName, target.taskFolderPath);
          if (isRecovery) {
            // plan §5.1: offer both Open Chat Data and Reset Chat History.
            // NotificationRouter carries one action button per entry, so
            // Reset (the actionable recovery path) gets the button; Open
            // Chat Data is named in the message text as the inspect-first
            // alternative, and is always reachable from the Command Palette.
            NotificationRouter.showWarning(
              `${taskLabel} — Chat history needs recovery for this task. (${error.message}) Use "Ensemble: Open Chat Data" to ` +
                "inspect the preserved file, or reset it below.",
              undefined,
              undefined,
              undefined,
              { command: "vs-code-ai-helper.resetChatHistory", title: "Reset Chat History" }
            );
          } else {
            NotificationRouter.showWarning(
              `${taskLabel} — Could not load chat history for this task. (${error instanceof Error ? error.message : String(error)})`
            );
          }
        }
        errorMessage = isRecovery
          ? "Chat history needs recovery. Use \"Ensemble: Open Chat Data\" or \"Ensemble: Reset Chat History\" from the Command Palette."
          : "Chat history could not be loaded. Check the Notifications view for details.";
      }
    }
    if (!sameRenderTarget(target, this.target)) return;
    // Pending `WorkflowDecisionV1` records for this exact task/stage, or for
    // the Global Assistant identity when that chat is open. Read fresh on
    // every render so a decision resolved from elsewhere (or superseded by
    // a repost) disappears without a stale
    // control lingering in the panel.
    // Task-scoped stale predicates read the task's own files; a read failure
    // must cost at most those cards.
    const pendingDecisions: readonly WorkflowDecisionV1[] =
      target && target.kind === "global"
        ? this.workflowDecisionStore
            .listPending(GLOBAL_ASSISTANT_CANONICAL_ID)
            .filter((d) => d.stage === target.stage)
            .filter((d) => !this.isAnswerInFlightV1(d))
        : target
          ? await this.withdrawStaleDecisionsSafelyV1(
              target,
              this.workflowDecisionStore
                .listPending(target.canonicalId)
                .filter((d) => d.stage === target.stage)
                // An answer already on its way to the runner: the card is gone
                // the moment it is pressed, exactly as a local click removes it,
                // instead of coming back enabled on the next re-render and
                // inviting a second press (review, 2026-09-17). It reappears
                // only if the relay reports the answer did not land.
                .filter((d) => !this.isAnswerInFlightV1(d))
            )
          : [];
    const targetOps = target ? taskOperations.getTaskOperations(target.canonicalId) : [];
    // A trailing pending question (no reply after it yet) drives only the
    // per-message "— awaiting your answer" label further down; it plays no
    // part in waitingForUser/badge, which are derived exclusively from live
    // `taskOperations` entries below (a persisted-only question is real and
    // still renders with that label, but does not by itself justify an
    // ACTIVE posture claim — see the block below).
    const awaitingQuestionIndices = computeAwaitingQuestionIndices(entries);
    // `waitingForUser` is the panel's one remaining ACTIVE POSTURE banner
    // (the `b` element in the webview: "Waiting for your answer"). Run status
    // ("a round is running", "Running Implementation since …") belongs to the
    // Tasks pane, the Notifications pane, and the status bar — never chat —
    // so this panel no longer computes or shows it. The waiting banner is
    // still held to AC3's own text verbatim: "The chat panel cannot show a
    // pending posture without a live in-flight transaction." It may never be
    // sourced from a persisted, potentially-stale record — only a live
    // `taskOperations` entry can set it, and it falls the instant that entry
    // ends, since nothing else survives to justify an ACTIVE claim once the
    // round that created it has finished.
    //
    // Review-flagged (2026-08-22, rounds 2-3): an earlier version of this
    // code also set `waitingForUser` from a persisted-but-not-live
    // `openInteraction`/`openQuestion`/`openDecision` record, reasoning that
    // Part 4.2's "settled renders settled... with or without controls"
    // implied the converse (unsettled renders as an ACTIVE waiting posture).
    // The review (rounds 2-4) rejected that reading: Part 4.2 requires the
    // record's CONTENT and answer controls to keep rendering — which
    // `renderInteraction`, `renderDecisions`, and each message's
    // `awaitingAnswer` label (below) do UNCONDITIONALLY, regardless of
    // `waitingForUser` — not that the panel additionally assert an active
    // "waiting" banner with zero live evidence that anything is in flight.
    // Doing so left `waitingForUser === true` even when NO `taskOperations`
    // entry existed anywhere for the task, which is exactly the "pending
    // posture without a live in-flight transaction" AC3 prohibits. A record
    // that is merely unresolved is not itself a transaction — the content it
    // carries is real and stays visible either way, but the posture claim is
    // not.
    //
    // `waitingForUserSource` is therefore `"liveOperation" | undefined` only
    // — kept as a named/verifiable source (not a bare boolean) so a future
    // addition can't quietly reintroduce an unbacked claim without updating
    // this type. The invariant tests in chatViewWorkflowDecision.test.ts
    // ("waitingForUser is only ever asserted from a live operation" and
    // "neither active posture is shown for a persisted-only record, even
    // with all three waiting sources open at once") verify both directions:
    // `true` only ever traces to a live `taskOperations` entry, and all
    // three persisted-only sources — alone or combined, with zero live
    // operations — leave `waitingForUser` false while their content still
    // renders in full.
    const waitingForUserSource: "liveOperation" | undefined = targetOps.some((op) => op.waitingForUser)
      ? "liveOperation"
      : undefined;
    const waitingForUser = waitingForUserSource !== undefined;
    // RC3 item 8: Send is disabled while this task's round is running. This is
    // the only use of run status in this panel — the busy banner itself moved
    // to the Tasks pane, the Notifications pane and the status bar (ui14) —
    // so only a short label for the Send-disabled reason ("Available when
    // Apply Review finishes") is derived, from the newest live operation that
    // is not waiting on the user.
    const busy = !waitingForUser && targetOps.some((op) => !op.waitingForUser);
    const busyOperation = busy
      ? [...targetOps].filter((op) => !op.waitingForUser).sort((a, b) => b.startedAt - a.startedAt)[0]
      : undefined;
    const busyLabel = !busy
      ? undefined
      : busyOperation?.stage
        ? STAGE_DISPLAY_NAMES[busyOperation.stage]
        : (busyOperation?.label ?? "the current action");
    // Always show the associated task: the task name when available,
    // otherwise its number and date ("Task 2 (2026-12-27)") — with no bracketed raw
    // stage id. The global assistant is labeled as a global assistant.
    let label: string | undefined;
    if (target?.kind === "global") {
      label = "Global Assistant — cross-task actions (Uses the model currently set for Task Description)";
    } else if (target) {
      const taskLabel = notificationTaskDisplayNameV1(target.taskName, target.taskFolderPath.replace(/\\/g, "/"));
      label = `${formatTaskNameForDisplay(taskLabel)} — ${STAGE_DISPLAY_NAMES[target.stage]} stage chat`;
    }
    // Implementation row's live checklist percentage, review row's score
    // (A3 Part 3 / Step 12): the chat header is the third of the three
    // surfaces the plan names for these numbers (alongside the task tree and
    // the status bar) — implementation owns the percentage, review owns the
    // score, and neither stage's chat shows the other's number. Both reads
    // are async, so a target switch mid-read must drop the stale append
    // rather than tagging one task's number onto another's (or the global
    // assistant's) header — the same rule the progress read below is
    // already held to.
    //
    // 2026-09-06 review, completion blocker: this previously omitted the
    // review score entirely ("that stays on the review row alone"), which
    // read the "neither row shows the other's number" contract as forbidding
    // the SCORE from appearing here at all, rather than only forbidding the
    // PERCENTAGE from appearing on a review stage's chat. A review-stage
    // chat header showed no number whatsoever — the same "is it working, and
    // how far along" question the task tree already answers for that stage.
    if (target && target.kind !== "global" && target.stage === "impl") {
      // Display read: this header refreshes while a run ticks boxes and must
      // never save a `plan-final.md` editor the user is mid-edit in.
      const implCounted = await readEffectivePlanChecklistProgressForDisplayV1(
        vscode.Uri.file(target.taskFolderPath)
      ).catch(() => undefined);
      if (!sameRenderTarget(target, this.target)) return;
      if (implCounted) {
        label = `${label} — ${formatChecklistPercentV1(implCounted.settled, implCounted.total)}%` +
          ` (${implCounted.verified} verified, ${implCounted.provisional} provisional)`;
      }
    } else if (target && target.kind !== "global" && isReviewStage(target.stage)) {
      const reviewScoreLabel = await describeReviewStageScoreV1(
        target.canonicalId,
        target.stage,
        vscode.Uri.file(target.taskFolderPath),
        () => resolveHeadCommitSha(target.taskFolderPath)
      ).catch(() => undefined);
      if (!sameRenderTarget(target, this.target)) return;
      if (reviewScoreLabel) {
        label = `${label} — ${reviewScoreLabel}`;
      }
    }
    // Attribution comments belong in generated artifact files, not in a
    // conversation — strip them from every displayed message (including
    // messages persisted before this stripping existed). The webview script
    // cannot import host-side code, so the HH:mm label and its full-date
    // tooltip are pre-formatted here from `entry.at` (an ISO string) using
    // the same helper the Notifications view uses.
    //
    // `awaitingAnswer` (not the raw persisted `pending` flag) drives the
    // "— awaiting your answer" label: `pending` stays true on a `question`
    // message forever once a follow-up reply supersedes it (module comment
    // on `ChatMessage.pending` — a question is pending "until the user sends
    // a follow-up message", and nothing ever rewrites the earlier message),
    // so rendering straight off `pending` kept showing already-answered
    // escalation questions as still awaiting an answer even after the user
    // had replied (the "7 persisted, 6 visible" defect: the extra entry was
    // this stale label, not a missing render). `computeAwaitingQuestionIndices`
    // (the same source `awaitingQuestionIndices` above uses, so the two can
    // never disagree) settles a question only on a later `role: "user"` entry — an unrelated
    // assistant/system message appended after it must NOT falsely settle it.
    const outcomeIntentIds = new Set(
      entries.filter((entry) => entry.kind === "outcome" && entry.intentId !== undefined).map((entry) => entry.intentId!)
    );
    const displayEntries = entries.map((entry, index) => {
      const date = new Date(entry.at);
      return {
        ...entry,
        text: stripAttributionHeaders(entry.text),
        atLabel: formatTimestampForDisplay(date),
        atTitle: date.toLocaleString(),
        awaitingAnswer: awaitingQuestionIndices.has(index),
        ...(entry.settlement !== undefined ? { settlementLine: describeQuestionSettlementV1(entry.settlement) } : {}),
        endingPendingReconciliation:
          entry.kind === "activity" && entry.intentId !== undefined && !outcomeIntentIds.has(entry.intentId),
      };
    });
    // The webview script cannot import host-side code (see the comment on
    // `displayEntries` above), so the hand-off contract's "gating" line is
    // pre-rendered here. A decision that supplies `gating` (task PART 5)
    // renders its real content; one that does not (any record persisted
    // before PART 5 — every production creation site, including
    // `reviewActions.ts`'s `providerChainExhausted`, now supplies it, tracked
    // in `workflowDecisionGatingInventoryV1.test.ts`) falls back to an
    // explicit "not recorded" line. The absence reason passed is deliberately
    // `"unknown"`, not `"legacyRecord"`: this renderer cannot tell a record
    // that predates the field apart from one created today by a call site
    // that regresses and omits it, so claiming "older record" for both would
    // assert something not provably true — the exact "absence is never
    // positive evidence" defect this contract exists to fix.
    //
    // The card's highlight (`isGating`) is derived from `holdsTaskPaused`,
    // NOT `unblocksProgress`: whether THIS decision is the reason the task is
    // currently paused (ownership) is a different fact from whether choosing
    // an option here is expected to move the task forward (see
    // `HandoffGatingV1`'s doc comment) — a decision can hold the task paused
    // without every option being guaranteed to unblock it (e.g. a "wait"
    // choice), and conflating the two either falsely denies pause ownership
    // or falsely promises an unblock.
    const decisionAnchorAt = new Map<string, string>();
    for (const entry of entries) {
      if (entry.decisionId) decisionAnchorAt.set(entry.decisionId, entry.at);
    }
    const activeDecisions: WorkflowDecisionV1[] = [...pendingDecisions];
    if (
      target &&
      target.kind !== "global" &&
      !activeDecisions.some((d) => d.decisionKey === "reconcilePlanChecklist")
    ) {
      const isTaskIdle =
        targetOps.length === 0 &&
        !taskOperations.hasRootOperationForTask(target.taskFolderPath) &&
        !hasLiveWorkAdmissionBestEffortV1(target.taskFolderPath);
      if (isTaskIdle) {
        const progressRead = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath)).catch(
          () => undefined
        );
        const idleProgress = progressRead?.ok ? progressRead.decoded.progress : undefined;
        if (idleProgress?.checklistProgressUnreliable) {
          // bugs5 Step 6: the card is not built for a completed or archived task, while a dismissal
          // matches the flag's current generation, or (at Publish) once the task's tracked files
          // have nothing uncommitted. Git is asked only when every cheaper rule would keep the card,
          // and once per render pass.
          const dismissals = this.readIdleReconcileDismissalsV1();
          const taskKey = normalizePath(target.taskFolderPath);
          const stopCardOpen = hasOpenStopCardForStageV1(target.canonicalId, idleProgress.currentStage);
          const cheapVerdict = shouldBuildIdleReconcileCardV1({
            progress: idleProgress,
            dismissals,
            taskKey,
            stopCardOpen,
          });
          const uncommitted =
            cheapVerdict && idleProgress.currentStage === "publish"
              ? await trackedFilesHaveUncommittedChangesV1(target.taskFolderPath, idleProgress.implReviewFiles)
              : undefined;
          if (
            shouldBuildIdleReconcileCardV1({
              progress: idleProgress,
              dismissals,
              taskKey,
              trackedFilesHaveUncommittedChanges: uncommitted,
              stopCardOpen,
            })
          ) {
            activeDecisions.push(buildIdleReconcileDecisionV1(target));
          }
        }
      }
    }
    // chat1 Step 8: finished cards stay in the timeline, read-only and collapsed. A decision whose record
    // was trimmed away (the store keeps 200) still has its anchor line in the transcript; it shows as a
    // one-line "details no longer kept" card, never as a bare text line.
    const settledDecisions: readonly WorkflowDecisionV1[] = target
      ? settledDecisionsForTimelineV1(
          this.workflowDecisionStore.listForTask(
            target.kind === "global" ? GLOBAL_ASSISTANT_CANONICAL_ID : target.canonicalId
          ),
          target.stage
        )
      : [];
    const knownDecisionIds = new Set<string>([
      ...activeDecisions.map((decision) => decision.decisionId),
      ...(target
        ? this.workflowDecisionStore
            .listForTask(target.kind === "global" ? GLOBAL_ASSISTANT_CANONICAL_ID : target.canonicalId)
            .map((decision) => decision.decisionId)
        : []),
    ]);
    const expandChoices = readCardExpandChoicesV1(this.state);
    const currentCardStates = new Map<string, ChatCardViewV1["state"]>();
    const toCardPayload = (view: ChatCardViewV1): ChatCardPayloadV1 => {
      currentCardStates.set(view.cardId, view.state);
      return { ...view, expanded: isCardExpandedV1(expandChoices, view.cardId, view.state) };
    };
    const displayDecisions = [...activeDecisions, ...settledDecisions].map((decision) => {
      const gatingLine = renderHandoffFieldLineV1(
        "decisionRecord",
        "gating",
        decision.gating !== undefined ? { gating: decision.gating } : undefined,
        "unknown"
      ).text;
      const isBlockingDecision = isBlockingDecisionV1(decision);
      // Same time the timeline sorts by: the message that announced the
      // decision, else its own `createdAt`. An unparsable anchor falls back
      // to `createdAt`; both unparsable shows no time rather than "Invalid".
      const anchored = formatDisplayTimestampPairV1(decisionAnchorAt.get(decision.decisionId));
      const { atLabel, atTitle } = anchored.atLabel
        ? anchored
        : formatDisplayTimestampPairV1(decision.createdAt);
      const headingText = decisionHeadingV1(decision);
      const shortTitle = decision.decisionKey.startsWith("ownerPlanDecision:plan-deviation-")
        ? "Plan deviation reported by round"
        : headingText;
      return {
      ...decision,
      gatingLine,
      atLabel,
      atTitle,
      // chat1 Steps 10-12: the one lifecycle view every card kind carries to the page.
      card: toCardPayload({
        ...cardViewFromDecisionV1(decision, decisionCardTitleV1(shortTitle, decision.whatHappened)),
        shortTitle,
      }),
      copyText: buildDecisionCopyTextV1(decision, gatingLine, isBlockingDecision),
      isGating: decision.gating?.holdsTaskPaused === true,
      // Headline/severity predicate — distinct from `isGating` above (which
      // deliberately tracks `holdsTaskPaused` alone for the border
      // highlight). This is "is the user's answer actually awaited by
      // something", so it also considers `unblocksProgress`: a decision that
      // does not hold the task paused but whose resolution does move it
      // forward still deserves the blocking "Decision needed" headline.
      // Unknown gating (undefined, predates the field) defaults to blocking —
      // absence is never positive evidence.
      isBlockingDecision,
      // bugs5 Step 1: "For information" / "<Command> is waiting for your answer" / "Decision needed"
      // / "Optional", from the same function the notification and copy text use.
      headingText: decisionHeadingV1(decision),
      // bugs5 Step 9: a card a running command waits on says, before Dismiss, that Dismiss ends it.
      ...(decision.gating?.waitingCommand !== undefined
        ? (() => {
            const warning = describeWaitingCommandDismissWarningV1(
              decision.gating.waitingCommand,
              decision.gating.waitingNothingDone
            );
            return {
              waitingNote: `${decision.gating.waitingCommand} is waiting for this answer. ${warning}`,
              dismissTitle: warning,
            };
          })()
        : {}),
      };
    });
    const trimmedDecisionCards = [
      ...new Map(
        entries
          .filter((entry) => entry.kind === "decision" && entry.decisionId !== undefined && !knownDecisionIds.has(entry.decisionId))
          .map((entry) => [entry.decisionId!, entry] as const)
      ).values(),
    ].map((entry) => ({
      decisionId: entry.decisionId!,
      createdAt: entry.at,
      trimmed: true as const,
      card: toCardPayload(trimmedCardViewV1(entry.decisionId!, "decision", "Earlier card")),
    }));
    const timelineDecisions: readonly { readonly decisionId: string; readonly createdAt: string }[] = [
      ...displayDecisions,
      ...trimmedDecisionCards,
    ];
    const displayInteractions = interactions.map((interaction) => {
      const answeredSummary = this.confirmingInteractionsV1.has(`${interaction.operationId}:${interaction.interactionId}`)
        ? describeInteractionAnswersV1(interaction)
        : undefined;
      // chat1 Step 9: an answered interaction keeps its questions and answers, read-only, with its
      // outcome "answered: … — resuming" until the run settles; once settled it stays as a finished card
      // with its own outcome (answered, dismissed, or closed with the reason).
      const cardId = `interaction:${interaction.operationId}:${interaction.interactionId}`;
      const stored = interactionSettlementV1(interaction, describeInteractionAnswersV1(interaction));
      const settlement =
        stored !== undefined
          ? stored
          : answeredSummary !== undefined
            ? ({ kind: "answered", choice: answeredSummary, resuming: true } as const)
            : undefined;
      return {
        ...interaction,
        ...formatDisplayTimestampPairV1(interaction.postedAt),
        copyText: buildInteractionCopyTextV1(interaction),
        card: toCardPayload(cardViewFromSettlementV1(cardId, "interaction", "Needs your reply", settlement)),
        ...(answeredSummary !== undefined ? { answeredSummary } : {}),
        ...(stored !== undefined ? { readOnly: true } : {}),
      };
    });
    // Question cards and open-items forms are cards too: the page wraps each in the same header.
    const questionCardFor = (entry: (typeof displayEntries)[number], index: number): ChatCardPayloadV1 | undefined => {
      if (entry.role !== "question") return undefined;
      const cardId = `question:${entry.id ?? entry.at}`;
      const title = `Question: ${entry.text.replace(/\s+/g, " ").trim().slice(0, 70)}`;
      const shortTitle = "Question";
      if (awaitingQuestionIndices.has(index)) {
        return toCardPayload({ ...cardViewFromSettlementV1(cardId, "question", title), shortTitle });
      }
      if (entry.settlement !== undefined) {
        return toCardPayload({
          ...cardViewFromSettlementV1(cardId, "question", title, {
            kind: entry.settlement.kind === "dismissed" ? "dismissed" : "retired",
            ...(entry.settlement.kind !== "dismissed" ? { reason: entry.settlement.reason } : {}),
            at: entry.settlement.at,
          }),
          shortTitle,
        });
      }
      return undefined;
    };
    const cardedEntries = displayEntries.map((entry, index) => {
      const card = questionCardFor(entry, index);
      return {
        ...entry,
        // What the owner typed is shown as typed; only AI text is read for formatting.
        ...(entry.role !== "user" && isConversationEntryV1(entry) ? { blocks: parseChatMarkdownV1(entry.text) } : {}),
        ...(card !== undefined ? { card } : {}),
      };
    });
    const displayOpenPlanItemsForms = openPlanItemsForms.map((form) => ({
      ...form,
      card: toCardPayload(
        cardViewFromSettlementV1(`form:${form.formId}`, "form", "Decide the open plan items", formSettlementV1(form))
      ),
      ...(form.state !== "open" ? { readOnly: true } : {}),
    }));
    // The ledger read/write below still runs for the global assistant's
    // consumers elsewhere (task tree, status bar): `recordOwedContinuation`
    // keeps their "what happens next" surfaces fresh even though this panel
    // no longer renders a scheduling-posture line of its own — that line,
    // and the busy banner it accompanied, moved to the Tasks pane, the
    // Notifications pane, and the status bar, which is where run status
    // belongs. `progressForBadgeFallback` is hoisted out of the try block so
    // the badge (further down) can apply the same item-16
    // `isWaitingForHumanV1` fallback — left `undefined` for the global
    // assistant, and for any render whose progress read failed or never ran,
    // so the badge fallback only ever fires from a real, freshly read
    // `TaskProgress`.
    let progressForBadgeFallback: TaskProgress | undefined;
    if (target && target.kind !== "global") {
      // This ledger write is best-effort for OTHER panes' consumption (task
      // tree, status bar) — it is not this panel's own render contract, so a
      // rejection here (e.g. a `Memento.update` failure) must not abort this
      // render and drop the transcript/state update behind the outer
      // `renderFailed` fallback (2026-09-29 review). Swallow locally and
      // leave the badge fallback unavailable for this render instead.
      try {
        const progressResult = await readTaskProgressStrictV1(vscode.Uri.file(target.taskFolderPath));
        const progress = progressResult.ok ? progressResult.decoded.progress : undefined;
        progressForBadgeFallback = progress;
        const owedSource = progress?.implRecovery
          ? {
              reason: progress.implRecovery.reason,
              at: progress.implRecovery.at,
              leaseUntil: progress.implRecovery.leaseUntil,
              quarantinedFiles: progress.pendingImplReviewFiles ?? [],
              dispatch: progress.implRecovery.dispatch,
            }
          : undefined;
        // PART 6.5: every `implRecovery` mutation site pushes through
        // `syncOwedContinuationLedgerBestEffortV1` right after its own CAS
        // resolves (see `schedulingIntentV1.ts`'s `OwedContinuationRecordV1`
        // doc comment for the full nine-site inventory) — this render still
        // performs its own fresh `TaskProgress` read (the one piece no other
        // site can substitute for: a DIFFERENT window's direct file mutation,
        // or a process that died between committing the CAS and running its
        // ledger push) and writes it through here so the ledger's other
        // consumers stay current.
        if (progressResult.ok) {
          await this.schedulingIntentStore.recordOwedContinuation(target.canonicalId, owedSource);
        }
      } catch (error) {
        console.error("Ensemble chat panel could not refresh the owed-continuation ledger", error);
        progressForBadgeFallback = undefined;
      }
      // The progress read above is async: a target switch mid-read must drop
      // this stale render rather than painting one task's badge fallback
      // into another's (or the global assistant's) header — same rule the
      // transcript read above is already held to.
      if (!sameRenderTarget(target, this.target)) return;
    }
    // A small badge on the view itself draws the eye even when this panel is
    // present but not the currently focused element, mirroring how other
    // views badge unread/actionable counts. It asserts the exact same claim
    // as the `waitingForUser` banner ("something needs you right now"), just
    // on a different widget, so it is held to the identical AC3 rule: only a
    // live `taskOperations` entry, OR item 16's `isWaitingForHumanV1` (the
    // register's "a task whose nextActor is human shows that where the user
    // looks", implemented for the tree row/status bar above), may justify
    // it. The latter is not the leak AC3's rework removed: it is not "any
    // unresolved chat record", it is a narrower, independently-grounded fact
    // read fresh from `TaskProgress` itself — `status === "active"`,
    // `nextActor === "human"`, and nothing owed, scheduled or already
    // running — so a pending question, open interaction, or pending
    // decision with no live operation and no such task-level fact behind it
    // still does not light this badge.
    //
    // 2026-09-24 review: a live, non-waiting operation must suppress this
    // fallback — a task with a live, ordinarily busy operation (one that has
    // not yet, or never will, open a round-ledger row, which is what
    // `isWaitingForHumanV1` itself checks) could still read
    // `nextActor: human` from a not-yet-updated `TaskProgress` and light
    // "Waiting for you" while the round was, in fact, still running. The
    // tree row's own use of this same fact (`taskTreeProvider.ts`,
    // `StageNode`) gates it on there being no live operation for the task at
    // all (`taskOperations.getTaskOperations(tKey).length === 0`); mirror
    // that here via `targetOps`, the chat panel's equivalent list.
    if (this.view) {
      const waitingForYouFallback =
        targetOps.length === 0 &&
        progressForBadgeFallback !== undefined &&
        isWaitingForHumanV1(progressForBadgeFallback);
      this.view.badge = waitingForUser
        ? { value: 1, tooltip: "Waiting for your answer" }
        : waitingForYouFallback
          ? { value: 1, tooltip: "Waiting for you" }
          : undefined;
    }
    // chat1 Step 2 / chat2: the timeline is built from every entry first, because a `decision` anchor
    // still places its card by time. Anchors are then dropped and status lines are posted only inside
    // collapsed rows. `entries` stays conversation only.
    const conversationEntries = cardedEntries.filter(isConversationEntryV1);
    // The outermost operation running on this stage: its start line is the oldest of the live run.
    const liveStartedAts = targetOps
      .filter((op) => !op.waitingForUser && (op.stage === undefined || op.stage === target?.stage))
      .map((op) => op.startedAt);
    const conversationTimeline = buildStatusGroupsV1(buildChatTimelineV1(cardedEntries, timelineDecisions), {
      // The idle reconcile card is built at render time, not raised by any run.
      openDecisionIds: new Set(
        activeDecisions.map((d) => d.decisionId).filter((id) => !id.startsWith("idle-reconcile:"))
      ),
      ...(liveStartedAts.length > 0 ? { liveStartedAt: Math.min(...liveStartedAts) } : {}),
      roundStartTimes: new Map(
        (progressForBadgeFallback?.roundLedger ?? []).map((row) => [row.roundId, row.startedAt] as const)
      ),
      expandedIds: new Set(readStatusExpandedIdsV1(this.state)),
    });
    // A saved expand choice only applies while the card is still in the state it was made in; drop the
    // ones that no longer do, so a card that went back to open starts expanded again.
    const keptChoices = forgetStaleCardExpandChoicesV1(expandChoices, currentCardStates);
    if (keptChoices.length !== expandChoices.length) {
      try {
        await this.state.update(CARD_EXPAND_CHOICES_KEY_V1, keptChoices);
      } catch {
        // Best effort: a stale entry left behind is ignored by isCardExpandedV1 anyway.
      }
    }
    const stageNav = await this.buildStageNavForTargetV1(target, progressForBadgeFallback, interactions);
    const syncNotice = (await this.readSyncNoticeV1(target)) ?? null;
    if (!sameRenderTarget(target, this.target)) {
      return;
    }
    this.rowCountsV1 = countChatRowsV1({
      timeline: conversationTimeline,
      interactions: displayInteractions,
      forms: displayOpenPlanItemsForms,
    });
    const runStrip = this.currentRunStripV1();
    this.lastRunStripV1 = runStrip;
    this.lastRunStripPostAtV1 = Date.now();
    this.lastSyncNoticeV1 = JSON.stringify(syncNotice);
    await this.view?.webview.postMessage({
      type: "state",
      target: this.target,
      label,
      runStrip: runStrip ?? null,
      stageNav,
      syncNotice,
      entries: conversationEntries,
      timeline: conversationTimeline,
      interactions: displayInteractions,
      openPlanItemsForms: displayOpenPlanItemsForms,
      // Only the cards still waiting on the owner; finished ones travel in `timeline`, read-only.
      decisions: displayDecisions.filter((decision) => decision.card.state === "open"),
      busy,
      busyLabel,
      waitingForUser,
      waitingForUserSource,
      errorMessage,
      emptyNotice,
      paneFilter: chatPaneFilterPayloadV1(this.searchQueryV1, this.rowFilterV1),
      searchEdit: this.searchEditV1,
    });
  }

  /**
   * The previous/next stage buttons (chatStageNavV1.ts). Their counts are the Tasks pane's: open
   * cards and unanswered questions on the task's current stage, none for a finished task. Never
   * fails a render: on any read problem the buttons show without a count.
   */
  private async buildStageNavForTargetV1(
    target: ChatTarget | undefined,
    progress: TaskProgress | undefined,
    interactionsForTargetStage: readonly ChatDocumentInteractionV1[]
  ): Promise<StageNavV1 | undefined> {
    if (!target || target.kind === "global") {
      return undefined;
    }
    const currentStage = progress?.currentStage;
    let attention = 0;
    try {
      if (currentStage !== undefined && !isTaskStatusHiddenFromDecisionsV1(progress?.status)) {
        const pending = this.workflowDecisionStore
          .listPending(target.canonicalId)
          .filter((decision) => !this.isAnswerInFlightV1(decision));
        const unresolved = await countUnresolvedInteractionsV1(progress?.status ?? "", async () =>
          currentStage === target.stage
            ? interactionsForTargetStage
            : readChatInteractions(target.taskFolderPath, target.canonicalId, currentStage)
        );
        attention = countPendingDecisionsForStageRowV1(pending, currentStage, currentStage, unresolved);
      }
    } catch {
      attention = 0;
    }
    return buildStageNavV1({ stage: target.stage, currentStage, attentionOnCurrentStage: attention });
  }

  private html(): string {
    const nonce = crypto.randomBytes(16).toString("base64");
    return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
      <style>
        :root {
          --ensemble-space-1: 4px;
          --ensemble-space-2: 8px;
          --ensemble-space-3: 12px;
          --ensemble-space-4: 16px;
          --ensemble-border-width: 1px;
          --ensemble-focus-width: 2px;
          --ensemble-radius: 3px;
          /* Informational helper copy reads at full contrast; disabled text
             takes the readable muted grey that helper copy used to have.
             Both flip per theme kind below. */
          --ensemble-info-foreground: var(--vscode-foreground);
          --ensemble-disabled-foreground: var(--vscode-descriptionForeground);
          /* Primary copy - body text, the heading, the message bubbles and the
             completed-task notice - uses the platform foreground, which is
             also the high-contrast fallback. Muted copy - metadata, status
             lines and the input placeholder - is mixed one step below it so
             the hierarchy survives the brightening. The theme rules below
             resolve both. */
          --ensemble-primary-foreground: var(--vscode-foreground);
          --ensemble-muted-foreground: var(--vscode-descriptionForeground);
        }
        body.vscode-light { --ensemble-info-foreground: #000000; }
        body.vscode-dark { --ensemble-info-foreground: #ffffff; }
        body.vscode-light {
          --ensemble-primary-foreground: #000000;
          --ensemble-muted-foreground: color-mix(in srgb, var(--ensemble-primary-foreground) 65%, var(--vscode-editor-background, #ffffff));
        }
        body.vscode-dark {
          --ensemble-primary-foreground: #ffffff;
          --ensemble-muted-foreground: color-mix(in srgb, var(--ensemble-primary-foreground) 66%, var(--vscode-editor-background, #1f1f1f));
        }
        body {
          font-family: var(--vscode-font-family);
          color: var(--ensemble-primary-foreground);
          background-color: var(--vscode-editor-background);
          padding: var(--ensemble-space-2) var(--ensemble-space-3);
          margin: 0;
        }
        #context {
          color: var(--ensemble-primary-foreground);
          font-weight: bold;
          font-size: 1.1em;
          margin: 0 0 var(--ensemble-space-3);
          padding-bottom: var(--ensemble-space-2);
          border-bottom: var(--ensemble-border-width) solid var(--vscode-panel-border);
        }
        #messages {
          margin: 0 0 var(--ensemble-space-2);
        }
        .msg-row {
          margin: 0 0 var(--ensemble-space-4);
        }
        /* Secondary copy (metadata, status lines) uses --ensemble-muted-foreground,
           deliberately one step below the primary tier so the hierarchy survives
           the brightening. #empty-notice is primary copy: in the completed-task
           state it is the panel's only content. */
        .msg-meta {
          display: flex;
          align-items: center;
          gap: var(--ensemble-space-1);
          font-size: 0.85em;
          color: var(--ensemble-muted-foreground);
          margin-top: 2px;
        }
        .msg-copy {
          background: none;
          border: none;
          cursor: pointer;
          color: var(--ensemble-muted-foreground);
          padding: 0 var(--ensemble-space-1);
          font-size: 1em;
          line-height: 1;
        }
        .msg-copy:hover {
          color: var(--ensemble-primary-foreground);
        }
        .msg-name {
          margin: 0 0 2px;
          font-size: 0.9em;
          font-weight: 600;
          color: var(--ensemble-muted-foreground);
        }
        #messages .msg {
          margin: 0;
          line-height: 1.4;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          padding: var(--ensemble-space-2);
          border-radius: var(--ensemble-radius);
        }
        /* The user's own messages: same foreground-on-background pairing as
           the rest of the extension's text, with a foreground-colored border
           standing in for a distinct background (so it reads correctly in
           high-contrast themes, where a "highlight" background token can end
           up lighter than the foreground text meant to sit on it). */
        #messages .msg-user {
          color: var(--ensemble-primary-foreground);
          background-color: var(--vscode-editor-background);
          border: var(--ensemble-border-width) solid var(--vscode-foreground);
        }
        /* Agent/assistant messages: a distinct surface instead of a border,
           so the two roles are never confused at a glance. */
        #messages .msg-agent {
          color: var(--ensemble-primary-foreground);
          background-color: var(--vscode-sideBar-background);
          border: none;
        }
        /* The formatting inside an AI message (chatMarkdownV1.ts). Long code lines wrap like the text, because the
           side bar is narrow; a wide table scrolls on its own. */
        .msg-rich > *, .msg-rich blockquote > *, .msg-rich li > * { margin: 0 0 var(--ensemble-space-2); }
        .msg-rich > :last-child, .msg-rich blockquote > :last-child, .msg-rich li > :last-child { margin-bottom: 0; }
        .msg-rich ul { padding-left: 1.4em; }
        .msg-rich ol { padding-left: 2em; }
        .msg-rich li { margin-bottom: 2px; }
        .msg-rich li > p { margin-bottom: var(--ensemble-space-1); }
        .msg-rich h3, .msg-rich h4 { font-size: 1em; line-height: 1.4; }
        .msg-rich h3 { font-size: 1.1em; }
        .msg-rich > * + h3, .msg-rich > * + h4 { margin-top: var(--ensemble-space-3); }
        .msg-rich code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.95em; }
        .msg-rich :not(pre) > code { padding: 1px 3px; color: var(--vscode-textPreformat-foreground); background-color: var(--vscode-textPreformat-background); border-radius: var(--ensemble-radius); }
        .msg-rich pre { padding: var(--ensemble-space-2); white-space: inherit; background-color: var(--vscode-textCodeBlock-background); border: var(--ensemble-border-width) solid var(--vscode-widget-border, var(--vscode-contrastBorder, transparent)); border-radius: var(--ensemble-radius); }
        .msg-code-title { margin-bottom: var(--ensemble-space-1); font-size: 0.9em; color: var(--ensemble-muted-foreground); }
        .msg-rich pre code { padding: 0; color: inherit; background: none; }
        .msg-rich blockquote { padding-left: var(--ensemble-space-2); border-left: 3px solid var(--vscode-textBlockQuote-border, var(--vscode-panel-border)); }
        .msg-rich hr { border: none; border-top: var(--ensemble-border-width) solid var(--vscode-panel-border, var(--vscode-contrastBorder, currentColor)); }
        .msg-table { overflow-x: auto; }
        .msg-table table { border-collapse: collapse; }
        .msg-table th, .msg-table td { padding: 2px var(--ensemble-space-2); text-align: left; vertical-align: top; overflow-wrap: break-word; border: var(--ensemble-border-width) solid var(--vscode-panel-border, var(--vscode-contrastBorder, currentColor)); }
        #busy-indicator {
          display: none;
          margin: var(--ensemble-space-2) 0;
          font-style: italic;
          color: var(--ensemble-muted-foreground);
        }
        /* chat1 Step 6: the strip's two links read as links, not as card actions. */
        #busy-indicator button.strip-link {
          background: none;
          border: none;
          padding: 0;
          margin-left: var(--ensemble-space-3);
          font-style: normal;
          color: var(--vscode-textLink-foreground);
          text-decoration: underline;
          cursor: pointer;
        }
        #empty-notice {
          display: none;
          margin: var(--ensemble-space-2) 0;
          font-style: italic;
          color: var(--ensemble-primary-foreground);
        }
        #error {
          display: none;
          margin: var(--ensemble-space-2) 0;
          padding: var(--ensemble-space-2);
          color: var(--vscode-inputValidation-errorForeground);
          background-color: var(--vscode-inputValidation-errorBackground);
          border: var(--ensemble-border-width) solid var(--vscode-inputValidation-errorBorder);
        }
        #form {
          display: flex;
          flex-direction: column;
          gap: var(--ensemble-space-2);
          margin-top: var(--ensemble-space-3);
        }
        #form textarea {
          resize: vertical;
          font-family: inherit;
          font-size: inherit;
          background-color: var(--vscode-input-background, var(--vscode-editor-background));
          color: var(--vscode-input-foreground, var(--vscode-foreground));
          border: var(--ensemble-border-width) solid var(--vscode-input-border, var(--vscode-widget-border));
          padding: var(--ensemble-space-2);
          border-radius: var(--ensemble-radius);
          box-sizing: border-box;
        }
        #form textarea:focus {
          outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder);
          outline-offset: var(--ensemble-border-width);
        }
        #form textarea::placeholder, .interaction-question textarea::placeholder, .question-reply textarea::placeholder { color: var(--ensemble-muted-foreground); }
        #form button {
          align-self: flex-end;
          background-color: var(--vscode-button-background);
          color: var(--vscode-button-foreground);
          border: none;
          padding: var(--ensemble-space-1) var(--ensemble-space-3);
          cursor: pointer;
          border-radius: var(--ensemble-radius);
        }
        #form button:hover {
          background-color: var(--vscode-button-hoverBackground);
        }
        #form button:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: var(--ensemble-border-width); }
        #interaction {
          display: none;
          margin: 0 0 var(--ensemble-space-3);
          padding: var(--ensemble-space-3);
          border: var(--ensemble-border-width) solid var(--vscode-panel-border);
          border-left: 3px solid var(--vscode-inputValidation-warningBorder);
          border-radius: var(--ensemble-radius);
          background-color: var(--vscode-sideBar-background);
        }
        /* Every rendered interaction is, by definition, an unresolved question
           — the same "needs a response before automation can continue" claim
           a gating decision card makes (see .decision-card-gating above).
           The left-border accent is the one visual cue shared by both, so a
           user scanning the panel recognizes "something needs me" the same
           way regardless of which of the two answer channels raised it. */
        .interaction-title { font-weight: bold; margin-bottom: var(--ensemble-space-2); color: var(--vscode-inputValidation-warningForeground); }
        .interaction-answered { border-left: 3px solid var(--vscode-panel-border); padding-left: var(--ensemble-space-2); margin-left: calc(-1 * var(--ensemble-space-2)); }
        .interaction-answered .interaction-title { color: var(--ensemble-primary-foreground); }
        .interaction-question { margin-bottom: var(--ensemble-space-3); }
        .interaction-prompt { margin-bottom: var(--ensemble-space-1); white-space: pre-wrap; }
        .interaction-help { font-size: 0.9em; color: var(--ensemble-info-foreground); margin-bottom: var(--ensemble-space-1); }
        .interaction-option { display: block; margin: var(--ensemble-space-1) 0; }
        .interaction-question textarea {
          width: 100%; box-sizing: border-box; font-family: inherit; font-size: inherit;
          background-color: var(--vscode-input-background, var(--vscode-editor-background));
          color: var(--vscode-input-foreground, var(--vscode-foreground));
          border: var(--ensemble-border-width) solid var(--vscode-input-border, var(--vscode-widget-border));
          padding: var(--ensemble-space-2); border-radius: var(--ensemble-radius);
        }
        .interaction-error {
          display: none; color: var(--vscode-inputValidation-errorForeground);
          background-color: var(--vscode-inputValidation-errorBackground);
          border: var(--ensemble-border-width) solid var(--vscode-inputValidation-errorBorder);
          padding: var(--ensemble-space-2); border-radius: var(--ensemble-radius); margin-bottom: var(--ensemble-space-2);
        }
        .interaction-actions { display: flex; gap: var(--ensemble-space-2); }
        .interaction-actions button {
          background-color: var(--vscode-button-background); color: var(--vscode-button-foreground);
          border: none; padding: var(--ensemble-space-1) var(--ensemble-space-3); cursor: pointer; border-radius: var(--ensemble-radius);
        }
        .interaction-actions button:hover { background-color: var(--vscode-button-hoverBackground); }
        .interaction-actions button.secondary {
          background-color: transparent; color: var(--ensemble-primary-foreground);
          border: var(--ensemble-border-width) solid var(--vscode-widget-border);
        }
        /* bugs5 Step 5: Dismiss closes without acting, so it shares AI Models' grey (Discard Unsaved Changes). */
        ${ENSEMBLE_DISMISS_BUTTON_CSS_V1}
        /* Part 10 item 13e: a pending legacy question's own bound reply
           control, rendered inline under the question message it answers —
           same "needs a response" left-border treatment as #interaction
           above, so it reads as distinct from the shared send box below. */
        .question-reply {
          margin: var(--ensemble-space-2) 0 var(--ensemble-space-3);
          padding: var(--ensemble-space-3);
          border: var(--ensemble-border-width) solid var(--vscode-panel-border);
          border-left: 3px solid var(--vscode-inputValidation-warningBorder);
          border-radius: var(--ensemble-radius);
          background-color: var(--vscode-sideBar-background);
        }
        .question-reply textarea {
          width: 100%; box-sizing: border-box; font-family: inherit; font-size: inherit;
          background-color: var(--vscode-input-background, var(--vscode-editor-background));
          color: var(--vscode-input-foreground, var(--vscode-foreground));
          border: var(--ensemble-border-width) solid var(--vscode-input-border, var(--vscode-widget-border));
          padding: var(--ensemble-space-2); border-radius: var(--ensemble-radius);
          margin-bottom: var(--ensemble-space-2);
        }
        #decisions { display: none; }
        .decision-card { margin: 0 0 var(--ensemble-space-3); }
        /* chat1 Steps 11-12: the shared card header (a real button) and the collapsible body. */
        .card-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--ensemble-space-1); width: 100%; margin: 0; padding: var(--ensemble-space-1) var(--ensemble-space-2); text-align: left; cursor: pointer; background: transparent; color: var(--vscode-foreground); border: var(--ensemble-border-width) solid var(--vscode-panel-border, var(--vscode-contrastBorder, transparent)); border-radius: var(--ensemble-radius); }
        .card-header:hover { background: var(--vscode-list-hoverBackground); }
        .card-header:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: 1px; }
        .card-title { font-weight: 600; }
        .card-body[hidden] { display: none; }
        .card-finished > .card-header .card-outcome { color: var(--vscode-descriptionForeground); }
        .decision-option-readonly { margin: 0 0 var(--ensemble-space-1); }
        .decision-closed-note, .interaction-answer-given { margin: var(--ensemble-space-1) 0; }
        .decision-why { margin-bottom: var(--ensemble-space-2); }
        .decision-evidence {
          margin: 0 0 var(--ensemble-space-2); padding: var(--ensemble-space-2);
          background-color: var(--vscode-editor-background);
          border: var(--ensemble-border-width) solid var(--vscode-panel-border);
          border-radius: var(--ensemble-radius); font-size: 0.9em;
        }
        .decision-evidence-title { font-weight: bold; margin-bottom: var(--ensemble-space-1); }
        .decision-option { display: block; margin: var(--ensemble-space-2) 0; }
        .decision-option-consequence { margin: 0 0 0 1.5em; font-size: 0.9em; color: var(--ensemble-info-foreground); }
        .decision-option-destructive { color: var(--vscode-inputValidation-errorForeground); font-weight: bold; }
        .decision-option-disabled { color: var(--ensemble-disabled-foreground); cursor: not-allowed; }
        .decision-option-disabled .decision-option-consequence { color: var(--ensemble-disabled-foreground); }
        .decision-option-disabled-reason { margin: 0 0 0 1.5em; font-size: 0.9em; font-style: italic; color: var(--vscode-inputValidation-warningForeground, var(--vscode-descriptionForeground)); }
        .decision-recommendation { margin: var(--ensemble-space-2) 0; font-style: italic; color: var(--ensemble-info-foreground); }
        .decision-gating { margin: 0 0 var(--ensemble-space-2); font-size: 0.9em; color: var(--ensemble-info-foreground); }
        .decision-card.decision-card-gating { border-left: 3px solid var(--vscode-inputValidation-warningBorder); padding-left: var(--ensemble-space-2); }
        .decision-gating.decision-gating-active { color: var(--vscode-inputValidation-warningForeground); font-weight: bold; }
        #steering-note { display: none; margin: 0 0 var(--ensemble-space-2); font-size: 0.85em; color: var(--ensemble-muted-foreground); }
        .interaction-actions + .msg-meta { margin-top: var(--ensemble-space-2); }
        .decision-paused-note { margin: 0 0 var(--ensemble-space-3); font-size: 0.85em; color: var(--ensemble-info-foreground); }
        #send-reason { display: none; margin-left: var(--ensemble-space-2); font-size: 0.85em; color: var(--ensemble-muted-foreground); }
        #stage-nav { display: none; justify-content: space-between; gap: var(--ensemble-space-2); margin-top: var(--ensemble-space-3); }
        #stage-nav button {
          background-color: var(--vscode-button-secondaryBackground);
          color: var(--vscode-button-secondaryForeground);
          border: var(--ensemble-border-width) solid transparent;
          padding: var(--ensemble-space-1) var(--ensemble-space-2);
          border-radius: var(--ensemble-radius);
          cursor: pointer;
          max-width: 49%;
        }
        #stage-nav button:hover { background-color: var(--vscode-button-secondaryHoverBackground); }
        #stage-nav button:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: var(--ensemble-border-width); }
        #stage-nav .stage-nav-next { margin-left: auto; }
        /* The Tasks pane's "needs you" yellow (charts.yellow), so the two read as one signal. */
        #stage-nav button.stage-nav-attention { color: var(--vscode-charts-yellow); border-color: var(--vscode-charts-yellow); font-weight: bold; }
        /* The search box, with clear and filter inside it, as in VS Code's Extensions view. It and the line saying
           what the search and filter leave on stay at the top while the chat scrolls. */
        :root { --ensemble-tools-height: 28px; --ensemble-sync-height: 0px; --ensemble-search-height: 34px; }
        #search-row { position: sticky; top: var(--ensemble-sync-height); z-index: 3; box-sizing: border-box; height: var(--ensemble-search-height); margin-bottom: var(--ensemble-space-1); padding: 4px 0; background-color: var(--vscode-editor-background); }
        #search-field { display: flex; align-items: center; box-sizing: border-box; height: 100%; padding: 0 2px 0 6px; color: var(--vscode-input-foreground); background-color: var(--vscode-input-background); border: var(--ensemble-border-width) solid var(--vscode-input-border, var(--vscode-widget-border, transparent)); border-radius: var(--ensemble-radius); }
        #search-field:focus-within { border-color: var(--vscode-focusBorder); }
        #search-box { flex: 1; min-width: 0; padding: 0; border: none; outline: none; background: none; color: inherit; font: inherit; }
        #search-box::placeholder { color: var(--vscode-input-placeholderForeground); }
        #search-field button { display: grid; place-items: center; flex: none; width: 22px; height: 20px; padding: 0; border: none; background: none; color: var(--vscode-icon-foreground); border-radius: var(--ensemble-radius); cursor: pointer; }
        #search-field button:hover { background-color: var(--vscode-toolbar-hoverBackground); }
        #search-field button:focus-visible { outline: var(--ensemble-border-width) solid var(--vscode-focusBorder); }
        #search-field button:disabled { opacity: 0.4; cursor: default; background: none; }
        #search-field #search-filter.on { background-color: var(--vscode-inputOption-activeBackground); color: var(--vscode-inputOption-activeForeground); outline: var(--ensemble-border-width) solid var(--vscode-inputOption-activeBorder, transparent); outline-offset: calc(-1 * var(--ensemble-border-width)); }
        #search-field svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.1; stroke-linecap: round; stroke-linejoin: round; }
        /* The "Not in sync" headline (chatSyncNoticeV1.ts): above everything, and it stays there while the
           chat scrolls, because a chat opens at its end. The search box and the filter line stick right under it. */
        #sync-notice { position: sticky; top: 0; z-index: 4; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--ensemble-space-1) var(--ensemble-space-2); margin-bottom: var(--ensemble-space-2); padding: var(--ensemble-space-2); font-weight: bold; color: var(--vscode-inputValidation-infoForeground, var(--ensemble-primary-foreground)); background-color: var(--vscode-inputValidation-infoBackground, var(--vscode-sideBar-background)); border: var(--ensemble-border-width) solid var(--vscode-inputValidation-infoBorder, var(--vscode-focusBorder)); border-radius: var(--ensemble-radius); }
        #sync-jump { background-color: var(--vscode-button-background); color: var(--vscode-button-foreground); border: var(--ensemble-border-width) solid var(--vscode-button-border, transparent); padding: var(--ensemble-space-1) var(--ensemble-space-3); cursor: pointer; border-radius: var(--ensemble-radius); font-family: inherit; }
        #sync-jump:hover { background-color: var(--vscode-button-hoverBackground); }
        #sync-jump:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: var(--ensemble-border-width); }
        #filter-line { position: sticky; top: calc(var(--ensemble-sync-height) + var(--ensemble-search-height)); z-index: 2; margin-bottom: var(--ensemble-space-2); padding: var(--ensemble-space-1) 0; color: var(--ensemble-muted-foreground); background-color: var(--vscode-editor-background); overflow-wrap: anywhere; }
        #filter-empty button { padding: 0; border: none; background: none; color: var(--vscode-textLink-foreground); font: inherit; cursor: pointer; text-decoration: underline; }
        #filter-empty button:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: var(--ensemble-border-width); }
        .msg-row, .decision-card, .interaction-card, .interaction-question, .status-group, .status-line { scroll-margin-top: calc(var(--ensemble-tools-height) + var(--ensemble-search-height) + var(--ensemble-sync-height)); }
        [hidden] { display: none !important; }
        /* chat2: one muted row per run of Ensemble's own status lines. */
        .status-group { margin: 0 0 var(--ensemble-space-2); color: var(--ensemble-muted-foreground); font-size: 0.9em; }
        .status-row, .status-line-summary { display: flex; align-items: baseline; gap: var(--ensemble-space-1); width: 100%; margin: 0; padding: var(--ensemble-space-1) var(--ensemble-space-2); text-align: left; cursor: pointer; background: transparent; color: inherit; font: inherit; border: none; border-radius: var(--ensemble-radius); }
        .status-row:hover, .status-line-summary:hover { background: var(--vscode-list-hoverBackground); }
        .status-row:focus-visible, .status-line-summary:focus-visible { outline: var(--ensemble-focus-width) solid var(--vscode-focusBorder); outline-offset: 1px; }
        .status-lines { margin-left: var(--ensemble-space-4); }
        .status-full { padding: 0 var(--ensemble-space-2) var(--ensemble-space-1); }
        .status-text { white-space: pre-wrap; overflow-wrap: anywhere; }
      </style>
      </head><body>
      <div id="sync-notice" hidden><span id="sync-text" role="status"></span><button type="button" id="sync-jump"></button></div>
      <div id="search-row" role="search"><div id="search-field"><input type="text" id="search-box" placeholder="Search chat" aria-label="Search chat" autocomplete="off" spellcheck="false"><button type="button" id="search-clear" title="Clear Search" aria-label="Clear search" disabled><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M7.5 4H14M7.5 8H14M2 12h12M2 3.5 5.5 7M5.5 3.5 2 7"/></svg></button><button type="button" id="search-filter" title="Filter Chat by Type" aria-label="Filter chat by type" aria-haspopup="menu" data-vscode-context='{"ensembleChatFilter":true,"preventDefaultContextMenuItems":true}'><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 2.5h12.4L9.5 8.3v4.2l-3 1.5V8.3z"/></svg></button></div></div>
      <div id="context" role="status">Loading chat…</div>
      <div id="filter-line" role="status" hidden></div>
      <div id="filter-empty" hidden>Nothing in this chat matches. <button type="button" id="filter-show-all">Show everything</button></div>
      <div id="messages" role="log" aria-live="polite" aria-label="Conversation"></div>
      <div id="interaction" role="form" aria-label="Question from the AI"></div>
      <div id="decisions" role="list" aria-label="Pending workflow decisions"></div>
      <div id="empty-notice" role="status"></div>
      <div id="error" role="alert"></div>
      <div id="busy-indicator" role="status" aria-live="polite"><span id="busy-text"></span><span id="busy-detail" aria-live="off"></span><span id="busy-actions"></span></div>
      <div id="steering-note" role="note">Rounds don't read this chat. To change what the next rounds do, ask here to record it in the plan (for example, "add to the plan: skip the memory work"), or edit <code>plan-final.md</code> yourself.</div>
      <form id="form"><textarea id="message" rows="3" aria-label="Message the AI" placeholder="Message the AI… (Enter to send, Shift+Enter for a new line)"></textarea><button type="submit" id="send-btn" title="Send message (Enter)">Send</button><span id="send-reason" role="status"></span></form>
      <nav id="stage-nav" aria-label="Other stages of this task"></nav>
      <script nonce="${nonce}">const v=acquireVsCodeApi(), c=document.getElementById('context'), m=document.getElementById('messages'), ic=document.getElementById('interaction'), dc=document.getElementById('decisions'), en=document.getElementById('empty-notice'), e=document.getElementById('error'), b=document.getElementById('busy-indicator'), bt=document.getElementById('busy-text'), bd=document.getElementById('busy-detail'), ba=document.getElementById('busy-actions'), sn=document.getElementById('steering-note'), f=document.getElementById('form'), i=document.getElementById('message'), sb=document.getElementById('send-btn'), sr=document.getElementById('send-reason'), snav=document.getElementById('stage-nav');
      const savedState = v.getState() || {};
      const scrollPositions = savedState.scrollPositions || {};
      let currentKey;
      function targetKey(t){ if(!t) return ''; return t.kind==='global' ? 'global' : (t.canonicalId+':'+t.stage); }
      function isNearBottom(){ return (document.documentElement.scrollHeight-window.scrollY-window.innerHeight)<60; }
      function persistScroll(){ if(currentKey===undefined||isSearching()) return; scrollPositions[currentKey]=window.scrollY; v.setState({scrollPositions:scrollPositions}); }
      // The "Not in sync" headline (chatSyncNoticeV1.ts). Its height moves the filter line, and the rows
      // that scroll into view, below it; a narrow side bar wraps it to two lines, so it is measured.
      const syn=document.getElementById('sync-notice'), synText=document.getElementById('sync-text'), synJump=document.getElementById('sync-jump');
      function measureSyncNotice(){ document.documentElement.style.setProperty('--ensemble-sync-height',(syn.hidden?0:syn.offsetHeight)+'px'); }
      function setSyncNotice(n){
        syn.hidden=!n;
        // Rewriting the same words would have a screen reader say them on every repaint.
        if(synText.textContent!==(n?n.text:'')){ synText.textContent=n?n.text:''; }
        synJump.textContent=n?n.button:''; synJump.title=n?n.tooltip:'';
        measureSyncNotice();
      }
      synJump.addEventListener('click',()=>v.postMessage({type:'openCurrentPlace'}));
      window.addEventListener('resize',measureSyncNotice);
      // Answers typed into a chat's cards but not sent, kept while another chat is open. What is typed in
      // the message box needs no keeping: the box is not touched by a switch.
      const leftDrafts={};
      function keepDrafts(){
        if(currentKey===undefined) return;
        const d=captureDrafts();
        leftDrafts[currentKey]={checked:d.checked,unchecked:d.unchecked,texts:d.texts.filter(t=>t.typed)};
      }
      // The stage arrows (chatStageNavV1.ts): previous on the left, next on the right; yellow with a
      // count when something there needs the owner.
      function renderStageNav(nav,forTarget){
        if(!snav) return;
        snav.replaceChildren();
        const add=(btn,arrowBefore,cls)=>{
          if(!btn) return;
          const el=document.createElement('button');el.type='button';el.className=cls+(btn.attention>0?' stage-nav-attention':'');
          el.textContent=arrowBefore?('\u25C0 '+btn.label):(btn.label+' \u25B6');el.title=btn.tooltip||'';
          el.setAttribute('data-stage',btn.stage);
          el.addEventListener('click',()=>v.postMessage({type:'openStage',stage:btn.stage,canonicalId:forTarget&&forTarget.canonicalId}));
          snav.appendChild(el);
        };
        add(nav&&nav.previous,true,'stage-nav-previous');
        add(nav&&nav.next,false,'stage-nav-next');
        snav.style.display=snav.children.length?'flex':'none';
      }
      // chat1 Step 6: the live run strip. It sits in the busy indicator and is replaced in place, never
      // appended. Only its label (busy-text) is a live region, so a progress tick is not announced.
      let stripState=null, stripHead='', stripTimer, lastWaiting=false, lastWaitingSource;
      function stripDetailText(st){
        const parts=[];
        if(st.model){parts.push(st.model);}
        parts.push('since '+st.sinceClock+' ('+Math.max(0,Math.floor((Date.now()-st.startedAt)/60000))+' min)');
        if(st.latest){parts.push(st.latest);}
        return ' · '+parts.join(' · ');
      }
      function stripLink(text,message){
        const btn=document.createElement('button');btn.type='button';btn.className='strip-link';btn.textContent=text;
        btn.addEventListener('click',()=>{v.postMessage(message);});
        return btn;
      }
      function renderStrip(st,waitingForUser,waitingSource){
        stripState=st;lastWaiting=!!waitingForUser;lastWaitingSource=waitingSource;
        if(st){
          const head=st.waiting?st.label+' — waiting for your answer':'Running: '+st.label;
          if(head!==stripHead){bt.textContent=head;stripHead=head;}
          bd.textContent=stripDetailText(st);
          if(ba.children.length===0||ba.getAttribute('data-op')!==st.operationId||ba.getAttribute('data-stop')!==String(!!st.cancellable)){
            ba.replaceChildren();
            ba.setAttribute('data-op',st.operationId);ba.setAttribute('data-stop',String(!!st.cancellable));
            ba.appendChild(stripLink('Show in Notifications',{type:'showRunInNotifications'}));
            if(st.cancellable){ba.appendChild(stripLink('Stop',{type:'stopRunFromStrip',operationId:st.operationId}));}
          }
          b.style.display='block';b.title=st.waiting&&waitingSource==='liveOperation'?'A running operation is paused waiting on your input.':'';
          if(stripTimer===undefined){stripTimer=setInterval(()=>{if(stripState){bd.textContent=stripDetailText(stripState);}},30000);}
          return;
        }
        stripHead='';bd.textContent='';ba.replaceChildren();ba.removeAttribute('data-op');ba.removeAttribute('data-stop');
        if(stripTimer!==undefined){clearInterval(stripTimer);stripTimer=undefined;}
        if(waitingForUser){
          bt.textContent='Waiting for your answer';b.style.display='block';
          b.title=waitingSource==='liveOperation'?'A running operation is paused waiting on your input.':'';
        }else{bt.textContent='';b.style.display='none';b.title='';}
      }
      window.addEventListener('scroll', persistScroll);
      // Renders one structured-question interaction (plan §6.1's universal
      // question flow) with typed Answer/Resume/Cancel controls. Answer
      // collection returns null for an invalid/unanswered required question
      // so the caller can show an inline error instead of posting an invalid
      // submission — enforcing the SAME rules the durable store's strict
      // decoder enforces server-side (structuredQuestionV1.ts's
      // validateStructuredAnswersV1): a "skipped" answer is only legal for an
      // optional question (a required, blank-allowed text question that is
      // left blank is submitted as answered with an empty value, not
      // skipped), and a multiple-choice selection must fall within the
      // question's declared [minSelections, maxSelections] bounds. Prior
      // answers already recorded on the interaction (e.g. a crash-recovered
      // submission — see chatHistoryStore.ts's RECONCILIATION section) are
      // hydrated into the controls instead of always starting blank.
      // The copy-button + timestamp row shared by transcript messages and the
      // interaction/decision cards, so every kind of chat entry copies and
      // dates the same way. An empty atLabel means the record carried no
      // usable time: the span stays (layout is stable) but is empty and
      // untitled. type=button so a press never submits or selects anything.
      function buildMsgMeta(text,atLabel,atTitle){
        const meta=document.createElement('div');meta.className='msg-meta';
        const time=document.createElement('span');time.className='msg-time';
        if(atLabel){time.textContent=atLabel;if(atTitle)time.title=atTitle;}
        const copyBtn=document.createElement('button');copyBtn.type='button';copyBtn.className='msg-copy';copyBtn.title='Copy message';copyBtn.setAttribute('aria-label','Copy message');copyBtn.textContent='⧉';
        let copyTimer;
        copyBtn.addEventListener('click',()=>{
          navigator.clipboard.writeText(text);
          // Re-clicking restarts the ~1 s "copied" confirmation instead of
          // letting a stale timer revert the fresh checkmark early.
          if(copyTimer!==undefined)clearTimeout(copyTimer);
          copyBtn.textContent='✓';copyBtn.setAttribute('aria-label','Copied');copyBtn.title='Copied';
          copyTimer=setTimeout(()=>{copyTimer=undefined;copyBtn.textContent='⧉';copyBtn.setAttribute('aria-label','Copy message');copyBtn.title='Copy message';},1000);
        });
        meta.appendChild(copyBtn);meta.appendChild(time);
        return meta;
      }
      // An AI message arrives already read into pieces (chatMarkdownV1.ts). Each piece gets a tag named here and its
      // words as text, so nothing in a message can become markup, load anything or run.
      function appendInline(parent,parts){
        for(const part of parts){
          if(typeof part==='string'){ parent.appendChild(document.createTextNode(part)); continue; }
          const el=document.createElement(part.t==='b'?'strong':part.t==='i'?'em':'code');
          if(part.t==='code'){ el.textContent=part.text; }else{ appendInline(el,part.c); }
          parent.appendChild(el);
        }
      }
      function appendBlocks(parent,blocks){
        for(const block of blocks){
          let el;
          if(block.t==='h'){ el=document.createElement(block.level<=2?'h3':'h4'); appendInline(el,block.c); }
          else if(block.t==='code'){ el=document.createElement('pre'); if(block.title){ const name=document.createElement('div'); name.className='msg-code-title'; name.textContent=block.title; el.appendChild(name); } const code=document.createElement('code'); code.textContent=block.text; el.appendChild(code); }
          else if(block.t==='quote'){ el=document.createElement('blockquote'); appendBlocks(el,block.c); }
          else if(block.t==='hr'){ el=document.createElement('hr'); }
          else if(block.t==='list'){
            el=document.createElement(block.numbers?'ol':'ul');
            block.items.forEach((item,at)=>{ const li=document.createElement('li'); if(block.numbers){ li.value=block.numbers[at]; } appendBlocks(li,item); el.appendChild(li); });
          }
          else if(block.t==='table'){
            el=document.createElement('div'); el.className='msg-table'; el.tabIndex=0;
            const table=document.createElement('table'); el.appendChild(table);
            [block.head,...block.rows].forEach((cells,at)=>{
              const tr=document.createElement('tr'); table.appendChild(tr);
              for(const cell of cells){ const td=document.createElement(at===0?'th':'td'); appendInline(td,cell); tr.appendChild(td); }
            });
          }
          else { el=document.createElement('p'); appendInline(el,block.c); }
          parent.appendChild(el);
        }
      }
      // chat1 Steps 11-14: every card kind shares one header. The header is a real button holding the
      // card's title and outcome, with aria-expanded and aria-controls pointing at the body, so Enter and
      // Space toggle it and a screen reader announces its state. The page toggles at once and posts
      // toggleCard so the host saves the choice per card and per card state.
      var cardSeq=0;
      var renderedCards=[];
      var seenCardIds={};
      // The box's search and filter (chatPaneFilterV1.ts): the extension says what to show, and this
      // hides the other rows. Nothing here is saved: a match opens what hides it only while the search is on.
      var filterLine=document.getElementById('filter-line'), filterEmpty=document.getElementById('filter-empty');
      var rows=[], searchOpened=[], paneFilter={query:'',words:[],kinds:null,kindLabels:''}, scrollBeforeSearch=null;
      function textOf(node){
        let t=(node&&node.textContent)||'';
        for(const kid of Array.from((node&&node.children)||[])){ t+=' '+textOf(kid); }
        return t;
      }
      function openForSearch(head){
        if(!head||head.getAttribute('aria-expanded')==='true'){ return; }
        head.setOpen(true);
        searchOpened.push(head);
      }
      function closeSearchOpened(){
        for(const head of searchOpened){ head.setOpen(false); }
        searchOpened=[];
      }
      function hasWords(text){ const low=text.toLowerCase(); return paneFilter.words.every(w=>low.indexOf(w)>=0); }
      function isSearching(){ return paneFilter.words.length>0; }
      function isNarrowed(){ return isSearching()||paneFilter.kinds!==null; }
      function rowKind(r){ return r.card?(r.card.cv.state==='open'?'openCard':'closedCard'):(r.lines?'status':'message'); }
      function applyRowFilter(){
        closeSearchOpened();
        const searching=isSearching();
        const shownEls=new Set();
        let total=0, hiddenOpen=0;
        for(const r of rows){
          const kindOk=paneFilter.kinds===null||paneFilter.kinds.indexOf(rowKind(r))>=0;
          if(kindOk){ total+=1; }
          const headMatches=!searching||hasWords(r.head());
          const lines=r.lines||[];
          for(const line of lines){ line.el.hidden=!headMatches&&!hasWords(line.text()); }
          const matches=headMatches||(r.lines?lines.some(line=>!line.el.hidden):hasWords(r.text()));
          if(kindOk&&matches){
            shownEls.add(r.el);
            if(!headMatches){
              openForSearch(r.toggle);
              for(const line of lines){ if(!line.el.hidden&&!hasWords(line.head())){ openForSearch(line.toggle); } }
            }
          }else if(rowKind(r)==='openCard'){ hiddenOpen+=1; }
        }
        for(const top of [...Array.from(m.children),...Array.from(ic.children)]){
          top.hidden=isNarrowed()&&!(shownEls.has(top)||Array.from(top.children).some(kid=>shownEls.has(kid)));
        }
        // The question box has its own border, so it goes too when nothing in it is shown.
        ic.hidden=isNarrowed()&&Array.from(ic.children).every(kid=>kid.hidden);
        const tally=' — '+shownEls.size+' of '+(searching?total:rows.length)+' items';
        const on=searching?"Search: '"+paneFilter.query+"'"+(paneFilter.kinds?' in '+paneFilter.kindLabels:''):'Showing: '+paneFilter.kindLabels;
        const line=isNarrowed()?on+tally+(hiddenOpen?' · '+hiddenOpen+' open card'+(hiddenOpen===1?'':'s')+' hidden':''):'';
        // Set only when it changes, so a repaint is not announced again.
        if(filterLine.textContent!==line){ filterLine.textContent=line; }
        filterLine.hidden=!isNarrowed();
        filterEmpty.hidden=!isNarrowed()||shownEls.size>0||rows.length===0;
      }
      // The owner changed the search or filter. Search results start at the top, and clearing the search goes
      // back to where the chat was. A filter is a lasting choice, so a chat at its newest entry stays there.
      function setPaneFilter(next){
        const was=isSearching(), atEnd=isNearBottom();
        const changed=JSON.stringify(next)!==JSON.stringify(paneFilter);
        if(!was){ scrollBeforeSearch=window.scrollY; }
        paneFilter=next;
        applyRowFilter();
        if(!changed){ return; }
        const end=document.documentElement.scrollHeight;
        if(isSearching()){ window.scrollTo(0,0); }
        else if(was){ window.scrollTo(0,scrollBeforeSearch===null?end:scrollBeforeSearch); }
        else if(atEnd){ window.scrollTo(0,end); }
      }
      // The search box. Each edit is numbered, and the chat sends the number back, so an answer to earlier typing
      // never overwrites what is in the box now; a search cleared elsewhere empties it.
      const box=document.getElementById('search-box'), boxClear=document.getElementById('search-clear'), boxFilter=document.getElementById('search-filter');
      var boxEdit=null, boxTimer;
      function sendSearch(){ clearTimeout(boxTimer); boxTimer=undefined; v.postMessage({type:'searchChat',query:box.value,edit:boxEdit}); }
      function boxEdited(){ boxEdit=(boxEdit||0)+1; boxClear.disabled=!box.value; }
      function syncSearchBox(edit){
        boxFilter.classList.toggle('on',paneFilter.kinds!==null);
        if(boxEdit===null){ boxEdit=edit||0; }
        if(edit===boxEdit&&box.value.trim()!==paneFilter.query){ box.value=paneFilter.query; }
        boxClear.disabled=!box.value;
      }
      function clearSearch(){ box.value=''; boxEdited(); sendSearch(); box.focus(); }
      box.addEventListener('input',()=>{ boxEdited(); clearTimeout(boxTimer); boxTimer=setTimeout(sendSearch,150); });
      box.addEventListener('keydown',e=>{ if(e.key==='Enter'&&boxTimer!==undefined){ sendSearch(); }else if(e.key==='Escape'&&box.value){ clearSearch(); } });
      boxClear.addEventListener('click',clearSearch);
      // VS Code opens a page's own menu entries (package.json's webview/context) on a right-click, so a click on
      // the filter icon sends one, placed under the icon. The page gets the focus back when the menu closes, and
      // the icon with it.
      var menuOpen=false;
      window.addEventListener('focus',()=>{ if(menuOpen){ menuOpen=false; boxFilter.focus(); } });
      boxFilter.addEventListener('click',e=>{
        e.preventDefault(); e.stopPropagation();
        menuOpen=true;
        const at=boxFilter.getBoundingClientRect();
        boxFilter.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:at.left,clientY:at.bottom+4}));
      });
      document.getElementById('filter-show-all').addEventListener('click',()=>v.postMessage({type:'clearChatSearchAndFilter'}));
      // chat2: one collapsed button per run of status lines, and one per line that is longer than its summary.
      function statusToggle(id,className,label,body,expanded){
        const head=document.createElement('button'); head.type='button'; head.className=className;
        const chev=document.createElement('span'); chev.className='card-chevron'; chev.setAttribute('aria-hidden','true');
        const text=document.createElement('span'); text.textContent=label;
        head.appendChild(chev); head.appendChild(text);
        head.setAttribute('aria-controls',body.id);
        head.setOpen=(next)=>{ head.setAttribute('aria-expanded',next?'true':'false'); chev.textContent=next?'▾':'▸'; body.hidden=!next; };
        head.setOpen(!!expanded);
        head.addEventListener('click',()=>{
          const next=head.getAttribute('aria-expanded')!=='true';
          head.setOpen(next);
          searchOpened=searchOpened.filter(x=>x!==head);
          v.postMessage({type:'toggleStatusRow',id:id,expanded:next});
        });
        return head;
      }
      function renderStatusGroup(g){
        const wrap=document.createElement('div'); wrap.className='status-group';
        const body=document.createElement('div'); body.className='status-lines'; body.id='status-lines-'+(++cardSeq);
        const head=statusToggle(g.id,'status-row',g.summary,body,g.expanded);
        if(g.reason){ head.title=g.reason; }
        wrap.appendChild(head); wrap.appendChild(body);
        const lines=[];
        rows.push({el:wrap,toggle:head,head:()=>g.summary+' '+(g.reason||''),lines:lines});
        for(const line of g.lines){
          const item=document.createElement('div'); item.className='status-line';
          const full=document.createElement('div'); full.className='status-full'; full.id='status-full-'+(++cardSeq);
          const text=document.createElement('div'); text.className='status-text'; text.textContent=line.text;
          full.appendChild(text); full.appendChild(buildMsgMeta(line.text,line.atLabel,line.atTitle));
          let lineHead=null;
          if(line.expandable){ lineHead=statusToggle(line.id,'status-line-summary',line.summary,full,line.expanded); item.appendChild(lineHead); }
          item.appendChild(full);
          body.appendChild(item);
          lines.push({el:item,toggle:lineHead,head:()=>line.summary,text:()=>line.summary+' '+line.text});
        }
        return wrap;
      }
      function cardViewOf(item,fallbackId,fallbackTitle){
        return (item&&item.card)||{cardId:fallbackId,title:fallbackTitle,state:'open',outcome:'needs your answer',expanded:true};
      }
      function applyCardChrome(card,cv,copyText){
        const parts=Array.from(card.children);
        const body=document.createElement('div'); body.className='card-body'; body.id='card-body-'+(++cardSeq);
        for(const part of parts){ body.appendChild(part); }
        const expanded=cv.expanded!==false;
        body.hidden=!expanded;
        const head=document.createElement('button'); head.type='button'; head.className='card-header';
        head.setAttribute('aria-expanded',expanded?'true':'false');
        head.setAttribute('aria-controls',body.id);
        const chev=document.createElement('span'); chev.className='card-chevron'; chev.setAttribute('aria-hidden','true'); chev.textContent=expanded?'▾':'▸';
        // Expanded, the body shows the full text, so the header drops the cut first line.
        const titleFor=(open)=>(open&&cv.shortTitle)?cv.shortTitle:cv.title;
        const ttl=document.createElement('span'); ttl.className='card-title'; ttl.textContent=titleFor(expanded);
        const out=document.createElement('span'); out.className='card-outcome'; out.textContent=' · '+cv.outcome;
        head.appendChild(chev); head.appendChild(ttl); head.appendChild(out);
        head.setOpen=(next)=>{
          head.setAttribute('aria-expanded',next?'true':'false');
          chev.textContent=next?'▾':'▸';
          ttl.textContent=titleFor(next);
          body.hidden=!next;
        };
        head.addEventListener('click',()=>{
          const next=head.getAttribute('aria-expanded')!=='true';
          head.setOpen(next);
          searchOpened=searchOpened.filter(x=>x!==head);
          v.postMessage({type:'toggleCard',cardId:cv.cardId,state:cv.state,expanded:next});
        });
        card.className=card.className+(cv.state==='open'?' card-open':' card-finished');
        card.setAttribute('data-card-id',cv.cardId);
        card.setAttribute('data-card-state',cv.state);
        card.replaceChildren(head,body);
        const entry={el:card,cv:cv,controls:card.cardControls||[],body:body,err:parts.find(p=>p.className==='interaction-error')||null};
        renderedCards.push(entry);
        rows.push({el:card,card:entry,toggle:head,head:()=>cv.title+' '+cv.outcome,text:()=>textOf(card)+' '+cv.title+' '+(copyText||'')});
      }
      // A card's builder lists the controls its Dismiss disables in card.cardControls, so a failed
      // Dismiss can enable them again and say why inside the card.
      function reportCardActionResult(s){
        for(const entry of renderedCards){
          if(entry.cv.cardId!==s.cardId){ continue; }
          if(s.ok){ return; }
          for(const control of entry.controls){ control.disabled=false; }
          if(!entry.err){ entry.err=document.createElement('div'); entry.err.className='interaction-error'; entry.body.appendChild(entry.err); }
          entry.err.textContent=s.reason||'Dismiss did not go through.'; entry.err.style.display='block';
        }
      }
      // A card id not seen before in this chat is new: it opens expanded (the host decides) and is scrolled
      // into view without taking focus. The first paint of a chat only records what is there.
      function noteNewCards(chatKey,keepScroll){
        const isFirstPaint=!seenCardIds[chatKey];
        const known=seenCardIds[chatKey]||(seenCardIds[chatKey]={});
        let newest=null;
        for(const entry of renderedCards){
          if(!known[entry.cv.cardId]){
            known[entry.cv.cardId]=true;
            if(!isFirstPaint&&entry.cv.state==='open'){ newest=entry.el; }
          }
        }
        if(!keepScroll&&newest&&newest.scrollIntoView){ newest.scrollIntoView({block:'nearest'}); }
      }
      function renderInteraction(interaction,append){
        if(!append) ic.replaceChildren();
        if(!interaction){ ic.style.display='none'; return; }
        ic.style.display='block';
        const box=document.createElement('div'); box.className='interaction-card';
        ic.appendChild(box);
        const cv=cardViewOf(interaction,'interaction:'+interaction.operationId+':'+interaction.interactionId,'Needs your reply');
        renderInteractionBody(interaction,append,box,cv);
        applyCardChrome(box,cv,interaction.copyText);
      }
      function renderInteractionBody(interaction,append,ic,cv){
        // RC10 item 1: Confirm is being processed and the answers are
        // recorded — a read-only card, no inputs and no buttons, until the
        // resumed round settles the question and it leaves this list.
        if(interaction.readOnly===true||typeof interaction.answeredSummary==='string'){
          // chat1 Step 9: the card keeps every question and the answer given, read-only; its header says
          // "answered: … — resuming". There are no inputs and no buttons.
          const done=document.createElement('div'); done.className='interaction-answered';
          const answerFor={};
          for(const a of (interaction.answers||[])){ answerFor[a.questionId]=a; }
          for(const q of interaction.questions){
            const row=document.createElement('div'); row.className='interaction-question';
            const prompt=document.createElement('div'); prompt.className='interaction-prompt'; prompt.textContent=q.prompt;
            row.appendChild(prompt);
            const given=answerFor[q.questionId];
            const labelOf=(id)=>{ const o=(q.options||[]).find(x=>x.optionId===id); return o?o.label:id; };
            const line=document.createElement('div'); line.className='interaction-answer-given';
            if(!given||given.state!=='answered'){ line.textContent=(interaction.answers&&interaction.answers.length)?'Skipped':'Not answered'; }
            else if(q.kind==='text'){ line.textContent=given.value; }
            else if(q.kind==='singleChoice'){ line.textContent='✓ Chosen: '+labelOf(given.selectedOptionId); }
            else { line.textContent='✓ Chosen: '+(given.selectedOptionIds||[]).map(labelOf).join(', '); }
            row.appendChild(line);
            done.appendChild(row);
          }
          ic.appendChild(done);
          ic.appendChild(buildMsgMeta(interaction.copyText||'',interaction.atLabel,interaction.atTitle));
          return;
        }
        const err=document.createElement('div'); err.className='interaction-error';
        ic.appendChild(err);
        // The heading is left out when the card header already says exactly this.
        if((cv.shortTitle||cv.title)!=='Needs your reply'){
          const title=document.createElement('div'); title.className='interaction-title';
          title.textContent='Needs your reply';
          ic.appendChild(title);
        }
        const priorAnswers={};
        for(const a of (interaction.answers||[])){ priorAnswers[a.questionId]=a; }
        const getters={};
        for(const q of interaction.questions){
          const wrap=document.createElement('div'); wrap.className='interaction-question';
          const label=document.createElement('div'); label.className='interaction-prompt';
          label.textContent=q.prompt+(q.required?' *':' (optional)');
          wrap.appendChild(label);
          if(q.helpText){ const help=document.createElement('div'); help.className='interaction-help'; help.textContent=q.helpText; wrap.appendChild(help); }
          const prior=priorAnswers[q.questionId];
          if(q.kind==='text'){
            const ta=document.createElement('textarea'); ta.rows=2; ta.maxLength=${DEFAULT_TEXT_ANSWER_MAX_LENGTH_V1}; ta.setAttribute('aria-label',q.prompt);
            if(prior && prior.state==='answered') ta.value=prior.value;
            wrap.appendChild(ta);
            getters[q.questionId]=()=>{
              const val=ta.value;
              if(!val){
                if(!q.required) return {questionId:q.questionId,kind:'text',state:'skipped'};
                // A required question can never be submitted as "skipped" —
                // that state is reserved for optional questions. Blank
                // acceptance is derived from "required" only (exactly what
                // textAnswerPolicyV1 derives server-side), never read off
                // q.allowBlank: a historical persisted record's stored value
                // is migration-only data and must not drive runtime UI
                // behaviour. required===true here always means blank is
                // disallowed, so a required question left blank is invalid.
                return null;
              }
              return {questionId:q.questionId,kind:'text',state:'answered',value:val};
            };
          } else if(q.kind==='singleChoice'){
            const groupName='q-'+q.questionId;
            for(const opt of q.options){
              const optWrap=document.createElement('label'); optWrap.className='interaction-option';
              const radio=document.createElement('input'); radio.type='radio'; radio.name=groupName; radio.value=opt.optionId;
              if(prior && prior.state==='answered' && prior.selectedOptionId===opt.optionId) radio.checked=true;
              optWrap.appendChild(radio); optWrap.appendChild(document.createTextNode(' '+opt.label));
              wrap.appendChild(optWrap);
            }
            getters[q.questionId]=()=>{
              const checked=wrap.querySelector('input[name="'+groupName+'"]:checked');
              if(!checked){ return q.required ? null : {questionId:q.questionId,kind:'singleChoice',state:'skipped'}; }
              return {questionId:q.questionId,kind:'singleChoice',state:'answered',selectedOptionId:checked.value};
            };
          } else {
            const priorSelected=new Set(prior && prior.state==='answered' ? prior.selectedOptionIds : []);
            for(const opt of q.options){
              const optWrap=document.createElement('label'); optWrap.className='interaction-option';
              const cb=document.createElement('input'); cb.type='checkbox'; cb.name='q-'+q.questionId; cb.value=opt.optionId;
              if(priorSelected.has(opt.optionId)) cb.checked=true;
              optWrap.appendChild(cb); optWrap.appendChild(document.createTextNode(' '+opt.label));
              wrap.appendChild(optWrap);
            }
            getters[q.questionId]=()=>{
              const checked=[...wrap.querySelectorAll('input[type=checkbox]:checked')].map(el=>el.value);
              if(checked.length===0){ return q.required ? null : {questionId:q.questionId,kind:'multipleChoice',state:'skipped'}; }
              // A non-empty selection must still fall within the question's
              // declared cardinality bounds, whether or not the question is
              // required — an out-of-bounds selection is never "skipped".
              if(checked.length<q.minSelections || checked.length>q.maxSelections){ return null; }
              return {questionId:q.questionId,kind:'multipleChoice',state:'answered',selectedOptionIds:checked};
            };
          }
          ic.appendChild(wrap);
        }
        function collect(){
          const answers=[];
          for(const q of interaction.questions){
            const a=getters[q.questionId]();
            if(a===null){
              const bounds=q.kind==='multipleChoice' ? ' (choose '+q.minSelections+'-'+q.maxSelections+' option(s))' : '';
              err.textContent='Please answer: '+q.prompt+bounds; err.style.display='block'; return null;
            }
            answers.push(a);
          }
          err.style.display='none';
          return answers;
        }
        // ONE commit path. The previous three buttons were 'Save Answers'
        // (submit, do not continue), 'Resume' (submit AND continue) and
        // 'Cancel'. Two of them submitted, so reading the labels literally —
        // save, then resume — submitted twice and failed the second with
        // interactionAlreadySettled. 'Save Answers' also had no user-facing
        // purpose: nothing later consumes a recorded-but-unresumed answer.
        // 'Resume' named the system's concept (an action resuming) rather
        // than the user's (going ahead with a choice).
        const actions=document.createElement('div'); actions.className='interaction-actions';
        const confirmBtn=document.createElement('button'); confirmBtn.type='button'; confirmBtn.textContent='Confirm';
        confirmBtn.addEventListener('click',()=>{
          const answers=collect(); if(!answers) return;
          // Acknowledge the press immediately and make a second one
          // impossible. The absence of any visible change is what caused a
          // user to press again and collect a second failure for answers
          // that had already been recorded correctly.
          confirmBtn.disabled=true; cancelBtn.disabled=true; confirmBtn.textContent='Confirmed';
          v.postMessage({type:'confirmInteraction',operationId:interaction.operationId,interactionId:interaction.interactionId,answers});
        });
        // Escape hatch for "none of these options fit". Deliberately does NOT
        // settle the interaction — it just puts the cursor in the composer so
        // the user can say what they actually want. Settling here would
        // discard a question they are about to answer in prose.
        const chatBtn=document.createElement('button'); chatBtn.type='button'; chatBtn.className='secondary';
        chatBtn.textContent='Answer in chat instead';
        chatBtn.title='Leaves the question open and puts the cursor in the message box, so you can reply in your own words.';
        chatBtn.addEventListener('click',()=>{ const box=document.getElementById('message'); if(box){ box.focus(); } });
        const cancelBtn=document.createElement('button'); cancelBtn.type='button'; cancelBtn.className='ensemble-dismiss'; cancelBtn.textContent='Dismiss';
        // The label alone never said what it discards; the handler settles the
        // interaction as cancelled, so the action that asked does not proceed.
        cancelBtn.title='Dismisses this question without answering. The action that asked it will not continue.';
        cancelBtn.addEventListener('click',()=>{
          // Disabled until the host says how it went: a failed Dismiss enables these again with the reason.
          cancelBtn.disabled=true; confirmBtn.disabled=true; chatBtn.disabled=true;
          v.postMessage({type:'cancelInteraction',operationId:interaction.operationId,interactionId:interaction.interactionId});
        });
        // bugs5 Step 5: Dismiss first (left), then the action button after it, as in AI Models.
        actions.appendChild(cancelBtn); actions.appendChild(chatBtn); actions.appendChild(confirmBtn);
        ic.appendChild(actions);
        ic.appendChild(buildMsgMeta(interaction.copyText||'',interaction.atLabel,interaction.atTitle));
        ic.cardControls=[cancelBtn,chatBtn,confirmBtn];
        // chat1 Step 14: a new card is scrolled into view (noteNewCards), and nothing here takes focus.
      }
      function renderInteractions(interactions){
        if(!interactions || !interactions.length){ renderInteraction(undefined,false); return; }
        for(let index=0;index<interactions.length;index++){
          renderInteraction(interactions[index],index>0);
        }
      }
      // RC3 item 5: the open-items form. Every open plan item with its reason,
      // three choices and a note; ONE Apply posts every answer. Nothing is
      // disabled on press: a rejected Apply repaints with the owner's
      // selections restored (captureDrafts/restoreDrafts), and the host
      // ignores a repeat submit of an already-applied form.
      function renderOpenPlanItemsForms(forms){
        if(!forms || !forms.length) return;
        ic.style.display='block';
        for(const form of forms){
          const box=document.createElement('div'); box.className='interaction-question';
          const formView=cardViewOf(form,'form:'+form.formId,'Decide the open plan items');
          const formText=form.items.map((item)=>item.itemText+' '+(item.reason||'')).join(' ');
          if((formView.shortTitle||formView.title)!=='Decide the open plan items'){
            const title=document.createElement('div'); title.className='interaction-title';
            title.textContent='Decide the open plan items';
            box.appendChild(title);
          }
          if(form.readOnly===true){
            // chat1 Step 9: a settled form keeps its items and reasons, read-only; the header says how it ended.
            for(const item of form.items){
              const row=document.createElement('div'); row.className='interaction-question';
              const label=document.createElement('div'); label.className='interaction-prompt'; label.textContent=item.itemText;
              row.appendChild(label);
              if(item.reason){ const help=document.createElement('div'); help.className='interaction-help'; help.textContent='Reason from the round: '+item.reason; row.appendChild(help); }
              box.appendChild(row);
            }
            applyCardChrome(box,formView,formText);
            ic.appendChild(box);
            continue;
          }
          const intro=document.createElement('div'); intro.className='interaction-help';
          intro.textContent='Choose what to do with each item. Items left open stay open. Nothing is written until you press Apply.';
          box.appendChild(intro);
          const rows=[];
          // bugs4 item 27: one control sets every row at once; each row can still be adjusted after.
          if(form.items.length>1){
            const bulk=document.createElement('div'); bulk.className='interaction-help';
            const bulkLabel=document.createElement('label');
            bulkLabel.appendChild(document.createTextNode('Set all to: '));
            const bulkSelect=document.createElement('select');
            bulkSelect.setAttribute('aria-label','Set every item to the same choice');
            for(const opt of [['','Choose…'],['tick','I did it — tick it'],['exclude','Exclude'],['leave','Leave open']]){
              const o=document.createElement('option'); o.value=opt[0]; o.textContent=opt[1]; bulkSelect.appendChild(o);
            }
            bulkSelect.addEventListener('change',()=>{
              const choice=bulkSelect.value;
              if(!choice) return;
              for(const r of rows){ for(const k of Object.keys(r.radios)){ r.radios[k].checked=(k===choice); } }
            });
            bulkLabel.appendChild(bulkSelect); bulk.appendChild(bulkLabel); box.appendChild(bulk);
          }
          form.items.forEach((item,index)=>{
            const row=document.createElement('div'); row.className='interaction-question';
            const label=document.createElement('div'); label.className='interaction-prompt';
            label.textContent=item.itemText;
            row.appendChild(label);
            if(item.reason){
              const help=document.createElement('div'); help.className='interaction-help';
              help.textContent='Reason from the round: '+item.reason;
              row.appendChild(help);
            }
            const name='opf-'+form.formId+'-'+item.itemId;
            const radios={};
            for(const choice of [['exclude','Exclude'],['tick','I did it — tick it'],['leave','Leave open']]){
              const lab=document.createElement('label'); lab.style.display='block';
              const r=document.createElement('input'); r.type='radio'; r.name=name; r.value=choice[0];
              if(choice[0]==='leave') r.checked=true;
              radios[choice[0]]=r;
              const span=document.createElement('span'); span.textContent=' '+choice[1];
              lab.appendChild(r); lab.appendChild(span); row.appendChild(lab);
            }
            const ta=document.createElement('textarea'); ta.rows=2; ta.maxLength=${DEFAULT_TEXT_ANSWER_MAX_LENGTH_V1};
            ta.setAttribute('aria-label','Reason to exclude item '+(index+1)+': '+item.itemText);
            ta.placeholder='Reason (needed to exclude; not saved when ticked)';
            ta.value=item.reason||''; ta.setAttribute('data-prefill','1'); ta.setAttribute('data-prefill-text',ta.value);
            row.appendChild(ta);
            box.appendChild(row);
            rows.push({itemId:item.itemId,radios,ta});
          });
          const actions=document.createElement('div'); actions.className='interaction-actions';
          const apply=document.createElement('button'); apply.type='button'; apply.textContent='Apply';
          apply.title='Writes every answer to plan-final.md in one step. Items left open stay open.';
          apply.addEventListener('click',()=>{
            const answers=rows.map((r)=>({itemId:r.itemId,choice:r.radios.exclude.checked?'exclude':(r.radios.tick.checked?'tick':'leave'),note:r.ta.value}));
            v.postMessage({type:'submitOpenPlanItemsForm',formId:form.formId,answers});
          });
          const dismiss=document.createElement('button'); dismiss.type='button'; dismiss.className='ensemble-dismiss'; dismiss.textContent='Dismiss';
          dismiss.title='Close without applying answers; nothing runs and task.md is unchanged.';
          dismiss.addEventListener('click',()=>{ apply.disabled=true; dismiss.disabled=true; v.postMessage({type:'dismissOpenPlanItemsForm',formId:form.formId}); });
          // bugs5 Step 5: Dismiss first (left), then the action button after it.
          actions.appendChild(dismiss); actions.appendChild(apply); box.appendChild(actions);
          box.cardControls=[dismiss,apply];
          applyCardChrome(box,formView,formText);
          ic.appendChild(box);
        }
      }
      // Renders every pending WorkflowDecisionV1 for this task/stage as an
      // explained choice: what happened, why the user is needed, evidence
      // (case-4 decisions), enumerated options each with its own consequence
      // text and a destructive flag, a recommendation (or explicit "no
      // basis"), and ONE Confirm button per card — the same single-commit-
      // path and acknowledge-on-press rules renderInteraction above applies
      // to structured questions, so the two decision surfaces do not diverge.
      // A re-render rebuilds every card from persisted state, which knows
      // nothing about a choice the user has made but not yet confirmed. Any
      // running operation's progress triggers a re-render every few seconds,
      // so an unconfirmed radio choice, checkbox or typed reply vanished
      // before the user could press Confirm (RC1, 2026-09-27). Capture those
      // drafts before a same-conversation rebuild and put them back after.
      // Matched by group name and value (radios, checkboxes) or aria-label
      // (text replies), never by position, so a card that went away simply
      // has nothing to restore. Disabled controls are left alone.
      function draftControls(){
        return [...m.querySelectorAll('input,textarea'),...dc.querySelectorAll('input,textarea'),...ic.querySelectorAll('input,textarea')];
      }
      function captureDrafts(){
        const checked=[]; const texts=[];
        for(const el of draftControls()){
          if(el.disabled) continue;
          if((el.type==='radio'||el.type==='checkbox')&&el.name&&el.checked){ checked.push({type:el.type,name:el.name,value:el.value}); }
          else if(el.tagName==='TEXTAREA'&&(el.value||el.getAttribute('data-prefill')==='1')&&el.getAttribute('aria-label')){ texts.push({label:el.getAttribute('aria-label'),value:el.value,typed:el.value!==(el.getAttribute('data-prefill-text')||'')}); }
        }
        const unchecked=[];
        for(const el of draftControls()){
          if(!el.disabled&&el.type==='checkbox'&&el.name&&!el.checked){ unchecked.push({name:el.name,value:el.value}); }
        }
        return {checked,unchecked,texts};
      }
      function restoreDrafts(d){
        const controls=draftControls();
        for(const saved of d.checked){
          for(const el of controls){
            if(!el.disabled&&el.type===saved.type&&el.name===saved.name&&el.value===saved.value){ el.checked=true; }
          }
        }
        for(const saved of d.unchecked){
          for(const el of controls){
            if(!el.disabled&&el.type==='checkbox'&&el.name===saved.name&&el.value===saved.value){ el.checked=false; }
          }
        }
        for(const saved of d.texts){
          for(const el of controls){
            if(!el.disabled&&el.tagName==='TEXTAREA'&&(!el.value||el.getAttribute('data-prefill')==='1')&&el.getAttribute('aria-label')===saved.label){ el.value=saved.value; }
          }
        }
      }
      function renderDecisions(decisions,container){
        const root=container||dc;
        root.replaceChildren();
        if(!decisions || !decisions.length){ root.style.display='none'; return; }
        root.style.display='block';
        for(const dcs of decisions){
          const card=document.createElement('div'); card.className='decision-card'+(dcs.isGating?' decision-card-gating':'');
          card.setAttribute('data-decision-id',dcs.decisionId);
          const cv=cardViewOf(dcs,dcs.decisionId,dcs.headingText||'Decision needed');
          const finished=cv.state!=='open';
          if(dcs.trimmed){
            // The store keeps the newest 200 finished records; an older one is a collapsed one-line card.
            const gone=document.createElement('div'); gone.className='interaction-help';
            gone.textContent='This card is finished. Its details are no longer kept.';
            card.appendChild(gone);
            applyCardChrome(card,cv,'');
            root.appendChild(card);
            continue;
          }
          const err=document.createElement('div'); err.className='interaction-error';
          card.appendChild(err);
          const heading=dcs.headingText||((dcs.isBlockingDecision!==false)?'Decision needed':'Optional');
          if(heading!==(cv.shortTitle||cv.title)){
            const title=document.createElement('div'); title.className='interaction-title';
            title.textContent=heading;
            card.appendChild(title);
          }
          const what=document.createElement('div'); what.className='interaction-prompt';
          what.textContent=dcs.whatHappened;
          card.appendChild(what);
          const why=document.createElement('div'); why.className='decision-why';
          why.textContent=dcs.whyUserNeeded;
          card.appendChild(why);
          if(dcs.evidence && dcs.evidence.length){
            const evWrap=document.createElement('div'); evWrap.className='decision-evidence';
            const evTitle=document.createElement('div'); evTitle.className='decision-evidence-title'; evTitle.textContent='Evidence';
            evWrap.appendChild(evTitle);
            for(const ev of dcs.evidence){
              if(ev.label==='Details'){
                // Technical identifiers (pids, host ids, claim paths) stay behind a collapsed toggle.
                const tech=document.createElement('details');
                const techSummary=document.createElement('summary'); techSummary.textContent='Details';
                tech.appendChild(techSummary);
                const techText=document.createElement('div'); techText.textContent=ev.detail;
                tech.appendChild(techText);
                evWrap.appendChild(tech);
                continue;
              }
              const line=document.createElement('div'); line.textContent=ev.label+': '+ev.detail;
              if(ev.openFilePath){ const open=document.createElement('button'); open.type='button'; open.textContent='Open run log'; open.addEventListener('click',()=>v.postMessage({type:'openDecisionEvidence',filePath:ev.openFilePath})); line.appendChild(open); }
              evWrap.appendChild(line);
            }
            card.appendChild(evWrap);
          }
          const groupName='decision-'+dcs.decisionId;
          const radios=[];
          for(const opt of dcs.options){
            if(finished){
              // chat1 Step 11: a finished card keeps every option, read-only, with the chosen one marked.
              const ro=document.createElement('div'); ro.className='decision-option decision-option-readonly';
              const roLabel=document.createElement('span');
              roLabel.textContent=opt.label+(dcs.resolvedOptionId===opt.optionId?' ✓ Chosen':'');
              ro.appendChild(roLabel);
              if(opt.destructive){ ro.appendChild(document.createTextNode(' ')); const warn=document.createElement('span'); warn.className='decision-option-destructive'; warn.textContent='⚠ irreversible'; ro.appendChild(warn); }
              const roConsequence=document.createElement('div'); roConsequence.className='decision-option-consequence'; roConsequence.textContent=opt.consequence;
              ro.appendChild(roConsequence);
              card.appendChild(ro);
              continue;
            }
            const optWrap=document.createElement('label'); optWrap.className='decision-option'+(opt.disabled?' decision-option-disabled':'');
            const radio=document.createElement('input'); radio.type='radio'; radio.name=groupName; radio.value=opt.optionId;
            if(opt.disabled){ radio.disabled=true; }
            radios.push(radio);
            optWrap.appendChild(radio);
            // A disabled option is never the recommendation — enforced at
            // creation time (createWorkflowDecisionV1) — so this branch is
            // unreachable for a disabled option, kept as belt-and-suspenders.
            const isRecommended=!opt.disabled && dcs.recommendation.kind==='option' && dcs.recommendation.optionId===opt.optionId;
            const labelText=document.createElement('span');
            labelText.textContent=' '+opt.label+(isRecommended?' (Recommended)':'');
            if(opt.destructive){ labelText.appendChild(document.createTextNode(' ')); const warn=document.createElement('span'); warn.className='decision-option-destructive'; warn.textContent='⚠ irreversible'; labelText.appendChild(warn); }
            optWrap.appendChild(labelText);
            const consequence=document.createElement('div'); consequence.className='decision-option-consequence';
            consequence.textContent=opt.consequence;
            optWrap.appendChild(consequence);
            if(opt.disabled){
              const why=document.createElement('div'); why.className='decision-option-disabled-reason';
              why.textContent='Unavailable — '+(opt.disabledReason||'this option cannot run right now')+'.';
              optWrap.appendChild(why);
            }
            card.appendChild(optWrap);
          }
          const rec=document.createElement('div'); rec.className='decision-recommendation';
          if(dcs.recommendation.kind==='option'){
            const recOpt=dcs.options.find(o=>o.optionId===dcs.recommendation.optionId);
            rec.textContent='Recommendation: '+(recOpt?recOpt.label:dcs.recommendation.optionId)+' — '+dcs.recommendation.reasoning;
          } else {
            rec.textContent='No recommendation: '+dcs.recommendation.reasoning;
          }
          card.appendChild(rec);
          // Whether resolving this decision actually unblocks the task —
          // pre-rendered host-side (chatView.ts) via the shared hand-off
          // contract, including its "not recorded" fallback for records
          // that predate this metadata.
          const gating=document.createElement('div'); gating.className='decision-gating'+(dcs.isGating?' decision-gating-active':'');
          gating.textContent=dcs.gatingLine;
          card.appendChild(gating);
          if(finished){
            // No radios, no Confirm, no Dismiss: the outcome line, then the copy and time row.
            const closedNote=document.createElement('div'); closedNote.className='decision-closed-note'; closedNote.textContent='Outcome: '+cv.outcome;
            card.appendChild(closedNote);
            card.appendChild(buildMsgMeta(dcs.copyText||'',dcs.atLabel,dcs.atTitle));
            applyCardChrome(card,cv,dcs.copyText);
            root.appendChild(card);
            continue;
          }
          // Paused-answer sequencing (task PART 5, verified against
          // workflowDecisionStoreV1.ts's resolve(): it never reads task-pause
          // state, so a decision is always retained and its effect always
          // dispatched immediately, whether the task is paused or active).
          // Stated at the point of asking, for every decision, rather than
          // left for the user to discover after answering. Worded to avoid
          // two overclaims a reviewer caught in an earlier draft: (1) the
          // dispatched command can still refuse on its own terms — recording
          // your choice is not a promise the action succeeds — and (2)
          // recording an answer does not itself resume a paused task unless
          // the option's own effect does so, which is what the "Unblocks"
          // line right above already states per-decision.
          const pausedNote=document.createElement('div'); pausedNote.className='decision-paused-note';
          pausedNote.textContent='Your choice is recorded immediately, whether the task is paused or active. The action it runs can still refuse on its own terms, and recording your choice does not by itself resume the task — see "Unblocks" above.';
          card.appendChild(pausedNote);
          if(dcs.waitingNote){
            const waitingNote=document.createElement('div'); waitingNote.className='decision-paused-note';
            waitingNote.textContent=dcs.waitingNote;
            card.appendChild(waitingNote);
          }
          const actions=document.createElement('div'); actions.className='interaction-actions';
          const confirmBtn=document.createElement('button'); confirmBtn.type='button'; confirmBtn.textContent='Confirm';
          confirmBtn.addEventListener('click',()=>{
            const checked=radios.find(r=>r.checked);
            if(!checked){ err.textContent='Please choose an option.'; err.style.display='block'; return; }
            err.style.display='none';
            // Acknowledge the press immediately and make a second one
            // impossible — the same rule PART 0 established for structured
            // questions, for the same reason: silence after a click is what
            // caused a double press before.
            confirmBtn.disabled=true; confirmBtn.textContent='Confirmed';
            for(const r of radios){ r.disabled=true; }
            v.postMessage({type:'resolveWorkflowDecision',decisionId:dcs.decisionId,optionId:checked.value});
          });
          // bugs3 Step 8: every pending card can be dismissed as a fallback.
          // It records who and when, dispatches nothing and leaves task.md alone.
          const dismissBtn=document.createElement('button'); dismissBtn.type='button'; dismissBtn.className='ensemble-dismiss'; dismissBtn.textContent='Dismiss';
          dismissBtn.title=dcs.dismissTitle||'Close this card without choosing. Nothing runs and task.md is not changed.';
          dismissBtn.addEventListener('click',()=>{
            confirmBtn.disabled=true; dismissBtn.disabled=true;
            for(const r of radios){ r.disabled=true; }
            v.postMessage({type:'resolveWorkflowDecision',decisionId:dcs.decisionId,optionId:'__dismiss__'});
          });
          // bugs5 Step 5: Dismiss first (left), then the action button after it.
          actions.appendChild(dismissBtn);
          actions.appendChild(confirmBtn);
          card.appendChild(actions);
          card.appendChild(buildMsgMeta(dcs.copyText||'',dcs.atLabel,dcs.atTitle));
          card.cardControls=[dismissBtn,confirmBtn,...radios.filter(r=>!r.disabled)];
          applyCardChrome(card,cv,dcs.copyText);
          root.appendChild(card);
        }
      }
      window.addEventListener('message', event=>{
        const s=event.data;
        // chat1 Step 6: a progress tick repaints only the strip, never the conversation.
        if(s.type==='runStrip'){renderStrip(s.runStrip||null,lastWaiting,lastWaitingSource);return;}
        // chat1 Step 15: how a Dismiss went. On failure the card's controls come back with the reason.
        if(s.type==='cardActionResult'){reportCardActionResult(s);return;}
        // Scroll to a card that just revealed this view. Never focuses anything:
        // scrollIntoView moves the viewport only. Retried briefly because the
        // card may not be painted yet when the message arrives.
        if(s.type==='scrollToDecision'){
          let tries=0;
          const seek=()=>{
            const found=Array.from(document.querySelectorAll('.decision-card')).find(c=>c.getAttribute('data-decision-id')===s.decisionId);
            if(found){ found.scrollIntoView({block:'nearest'}); return; }
            tries+=1;
            if(tries<10){ setTimeout(seek,200); }
          };
          seek();
          return;
        }
        // String.fromCharCode(10) rather than a backslash escape: this whole
        // script is emitted from a TypeScript template literal, where such an
        // escape becomes a REAL line break inside the single-quoted JS string
        // it sits in. That is a syntax error, it stops the entire panel script
        // parsing, and the panel then installs no listener at all: every
        // conversation sits on the loading placeholder for ever, with nothing
        // logged anywhere (2026-09-18). Escapes are banned in here for the
        // same reason, comments included.
        // A message that could not be sent is handed back here. When the box
        // already holds something the user typed during the wait, the two are
        // separated by a visible marker: merging them silently produced one
        // mashed-up message that the next press of Send posted as it stood
        // (verification review, 2026-09-18).
        if(s.type==='restoreDraft'){
          const mark='--- below: a message that could not be sent ---';
          const typed=i.value;
          // Whitespace is not something the user wants kept, and a second
          // failed send must not stack a second marker (nor make the first
          // one's wording false about what sits above it).
          if(typed.trim()===''){i.value=s.text;}
          else if(typed.indexOf(mark)>=0){i.value=typed+String.fromCharCode(10)+s.text;}
          else{i.value=typed+String.fromCharCode(10)+mark+String.fromCharCode(10)+s.text;}
          i.focus();return;
        }
        // A failed paint is a BANNER over whatever is already on screen, not a
        // new state: the empty state it used to send removed the transcript,
        // the waiting banner and any pending decision card, so a round that was
        // waiting on an answer could no longer be answered from here
        // (verification review, 2026-09-18).
        if(s.type==='renderFailed'){
          const failedKey=targetKey(s.target);
          setSyncNotice(s.syncNotice);
          if(failedKey!==currentKey){
            keepDrafts();
            // Nothing on screen belongs to the conversation that failed: this
            // is either the first paint (the panel is still showing the
            // loading placeholder) or a switch to another task whose paint
            // failed. Leaving the PREVIOUS task's transcript under this
            // banner was worse than the empty state it replaced — Send and
            // every Reply control post to the new target, so the user would
            // have been answering task B while reading task A
            // (verification review, 2026-09-18).
            m.replaceChildren();dc.replaceChildren();dc.style.display='none';renderInteractions([]);renderStageNav(undefined);
            renderedCards=[];rows=[];searchOpened=[];applyRowFilter();
            en.textContent='';en.style.display='none';
            renderStrip(null,false,undefined);
            c.textContent=s.label??'Chat';
            currentKey=failedKey;
            e.textContent=s.unpaintedMessage??s.errorMessage??'';
          }else{
            e.textContent=s.errorMessage??'';
          }
          e.style.display=e.textContent?'block':'none';return;
        }
        if(s.type==='paneFilter'){ setPaneFilter(s.paneFilter); syncSearchBox(s.searchEdit); return; }
        if(s.type==='focusSearch'){ box.focus(); box.select(); return; }
        if(s.type==='syncNotice'){ setSyncNotice(s.syncNotice); return; }
        if(s.type!=='state')return;
        const nextKey=targetKey(s.target);
        const switchedChat=nextKey!==currentKey;
        if(switchedChat){ keepDrafts(); }
        const drafts=switchedChat?leftDrafts[nextKey]:captureDrafts();
        if(s.paneFilter){ paneFilter=s.paneFilter; syncSearchBox(s.searchEdit); }
        if(switchedChat){ scrollBeforeSearch=null; }
        const searching=isSearching();
        const stick=!switchedChat&&!searching&&isNearBottom();
        // After the measure above: a headline that comes up makes the page taller.
        setSyncNotice(s.syncNotice);
        rows=[]; searchOpened=[];
        c.textContent=s.label??'No chat available yet.';
        sn.style.display=(s.target&&s.target.kind!=='global')?'block':'none';
        renderStageNav(s.stageNav,s.target);
        function renderMessage(x){
          const row=document.createElement('div');row.className='msg-row';
          const meta=buildMsgMeta(x.text,x.atLabel,x.atTitle);
          // A card's own header says what it is, so only a plain message gets a name.
          if(!x.card){ const name=document.createElement('div');name.className='msg-name';name.textContent=x.role==='user'?'You':'Ensemble';row.appendChild(name); }
          const d=document.createElement('div');d.className=x.role==='user'?'msg msg-user':'msg msg-agent';
          const pendingNote=x.endingPendingReconciliation?' — ending pending reconciliation':'';
          if(x.blocks){
            d.className+=' msg-rich';
            appendBlocks(d,x.blocks);
            if(pendingNote){ const note=document.createElement('p');note.textContent=pendingNote;d.appendChild(note); }
          }else{ d.textContent=x.text+pendingNote; }
          row.appendChild(d);row.appendChild(meta);
          // Part 10 item 13e: a pending legacy question's OWN bound reply
          // control — never the shared send box below, which must not be
          // interpreted as an answer. Two simultaneously pending questions
          // each render their own control here, scoped by the question's own
          // stable id (falling back to its at/timestamp value only for a
          // question persisted before the id field existed).
          if(x.role==='question'&&x.awaitingAnswer){
            // Part 10 item 13e: a pending legacy question's OWN bound
            // free-text reply control — never the shared send box below,
            // which must not be interpreted as an answer. An enumerated
            // choice now goes through a singleChoice interaction
            // (renderInteraction below), not this free-text-only control.
            const replyWrap=document.createElement('div');replyWrap.className='question-reply';
            const replyTitle=document.createElement('div');replyTitle.className='interaction-title';replyTitle.textContent='Needs your reply';
            replyWrap.appendChild(replyTitle);
            const replyErr=document.createElement('div');replyErr.className='interaction-error';replyWrap.appendChild(replyErr);
            const ta=document.createElement('textarea');ta.rows=2;ta.setAttribute('aria-label','Reply to: '+x.text);
            replyWrap.appendChild(ta);
            const actions=document.createElement('div');actions.className='interaction-actions';
            const sendBtn=document.createElement('button');sendBtn.type='button';sendBtn.textContent='Reply';
            sendBtn.addEventListener('click',()=>{
              const val=ta.value.trim();
              if(!val){ replyErr.textContent='Please enter a reply.'; replyErr.style.display='block'; return; }
              replyErr.style.display='none';
              sendBtn.disabled=true;sendBtn.textContent='Sent';ta.disabled=true;
              v.postMessage({type:'answerQuestion',questionAt:x.id??x.at,text:val});
            });
            // bugs3 Step 8: every pending card can be dismissed. Dismissing
            // records the dismissal, runs nothing and writes nothing to task.md.
            const dismissBtn=document.createElement('button');dismissBtn.type='button';dismissBtn.className='ensemble-dismiss';dismissBtn.textContent='Dismiss';
            dismissBtn.title='Close this question without answering. Nothing runs and task.md is not changed.';
            dismissBtn.addEventListener('click',()=>{
              dismissBtn.disabled=true;sendBtn.disabled=true;ta.disabled=true;
              v.postMessage({type:'dismissQuestion',questionAt:x.id??x.at});
            });
            // bugs5 Step 5: Dismiss first (left), then the action button after it.
            actions.appendChild(dismissBtn);
            actions.appendChild(sendBtn);
            replyWrap.appendChild(actions);
            row.appendChild(replyWrap);
            row.cardControls=[dismissBtn,sendBtn,ta];
          }
          if(x.role==='question'&&x.settlementLine){
            const closedNote=document.createElement('div');closedNote.className='msg msg-agent';closedNote.textContent=x.settlementLine;
            row.appendChild(closedNote);
          }
          // chat1 Step 12: an open question and a finished one share the card header.
          if(x.card){ applyCardChrome(row,x.card,x.text); }
          else {
            // The name is left out of the search, so "you" does not find every message you sent.
            const words=()=>Array.from(row.children).filter(part=>part.className!=='msg-name').map(textOf).join(' ');
            rows.push({el:row,toggle:null,head:words,text:words});
          }
          return row;
        }
        m.replaceChildren();
        dc.replaceChildren();dc.style.display='none';
        renderedCards=[];
        for(const item of (s.timeline||s.entries.map(value=>({type:'message',value})))){
          if(item.type==='decision'){
            const decisionWrap=document.createElement('div');decisionWrap.className='timeline-decision';
            renderDecisions([item.value],decisionWrap);m.appendChild(decisionWrap);
          }else if(item.type==='statusGroup'){
            // Ensemble's own status lines arrive only inside these, collapsed.
            m.appendChild(renderStatusGroup(item.value));
          }else{
            m.appendChild(renderMessage(item.value));
          }
        }
        renderInteractions(s.interactions);
        renderOpenPlanItemsForms(s.openPlanItemsForms);
        if(drafts){ restoreDrafts(drafts); }
        // A repaint keeps the search and the filter, without scrolling.
        applyRowFilter();
        en.textContent=s.emptyNotice??'';en.style.display=s.emptyNotice?'block':'none';
        e.textContent=s.errorMessage??'';e.style.display=s.errorMessage?'block':'none';
        renderStrip(s.runStrip||null,!!s.waitingForUser,s.waitingForUserSource);
        // RC3 item 8: Send is disabled only while THIS panel's own task is
        // busy (never while waiting for an answer in this chat, and never
        // for the Global Assistant, which is not tied to one task's run
        // lock) — s.busy is already false whenever s.waitingForUser is true
        // (see the busy derivation server-side), so no separate check is
        // needed here.
        const sendDisabled = !!s.busy && !(s.target && s.target.kind==='global');
        sb.disabled = sendDisabled;
        if(sendDisabled){ sr.textContent='Available when '+(s.busyLabel||'the current action')+' finishes'; sr.style.display='inline'; }
        else{ sr.textContent=''; sr.style.display='none'; }
        currentKey=nextKey;
        requestAnimationFrame(()=>{
          if(stick){window.scrollTo(0,document.documentElement.scrollHeight);}
          else if(switchedChat&&Object.prototype.hasOwnProperty.call(scrollPositions,nextKey)){window.scrollTo(0,scrollPositions[nextKey]);}
          else if(switchedChat){window.scrollTo(0,document.documentElement.scrollHeight);}
          noteNewCards(nextKey,searching);
        });
      });
      f.addEventListener('submit',e=>{e.preventDefault();if(sb.disabled){return;}v.postMessage({type:'send',text:i.value});i.value='';});
      i.addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){e.preventDefault();if(!sb.disabled){f.requestSubmit();}}else if(e.key==='Escape'){i.blur();}});
      v.postMessage({type:'ready'});</script>
    </body></html>`;
  }
}
