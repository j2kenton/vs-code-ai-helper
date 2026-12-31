import * as vscode from "vscode";
import * as path from "path";
import { resolveEnsembleHostRoleV1, VIEWER_HOST_REFUSAL_MESSAGE_V1 } from "./state/hostRoleV1";
import type { TaskActionOutcomeV1 } from "./types/taskActionOutcomeV1";
import { allocateHostRelayIdV1, createHostRelayV1, HOST_RELAY_DIRNAME_V1, HostRelayRequestV1 } from "./services/hostRelayV1";
import { consumeSendAcceptedV1 } from "./commands/chatWithStage";
import {
  createAdmissionHeldNotifierV1,
  releaseStuckAdmissionMarkers,
  registerHeldAdmissionMarkerCommandsV1,
} from "./commands/releaseStuckAdmissionMarkers";
import {
  configureViewerCommandForwarderV1,
  decodeRelayedCommandArgV1,
  isTasklessRelayCommandV1,
  planRelayedInvocationV1,
  RELAYABLE_COMMAND_IDS_V1,
  WRITE_COMMIT_MESSAGE_COMMAND_V1,
  type ViewerForwardResultV1,
} from "./services/viewerForwardingV1";
import {
  filterDecisionsOfLiveTasksV1,
  createMirroredDecisionsMementoV1,
  HOST_DECISIONS_MIRROR_FILENAME_V1,
  liveMirroredDecisionsV1,
  readRunnerDecisionsSnapshotV1,
  writeRunnerDecisionsSnapshotV1,
} from "./services/hostDecisionMirrorV1";
import { runUnattendedV1 } from "./state/unattendedExecutionV1";
import {
  notifyWorkflowDecisionsChangedV1,
  WORKFLOW_DECISIONS_STORAGE_KEY_V1,
  WorkflowDecisionStoreV1,
} from "./state/workflowDecisionStoreV1";
import {
  describeRunnerActivityV1,
  HOST_OPERATIONS_MIRROR_FILENAME_V1,
  isRunnerReportingV1,
  liveMirroredOperationsV1,
  readRunnerOperationsSnapshotV1,
  runnerActivationIdV1,
  RUNNER_OPERATIONS_STALE_MS_V1,
  RUNNER_OPERATIONS_HEARTBEAT_MS_V1,
  writeRunnerOperationsSnapshotV1,
} from "./services/hostOperationsMirrorV1";
import {
  appendMirroredNotificationV1,
  createNotificationMirrorTailV1,
  HOST_NOTIFICATION_MIRROR_FILENAME_V1,
} from "./services/hostNotificationMirrorV1";
import { notifyChatHistoryChangedExternallyV1, settleChatInteraction } from "./utils/chatHistoryStore";
import {
  acquireWorkAdmissionV1,
  authorizeWorkAdmissionHandoffV1,
  createSafeAdmissionReleaseStateV1,
  requestSafeAdmissionReleaseV1,
  revokeWorkAdmissionHandoffV1,
  trySafeAdmissionReleaseV1,
  WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1,
  recordAdmissionReleaseTriggerV1,
  currentAdmissionClaimIdForTaskV1,
} from "./state/workAdmissionV1";
import { describeWorkAdmissionRefusalForUserV1 } from "./utils/busyAdmissionTextV1";
import { CHAT_HISTORY_FILENAME } from "./utils/chatHistoryConstants";
import {
  notificationTaskDisplayNameV1,
  formatNotificationTaskLabelV1,
  formatTaskNameForDisplay,
} from "./utils/notificationTaskContextV1";
// Side-effect only: registers `effectivePauseStatusV1.ts`'s pause-revocation
// cleanup hook with `workAdmissionV1.ts` (2026-09-11 review completion
// blocker `dceb2646...-2`). No other production module reaches this file yet
// (plan step 13's full consumer audit is separate, later work), so without
// this import the hook is never registered and a completed revocation
// barrier never cleans up the stale `task-progress.json` pause fields it left
// behind — see both modules' doc comments for the full wiring rationale.
import "./state/effectivePauseStatusV1";
import { registerStartNewTaskCommand } from "./commands/startNewTask";
import { TaskCreationStartupReconcilerV1 } from "./state/taskCreationStartupReconcilerV1";
import { registerResumeTaskCommand, resumePausedTask } from "./commands/resumeTask";
import { registerRoundGitInterferenceCommandV1 } from "./commands/roundGitInterferenceV1";
import {
  registerGeneratePlanWithAICommand,
  resumeGeneratePlanInteractionV1,
} from "./commands/generatePlanWithAI";
import { GENERATE_PLAN_ACTION_KEY_V1 } from "./actions/rows/generatePlanRowV1";
import { DRAFT_ACTION_KEY_V1 } from "./actions/rows/draftRowV1";
import { GENERATE_IMPLEMENTATION_ACTION_KEY_V1 } from "./actions/rows/generateImplementationRowV1";
import { REVIEW_ACTION_KEY_V1 } from "./actions/rows/reviewRowV1";
import { APPLY_REVIEW_ACTION_KEY_V1 } from "./actions/rows/applyReviewRowV1";
import { CHAT_SEND_ACTION_KEY_V1 } from "./actions/rows/chatSendRowV1";
import { COMMIT_PUSH_METADATA_ACTION_KEY_V1 } from "./actions/rows/commitPushMetadataRowV1";
import {
  registerReviewActionCommands,
  resumeGenerateImplementationInteractionV1,
  resumeReviewInteractionV1,
  resumeApplyReviewInteractionV1,
} from "./commands/reviewActions";
import { registerSetTaskStageCommand } from "./commands/setTaskStage";
import { registerViewArtifactCommands } from "./commands/viewArtifacts";
import { registerOpenRetainedPromptCommand } from "./commands/openRetainedPromptV1";
import { registerOpenPlanNonGoalsCommand } from "./commands/openPlanNonGoalsV1";
import { registerDecideOpenPlanItemsCommandV1 } from "./commands/decideOpenPlanItemsV1";
import { registerOwnerTestRunCommandsV1 } from "./commands/ownerTestRunCardV1";
import { registerOwnerPlanDecisionCommandV1 } from "./commands/ownerPlanDecisionCommandV1";
import { registerPartialScopeDecisionCommandV1 } from "./commands/partialScopeDecisionV1";
import { registerEnablePublishBackupCommandV1 } from "./commands/enablePublishBackupV1";
import { registerAcceptPlanItemNarrowingCommandV1 } from "./commands/acceptPlanItemNarrowingV1";
import {
  registerDraftTaskWithAICommand,
  resumeDraftInteractionV1,
} from "./commands/draftTaskWithAI";
import { resumeChatSendInteractionV1, validateChatSendV1 } from "./commands/chatWithStage";
import { resumeCommitPushMetadataInteractionV1 } from "./commands/commitAndPushTask";
import {
  isEditPreflightActionKeyV1,
  resumeEditPreflightInteractionV1,
} from "./commands/runEditActionV1";
import { registerApplyCurrentStageActionCommand } from "./commands/applyCurrentStageAction";
import { registerGoToReviewAndApplyCommandV1 } from "./commands/goToReviewAndApplyV1";
import { registerRetryReviewWithBackupCommandV1 } from "./commands/retryReviewWithBackupV1";
import { registerRerunReviewAfterUnchangedTreeCardCommandV1 } from "./commands/rerunReviewAfterUnchangedTreeCardV1";
import { registerOpenAndStartNewTaskCommand } from "./commands/openAndStartNewTask";
import { registerReviewCurrentTaskCommand } from "./commands/reviewCurrentTask";
import { registerFastForwardCurrentTaskReviewCommand } from "./commands/fastForwardCurrentTaskReview";
import { registerRecoverLastAiResponseCommand } from "./commands/recoverLastAiResponse";
import { registerPauseTaskCommand } from "./commands/pauseTask";
import { registerArchiveTaskCommands } from "./commands/archiveTask";
import { registerPinTaskCommands } from "./commands/pinTask";
import { registerReconcilePlanChecklistCommands } from "./commands/reconcilePlanChecklist";
import { registerKimiReadConfigCommands } from "./commands/kimiReadConfigOfferV1";
import { registerUndeliveredPromptEditsCommands } from "./commands/undeliveredPromptEditsOfferV1";
import { registerHandoffChecksCommandsV1 } from "./commands/handoffChecksV1";
import { registerSettleChecklistItemCommandV1 } from "./commands/settleChecklistItem";
import {
  rearmAcceptedTicksV1,
  registerApplyReviewerVerifiedTicksCommands,
} from "./commands/applyReviewerVerifiedTicks";
import { registerPlanRevisionCommandsV1 } from "./commands/planRevisionV1";
import { registerTaskCreationRecoveryCommands, resumeStrandedTaskDeletionsV1 } from "./commands/taskCreationRecovery";
import { registerApplyHighLevelReviewChangesCommand } from "./commands/applyHighLevelReviewChanges";
import { askChatChoiceV1 } from "./utils/chatChoiceV1";
import { chatIdentityForFileV1, resolveGlobalChatTargetOrDefaultV1 } from "./utils/globalChatTargetV1";
import { registerApplyLowLevelReviewChangesCommand } from "./commands/applyLowLevelReviewChanges";
import { registerCommitAndPushTaskCommand } from "./commands/commitAndPushTask";
import { recoverRevertJournals } from "./utils/artifactRevertJournal";
import { registerConditionalWriteSaveGuardV1 } from "./utils/fileUtils";
import {
  ensureAutomaticMetaGitIgnore,
} from "./commands/toggleMetaResourcesGitIgnore";
import {
  maybeOfferMetaResourcesMigration,
  registerMetaResourcesMigrationCommand,
} from "./utils/metaResourcesMigration";
import { registerChoosePublishScopeCommand } from "./commands/choosePublishScope";
import { registerChatWithStageCommand } from "./commands/chatWithStage";
import {
  registerOpenGeneralAssistantCommand,
  resolveGlobalAssistantTarget,
} from "./commands/openGeneralAssistant";
import { setGlobalAssistantRuntimeDepsV1 } from "./utils/globalAssistantActions";
import { registerRunLintingFixesCommand } from "./commands/runLintingFixes";
import { registerRunPublishChecksCommand } from "./commands/runPublishChecks";
import { registerCheckAndReviewPublishCommand } from "./commands/checkAndReviewPublish";
import { registerScheduleTaskResumeCommand } from "./commands/scheduleTaskResume";
import { registerMarkTaskDoneCommand } from "./commands/markTaskDone";
import { registerViewStageChangesCommands } from "./commands/viewStageChanges";
import { registerRenameTaskCommands } from "./commands/renameTask";
import { registerConfigureStepModelsCommand, revealSettingsView } from "./commands/configureStepModels";
import { registerChooseAutomationLevelCommandV1 } from "./commands/chooseAutomationLevelV1";
import { TaskTreeProvider, TASKS_VIEW_ID, TaskNode, StageNode, EmptyTasksNode } from "./views/taskTreeProvider";
import { TaskStatusBar } from "./views/taskStatusBar";
import { SettingsViewProvider } from "./views/settingsView";
import {
  ChatViewProvider,
  ChatInteractionResumeResultV1,
  ChatInteractionServiceResultV1,
  ChatInteractionServicesV1,
  ChatTarget,
} from "./views/chatView";
import { createCurrentChatPlaceSourceV1 } from "./views/chatSyncNoticeV1";
import {
  createChatInteractionTransactionStoreV1,
} from "./services/chatInteractionTransactionStoreV1";
import { ActionConversationErrorV1, createActionConversationOrchestratorV1 } from "./actions/actionConversationOrchestratorV1";
import {
  configureWorkflowPrivateStorageRootV1,
  getWorkflowFileStoreV1,
  getWorkflowPathRegistryV1,
  setChatInteractionTransactionStoreV1,
} from "./services/workflowRuntimeServicesV1";
import { configureHostIdentityRootV1 } from "./state/hostIdentityV1";
import { TaskInventory } from "./state/taskInventory";
import { CurrentTaskStore } from "./utils/currentTaskStore";
import { IMPLEMENTATION_FILENAME, TASK_PROGRESS_FILENAME, TaskStatus } from "./types/taskProgress";
import { handleImplementationChecklistChangeV1 } from "./views/implementationChecklistRefreshV1";
import { warmCliModelCache } from "./utils/modelSelection";
import { setCliMajorPersistenceV1 } from "./utils/cliMajorVersionV1";
import { formatCliDiscoveryFailureV1, setCliDiscoveryFailureSinkV1 } from "./utils/cliModelDiscovery";
import { StatusTreeProvider, STATUS_VIEW_ID } from "./views/statusView";
import {
  AUDIT_COMMIT_SCHEME_V1,
  AUDIT_VIEW_ID,
  AuditCommitContentProviderV1,
  AuditRefreshSchedulerV1,
  AuditTreeProviderV1,
} from "./views/auditView";
import { initNotificationRouter, deactivateNotificationRouter, NotificationRouter } from "./utils/notificationRouter";
import { getLiveTaskOperationV1 } from "./utils/liveTaskOperationLookupV1";
import { resolveClaimCancelTargetV1 } from "./utils/busyRefusalChoicesV1";
import { initReviewEscalationChat } from "./utils/reviewEscalation";
import { installOperationNotificationBridge } from "./utils/operationNotificationBridge";
import { ENSEMBLE_NOTIFICATION_SCHEME, NotificationContentProvider } from "./utils/notificationContentProvider";
import { ViewProgressBinder } from "./utils/viewProgressBinder";
import { taskOperations } from "./utils/taskOperations";
import { readPublishChecksOutcomeV1, recoverAbandonedPublishChecksRunV1 } from "./utils/publishChecksOutcomeV1";
import { announceInterruptedChecksRunV1 } from "./utils/interruptedChecksNoticeV1";
import { retireFreeTextQuestionsFromEarlierActivationV1 } from "./utils/cardLifecycleV1";
import { runWithRoundProcessTaskFolderV1 } from "./state/roundProcessContextV1";
import type { OperationKind } from "./utils/operationTaxonomy";
import { STAGE_DISPLAY_NAMES, type TaskStage } from "./types/taskProgress";
import { cleanupOrphanedTempFiles } from "./state/writeAtomic";
import { normalizePath, resolveTaskRootCandidates } from "./utils/taskRoot";
import { finishFinalization, recoverFinalizationTree } from "./state/finalizationJournal";
import { PendingOperationsStore } from "./state/pendingOperationsStore";
import { recoverActivationCheckpoint } from "./state/taskActivationCoordinator";
import { isStateLockHeldErrorV1, retryWhileStateLockHeldV1 } from "./state/stateLockRetryV1";
import { postStateLockGiveUpNoticeV1, STATE_LOCK_GIVE_UP_CHAT_TEXT_V1 } from "./utils/stateLockGiveUpNoticeV1";
import { readTaskProgressStrictV1 } from "./services/taskProgressReaderV1";
import type { WorkflowDecisionV1 } from "./types/workflowDecisionV1";
import { IncompleteTask } from "./types/incompleteTask";
import { getModelSettings, installAutoImplementConfirmation, migrateEnabledProvidersForExistingModels, migrateProviderAccountActionsSetting, migrateSettingsNamespace, migrateSettingsScope } from "./config/settings";
import { changedModelSettingStagesV1, consumeLocalModelSettingsWriteV1 } from "./utils/modelSettingsChangeV1";
import { setExtensionContextV1 } from "./utils/extensionContextV1";
import {
  configureWorkflowDecisionStateV1,
  dismissOrphanedAwaitedDecisionsV1,
} from "./utils/workflowDecisionDispatchV1";
import { setInertTrailingObserverV1, setRepairedFrameEndObserverV1 } from "./types/aiResultEnvelope";
import { setLmToolSessionObserverV1, setLmToolSessionRequestIssuedObserverV1 } from "./services/languageModelToolSessionV1";
import { setReadToolCallObserverV1 } from "./services/readToolSessionHandlerV1";
import { registerPaneFilterMenuV1 } from "./views/paneFilterMenuV1";
import { HeldTreeDataV1, PaneFindV1 } from "./views/paneFindV1";

/**
 * Run an orchestrator call that throws `ActionConversationErrorV1` on
 * rejection (Cancel/Resume) and map it onto the webview-facing
 * `ChatInteractionServiceResultV1` (plan §5.4/§6.1) — the only translation
 * `ChatInteractionServicesV1`'s consumer (chatView.ts) needs. Routing through
 * `actionConversationOrchestratorV1` (rather than calling the durable
 * transaction store directly) is what makes Answer/Cancel actually validate
 * the full interaction reference — operation, interaction id, AND the
 * caller-asserted task/document binding chatView.ts derives server-side —
 * against the persisted transaction's own recorded identity, not only the
 * operation id.
 */
async function runChatConversationAction(action: () => Promise<void>): Promise<ChatInteractionServiceResultV1> {
  try {
    await action();
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof ActionConversationErrorV1 || error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * FileDecorationProvider for the synthetic `current-task:` URI scheme.
 * Renders a blue arrow badge on the current task row in the tree.
 */
class CurrentTaskDecorationProvider implements vscode.FileDecorationProvider {
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<
    vscode.Uri | vscode.Uri[] | undefined
  >();
  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme === "current-task") {
      return {
        badge: "▶",
        color: new vscode.ThemeColor("charts.blue"),
      };
    }
    return undefined;
  }

  /**
   * Notify VS Code that decorations for the current-task scheme have changed.
   */
  notifyChanged(): void {
    this._onDidChangeFileDecorations.fire(undefined);
  }
}

/**
 * This method is called when your extension is activated.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  console.log("Ensemble is now active!");
  setExtensionContextV1(context);
  // The last readable major of each CLI (devpass-code 1.x vs 2.x) survives a
  // window reload, so a failed `--version` probe keeps the contract in use.
  setCliMajorPersistenceV1({
    load: (command) => context.globalState.get<number>(`ensemble.cliMajor.${command}`),
    save: (command, major) => {
      void context.globalState.update(`ensemble.cliMajor.${command}`, major);
    },
  });
  // Cloud runner/viewer split (hostRoleV1.ts): resolved once, here, and
  // fixed for this host's lifetime. A VIEWER activates every view and
  // command but runs no AI and no automation: the sections below that
  // schedule, recover or execute work are skipped for it, and the provider
  // boundaries refuse it as a backstop.
  const hostRole = resolveEnsembleHostRoleV1();
  const viewerHost = hostRole === "viewer";
  void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.hostRole", hostRole);
  console.log(`Ensemble host role: ${hostRole}`);

  // The envelope parser recovers a complete payload followed by surplus
  // closing braces (three of four observed providers miscount them at the end
  // of a long escaped Markdown string, discarding 9-13KB of finished work over
  // one character). That tolerance must never be silent: an unreported
  // leniency would hide a genuinely new malformation behind a known one. This
  // is the production sink the parser's seam exists for — sanitized by
  // construction, since the reported value can only be whitespace and closing
  // brackets, never payload content.
  setInertTrailingObserverV1((inertTrailing) => {
    console.warn(
      "[ensemble:aiResult] recovered a payload with surplus trailing closers",
      // Real bytes, not .length: the inert set's `\s` matches Unicode
      // whitespace, whose code-unit and UTF-8 lengths differ.
      JSON.stringify({ inertTrailing, byteLength: Buffer.byteLength(inertTrailing, "utf8") })
    );
  });

  // Same tolerance-must-be-visible rule for the lookalike-marker repair
  // (item 5, 2026-09-28 field report): a frame whose end marker differs from
  // FRAME_END_V1 by exactly one code point is accepted, but never silently.
  setRepairedFrameEndObserverV1((repair) => {
    console.warn(
      "[ensemble:aiResult] repaired a frame end marker with one substituted code point",
      JSON.stringify(repair)
    );
  });

  // The four tool-session observers below also write to a log output
  // channel, which VS Code persists under its logs folder. `console.info`
  // reaches only the extension host console: on 2026-09-18 a Copilot round
  // (v1 fixes 2, run 2060) read for 59 rounds and planned nothing, and no
  // record of what it read survived the session.
  const toolSessionLog = vscode.window.createOutputChannel("Ensemble: Tool Sessions", { log: true });
  context.subscriptions.push(toolSessionLog);
  // bugs3 Step 10: a model-discovery failure used to fall back to the built-in
  // list silently. Every failure is now logged (provider, command, exit code or
  // timeout, first stderr lines) so the fallback can be diagnosed.
  setCliDiscoveryFailureSinkV1((failure) => toolSessionLog.warn(formatCliDiscoveryFailureV1(failure)));
  context.subscriptions.push({ dispose: () => setCliDiscoveryFailureSinkV1(undefined) });

  // A Copilot tool session can run up to MAX_TOOL_ROUNDS_V1 rounds emitting
  // nothing observable, which on 2026-08-17 made a working run
  // indistinguishable from a wedged one and got it cancelled. Tool NAMES and
  // byte counts only — never tool arguments or result content, which carry
  // workspace file data (§2.2).
  setLmToolSessionObserverV1((round) => {
    const line = JSON.stringify({
      round: `${round.round}/${round.maxRounds}`,
      tools: round.toolNames,
      roundResultBytes: round.roundResultBytes,
      totalResultBytes: round.totalResultBytes,
    });
    console.info("[ensemble:toolSession] round", line);
    toolSessionLog.info(`round ${line}`);
  });

  // Workflow-6 Item 18 fix 2: the pre-request boundary. Fix 1's per-round
  // deadline (languageModelToolSessionV1.ts) already turns a hang into a
  // reported failure; this line is what lets a later investigation tell
  // "never reached the provider" (absent) from "the provider accepted the
  // request and then never answered" (present, with no round-completion or
  // timeout line following it) — the diagnosis fix 1 alone does not give.
  setLmToolSessionRequestIssuedObserverV1((event) => {
    const line = JSON.stringify({ round: `${event.round}/${event.maxRounds}` });
    console.info("[ensemble:toolSession] sendRequest issued", line);
    toolSessionLog.info(`sendRequest issued ${line}`);
  });

  // Item 3b-2 (2026-08-17..19 workflow-defects batch): a sanitized read-
  // session transcript — tool name plus target path only, never content —
  // logged live as each call happens rather than batched at session end, so
  // a session that later hits a pre-response transport failure (a billing
  // limit, a dropped connection) still leaves a record of what it read
  // instead of nothing at all.
  setReadToolCallObserverV1((event) => {
    const line = JSON.stringify({
      tool: event.tool,
      relativePath: event.relativePath,
      ...(event.startLine !== undefined ? { startLine: event.startLine } : {}),
      ...(event.endLine !== undefined ? { endLine: event.endLine } : {}),
    });
    console.info("[ensemble:toolSession] read", line);
    toolSessionLog.info(`read ${line}`);
  });

  // --- View provider registrations come first, before any other activation
  // work below (migrations, recovery scans, the command-registration flood,
  // etc.). activate() is synchronous, so every line that runs before a given
  // registerWebviewViewProvider/createTreeView call adds to the real window
  // where VS Code has already rendered that view's container but no provider
  // is registered for it yet — which VS Code surfaces as "There is no data
  // provider registered that can provide view data." Registration itself is
  // cheap and synchronous; each provider's actual (possibly async) data
  // loading happens later, inside resolveWebviewView/getChildren, once VS
  // Code calls it — so moving registration up front does not change when
  // data actually appears, only how early the container stops looking broken.
  // Only each provider's minimal, side-effect-free constructor dependencies
  // (workspaceState, extensionUri, and the shared inventory/currentTaskStore
  // below) are pulled forward with it.

  // Create a single shared CurrentTaskStore backed by workspaceState so the
  // current-task selection survives reloads without being shared globally.
  const currentTaskStore = new CurrentTaskStore(context.workspaceState);

  // Create a single shared TaskInventory instance. All commands and the tree
  // provider use this same instance so discovery results are always consistent.
  const inventory = new TaskInventory();
  context.subscriptions.push(registerRoundGitInterferenceCommandV1(inventory));

  const settingsViewProvider = new SettingsViewProvider(context.extensionUri);
  // A viewer's chat and tree read the RUNNER's pending decisions
  // (hostDecisionMirrorV1.ts); every other workspaceState key stays its own.
  const viewerDecisions = viewerHost
    ? createMirroredDecisionsMementoV1(context.workspaceState, WORKFLOW_DECISIONS_STORAGE_KEY_V1)
    : undefined;
  const decisionsState = viewerDecisions?.memento ?? context.workspaceState;
  // Decisions raised by code running HERE must reach the same store the views
  // read, or the panel and tree never learn about them (the change signal is
  // keyed by Memento identity).
  configureWorkflowDecisionStateV1(decisionsState);
  const chatViewProvider = new ChatViewProvider(decisionsState);
  context.subscriptions.push(chatViewProvider);
  // bugs5 Steps 2-3 / item 10: answers the owner gave while a round was running live on the
  // decision record, but the waiter that carries them out is memory only, so re-arm after a reload.
  {
    const rearmTimer = setTimeout(() => {
      chatViewProvider.rearmKeptAnswersV1();
      void rearmAcceptedTicksV1(chatViewProvider.workflowDecisionStore);
    }, 3_000);
    rearmTimer.unref?.();
    context.subscriptions.push({ dispose: () => clearTimeout(rearmTimer) });
  }
  // With no stage conversation selected, the Chat With AI panel defaults to
  // the global assistant instead of a "select a task first" blocked state.
  chatViewProvider.setDefaultTargetFactory(resolveGlobalAssistantTarget);
  // The panel's "Not in sync with current task" headline: the same current task as the status bar's.
  chatViewProvider.setCurrentPlaceSourceV1(createCurrentChatPlaceSourceV1(currentTaskStore, inventory));
  // globalAssistantSendRowV1.ts's promoteCompletedContent runs from the
  // process-lifetime action registry singleton, not a per-call closure, so
  // it reads inventory/currentTaskStore/workspaceState from here instead.
  setGlobalAssistantRuntimeDepsV1({ inventory, currentTaskStore, workspaceState: context.workspaceState });

  // Wire the shared workflow runtime's private-storage root and the durable
  // Chat interaction transaction store (plan §2.1/§5.5) so the structured
  // Answer/Cancel controls in Chat With AI persist through the durable store
  // before the display mirror changes (plan §5.5), instead of only ever
  // touching the mirror. `context.globalStorageUri`'s directory is not
  // guaranteed to exist yet — VS Code does not create it automatically — so
  // it is created (idempotently) before anything is provisioned under it.
  // Resume dispatches by the interaction's recorded actionKey (plan §6.1):
  // today generatePlan.v1 (plan §6.2) and draft.v1 (plan §6.3) have migrated
  // onto the coordinator, so those are the only keys this routes to a real
  // handler — any other (not-yet-migrated) actionKey still surfaces the
  // "not available yet" message via the fallback branch below.
  void vscode.workspace.fs.createDirectory(context.globalStorageUri).then(
    () => undefined,
    (err: unknown) => console.error("Could not create the extension's global storage directory", err)
  );
  const workflowPrivateStorageRootId = configureWorkflowPrivateStorageRootV1(context.globalStorageUri.fsPath);
  // v1 fixes item 1 (Part 1a): work admission's race-safe per-install host
  // identity (hostIdentityV1.ts) is wired from the same per-install,
  // per-profile directory as the workflow private-storage root above — never
  // task-scoped, so it is stable across every window/task this install ever
  // touches. `vscode.env.machineId` is also passed through: it is VS Code's
  // own globally-unique per-machine id, and hostIdentityV1's persistent-
  // failure fallback needs it to tell apart two machines that could otherwise
  // report an identical `globalStorageUri.fsPath` (e.g. containers built from
  // the same image) — see that module's `deterministicFallbackHostIdV1` doc
  // comment (2026-09-08 review, third pass).
  configureHostIdentityRootV1(context.globalStorageUri.fsPath, vscode.env.machineId);
  const chatInteractionTransactionStore = createChatInteractionTransactionStoreV1({
    registry: getWorkflowPathRegistryV1(),
    fileStore: getWorkflowFileStoreV1(),
    privateRootId: workflowPrivateStorageRootId,
  });
  setChatInteractionTransactionStoreV1(chatInteractionTransactionStore);
  // Answer/Cancel route through the conversation orchestrator, not the raw
  // transaction store directly: the orchestrator validates the FULL
  // interaction reference (operation id, interaction id, and — since
  // chatView.ts now derives and supplies them server-side — the recorded
  // taskBindingId/chatDocumentId) against the persisted transaction before
  // any mutation, closing the "reference names the right interaction but the
  // wrong task/document" gap for these two production-wired controls.
  const chatConversationOrchestrator = createActionConversationOrchestratorV1({
    transactionStore: chatInteractionTransactionStore,
  });
  const runnerInteractionServices: ChatInteractionServicesV1 = {
    submitAnswers: async (ref, rawAnswers, answerIdempotencyId) => {
      const submitted = await chatConversationOrchestrator.submitAnswers(ref, rawAnswers, answerIdempotencyId);
      return submitted.ok ? { ok: true } : { ok: false, reason: submitted.reason };
    },
    cancel: async (ref) => runChatConversationAction(() => chatConversationOrchestrator.cancel(ref)),
    // Chat With AI hides (never deletes) the conversation of a task whose
    // lifecycle status is completed/archived — resolved live from the shared
    // inventory so resume/reopen surfaces the history again immediately.
    getTaskStatus: (canonicalId) => inventory.getTaskById(canonicalId)?.progress.status,
    validateSend: async (target, _text) => {
      if (target.kind === "global") {
        return { ok: true };
      }
      const validated = await validateChatSendV1(
        inventory,
        { canonicalId: target.canonicalId, taskFolderPath: target.taskFolderPath },
        target.stage
      );
      return validated.ok ? { ok: true } : { ok: false, reason: validated.reason };
    },
    resume: async (ref, resumeIdempotencyId, admissionHandoffTokenV1) => {
      const dispatchResumeV1 = async (): Promise<ChatInteractionResumeResultV1> => {
        const loaded = await chatConversationOrchestrator.loadInteraction(ref);
        if (loaded.kind !== "ok") {
          return {
            ok: false,
            reason: loaded.kind === "storageUnavailable" ? "workflow storage is unavailable" : loaded.reason,
          };
        }
        const actionKey = loaded.record.correlation.actionKey;
        const cancellation = new vscode.CancellationTokenSource();
        try {
          if (actionKey === GENERATE_PLAN_ACTION_KEY_V1) {
            return await resumeGeneratePlanInteractionV1(
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === DRAFT_ACTION_KEY_V1) {
            return await resumeDraftInteractionV1(
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === GENERATE_IMPLEMENTATION_ACTION_KEY_V1) {
            return await resumeGenerateImplementationInteractionV1(
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === REVIEW_ACTION_KEY_V1) {
            return await resumeReviewInteractionV1(
              context.extensionUri,
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === APPLY_REVIEW_ACTION_KEY_V1) {
            return await resumeApplyReviewInteractionV1(
              context.extensionUri,
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === CHAT_SEND_ACTION_KEY_V1) {
            return await resumeChatSendInteractionV1(
              context,
              inventory,
              currentTaskStore,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              cancellation.token
            );
          }
          if (actionKey === COMMIT_PUSH_METADATA_ACTION_KEY_V1) {
            // Not threaded through `cancellation.token`: Resume here starts a
            // fresh, linked public Commit and Push operation (plan §10.2
            // point 5), which owns its own tracked-operation cancellation
            // token rather than reusing this Chat-scoped one.
            return await resumeCommitPushMetadataInteractionV1(
              inventory,
              chatViewProvider,
              ref,
              resumeIdempotencyId,
              currentTaskStore,
              context
            );
          }
          if (isEditPreflightActionKeyV1(actionKey)) {
            // The four edit-capable preflight actions (implementation.v1,
            // fastForward.v1, applyReviewEdit.v1, lint.v1) share sameOperation
            // Resume semantics: a fresh preflight attempt with a fresh
            // observation baseline, continuing into the sealed edit session
            // when a plan seals (plan §7.3 / AC-PREFLIGHT-04).
            //
            // `admissionHandoffTokenV1` (2026-09-09 review completion blocker):
            // forwarded from chatView.ts's resumeInteraction, which acquired
            // durable work admission for this task before ITS OWN first
            // await — i.e. before the `loadInteraction` call just above too.
            // Threading it through lets this handler adopt that SAME marker
            // instead of racing its own genesis, closing the setup-phase
            // watchdog-pause race across the whole chatView.ts → extension.ts →
            // handler boundary, not just inside the handler itself.
            return await resumeEditPreflightInteractionV1(
              inventory,
              chatViewProvider,
              ref,
              actionKey,
              resumeIdempotencyId,
              cancellation.token,
              admissionHandoffTokenV1
            );
          }
          return {
            ok: false,
            reason: "Resume isn't available yet for this question — the action that asked it hasn't been migrated to the new Resume flow.",
          };
        } finally {
          cancellation.dispose();
        }
      };
      // Establishes the same async-local task-folder context `runTrackedOperation`
      // gives ordinary tracked actions (item 2 / Step 54): a provider CLI this
      // resumed round spawns is then recorded against the admission claim the
      // caller already acquired for this task (chatView.ts's `resumeInteraction`
      // or extension.ts's `relayedResume`, both before this dispatch), so a
      // timeout or cancellation on a resumed round can identify and settle its
      // process the same way a fresh tracked operation's can. Falls through
      // unwrapped, exactly as before, when the binding does not resolve to a
      // known task.
      const taskFolderPath = inventory.getTaskByBindingId(ref.taskBindingId)?.taskFolderPath;
      return taskFolderPath !== undefined
        ? runWithRoundProcessTaskFolderV1(taskFolderPath, dispatchResumeV1)
        : dispatchResumeV1();
    },
  };

  // ── Cloud runner/viewer relay (hostRelayV1.ts) ─────────────────────────
  // Both hosts share the workspace's task root, so `.ensemble/relay-v1/` is
  // the queue: a viewer's Answer/Cancel/Resume and "Run on Runner…" become
  // request files the runner claims and executes.
  // Viewer: the actions a user starts from a tree button or keybinding are
  // refused by the route gate; this is how they start them on the runner.
  // Every entry takes a `{ taskFolderPath, canonicalId }` argument and shows
  // no modal a runner could not answer (Commit and Push confirms with one, so
  // it is not here).
  const RUN_ON_RUNNER_ACTIONS_V1: ReadonlyArray<{ readonly label: string; readonly command: string }> = [
    { label: "Draft with AI", command: "vs-code-ai-helper.draftTaskWithAI" },
    { label: "Generate Plan with AI", command: "vs-code-ai-helper.generatePlanWithAI" },
    { label: "Apply Current Stage Action", command: "vs-code-ai-helper.applyCurrentStageAction" },
    { label: "Review Current Task", command: "vs-code-ai-helper.reviewCurrentTask" },
    { label: "Fast-Forward Review", command: "vs-code-ai-helper.fastForwardCurrentTaskReview" },
    { label: "Run Implementation with AI", command: "vs-code-ai-helper.runImplementationWithAI" },
    { label: "Next Stage", command: "vs-code-ai-helper.nextStage" },
    { label: "Run Publish Checks", command: "vs-code-ai-helper.runPublishChecks" },
  ];
  /**
   * What a relayed action is called when a viewer reports on it. Every id in
   * `RELAYABLE_COMMAND_IDS_V1` needs one: without it the progress toast read
   * "Running on the runner: vs-code-ai-helper.renameTaskWithAI" (review,
   * 2026-09-17). The picker above is the subset a user can start by hand.
   */
  const RELAYED_ACTION_LABELS_V1: Readonly<Record<string, string>> = {
    ...Object.fromEntries(RUN_ON_RUNNER_ACTIONS_V1.map((action) => [action.command, action.label])),
    "vs-code-ai-helper.generateImplementationWithAI": "Generate Implementation with AI",
    "vs-code-ai-helper.runReviewWithAI": "Run Review with AI",
    "vs-code-ai-helper.applyReviewWithAI": "Apply Review with AI",
    "vs-code-ai-helper.applyReviewEditWithAI": "Apply Review Edit with AI",
    "vs-code-ai-helper.fastForwardReviewWithAI": "Fast-Forward Review",
    "vs-code-ai-helper.applyHighLevelReviewChanges": "Apply High-Level Review Changes",
    "vs-code-ai-helper.applyLowLevelReviewChanges": "Apply Low-Level Review Changes",
    "vs-code-ai-helper.runLintingFixes": "Fix Linting & Code Errors",
    "vs-code-ai-helper.renameTaskWithAI": "Rename Task with AI",
    "vs-code-ai-helper.chatWithStage": "Chat reply",
    "vs-code-ai-helper.globalAssistantSend": "Global Assistant reply",
    [WRITE_COMMIT_MESSAGE_COMMAND_V1]: "Write the commit message",
  };
  const RELAYED_ACTION_TIMEOUT_MS_V1 = 30 * 60 * 1000;
  // The owner is waiting at the Commit & Push confirmation, which has a stand-in message to fall back on.
  const RELAYED_COMMIT_MESSAGE_TIMEOUT_MS_V1 = 5 * 60 * 1000;
  const relayRoot = resolveTaskRootCandidates()[0]?.absolutePath;
  const relayDirPath = relayRoot !== undefined ? path.join(relayRoot, HOST_RELAY_DIRNAME_V1) : undefined;
  const hostRelay =
    relayRoot !== undefined ? createHostRelayV1({ dir: path.join(relayRoot, HOST_RELAY_DIRNAME_V1) }) : undefined;
  const relayUnavailable = { ok: false as const, reason: "no workspace folder — nothing to relay to the runner" };
  /**
   * Why the runner cannot be sent work right now, or undefined when it is
   * reporting normally. The runner heartbeats its operations snapshot even
   * while idle, so this is a liveness check: without it, pressing an action
   * in a viewer while the runner's VS Code was down showed "Running on the
   * runner: …" for the full 30-minute relay wait before failing (review,
   * 2026-09-17).
   */
  /**
   * The quoted label of the task a workflow decision belongs to, for
   * notifications about resolving it — looked up via the decision's own
   * `taskCanonicalId` rather than trusting anything the caller passed in,
   * since a decision may sit for a while before it is answered. Undefined
   * when the decision (or its task) can no longer be found, in which case
   * callers fall back to the unprefixed message rather than fabricate a name.
   */
  function describeDecisionTaskLabelV1(decisionId: string): string | undefined {
    const decision = new WorkflowDecisionStoreV1(context.workspaceState).get(decisionId);
    const task = decision ? inventory.getTaskById(decision.taskCanonicalId) : undefined;
    return task ? formatNotificationTaskLabelV1(task.progress.displayName, task.folderName) : undefined;
  }
  async function describeRunnerNotReportingV1(): Promise<string | undefined> {
    if (relayDirPath === undefined) {
      return relayUnavailable.reason;
    }
    const snapshot = await readRunnerOperationsSnapshotV1(relayDirPath);
    if (isRunnerReportingV1(snapshot, Date.now())) {
      return undefined;
    }
    return snapshot === undefined
      ? "the runner has never reported here — is the runner VS Code running on the box?"
      : `the runner has not reported for ${Math.round((Date.now() - snapshot.writtenAt) / 60000)} min — is the runner VS Code running on the box?`;
  }
  async function relayInteraction<T extends { readonly ok: boolean }>(
    request: Omit<Extract<HostRelayRequestV1, { kind: "interaction" }>, "id" | "createdAt" | "kind" | "timeoutMs">,
    timeoutMs: number
  ): Promise<T | typeof relayUnavailable | { readonly ok: false; readonly reason: string }> {
    if (hostRelay === undefined) {
      return relayUnavailable;
    }
    try {
      const response = await hostRelay.send({ kind: "interaction", ...request }, { timeoutMs });
      if (!response.ok) {
        return { ok: false, reason: response.reason ?? "the runner refused the request" };
      }
      return response.result as T;
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const viewerInteractionServices: ChatInteractionServicesV1 = {
    submitAnswers: (ref, rawAnswers, answerIdempotencyId) =>
      relayInteraction<ChatInteractionServiceResultV1>(
        { op: "submitAnswers", ref, rawAnswers, idempotencyId: answerIdempotencyId },
        5 * 60 * 1000
      ),
    cancel: (ref) =>
      relayInteraction<ChatInteractionServiceResultV1>(
        { op: "cancel", ref, idempotencyId: allocateHostRelayIdV1() },
        5 * 60 * 1000
      ),
    // A Resume runs the whole continuation (an edit-preflight resume runs the
    // edit session): the wait is as long as a relayed action's.
    resume: (ref, resumeIdempotencyId) =>
      relayInteraction<ChatInteractionResumeResultV1>(
        { op: "resume", ref, idempotencyId: resumeIdempotencyId },
        RELAYED_ACTION_TIMEOUT_MS_V1
      ),
    getTaskStatus: (canonicalId) => inventory.getTaskById(canonicalId)?.progress.status,
    validateSend: (target, text) =>
      runnerInteractionServices.validateSend?.(target, text) ?? Promise.resolve({ ok: true }),
    // The decision is the runner's: it resolves it and runs the chosen
    // option's effect there, exactly as a click on the runner would — except
    // for effects that belong where the user is, which come back to be run
    // here (VIEWER_DECISION_EFFECT_COMMANDS_V1).
    resolveWorkflowDecision: async (decisionId, optionId) => {
      const decisionTaskLabel = describeDecisionTaskLabelV1(decisionId);
      if (hostRelay === undefined) {
        NotificationRouter.showWarning(
          decisionTaskLabel !== undefined ? `${decisionTaskLabel} — ${relayUnavailable.reason}` : relayUnavailable.reason
        );
        return { ok: false, message: relayUnavailable.reason };
      }
      const notReporting = await describeRunnerNotReportingV1();
      if (notReporting !== undefined) {
        NotificationRouter.showWarning(
          decisionTaskLabel !== undefined
            ? `${decisionTaskLabel} — Your answer was not sent: ${notReporting}`
            : `Your answer was not sent: ${notReporting}`
        );
        return { ok: false, message: notReporting };
      }
      try {
        const response = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Sending your decision to the runner…" },
          () =>
            hostRelay.send(
              { kind: "resolveDecision", decisionId, optionId },
              { timeoutMs: RELAYED_ACTION_TIMEOUT_MS_V1 }
            )
        );
        if (!response.ok) {
          const reason = response.reason ?? "unknown reason";
          NotificationRouter.showWarning(
            decisionTaskLabel !== undefined
              ? `${decisionTaskLabel} — The runner could not apply your decision: ${reason}`
              : `The runner could not apply your decision: ${reason}`
          );
          return { ok: false, message: reason };
        }
        // The runner hands back an effect that belongs in this window.
        const outcome = (response.result ?? {}) as {
          ok?: boolean;
          message?: string;
          viewerEffect?: { command: string; args?: readonly unknown[] };
        };
        if (outcome.ok === false && outcome.message) {
          NotificationRouter.showWarning(
            decisionTaskLabel !== undefined
              ? `${decisionTaskLabel} — The runner could not apply your decision: ${outcome.message}`
              : `The runner could not apply your decision: ${outcome.message}`
          );
        }
        return {
          ok: outcome.ok !== false,
          ...(outcome.message ? { message: outcome.message } : {}),
          ...(outcome.viewerEffect ? { viewerEffect: outcome.viewerEffect } : {}),
        };
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        NotificationRouter.showWarning(
          decisionTaskLabel !== undefined
            ? `${decisionTaskLabel} — Could not reach the runner: ${reason}`
            : `Could not reach the runner: ${reason}`
        );
        return { ok: false, message: reason };
      }
    },
  };
  if (viewerHost && viewerDecisions !== undefined) {
    // A decision this window raised itself is still answered here; only the
    // runner's mirrored ones are relayed (hostDecisionMirrorV1.ts).
    chatViewProvider.configureRemoteDecisionPredicateV1((decisionId) => viewerDecisions.isMirrored(decisionId));
  }
  chatViewProvider.setInteractionServices(viewerHost ? viewerInteractionServices : runnerInteractionServices);

  if (hostRole === "runner" && hostRelay !== undefined && relayRoot !== undefined) {
    const relayedResume = async (
      request: Extract<HostRelayRequestV1, { kind: "interaction" }>
    ): Promise<ChatInteractionResumeResultV1> => {
      // What chatView.resumeInteraction does around a standalone Resume, done
      // HERE because the viewer skipped it: admission for the task before any
      // provider work (the watchdog and scheduled fires must see it), a
      // single-use handoff token for the handler, and the mirror settled by
      // the host that ran the continuation — so it is settled even when the
      // viewer's wait for the answer times out.
      const task = inventory.getTaskByBindingId(request.ref.taskBindingId);
      if (task === undefined) {
        return { ok: false, reason: "the runner does not know this task" };
      }
      const admission = await acquireWorkAdmissionV1({
        taskFolderPath: task.taskFolderPath,
        purpose: "admission",
        commandId: "relayResumeInteractionV1",
      });
      if (admission.outcome !== "acquired") {
        return {
          ok: false,
          reason: describeWorkAdmissionRefusalForUserV1(
            admission,
            notificationTaskDisplayNameV1(task.progress.displayName, task.taskFolderPath)
          ),
        };
      }
      // Item 2 / Step 57: shared safe-release gate (`workAdmissionV1.ts`),
      // same as reviewActions.ts's admission-wired commands — release is
      // requested at most once, but only actually unlinks the marker once the
      // round's recorded processes are all confirmed gone; until then the
      // marker stays held (and the reason is written durably next to it so a
      // different process's retry refusal can name it too) and the heartbeat
      // keeps re-checking instead of blocking this `finally` on the process
      // actually exiting.
      const relayHandle = admission.handle;
      const relaySafeReleaseStateV1 = createSafeAdmissionReleaseStateV1();
      const onRelayAdmissionHeldV1 = createAdmissionHeldNotifierV1();
      const heartbeat = setInterval(() => void relayHeartbeatTickV1(), WORK_ADMISSION_HEARTBEAT_INTERVAL_MS_V1);
      const onRelayAdmissionReleasedV1 = (): void => clearInterval(heartbeat);
      async function relayHeartbeatTickV1(): Promise<void> {
        await relayHandle.heartbeat();
        if (relaySafeReleaseStateV1.releaseRequested && !relaySafeReleaseStateV1.released) {
          await trySafeAdmissionReleaseV1(relaySafeReleaseStateV1, relayHandle, onRelayAdmissionHeldV1, onRelayAdmissionReleasedV1);
        }
      }
      const handoffToken = authorizeWorkAdmissionHandoffV1(task.taskFolderPath);
      // Step 57a: hoisted above the `try` (a `let` inside `try { }` is not
      // visible from its paired `finally { }`) so the `finally` below can
      // classify a deadline/cancellation settlement before the safe release.
      let relayResumeCoordinatorOutcomeV1: TaskActionOutcomeV1 | undefined;
      try {
        const result = await runnerInteractionServices.resume!(request.ref, request.idempotencyId, handoffToken);
        relayResumeCoordinatorOutcomeV1 = result.coordinatorOutcome;
        if (result.ok) {
          await settleChatInteraction(task.taskFolderPath, task.canonicalId, request.ref.interactionId, result.settlement);
        }
        return result;
      } finally {
        revokeWorkAdmissionHandoffV1(task.taskFolderPath);
        recordAdmissionReleaseTriggerV1(relaySafeReleaseStateV1, relayResumeCoordinatorOutcomeV1);
        await requestSafeAdmissionReleaseV1(relaySafeReleaseStateV1, relayHandle, onRelayAdmissionHeldV1, onRelayAdmissionReleasedV1);
      }
    };
    const runRelayed = async (request: HostRelayRequestV1): Promise<unknown> => {
      const deadlineMs = request.timeoutMs ?? RELAYED_ACTION_TIMEOUT_MS_V1;
      const work = (async (): Promise<unknown> => {
        if (request.kind === "interaction") {
          if (request.op === "submitAnswers") {
            return runnerInteractionServices.submitAnswers(request.ref, request.rawAnswers, request.idempotencyId);
          }
          if (request.op === "cancel") {
            return runnerInteractionServices.cancel(request.ref);
          }
          return relayedResume(request);
        }
        if (request.kind === "resolveDecision") {
          if (typeof request.decisionId !== "string" || typeof request.optionId !== "string") {
            throw new Error("the decision request is malformed");
          }
          return runUnattendedV1(() =>
            chatViewProvider.resolveWorkflowDecisionForRelayV1(request.decisionId, request.optionId)
          );
        }
        if (request.kind === "cancelOperation") {
          // A viewer's Stop button on a row it mirrors from this runner. The
          // activation must be ours: a Stop pressed on a row a viewer
          // read from a PREVIOUS runner would otherwise cancel whatever that
          // id names now (review, 2026-09-17).
          // An absent activation means the viewer read a snapshot from a build
          // that did not publish one; only a MISMATCH is a stale row.
          if (request.activationId !== undefined && request.activationId !== runnerActivationIdV1) {
            throw new Error("that operation belonged to an earlier run of the runner — reload the window to refresh what it is doing");
          }
          if (!taskOperations.cancelOperation(request.operationId, "viewer")) {
            // The viewer prefixes this with "The runner could not cancel the
            // operation: ", so it reads as one sentence about the row the
            // user is looking at.
            throw new Error(taskOperations.describeCancelRefusalV1(request.operationId));
          }
          return undefined;
        }
        // Only the actions a viewer offers may be relayed: anything that can
        // write the relay directory (a CLI coding agent running in this
        // workspace, say) must not get arbitrary command execution here.
        if (!RELAYABLE_COMMAND_IDS_V1.has(request.command)) {
          throw new Error(`"${request.command}" cannot be run through the relay`);
        }
        // The task comes with the request, both as this host's current task
        // and as the command's own argument — a bare invocation of most of
        // these commands opens a task picker nobody here can answer.
        const taskFolderPath = request.taskFolderPath !== undefined ? normalizePath(request.taskFolderPath) : undefined;
        // Only the fields a relayed command is DEFINED to carry cross the
        // boundary, decoded one by one (review, 2026-09-17): spreading the
        // request's argument let a relay writer set internal fields the
        // commands trust for provenance — `automationDispatch: true` alone
        // turns an Implementation run into an automatic advance-and-apply.
        // Everything else about the invocation comes from the request's own
        // validated task path.
        const relayedArg = decodeRelayedCommandArgV1(request.command, request.args?.[0]);
        const invocation = planRelayedInvocationV1(request.command, taskFolderPath, request.args?.[0]);
        if (invocation.currentTask !== undefined) {
          await currentTaskStore.set(invocation.currentTask);
        }
        const taskArg = invocation.commandArg;
        const result: unknown = await runUnattendedV1(async () =>
          vscode.commands.executeCommand(request.command, taskArg)
        );
        if (result === false) {
          throw new Error("the runner declined the action (see the Notifications view)");
        }
        // A chat send reports its refusals by notification and returns normally,
        // so "did the user's message reach chat-v1.json" is the only honest
        // success signal (consumeSendAcceptedV1). Without this the viewer
        // reported a refused send as sent and dropped the typed text
        // (verification review, 2026-09-17).
        if (request.command === "vs-code-ai-helper.chatWithStage" && typeof relayedArg.message === "string") {
          if (taskFolderPath === undefined || !consumeSendAcceptedV1(taskFolderPath, relayedArg.message)) {
            throw new Error("the runner did not accept the message (see the Notifications view for why)");
          }
        }
        return result;
      })();
      // A command that stalls on a prompt nobody can answer must not hold the
      // viewer, or this relay lane, forever.
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("the runner did not finish within the wait; it may still be running")), deadlineMs);
      });
      try {
        return await Promise.race([work, timeout]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    };
    /**
     * Sweeps are NOT serialized against each other (verification review,
     * 2026-09-17). A sweep lasts as long as the work it claimed — a relayed
     * Implementation round can run for half an hour — and decisions are
     * normally raised DURING such a round, so holding the next sweep behind it
     * meant the answer to the question the round was waiting on sat unclaimed
     * until the relay gave up and told the user the runner was down. Claims
     * are exclusive file creates (hostRelayV1.ts), so concurrent sweeps cannot
     * double-run a request; each simply picks up whatever is still unclaimed.
     */
    const drainRelay = (): void => {
      void hostRelay
        .drain(runRelayed)
        .catch((error: unknown) => console.error("Ensemble runner relay failed", error));
    };
    const relayWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(relayRoot, `${HOST_RELAY_DIRNAME_V1}/req-*.json`)
    );
    relayWatcher.onDidCreate(drainRelay);
    // The watcher can miss a create (or the request can predate this
    // activation): a periodic sweep is the safety net.
    const relayTimer = setInterval(drainRelay, 10 * 1000);
    context.subscriptions.push(relayWatcher, { dispose: () => clearInterval(relayTimer) });
    drainRelay();
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.runOnRunner", async () => {
      if (!viewerHost) {
        NotificationRouter.showInformation("This window runs the workflow itself — actions run here directly.");
        return;
      }
      const currentTaskCanonicalId = currentTaskStore.get();
      if (currentTaskCanonicalId === undefined) {
        NotificationRouter.showWarning("Select a task first — the action runs on the runner for the current task.");
        return;
      }
      const picked = await vscode.window.showQuickPick(
        RUN_ON_RUNNER_ACTIONS_V1.map((action) => ({ label: action.label, command: action.command })),
        { placeHolder: "Run on the runner for the current task" }
      );
      if (picked === undefined) {
        return;
      }
      await forwardCommandToRunner(picked.command, currentTaskCanonicalId);
    })
  );

  // A list whose search is being typed waits to repaint (paneFindV1.ts). Whatever the user does to a list ends that.
  const heldLists: { release(): void }[] = [];
  const releaseHeldLists = (): void => heldLists.forEach((list) => list.release());

  /**
   * A viewer's action buttons, tree rows and shortcuts land here
   * (viewerForwardingV1.ts): the same action, for the same task, on the
   * runner. Never rejects — a rejection from a command handler is what
   * produced VS Code's raw "Error running command" toast.
   */
  async function forwardCommandToRunner(
    commandId: string,
    taskFolderPath: string | undefined,
    commandArg?: Readonly<Record<string, unknown>>
  ): Promise<ViewerForwardResultV1> {
    releaseHeldLists();
    const taskless = isTasklessRelayCommandV1(commandId);
    const task = taskless ? undefined : (taskFolderPath ?? currentTaskStore.get());
    const label = RELAYED_ACTION_LABELS_V1[commandId] ?? commandId;
    if (hostRelay === undefined) {
      NotificationRouter.showWarning("No workspace folder is open — there is no runner to send this to.");
      return { ok: false, reason: "No workspace folder is open — there is no runner to send this to." };
    }
    if (task === undefined && !taskless) {
      NotificationRouter.showWarning("Select a task first — the action runs on the runner for that task.");
      return { ok: false, reason: "Select a task first — the action runs on the runner for that task." };
    }
    const taskLabel =
      task === undefined
        ? "Global Assistant"
        : formatNotificationTaskLabelV1(inventory.getTaskByPath(task)?.progress.displayName, task);
    // Do not claim to be running something on a runner that is not there.
    const notReporting = await describeRunnerNotReportingV1();
    if (notReporting !== undefined) {
      const notStarted = `${label} was not started: ${notReporting}`;
      NotificationRouter.showWarning(`${taskLabel} — ${notStarted}`);
      return { ok: false, reason: `${taskLabel} — ${notStarted}` };
    }
    try {
      const response = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Running on the runner: ${label}` },
        () =>
          hostRelay.send(
            {
              kind: "command",
              command: commandId,
              ...(task !== undefined ? { taskFolderPath: task } : {}),
              ...(commandArg !== undefined ? { args: [commandArg] } : {}),
            },
            {
              timeoutMs:
                commandId === WRITE_COMMIT_MESSAGE_COMMAND_V1
                  ? RELAYED_COMMIT_MESSAGE_TIMEOUT_MS_V1
                  : RELAYED_ACTION_TIMEOUT_MS_V1,
            }
          )
      );
      if (!response.ok) {
        const reason = response.reason ?? "unknown reason";
        NotificationRouter.showWarning(`${taskLabel} — The runner could not run ${label}: ${reason}`);
        // The runner gave up waiting, not on the work: the assistant's reply can still arrive.
        return taskless && /may still be running/.test(reason)
          ? { ok: false, indeterminate: true, reason }
          : { ok: false, reason };
      }
      return { ok: true, result: response.result };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const unreached = `${label}: could not reach the runner — ${reason}`;
      NotificationRouter.showWarning(`${taskLabel} — ${unreached}`);
      // "took this but has not finished" means the work may still be running:
      // the caller must not offer it back as if nothing happened.
      return { ok: false, indeterminate: /has not finished/.test(reason), reason: `${taskLabel} — ${unreached}` };
    }
  }
  configureViewerCommandForwarderV1(viewerHost ? forwardCommandToRunner : undefined);

  // Chat documents are written by the OTHER host too (the runner posting a
  // question a viewer must show, a viewer's answer the runner must see): the
  // in-process change emitter does not cover that, a file watcher does.
  const chatWatcher = vscode.workspace.createFileSystemWatcher(`**/${CHAT_HISTORY_FILENAME}`);
  const onChatFileChange = (uri: vscode.Uri): void => {
    const { taskFolderPath, canonicalId } = chatIdentityForFileV1(uri.fsPath);
    void notifyChatHistoryChangedExternallyV1(taskFolderPath, canonicalId);
  };
  chatWatcher.onDidCreate(onChatFileChange);
  chatWatcher.onDidChange(onChatFileChange);
  context.subscriptions.push(chatWatcher);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      SettingsViewProvider.viewType,
      settingsViewProvider
    )
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatViewProvider, {
      // Keeps the chat webview's DOM/script state alive while it's hidden
      // (e.g. the user switches to another view and back), instead of
      // discarding and re-resolving it from scratch every time it's shown.
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.tasksInitialized", false);
  // Tasks tree view: persistent visibility of workflow progress.
  const taskTreeProvider = new TaskTreeProvider(inventory, currentTaskStore, decisionsState);
  context.subscriptions.push(taskTreeProvider);
  // The lists as VS Code gets them: their repaints can wait a moment while a search is typed (paneFindV1.ts).
  const heldTasks = new HeldTreeDataV1(taskTreeProvider);
  const tasksTreeView = vscode.window.createTreeView(TASKS_VIEW_ID, {
    treeDataProvider: heldTasks,
    // The view-title bar already contributes explicit Expand All Tasks /
    // Collapse All Tasks buttons; VS Code's built-in trailing collapse-all
    // button would be a duplicate.
    showCollapseAll: false,
  });

  // Status/Notifications tree view + router. StatusTreeProvider loads its
  // (small, Memento-backed) entries synchronously in its constructor, so
  // registering it here means it never has a real "loading" gap once
  // created — only the pre-registration gap this reordering closes.
  void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.statusViewInitialized", false);
  const statusTreeProvider = new StatusTreeProvider(context.workspaceState);
  context.subscriptions.push(statusTreeProvider);
  // Cloud runner/viewer split (hostNotificationMirrorV1.ts): the runner also
  // appends every notification to the shared mirror file, and a viewer shows
  // those entries in its own Notifications view — otherwise a forwarded
  // action the runner refused looked like it silently did nothing.
  const relayDir = relayDirPath;
  if (hostRole === "runner" && relayDir !== undefined) {
    initNotificationRouter({
      addEntry: (message, level, filePath, resultTargetUri, sourceOperationId, actionCommand) => {
        statusTreeProvider.addEntry(message, level, filePath, resultTargetUri, sourceOperationId, actionCommand);
        void appendMirroredNotificationV1(relayDir, {
          at: new Date().toISOString(),
          level,
          message,
          ...(filePath !== undefined ? { filePath } : {}),
          ...(resultTargetUri !== undefined ? { resultTargetUri } : {}),
          ...(actionCommand !== undefined ? { actionCommand } : {}),
        });
      },
    });
  } else {
    initNotificationRouter(statusTreeProvider);
  }
  if (viewerHost && relayDir !== undefined) {
    void createNotificationMirrorTailV1(relayDir, (entries) => {
      for (const entry of entries) {
        statusTreeProvider.addEntry(
          `Runner: ${entry.message}`,
          entry.level,
          entry.filePath,
          entry.resultTargetUri,
          undefined,
          entry.actionCommand !== undefined
            ? { ...entry.actionCommand, args: entry.actionCommand.args !== undefined ? [...entry.actionCommand.args] : undefined }
            : undefined
        );
      }
      // A warning or error from the runner is what the user is waiting to
      // hear about: bring the Notifications view forward for it.
      if (entries.some((entry) => entry.level !== "info")) {
        void vscode.commands.executeCommand(`${STATUS_VIEW_ID}.focus`);
      }
    }).then((tail) => {
      const mirrorWatcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(relayDir, HOST_NOTIFICATION_MIRROR_FILENAME_V1)
      );
      mirrorWatcher.onDidCreate(() => void tail.poll());
      mirrorWatcher.onDidChange(() => void tail.poll());
      const mirrorTimer = setInterval(() => void tail.poll(), 5 * 1000);
      context.subscriptions.push(mirrorWatcher, { dispose: () => clearInterval(mirrorTimer) });
    });
  }
  const heldNotifications = new HeldTreeDataV1(statusTreeProvider);
  const statusTreeView = vscode.window.createTreeView(STATUS_VIEW_ID, {
    treeDataProvider: heldNotifications,
    showCollapseAll: false,
  });
  void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.statusViewInitialized", true);

  // Audit tab. It only reads files and git, so a viewer window shows it the same way.
  const auditTreeProvider = new AuditTreeProviderV1(inventory, currentTaskStore, context.workspaceState);
  const heldAudit = new HeldTreeDataV1(auditTreeProvider);
  const auditTreeView = vscode.window.createTreeView(AUDIT_VIEW_ID, {
    treeDataProvider: heldAudit,
    // As in Tasks: the title bar has its own Expand All / Collapse All button.
    showCollapseAll: false,
  });
  heldLists.push(heldTasks, heldNotifications, heldAudit);
  const auditRefresh = new AuditRefreshSchedulerV1(() => auditTreeProvider.refresh());
  context.subscriptions.push(
    auditTreeProvider,
    auditTreeView,
    auditRefresh,
    inventory.onDidChangeRows(releaseHeldLists),
    currentTaskStore.onDidChange(releaseHeldLists),
    taskOperations.onDidChange((event) => {
      if (event.persistenceRelevant) releaseHeldLists();
    }),
    inventory.onDidChange(() => auditRefresh.request()),
    currentTaskStore.onDidChange(() => auditRefresh.request()),
    taskOperations.onDidChange((event) => auditRefresh.requestForOperation(event)),
    auditTreeView.onDidChangeVisibility((event) => auditRefresh.setVisible(event.visible)),
    auditTreeView.onDidExpandElement((event) => auditTreeProvider.notifyToggled(event.element, true)),
    auditTreeView.onDidCollapseElement((event) => auditTreeProvider.notifyToggled(event.element, false))
  );
  auditRefresh.setVisible(auditTreeView.visible);

  // --- End of view-provider registrations; the rest of activation (settings
  // migrations, startup recovery, and command registration) can now run
  // without risking the "no data provider" window above.

  // Onboarding: the tasksView welcome content links to AI Models until at
  // least one stage has a configured model. getModelSettings() already
  // resolves ensemble.*-over-legacy precedence and folds in the older
  // primary-only setting, so a single read here is enough.
  const refreshModelsConfiguredContext = (): void => {
    const anyModelConfigured = Object.values(getModelSettings()).some((entry) => !!entry?.primary);
    void vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.modelsConfigured",
      anyModelConfigured
    );
  };
  refreshModelsConfiguredContext();
  let previousModelSettings = getModelSettings();
  const modelsConfiguredListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("ensemble") || event.affectsConfiguration("vs-code-ai-helper")) {
      refreshModelsConfiguredContext();
    }
    if (event.affectsConfiguration("ensemble.modelSettings") || event.affectsConfiguration("vs-code-ai-helper.modelSettings")) {
      const currentModelSettings = getModelSettings();
      const changedStages = changedModelSettingStagesV1(previousModelSettings, currentModelSettings);
      previousModelSettings = currentModelSettings;
      if (changedStages.length > 0 && !consumeLocalModelSettingsWriteV1(currentModelSettings)) {
        NotificationRouter.showInformation(
          `AI Models settings changed outside this window for ${changedStages.map((stage) => STAGE_DISPLAY_NAMES[stage]).join(", ")}. ` +
          "Future rounds will use the new configuration; a round already started retains its captured model chain."
        );
      }
    }
  });
  context.subscriptions.push(modelsConfiguredListener);

  // Closes the "editor save lands mid-write" vector on
  // writeTextFileIfUnchangedV1 (fileUtils.ts) — review-flagged 2026-08-25,
  // task-fixable blocker `739cfbbb-…-1`. While a conditional write is
  // in-flight for a uri, a concurrent editor save for the SAME uri now
  // defers until the write resolves instead of racing it. A no-op for every
  // document without an in-flight conditional write.
  context.subscriptions.push(registerConditionalWriteSaveGuardV1());

  // Scope migration must resolve before the provider migration, which
  // inspects enabledProviders' post-migration state to decide whether it
  // still needs to run.
  void migrateSettingsNamespace(context)
    .then(() => migrateSettingsScope())
    .catch(error => console.error("Settings scope migration failed", error))
    .then(() => migrateEnabledProvidersForExistingModels())
    .catch(error => console.error("Provider settings migration failed", error))
    .then(() => refreshModelsConfiguredContext());
  void migrateProviderAccountActionsSetting().catch(error =>
    console.error("Provider account-actions settings migration failed", error)
  );
  if (!viewerHost) {
    context.subscriptions.push(installAutoImplementConfirmation(context));
  }
  // Recover interrupted operations before commands become available. They are
  // retained for reconciliation rather than silently discarded.
  const pendingOperations = new PendingOperationsStore(context.workspaceState);
  for (const operation of pendingOperations.recoverable()) {
    void pendingOperations.update(operation.id, "needs-reconciliation");
  }

  // A `WorkflowDecisionV1` posted by `awaitWorkflowDecisionAnswerV1` (task
  // "Actionable Hand-offs" review, architectural blocker) can only ever be
  // settled by the in-process `Promise` that posted it. If this activation
  // is a restart (window reload, crash, update) that happened while one was
  // still pending, that promise — and the round it was gating — is gone;
  // left alone the record would keep presenting as an answerable gate for
  // work that no longer exists. This is `await`ed (not fire-and-forget) so
  // it genuinely runs before commands become available: `activate` is
  // `async`, and VS Code does not treat the extension as activated — or
  // dispatch any command against it — until the promise this function
  // returns has settled, which only happens once every statement below,
  // including this one, has completed. This mirrors the cancellation-time
  // dismiss the helper itself does for the in-session case.
  // A viewer owns no waiters: sweeping there would dismiss the runner's live
  // cards, so only the runner's activation drops what a reload orphaned.
  if (!viewerHost) {
    await dismissOrphanedAwaitedDecisionsV1(context.workspaceState).catch((err) =>
      console.error("Orphaned workflow-decision sweep failed", err)
    );
  }

  // Read-only classification of legacy `creating` folders, published as a
  // barrier that both the first task-inventory publication (below) and every
  // creation/recovery command body (see TaskCreationStartupReconcilerV1's doc
  // comment, and startNewTask's use of waitUntilReady/getClassifiedFootprints)
  // must await before their first read. This replaces the old fire-and-forget
  // recoverTaskCreations call, which raced both of those.
  let startupGateReady: Promise<void> = Promise.resolve();

  // Perform startup cleanup of orphaned temp files
  try {
    const candidates = resolveTaskRootCandidates();
    const rootPaths = candidates.map((c) => c.absolutePath);
    // A viewer repairs nothing: the sweeps below mutate task state the
    // runner owns. It still runs the read-only classification (last line).
    if (!viewerHost) {
      void cleanupOrphanedTempFiles(rootPaths);
    }
    // Plan §4.1 startup step 1 ("Resume verified Safe Delete
    // journals/tombstones"), ahead of step 4's classification below: a
    // deletion journal stuck at `folderRemoved` (crash between physically
    // removing the folder and recording `externalStateResolved`) is
    // invisible to `TaskCreationStartupReconcilerV1`'s own scan, which only
    // walks folders that still exist.
    const mutatingRoots = viewerHost ? [] : rootPaths;
    const strandedDeletionSweeps = mutatingRoots.map((root) =>
      resumeStrandedTaskDeletionsV1(root, currentTaskStore, inventory).catch((err) =>
        console.error("Stranded task-deletion sweep failed", err)
      )
    );
    // Finalization-journal and activation-checkpoint recovery are startup
    // reconciliation too: both can mutate lifecycle/checkpoint state that
    // inventory publication and command reads must not observe mid-repair.
    // The plan's activation-order contract ("reconciliation completes before
    // inventory publication and command reads"; AC-CREATE-STARTUP-03: no
    // fire-and-forget reconciliation remains anywhere in activation) folds
    // them into `startupGateReady` alongside the stranded-deletion sweeps,
    // ahead of `beginClassification` — never run detached.
    const finalizationRecoveries = mutatingRoots.map((root) =>
      recoverFinalizationTree(root).then(async journals => {
        for (const journal of journals) {
          // The journaled write itself is atomic (writeAtomic rename), so a
          // crash mid-write leaves task-progress.json either fully old or
          // fully new — never partial. The only actually-interrupted step is
          // clearing the journal marker, so verifying the file still reads
          // back as valid progress is sufficient to reconcile automatically
          // instead of leaving a stale journal that would re-warn forever.
          const progressResult = await readTaskProgressStrictV1(vscode.Uri.file(journal.taskFolder));
          if (progressResult.ok) {
            await finishFinalization(journal.taskFolder);
          } else {
            // Strict cutover (plan §3.12): a corrupt progress file now warns
            // with the decoder's specific reason instead of being
            // indistinguishable from a missing one.
            NotificationRouter.showWarning(`${formatNotificationTaskLabelV1(inventory.getTaskByPath(journal.taskFolder)?.progress.displayName, journal.taskFolder)} — Could not verify an interrupted ${journal.operation} for task ${journal.taskFolder} (${progressResult.reason}). Please check its files manually.`);
          }
        }
      }).catch(err => console.error("Finalization recovery failed", err))
    );
    const checkpointRecoveries = mutatingRoots.map((root) =>
      recoverActivationCheckpoint(root, currentTaskStore).then(summary => {
        if (summary) NotificationRouter.showWarning(summary);
      }).catch(err => {
        if (!isStateLockHeldErrorV1(err)) {
          console.error("Activation checkpoint recovery failed", err);
          return;
        }
        // bugs5 Step 11: the previous extension host's lease has not expired yet (an update restart).
        // Startup does not wait for it; the recovery keeps trying for longer than the lease lasts.
        void retryWhileStateLockHeldV1(() => recoverActivationCheckpoint(root, currentTaskStore), {
          onRetry: (attempt, delayMs) =>
            console.warn(`Activation checkpoint recovery: state lock held, retry ${attempt} in ${delayMs / 1000}s`),
        })
          .then(summary => {
            if (summary) NotificationRouter.showWarning(summary);
          })
          .catch(retryErr => {
            console.error("Activation checkpoint recovery failed after retries", retryErr);
            const currentId = currentTaskStore.get();
            const currentTask = currentId ? inventory.getTaskById(currentId) : undefined;
            void postStateLockGiveUpNoticeV1({ taskFolderPath: currentTask?.taskFolderPath, canonicalId: currentId }).then((posted) => {
              if (!posted) {
                NotificationRouter.showWarning(STATE_LOCK_GIVE_UP_CHAT_TEXT_V1);
              }
            });
          });
      })
    );
    startupGateReady = Promise.all([
      ...strandedDeletionSweeps,
      ...finalizationRecoveries,
      ...checkpointRecoveries,
    ]).then(() =>
      TaskCreationStartupReconcilerV1.beginClassification(rootPaths, context.extensionUri)
    );
  } catch (err) {
    console.error("Startup temp file cleanup failed", err);
  }

  // Register the current-task decoration provider
  const decorationProvider = new CurrentTaskDecorationProvider();
  context.subscriptions.push(
    vscode.window.registerFileDecorationProvider(decorationProvider)
  );

  registerConfigureStepModelsCommand(context, settingsViewProvider);
  registerChooseAutomationLevelCommandV1(context);

  // Register commands — pass the shared inventory, currentTaskStore, and
  // context to every command that needs them.
  registerStartNewTaskCommand(context, inventory, currentTaskStore);
  registerResumeTaskCommand(context, inventory, currentTaskStore);
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "vs-code-ai-helper.resumeStoredInteraction",
      async (arg?: {
        taskFolderPath: string;
        canonicalId?: string;
        interactionId?: string;
        operationId?: string;
        admissionHandoffTokenV1?: string;
      }) => {
        if (!arg?.taskFolderPath) {
          return false;
        }
        const progress = await readTaskProgressStrictV1(vscode.Uri.file(arg.taskFolderPath));
        if (progress.ok && progress.decoded.progress.status === "paused") {
          const outcome = await resumePausedTask(inventory, currentTaskStore, {
            taskFolderPath: arg.taskFolderPath,
            canonicalId: arg.canonicalId,
          });
          if (outcome.outcome !== "resumed") {
            return false;
          }
        }
        return await chatViewProvider.resumeStoredInteractionForTaskV1(
          arg.taskFolderPath,
          arg.canonicalId,
          arg.interactionId && arg.operationId ? { interactionId: arg.interactionId, operationId: arg.operationId } : undefined,
          arg.admissionHandoffTokenV1
        );
      }
    )
  );
  // AI commands receive the full context so they can call ensureAiConsent
  registerGeneratePlanWithAICommand(context, inventory, chatViewProvider);
  registerReviewActionCommands(context, chatViewProvider);
  registerSetTaskStageCommand(context, inventory, currentTaskStore);
  // The extension-level Settings button (beside the overflow menu) opens
  // native VS Code Settings scoped to this extension; the AI Models webview
  // has its own focus command used by the missing-model guard.
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.openSettings",
    () => vscode.commands.executeCommand("workbench.action.openSettings", "@ext:j2kenton.vs-code-ai-helper")
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.openAiModels",
    async (stage?: TaskStage) => {
      const result = await revealSettingsView(settingsViewProvider);
      if (stage) {
        settingsViewProvider.focusStage(stage);
      }
      return result;
    }
  ));
  registerViewArtifactCommands(context);
  registerOpenRetainedPromptCommand(context);
  registerOpenPlanNonGoalsCommand(context);
  registerDecideOpenPlanItemsCommandV1(context);
  registerOwnerTestRunCommandsV1(context);
  registerOwnerPlanDecisionCommandV1(context);
  registerPartialScopeDecisionCommandV1(context);
  registerEnablePublishBackupCommandV1(context);
  registerAcceptPlanItemNarrowingCommandV1(context, inventory, currentTaskStore);
  registerHeldAdmissionMarkerCommandsV1(context);
  registerDraftTaskWithAICommand(context, inventory, chatViewProvider);
  registerApplyCurrentStageActionCommand(context, inventory, currentTaskStore);
  registerGoToReviewAndApplyCommandV1(context);
  registerRetryReviewWithBackupCommandV1(context);
  registerRerunReviewAfterUnchangedTreeCardCommandV1(context, chatViewProvider);
  registerOpenAndStartNewTaskCommand(context, inventory, currentTaskStore);
  registerReviewCurrentTaskCommand(context, inventory, currentTaskStore);
  registerFastForwardCurrentTaskReviewCommand(context, inventory, currentTaskStore);
  registerRecoverLastAiResponseCommand(context);
  registerPauseTaskCommand(context, inventory, currentTaskStore);
  registerArchiveTaskCommands(context, inventory, currentTaskStore);
  registerPinTaskCommands(context, inventory);
  registerReconcilePlanChecklistCommands(context, inventory, currentTaskStore);
  registerKimiReadConfigCommands(context);
  registerUndeliveredPromptEditsCommands(context);
  registerHandoffChecksCommandsV1(context, inventory);
  registerSettleChecklistItemCommandV1(context, inventory, currentTaskStore);
  registerApplyReviewerVerifiedTicksCommands(context, inventory, currentTaskStore);
  registerPlanRevisionCommandsV1(context, inventory, currentTaskStore);
  registerTaskCreationRecoveryCommands(context, inventory, currentTaskStore);
  registerApplyHighLevelReviewChangesCommand(context, inventory);
  registerApplyLowLevelReviewChangesCommand(context, inventory);
  registerCommitAndPushTaskCommand(context, inventory, currentTaskStore, chatViewProvider);
  registerMetaResourcesMigrationCommand(context, inventory, currentTaskStore);
  registerChoosePublishScopeCommand(context, inventory);
  registerChatWithStageCommand(context, inventory, chatViewProvider, currentTaskStore);
  registerRunLintingFixesCommand(context, inventory, chatViewProvider);
  registerRunPublishChecksCommand(context, inventory, currentTaskStore);
  registerCheckAndReviewPublishCommand(context);
  const taskActionScheduler = registerScheduleTaskResumeCommand(context, inventory);
  registerMarkTaskDoneCommand(context, inventory, currentTaskStore);
  registerViewStageChangesCommands(context, inventory);
  registerRenameTaskCommands(context, inventory);

  // Register the viewDisclaimer command — opens the packaged DISCLAIMER.md
  // in the markdown preview so users can read it inside VS Code at any time.
  // This command is also wired into the first-use consent modal's
  // "View Disclaimer" button.
  const viewDisclaimerDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.viewDisclaimer",
    () => {
      const disclaimerUri = vscode.Uri.joinPath(
        context.extensionUri,
        "DISCLAIMER.md"
      );
      void vscode.commands.executeCommand(
        "markdown.showPreview",
        disclaimerUri
      );
    }
  );
  context.subscriptions.push(viewDisclaimerDisposable);

  // taskTreeProvider/tasksTreeView and statusTreeProvider/statusTreeView were
  // already constructed and registered above, alongside the other view
  // providers; the rest of the status-view wiring continues here.
  // Lets stuck review iteration (reviewEscalation.ts) post its "what should
  // I do?" question straight into Chat With AI, mirroring how
  // draftTaskWithAI surfaces blocking open questions there.
  initReviewEscalationChat(chatViewProvider);
  // Central operation → terminal-entry bridge (contract C1): every root
  // operation's end is recorded as a persistent Notifications entry from the
  // registry's own lifecycle event, so the in-progress row never just
  // vanishes and no command has to remember to post its own message.
  context.subscriptions.push(installOperationNotificationBridge());
  // Read-only fallback document for Notifications rows with no known
  // click-to-open target (D11) — registered once, for the lifetime of the
  // extension, so every ensemble-notification: URI it hands out resolves.
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      ENSEMBLE_NOTIFICATION_SCHEME,
      new NotificationContentProvider()
    )
  );
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.clearNotifications",
    () => {
      releaseHeldLists();
      statusTreeProvider.clear();
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.filterNotifications",
    () => {
      releaseHeldLists();
      return statusTreeProvider.chooseLevelFilter();
    }
  ));
  // Pane search (session-only; see TaskTreeProvider/StatusTreeProvider). The
  // banner (`TreeView.message`) is what keeps an active filter from looking
  // like missing rows, so it is refreshed whenever the counts can change, not
  // only when the query does. The `...SearchActive` context keys gate the
  // title-bar clear buttons and only change with the query.
  const refreshTasksSearchBanner = (): void => {
    const summary = taskTreeProvider.getSearchSummary();
    tasksTreeView.message = summary
      ? `Search: '${taskTreeProvider.getSearchQuery()}' — ${summary.matched} of ${summary.total} tasks`
      : undefined;
  };
  const applyTasksSearch = async (query: string): Promise<void> => {
    releaseHeldLists();
    taskTreeProvider.setSearchQuery(query);
    await vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.tasksSearchActive",
      taskTreeProvider.getSearchQuery().length > 0
    );
    refreshTasksSearchBanner();
  };
  const paneFind = new PaneFindV1();
  const hasNotificationRows = async (): Promise<boolean> => ((await statusTreeProvider.getChildren()) ?? []).length > 0;
  const findInTasks = { viewId: TASKS_VIEW_ID, data: heldTasks, isVisible: () => tasksTreeView.visible, hidesOthers: false };
  const findInNotifications = { viewId: STATUS_VIEW_ID, data: heldNotifications, isVisible: () => statusTreeView.visible, hidesOthers: true };
  const findInAudit = { viewId: AUDIT_VIEW_ID, data: heldAudit, isVisible: () => auditTreeView.visible, hidesOthers: true };
  const refreshNotificationsSearchBanner = (): void => {
    const summary = statusTreeProvider.getSearchSummary();
    statusTreeView.message = summary
      ? `Search: '${statusTreeProvider.getSearchQuery()}' — ${summary.matched} of ${summary.total} notifications`
      : undefined;
  };
  const applyNotificationsSearch = async (query: string): Promise<void> => {
    releaseHeldLists();
    statusTreeProvider.setSearchQuery(query);
    await vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.notificationsSearchActive",
      statusTreeProvider.getSearchQuery().length > 0
    );
    refreshNotificationsSearchBanner();
  };
  context.subscriptions.push(
    taskTreeProvider.onDidLoadTasks(refreshTasksSearchBanner),
    statusTreeProvider.onDidChangeTreeData(refreshNotificationsSearchBanner),
    heldTasks,
    heldTasks.releaseOnUse(tasksTreeView),
    heldNotifications,
    heldNotifications.releaseOnUse(statusTreeView),
    heldAudit,
    heldAudit.releaseOnUse(auditTreeView),
    registerPaneFilterMenuV1("tasks", taskTreeProvider.filterMenu, taskTreeProvider.onDidChangeTreeData, heldTasks),
    registerPaneFilterMenuV1(
      "notifications",
      statusTreeProvider.filterMenu,
      statusTreeProvider.onDidChangeTreeData,
      heldNotifications
    ),
    registerPaneFilterMenuV1("chat", chatViewProvider.filterMenu, chatViewProvider.onDidChangeRowFilter),
    // With any task there is a row, because a filter or search that hides them all has a row saying so.
    vscode.commands.registerCommand("vs-code-ai-helper.findInTasks", () =>
      paneFind.open(findInTasks, inventory.getTasks().length > 0)
    ),
    vscode.commands.registerCommand("vs-code-ai-helper.findInNotifications", async () =>
      paneFind.open(findInNotifications, await hasNotificationRows())
    ),
    vscode.commands.registerCommand("vs-code-ai-helper.searchTasks", async () => {
      const query = await vscode.window.showInputBox({
        title: "Search tasks",
        prompt: "Show only tasks matching every word (name, folder or stage). Leave empty to clear.",
        value: taskTreeProvider.getSearchQuery(),
      });
      // Esc leaves the current query untouched; an empty submit clears it.
      if (query === undefined) return;
      await paneFind.close(findInTasks, inventory.getTasks().length > 0);
      await applyTasksSearch(query);
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.clearTasksSearch", () => applyTasksSearch("")),
    vscode.commands.registerCommand("vs-code-ai-helper.searchNotifications", async () => {
      const query = await vscode.window.showInputBox({
        title: "Search notifications",
        prompt: "Show only notifications containing every word. Leave empty to clear.",
        value: statusTreeProvider.getSearchQuery(),
      });
      if (query === undefined) return;
      await paneFind.close(findInNotifications, await hasNotificationRows());
      await applyNotificationsSearch(query);
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.clearNotificationsSearch", () => applyNotificationsSearch(""))
  );
  // Inline cancel button on cancellable running-operation rows in the
  // Notifications view. Cancellation is a request: it fires the operation's
  // token (cascading to running children) and the row shows "cancelling…"
  // until the run observes the token and ends.
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.cancelOperation",
    (node?: { id?: string; sourceOperationId?: string; taskFolderPath?: string; claimId?: string }) => {
      releaseHeldLists();
      let operationId = typeof node?.id === "string" ? node.id : node?.sourceOperationId;
      // A busy-refusal Cancel raised while only an admission claim existed names the task and
      // that claim. The operation holding the task is looked up now, but only while the same
      // claim still holds it: an ended or replaced action is never cancelled by this card.
      if (typeof operationId !== "string" && typeof node?.taskFolderPath === "string") {
        const target = resolveClaimCancelTargetV1(node.taskFolderPath, node.claimId, {
          currentClaimId: currentAdmissionClaimIdForTaskV1,
          liveOperationId: (folder) => getLiveTaskOperationV1(folder)?.operationId,
        });
        if (target.kind !== "operation") {
          NotificationRouter.showInformation(target.message);
          return;
        }
        operationId = target.operationId;
      }
      if (typeof operationId !== "string") return;
      const opTaskName = taskOperations.getAll().find((op) => op.id === operationId)?.taskName;
      if (!taskOperations.cancelOperation(operationId, "notifications")) {
        const refusal = taskOperations.describeCancelRefusalV1(operationId);
        NotificationRouter.showInformation(
          opTaskName !== undefined ? `${formatTaskNameForDisplay(opTaskName)} — ${refusal}` : refusal
        );
      }
    }
  ));
  // Release stale work-admission markers that block task operations after a
  // crash or hung fast-forward loop. Scans for markers last renewed >20 min ago.
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.releaseStuckAdmissionMarkers",
    () => releaseStuckAdmissionMarkers()
  ));
  // Inline "act on this" button on notification rows that carry a concrete
  // follow-up (e.g. "Publish Anyway" after auto-publish was skipped). Kept
  // separate from the row's own click command so clicking the row still
  // navigates to the notification's full text/target (D11) and this
  // dedicated action never gets silently dropped by that navigation.
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.runNotificationAction",
    (node?: unknown) => {
      if (!node) return;
      releaseHeldLists();
      statusTreeProvider.runAction(node as Parameters<StatusTreeProvider["runAction"]>[0]);
    }
  ));
  registerOpenGeneralAssistantCommand(context, inventory, chatViewProvider);
  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.openChatData", () =>
      chatViewProvider.openChatDataForCurrentTarget()
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.resetChatHistory", () =>
      chatViewProvider.resetHistoryForCurrentTarget()
    )
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.searchChat", () => chatViewProvider.searchChat()),
    vscode.commands.registerCommand("vs-code-ai-helper.filterChat", () => chatViewProvider.chooseChatFilter()),
    vscode.commands.registerCommand("vs-code-ai-helper.clearChatSearch", () => chatViewProvider.clearChatSearch())
  );
  // The single "Review decision in Chat" action a pending WorkflowDecisionV1's
  // announcing notification (notifyPendingWorkflowDecision) and a task-tree
  // pending-decision affordance both route through: open Chat With AI on the
  // decision's task/stage, where the explained choice itself renders. Never
  // the decision surface itself — see chatView.ts's module header.
  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.openWorkflowDecision", async (target: ChatTarget) => {
      await chatViewProvider.showRowKindV1("openCard");
      await chatViewProvider.open(target);
    })
  );
  // The task-tree "Review Pending Decision" affordance (taskTreeProvider.ts
  // PART 3): VS Code invokes a view/item/context command with the TreeItem
  // itself as its argument, not a ChatTarget, so this wrapper derives the
  // target from the TaskNode's task and its most-recently-posted pending
  // decision (`TaskNode.pendingDecision`) — routed to that decision's own
  // stage, since decisions render stage-scoped in Chat With AI.
  context.subscriptions.push(
    vscode.commands.registerCommand("vs-code-ai-helper.viewPendingTaskDecision", async (node?: TaskNode) => {
      const decision = node?.pendingDecision;
      if (!node || !decision) return;
      const target: ChatTarget = {
        canonicalId: node.task.canonicalId ?? node.task.folderUri.fsPath,
        taskFolderPath: node.task.folderUri.fsPath,
        stage: decision.stage,
        taskName: node.task.progress.displayName,
      };
      await chatViewProvider.showRowKindV1("openCard");
      await chatViewProvider.open(target);
    })
  );

  const progressBinder = new ViewProgressBinder(taskOperations);
  context.subscriptions.push(progressBinder);

  // ── Runner activity, visible in viewers (hostOperationsMirrorV1.ts) ─────
  if (hostRole === "runner" && relayDir !== undefined) {
    let writeTimer: NodeJS.Timeout | undefined;
    /** When this runner started publishing — see the duplicate check below. */
    const runnerActivatedAtV1 = Date.now();
    const writeSnapshot = (): void => {
      writeTimer = undefined;
      const operations = taskOperations
        .getAll()
        .filter((op) => op.state === "running")
        .filter((op) => !taskOperations.isMirroredOperation(op.id))
        .map((op) => ({
          id: op.id,
          key: op.key,
          label: op.label,
          taskName: op.taskName,
          startedAt: op.startedAt,
          waitingForUser: op.waitingForUser,
          exclusive: op.exclusive,
          cancellable: op.cancellable,
          ...(op.parentId !== undefined ? { parentId: op.parentId } : {}),
          ...(op.stage !== undefined ? { stage: op.stage } : {}),
          ...(op.kind !== undefined ? { kind: op.kind } : {}),
          ...(op.detail !== undefined ? { detail: op.detail } : {}),
          ...(op.modelId !== undefined ? { modelId: op.modelId } : {}),
          ...(op.activity !== undefined ? { activity: op.activity } : {}),
          ...(op.activityStartedAt !== undefined ? { activityStartedAt: op.activityStartedAt } : {}),
          ...(op.resultTargetUri !== undefined ? { resultTargetUri: op.resultTargetUri } : {}),
        }));
      void writeRunnerOperationsSnapshotV1(relayDir, {
        writtenAt: Date.now(),
        operations,
        activationId: runnerActivationIdV1,
      });
    };
    // Debounced: activity reports can arrive many times a second.
    const scheduleSnapshot = (): void => {
      if (writeTimer === undefined) {
        writeTimer = setTimeout(writeSnapshot, 500);
      }
    };
    // Pending decisions, for viewers (hostDecisionMirrorV1.ts). Re-written on
    // the heartbeat too: an in-process orphan mark changes what is pending
    // without a store write.
    const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
    let lastDecisionsSignature: string | undefined;
    // Same rule as the task tree: a completed or archived task's decisions are
    // not published, so a surface built on decisions-v1.json cannot show them.
    const readMirroredTaskStatus = async (taskCanonicalId: string): Promise<string | undefined> => {
      const result = await readTaskProgressStrictV1(vscode.Uri.file(taskCanonicalId));
      return result.ok ? result.decoded.progress.status : undefined;
    };
    const publishablePending = (): Promise<readonly WorkflowDecisionV1[]> =>
      filterDecisionsOfLiveTasksV1(decisionStore.listPending(), readMirroredTaskStatus);
    const writeDecisions = (): void => {
      void publishablePending().then((pending) => {
        const signature = JSON.stringify(pending);
        // The signature is only remembered once the write actually LANDED, and
        // a heartbeat rewrites it regardless, so a failed or superseded write
        // cannot leave a viewer showing a settled question forever (review,
        // 2026-09-17). Writes are serialized in hostMirrorWriteV1.ts.
        return writeRunnerDecisionsSnapshotV1(relayDir, pending).then((written) => {
          if (written) {
            lastDecisionsSignature = signature;
          }
        });
      });
    };
    const writeDecisionsIfChanged = (): void => {
      void publishablePending().then((pending) => {
        if (JSON.stringify(pending) !== lastDecisionsSignature) {
          writeDecisions();
        }
      });
    };
    const decisionsListener = decisionStore.onDidChange(writeDecisionsIfChanged);
    // Unconditional on the heartbeat: it also refreshes `writtenAt`, which is
    // how a viewer knows these decisions are still answerable at all.
    const decisionsHeartbeat = setInterval(writeDecisions, RUNNER_OPERATIONS_HEARTBEAT_MS_V1);
    writeDecisions();
    context.subscriptions.push(decisionsListener, { dispose: () => clearInterval(decisionsHeartbeat) });
    const operationsListener = taskOperations.onDidChange(scheduleSnapshot);
    // The heartbeat is what lets a viewer tell "still running" from "the
    // runner stopped writing".
    const heartbeat = setInterval(writeSnapshot, RUNNER_OPERATIONS_HEARTBEAT_MS_V1);
    writeSnapshot();
    // TWO runner windows on ONE task root — two worktrees pointed at the same
    // `metaResourcesPath`, or the same workspace opened twice — silently
    // corrupt each other: relay requests are claimed by whichever sweeps
    // first (so a round can run in the wrong checkout), the two overwrite
    // each other's snapshot, and Stop starts failing with "that operation
    // belonged to an earlier run of the runner". A runner cannot refuse to
    // start, but it must not stay quiet about it (verification review,
    // 2026-09-18). Detected by a snapshot NEWER than our own last write and
    // carrying another activation id, which a restart of this same runner
    // can never produce.
    let duplicateRunnerWarnedV1 = false;
    const duplicateRunnerCheck = setInterval(() => {
      if (duplicateRunnerWarnedV1) {
        return;
      }
      void readRunnerOperationsSnapshotV1(relayDir).then((snapshot) => {
        if (
          duplicateRunnerWarnedV1 ||
          snapshot?.activationId === undefined ||
          snapshot.activationId === runnerActivationIdV1 ||
          // Written AFTER this runner activated. A snapshot from this
          // runner's own previous life also carries a different activation id
          // but can only be older than our activation, so this one comparison
          // separates "someone else is writing" from "we restarted". The
          // earlier version compared against our own last write instead,
          // which the heartbeat refreshed to `now` immediately before every
          // read — the check could never fire (verification review,
          // 2026-09-18).
          snapshot.writtenAt <= runnerActivatedAtV1
        ) {
          return;
        }
        duplicateRunnerWarnedV1 = true;
        NotificationRouter.showWarning(
          "Another runner window is publishing to this task root as well. Two runners on one task root claim " +
            "each other's actions and overwrite each other's status — close one of them, or give each workspace " +
            "its own task root (the `metaResourcesPath` setting)."
        );
      });
    }, RUNNER_OPERATIONS_HEARTBEAT_MS_V1);
    context.subscriptions.push(operationsListener, {
      dispose: () => {
        clearInterval(heartbeat);
        clearInterval(duplicateRunnerCheck);
        if (writeTimer !== undefined) {
          clearTimeout(writeTimer);
        }
        // A clean shutdown publishes "nothing is running" so viewers stop
        // showing this runner's work as live for the whole stale window — and
        // names whatever was still running, because an empty snapshot with a
        // fresh timestamp otherwise reads exactly like the work completing.
        const abandoned = taskOperations
          .getAll()
          .filter((op) => op.parentId === undefined && op.state === "running" && !taskOperations.isMirroredOperation(op.id))
          .map((op) => ({ label: op.label, taskName: op.taskName }));
        void writeRunnerOperationsSnapshotV1(relayDir, {
          writtenAt: Date.now(),
          operations: [],
          activationId: runnerActivationIdV1,
          ...(abandoned.length > 0 ? { stoppedWhileRunning: abandoned } : {}),
        });
      },
    });
  }
  if (viewerHost && relayDir !== undefined) {
    // The runner's operations go into this window's own registry, so the
    // stage-row spinners, the Notifications rows, the progress bar and the
    // badges all render them exactly as they render a local run.
    let runnerActivationSeenV1: string | undefined;
    taskOperations.configureMirroredOperationCancel((operationId) => {
      const opTaskName = taskOperations.getAll().find((op) => op.id === operationId)?.taskName;
      const opTaskLabel = opTaskName !== undefined ? formatTaskNameForDisplay(opTaskName) : undefined;
      void hostRelay
        ?.send(
          { kind: "cancelOperation", operationId, ...(runnerActivationSeenV1 ? { activationId: runnerActivationSeenV1 } : {}) },
          { timeoutMs: 60 * 1000 }
        )
        .then((response) => {
          if (!response.ok) {
            NotificationRouter.showWarning(
              opTaskLabel !== undefined
                ? `${opTaskLabel} — The runner could not cancel the operation: ${response.reason ?? "unknown reason"}`
                : `The runner could not cancel the operation: ${response.reason ?? "unknown reason"}`
            );
          }
        })
        .catch((error: unknown) => {
          NotificationRouter.showWarning(
            opTaskLabel !== undefined
              ? `${opTaskLabel} — Could not reach the runner: ${error instanceof Error ? error.message : String(error)}`
              : `Could not reach the runner: ${error instanceof Error ? error.message : String(error)}`
          );
        });
    });
    const runnerStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
    runnerStatus.command = `${STATUS_VIEW_ID}.focus`;
    let mirroredRootsShownV1: readonly { label: string; taskName: string }[] = [];
    let lastAbandonedWarnedAtV1: number | undefined;
    let undecodableDecisionsWarnedV1 = false;
    const refreshRunnerStatus = async (): Promise<void> => {
      const snapshot = await readRunnerOperationsSnapshotV1(relayDir);
      const now = Date.now();
      runnerActivationSeenV1 = snapshot?.activationId;
      const live = liveMirroredOperationsV1(snapshot, now);
      // The runner going silent mid-work must not look like the work
      // finishing: dropping the rows is visually identical to a clean
      // completion, which had users going to look for output that was never
      // produced (review, 2026-09-17). Say it once, per root that vanished.
      const abandoned =
        snapshot?.stoppedWhileRunning !== undefined && snapshot.writtenAt !== lastAbandonedWarnedAtV1
          ? snapshot.stoppedWhileRunning
          : undefined;
      if (abandoned !== undefined) {
        // The runner said so itself as it stopped (a reload, a restart).
        // DATED rather than suppressed when old: the likeliest reader is
        // someone opening a viewer the next morning, and "an Implementation
        // round was abandoned overnight" is exactly what they need to know.
        // An earlier attempt at this hid the notice for anything over an
        // hour, which removed it from that journey entirely (verification
        // review, 2026-09-18).
        lastAbandonedWarnedAtV1 = snapshot!.writtenAt;
        const stoppedAt = new Date(snapshot!.writtenAt).toLocaleString();
        for (const root of abandoned) {
          NotificationRouter.showWarning(
            `${root.label} — "${root.taskName}": the runner stopped at ${stoppedAt} while this was running, so its outcome is unknown. Check the runner VS Code on the box.`
          );
        }
      } else if (live.length === 0 && mirroredRootsShownV1.length > 0 && !isRunnerReportingV1(snapshot, now)) {
        // It went silent without saying anything (crash, container rebuild).
        for (const root of mirroredRootsShownV1) {
          NotificationRouter.showWarning(
            `${root.label} — "${root.taskName}": the runner stopped reporting while this was running, so its outcome is unknown. Check the runner VS Code on the box.`
          );
        }
      }
      mirroredRootsShownV1 = live
        .filter((op) => op.parentId === undefined)
        .map((op) => ({ label: op.label, taskName: op.taskName }));
      taskOperations.setMirroredOperations(
        live.map((op) => ({
          ...op,
          stage: op.stage as TaskStage | undefined,
          kind: op.kind as OperationKind | undefined,
          exclusive: op.exclusive ?? op.parentId === undefined,
          cancellable: op.cancellable ?? false,
          state: "running" as const,
        }))
      );
      // Only what the registry cannot say: the runner went silent.
      const view = describeRunnerActivityV1(snapshot, now);
      if (view.kind === "stale") {
        runnerStatus.text = "$(warning) Runner not responding";
        runnerStatus.tooltip = `The runner stopped reporting ${Math.round(view.sinceMs / 60000)} min ago while work was listed as running. Is the runner VS Code on the box up?`;
        runnerStatus.show();
      } else if (!isRunnerReportingV1(snapshot, now)) {
        // Idle and "there is no runner" used to look identical: nothing was
        // shown, the tree and Chat rendered normally, and the user learned
        // only on pressing an action that nothing could run. With one runner
        // window per workspace (7fecd58) a missing runner is an everyday
        // state, so it is said up front (verification review, 2026-09-18).
        runnerStatus.text = "$(warning) No runner for this workspace";
        runnerStatus.tooltip =
          snapshot === undefined
            ? "The runner has never reported here — is the runner VS Code running on the box for this workspace? Actions pressed here cannot run until it is."
            : `The runner has not reported for ${Math.round((now - snapshot.writtenAt) / 60000)} min — is the runner VS Code running on the box for this workspace? Actions pressed here cannot run until it is.`;
        runnerStatus.show();
      } else {
        runnerStatus.hide();
      }
    };
    const operationsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(relayDir, HOST_OPERATIONS_MIRROR_FILENAME_V1)
    );
    operationsWatcher.onDidCreate(() => void refreshRunnerStatus());
    operationsWatcher.onDidChange(() => void refreshRunnerStatus());
    const refreshRunnerDecisions = async (): Promise<void> => {
      const snapshot = await readRunnerDecisionsSnapshotV1(relayDir, (stage) =>
        Object.prototype.hasOwnProperty.call(STAGE_DISPLAY_NAMES, stage)
      );
      // A decision is only answerable while the runner is there to take the
      // answer, so a stale snapshot shows nothing rather than a card that
      // waits out the relay timeout when pressed.
      const live = liveMirroredDecisionsV1(snapshot, Date.now(), RUNNER_OPERATIONS_STALE_MS_V1);
      if (viewerDecisions?.setDecisions(live)) {
        notifyWorkflowDecisionsChangedV1(decisionsState);
      }
      // A question this window cannot render is still a question the round is
      // waiting on: saying nothing left the panel asserting "Waiting for your
      // answer" with no card to answer.
      //
      // Latched, NOT keyed on the snapshot's timestamp: the runner rewrites
      // that file every 30 seconds with a fresh `writtenAt`, so keying on it
      // meant a new warning — and a Notifications view stealing focus — every
      // 30 seconds for as long as the question stayed open. And gated on the
      // runner still reporting, so a snapshot left behind by a runner that is
      // long gone does not announce a question nobody can answer
      // (verification review, 2026-09-18).
      const undecodable =
        snapshot !== undefined && Date.now() - snapshot.writtenAt <= RUNNER_OPERATIONS_STALE_MS_V1
          ? snapshot.undecodable
          : 0;
      if (undecodable === 0) {
        undecodableDecisionsWarnedV1 = false;
      } else if (!undecodableDecisionsWarnedV1) {
        undecodableDecisionsWarnedV1 = true;
        NotificationRouter.showWarning(
          `The runner is waiting on ${undecodable} question${undecodable === 1 ? "" : "s"} this ` +
            "window cannot show (its format is not one this version understands). Answer it in the runner VS Code " +
            "on the box, or update this window's extension to the runner's version."
        );
      }
    };
    const decisionsWatcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(relayDir, HOST_DECISIONS_MIRROR_FILENAME_V1)
    );
    decisionsWatcher.onDidCreate(() => void refreshRunnerDecisions());
    decisionsWatcher.onDidChange(() => void refreshRunnerDecisions());
    context.subscriptions.push(decisionsWatcher);
    const operationsTimer = setInterval(() => {
      void refreshRunnerStatus();
      void refreshRunnerDecisions();
    }, 10 * 1000);
    void refreshRunnerStatus();
    void refreshRunnerDecisions();
    context.subscriptions.push(runnerStatus, operationsWatcher, {
      dispose: () => {
        clearInterval(operationsTimer);
        taskOperations.setMirroredOperations([]);
        taskOperations.configureMirroredOperationCancel(undefined);
      },
    });
  }

  const taskStatusBar = new TaskStatusBar(currentTaskStore);
  // Mirrors Source Control's changed-file-count overlay on its activity-bar
  // icon: when nothing is running, the Tasks view badge shows the count of
  // active + paused tasks (there is no separate "resumed" status — a
  // resumed task is just "active"). "creating" is excluded too: a task
  // still being created isn't yet something the user needs to act on.
  // While real background work is running, the
  // native progress spinner (ViewProgressBinder, above) already occupies
  // that same icon, so the badge steps aside rather than visually competing
  // with it — recomputed on every task-list reload and on every
  // taskOperations change (work starting/stopping).
  let lastLoadedTasks: readonly IncompleteTask[] = [];
  const ACTIVE_TASK_BADGE_STATUSES: ReadonlySet<TaskStatus> = new Set(["active", "paused"]);
  const refreshTaskCountBadge = (): void => {
    if (taskOperations.hasAnyRunning()) {
      tasksTreeView.badge = undefined;
      return;
    }
    const count = lastLoadedTasks.filter((t) => ACTIVE_TASK_BADGE_STATUSES.has(t.progress.status ?? "active")).length;
    tasksTreeView.badge = count > 0
      ? { value: count, tooltip: `${count} active task${count === 1 ? "" : "s"}` }
      : undefined;
  };
  const badgeOperationsListener = taskOperations.onDidChange(refreshTaskCountBadge);
  const tasksLoadedListener = taskTreeProvider.onDidLoadTasks((tasks) => {
    // tasksInitialized/isLoadingTasks are now set authoritatively by
    // TaskInventory.refresh() (see taskInventory.ts) rather than here: this
    // event also fires from render-triggered loadTasks() calls that read a
    // still-empty inventory before the first refresh() resolves, which used
    // to flip tasksInitialized to true prematurely and made the tasks view
    // briefly show its "No tasks yet" empty state on every activation.
    const currentTaskCanonicalId = currentTaskStore.get();
    const currentTaskStage = currentTaskCanonicalId
      ? inventory.getTaskById(currentTaskCanonicalId)?.progress.currentStage
      : undefined;
    void vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.currentTaskStage",
      currentTaskStage
    );
    taskStatusBar.update(tasks, currentTaskCanonicalId);
    lastLoadedTasks = tasks;
    refreshTaskCountBadge();
  });

  const refreshCommand = vscode.commands.registerCommand(
    "vs-code-ai-helper.refreshTasksView",
    // A full filesystem rescan (added/removed/modified task folders and
    // files), not just a tree repaint: inventory.refresh() re-runs
    // discoverAllTasks() and fires onDidChange, which the tree already
    // subscribes to (taskTreeProvider.ts's constructor), so no separate
    // taskTreeProvider.refresh() call is needed here. Never touches
    // taskOperations, so a running implementation/review/publish is
    // untouched.
    () => {
      releaseHeldLists();
      return inventory.refresh();
    }
  );
  // The line above the list, and which of the title-bar buttons show.
  const syncAuditView = (): void => {
    auditTreeView.message = auditTreeProvider.getBanner();
    void vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.auditAllExpanded",
      auditTreeProvider.isAllExpanded()
    );
    void vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.auditSearchActive",
      auditTreeProvider.isFinding() || auditTreeProvider.getSearchQuery().length > 0
    );
  };
  const applyAuditSearch = (query: string): void => {
    releaseHeldLists();
    auditTreeProvider.setSearchQuery(query);
    syncAuditView();
  };
  const setAuditAllExpanded = (expanded: boolean): void => {
    releaseHeldLists();
    auditTreeProvider.setAllExpanded(expanded);
    syncAuditView();
  };
  syncAuditView();
  context.subscriptions.push(
    auditTreeProvider.onDidLoad(syncAuditView),
    registerPaneFilterMenuV1("audit", auditTreeProvider.filterMenu, auditTreeProvider.onDidChangeTreeData, heldAudit),
    vscode.commands.registerCommand("vs-code-ai-helper.findInAudit", async () => {
      // A hidden list loads nothing, so it is shown first.
      const wasVisible = auditTreeView.visible;
      if (!wasVisible) await vscode.commands.executeCommand(`${AUDIT_VIEW_ID}.focus`);
      const hasTasks = inventory.getTasks().length > 0;
      if (hasTasks && !auditTreeProvider.isFinding()) {
        auditTreeProvider.setFinding(true);
        syncAuditView();
        // The box opens after the rows are in, or their repaint would take the cursor out of it.
        await vscode.window.withProgress({ location: { viewId: AUDIT_VIEW_ID } }, () => auditTreeProvider.whenLoaded());
        if (!auditTreeProvider.isFinding()) return;
      }
      await paneFind.open(findInAudit, hasTasks, wasVisible);
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.refreshAudit", () => {
      releaseHeldLists();
      auditTreeProvider.refresh();
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.expandAllAudit", () => setAuditAllExpanded(true)),
    vscode.commands.registerCommand("vs-code-ai-helper.collapseAllAudit", () => setAuditAllExpanded(false)),
    vscode.commands.registerCommand("vs-code-ai-helper.filterAuditByStatus", () => {
      releaseHeldLists();
      return auditTreeProvider.chooseStatusFilter();
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.resetAuditStatusFilter", () => {
      releaseHeldLists();
      return auditTreeProvider.resetStatusFilter();
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.searchAudit", async () => {
      const query = await vscode.window.showInputBox({
        title: "Search audit",
        prompt:
          "Show only what matches every word (task, round, model, changed file, run file or commit). Leave empty to clear.",
        value: auditTreeProvider.getSearchQuery(),
      });
      // Esc leaves the current query untouched; an empty submit clears it.
      if (query === undefined) return;
      await paneFind.close(findInAudit, inventory.getTasks().length > 0);
      applyAuditSearch(query);
    }),
    vscode.commands.registerCommand("vs-code-ai-helper.clearAuditSearch", async () => {
      applyAuditSearch("");
      await paneFind.close(findInAudit, inventory.getTasks().length > 0);
    }),
    vscode.workspace.registerTextDocumentContentProvider(
      AUDIT_COMMIT_SCHEME_V1,
      new AuditCommitContentProviderV1()
    )
  );
  const expandAllCommand = vscode.commands.registerCommand(
    "vs-code-ai-helper.expandAllTasks",
    async () => {
      releaseHeldLists();
      await taskTreeProvider.expandAll(tasksTreeView);
      void vscode.commands.executeCommand(
        "setContext",
        "vs-code-ai-helper.taskListAllExpanded",
        true
      );
    }
  );
  const collapseAllCommand = vscode.commands.registerCommand(
    "vs-code-ai-helper.collapseAllTasks",
    () => {
      releaseHeldLists();
      taskTreeProvider.collapseAll();
      void vscode.commands.executeCommand(
        "setContext",
        "vs-code-ai-helper.taskListAllExpanded",
        false
      );
    }
  );
  void vscode.commands.executeCommand(
    "setContext",
    "vs-code-ai-helper.taskListAllExpanded",
    false
  );
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.filterTasksByStatus",
    () => {
      releaseHeldLists();
      return taskTreeProvider.chooseStatusFilter();
    }
  ));
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.resetTaskStatusFilter",
    () => {
      releaseHeldLists();
      return taskTreeProvider.resetStatusFilter();
    }
  ));
  // Bound as the click command for stage rows whose artifact doesn't exist
  // on disk yet (e.g. an auto-triggered review is still generating it) so
  // clicking gives feedback instead of silently doing nothing — see
  // StageNode in taskTreeProvider.ts.
  context.subscriptions.push(vscode.commands.registerCommand(
    "vs-code-ai-helper.stageArtifactNotReady",
    (message?: string) => {
      NotificationRouter.showWarning(
        message ?? "This stage's artifact has not been created yet."
      );
    }
  ));
  const statusBarMenuCommand = vscode.commands.registerCommand(
    "vs-code-ai-helper.statusBarMenu",
    () => taskStatusBar.showMenu()
  );

  // Refresh inventory and tree whenever any task's progress file changes.
  // Awaits startupGateReady first (like the first refresh below) so a
  // watcher event firing during activation — e.g. another window finishing a
  // write to task-progress.json — can never publish inventory ahead of the
  // read-only creating-folder classification pass. (inventory.refresh() also
  // awaits the same barrier internally as defense-in-depth; these explicit
  // chains stay as the visible, test-asserted ordering contract.)
  const progressWatcher = vscode.workspace.createFileSystemWatcher(
    `**/${TASK_PROGRESS_FILENAME}`
  );
  // A viewer only re-reads: arming schedules here would let it claim
  // scheduled-run leases and dispatch owed continuations the runner owns.
  const armSchedulesUnlessViewer = async (): Promise<void> => {
    if (!viewerHost) {
      await taskActionScheduler.armAll();
    }
  };
  // Debounced (RC2 item 11, Step 46), same trailing-debounce shape as
  // implChecklistWatcher below: task-progress.json is rewritten on every
  // activity tick of every running round, and each write is its own
  // filesystem event — without this, a full `inventory.refresh()` (which
  // re-discovers every task and re-reads every task's progress file from
  // disk) ran once per tick instead of once per burst of ticks.
  let progressRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const onProgressChange = (): void => {
    if (progressRefreshTimer !== undefined) {
      clearTimeout(progressRefreshTimer);
    }
    progressRefreshTimer = setTimeout(() => {
      progressRefreshTimer = undefined;
      void startupGateReady.then(() => inventory.refresh()).then(async () => {
        await armSchedulesUnlessViewer();
        taskTreeProvider.refresh();
      });
    }, 500);
  };
  progressWatcher.onDidCreate(onProgressChange);
  progressWatcher.onDidChange(onProgressChange);
  progressWatcher.onDidDelete(onProgressChange);

  // Live implementation percentage: a run ticks boxes in plan-final.md and
  // nothing else changes on disk mid-round (task-progress.json is untouched),
  // so the percentage on the Tasks row, status bar and chat header would only
  // catch up when the round ended. Re-render on plan-final.md changes,
  // debounced and coalesced per folder. The handler and everything it calls
  // perform no document writes or saves — the surfaces re-read via the
  // display-only `readPlanOfRecordForDisplayV1` precisely so that a refresh
  // firing mid-run can never save a plan-final.md editor the user is typing
  // in — and it neither refreshes the inventory nor arms schedules.
  const implChecklistWatcher = vscode.workspace.createFileSystemWatcher(
    `**/${IMPLEMENTATION_FILENAME}`
  );
  const pendingImplChecklistFiles = new Map<string, vscode.Uri>();
  let implChecklistTimer: ReturnType<typeof setTimeout> | undefined;
  const onImplChecklistChange = (uri: vscode.Uri): void => {
    pendingImplChecklistFiles.set(uri.fsPath, uri);
    if (implChecklistTimer !== undefined) {
      clearTimeout(implChecklistTimer);
    }
    implChecklistTimer = setTimeout(() => {
      implChecklistTimer = undefined;
      const changed = [...pendingImplChecklistFiles.values()];
      pendingImplChecklistFiles.clear();
      void startupGateReady
        .then(() =>
          handleImplementationChecklistChangeV1(changed, {
            findTaskStage: (folderFsPath) =>
              inventory
                .getTasks()
                .find((task) => normalizePath(task.taskFolderPath) === normalizePath(folderFsPath))?.progress.currentStage,
            refreshTaskTree: () => {
              // With nothing running, it was the user who ticked an item.
              if (taskOperations.getRootOperations().length === 0) releaseHeldLists();
              taskTreeProvider.refresh();
            },
            isStatusBarShowingTaskFolder: (folderUri) => taskStatusBar.isShowingTaskFolder(folderUri),
            refreshStatusBar: () => taskStatusBar.refresh(),
            refreshChatImplementationProgress: (folderUri) =>
              chatViewProvider.refreshImplementationProgressForTaskV1(folderUri),
          })
        )
        .catch((error) => console.error("Implementation checklist refresh failed", error));
    }, 500);
  };
  implChecklistWatcher.onDidCreate(onImplChecklistChange);
  implChecklistWatcher.onDidChange(onImplChecklistChange);
  implChecklistWatcher.onDidDelete(onImplChecklistChange);

  // RC1 item 6 / f3 Part 10: round-progress.md is best-effort, in-round
  // bookkeeping a round appends to (see effectiveReviewProgress.ts). It is
  // never itself the source of truth (plan-final.md still is), but a
  // change to it should redraw the live percentage the same way a
  // plan-final.md change does, on every stage (including impl-high-review
  // and impl-low-review, where a round may still be appending ticks).
  // Reuses the identical debounced handler so both files coalesce through
  // one re-render path.
  const roundProgressWatcher = vscode.workspace.createFileSystemWatcher(
    "**/round-progress.md"
  );
  roundProgressWatcher.onDidCreate(onImplChecklistChange);
  roundProgressWatcher.onDidChange(onImplChecklistChange);
  roundProgressWatcher.onDidDelete(onImplChecklistChange);

  // A crashed window can leave a lease behind. Periodically retrying the
  // persisted schedules lets this window claim an expired lease even when no
  // task-progress file change happens after the crash.
  const schedulerRecoveryTimer = viewerHost
    ? undefined
    : setInterval(() => {
        void taskActionScheduler.armAll();
      }, 5 * 60 * 1000);

  // Refresh when the meta resources folder setting changes. Also gated on
  // startupGateReady — see onProgressChange above for why.
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration("vs-code-ai-helper.metaResourcesPath")) {
      void startupGateReady.then(() => inventory.refresh()).then(async () => {
        await armSchedulesUnlessViewer();
        taskTreeProvider.refresh();
      });
    }
  });

  // Repaint decorations when the current task changes
  const currentTaskListener = currentTaskStore.onDidChange(() => {
    decorationProvider.notifyChanged();
    const currentTaskCanonicalId = currentTaskStore.get();
    const currentTaskStage = currentTaskCanonicalId
      ? inventory.getTaskById(currentTaskCanonicalId)?.progress.currentStage
      : undefined;
    void vscode.commands.executeCommand(
      "setContext",
      "vs-code-ai-helper.currentTaskStage",
      currentTaskStage
    );
    // Reveal the newly-current task in the tree. We wait for the provider to
    // finish its next render cycle (triggered by its own onDidChange sub above)
    // before calling reveal, so the node is guaranteed to exist in the tree.
    void revealCurrentTask(tasksTreeView, taskTreeProvider, currentTaskStore);
  });

  // The hover tooltips colour their informational sentence per theme kind
  // (tooltipInfoTextV1.ts); rebuild them when the theme flips so a switch
  // between light and dark never leaves black-on-dark text until reload.
  const colorThemeListener = vscode.window.onDidChangeActiveColorTheme(() => {
    taskTreeProvider.refresh();
    taskStatusBar.refresh();
  });

  // Track tree expand/collapse events so state survives refresh
  const onExpandListener = tasksTreeView.onDidExpandElement((event) => {
    if (event.element instanceof TaskNode) {
      taskTreeProvider.notifyExpanded(event.element.task);
    }
  });
  const onCollapseListener = tasksTreeView.onDidCollapseElement((event) => {
    if (event.element instanceof TaskNode) {
      taskTreeProvider.notifyCollapsed(event.element.task);
    }
  });

  context.subscriptions.push(
    tasksTreeView,
    statusTreeView,
    taskStatusBar,
    tasksLoadedListener,
    badgeOperationsListener,
    refreshCommand,
    expandAllCommand,
    collapseAllCommand,
    statusBarMenuCommand,
    progressWatcher,
    implChecklistWatcher,
    roundProgressWatcher,
    {
      dispose: () => {
        if (implChecklistTimer !== undefined) clearTimeout(implChecklistTimer);
      },
    },
    { dispose: () => { if (progressRefreshTimer !== undefined) clearTimeout(progressRefreshTimer); } },
    { dispose: () => { if (schedulerRecoveryTimer !== undefined) clearInterval(schedulerRecoveryTimer); } },
    configListener,
    currentTaskListener,
    colorThemeListener,
    onExpandListener,
    onCollapseListener,
    {
      dispose: () => {
        deactivateNotificationRouter();
      }
    }
  );

  // Populate the inventory and status bar immediately (silent — no folder creation)
  // Schedules are persisted in task-progress.json. The inventory must be
  // populated before arming them or activation would miss every schedule.
  // Awaiting startupGateReady first means the first inventory publication can
  // never race the legacy-creating classification pass above.
  void startupGateReady.then(() => inventory.refresh()).then(async () => {
    await armSchedulesUnlessViewer();
    taskTreeProvider.refresh();
    if (viewerHost) {
      return;
    }
    // bugs3 Step 12: a Publish Checks run that was still "running" when its window stopped
    // is settled as interrupted (its outcome unknown), never left reading "Not yet reviewed".
    for (const task of inventory.getTasks()) {
      const abandonedRunId = readPublishChecksOutcomeV1(task.taskFolderPath);
      const recovered = await recoverAbandonedPublishChecksRunV1(vscode.Uri.file(task.taskFolderPath), {
        ownRunIsLive: () => taskOperations.getTaskOperations(task.taskFolderPath).length > 0,
      }).catch((err) => {
        console.error("Publish Checks run recovery failed", err);
        return false;
      });
      if (recovered) {
        // bugs5 Step 11: say so in the chat, once per run, with the way back.
        await announceInterruptedChecksRunV1({
          taskFolderPath: task.taskFolderPath,
          taskName: task.progress.displayName,
          runId: (abandonedRunId?.outcome === "running" ? abandonedRunId.operationId : undefined) ?? abandonedRunId?.at ?? new Date().toISOString(),
        }).catch((err) => console.error("Interrupted Publish Checks notice failed", err));
      }
      // bugs3 Step 8: a free-text question asked by an earlier activation has no command
      // waiting on it any more; withdraw it and say how to run its action again.
      await retireFreeTextQuestionsFromEarlierActivationV1(task.taskFolderPath, task.canonicalId ?? task.taskFolderPath).catch(
        (err) => console.error("Orphaned free-text question sweep failed", err)
      );
    }
    // Git-ignore handling for Ensemble resources is automatic (no settings
    // UI); a legacy/custom resource folder additionally gets a one-time
    // offer to move to the fixed `.ensemble` location.
    if (inventory.getTasks().length > 0) {
      void ensureAutomaticMetaGitIgnore(context)
        .catch(err => console.error("Automatic meta .gitignore maintenance failed", err));
    }
    void maybeOfferMetaResourcesMigration(context, inventory, currentTaskStore)
      .catch(err => console.error("Meta resources migration offer failed", err));
  });
  if (viewerHost) {
    // Nothing below runs AI, but the revert-journal prompt repairs artifacts
    // the runner owns and the model-cache warm-up probes every CLI: neither
    // belongs in a window that only watches.
    console.log(`Ensemble viewer: ${VIEWER_HOST_REFUSAL_MESSAGE_V1}`);
    return;
  }
  void warmCliModelCache();

  // Activation-time recovery for the one durable mid-flight artifact: an
  // interrupted revert swap (journal beside the artifact). A commit-message
  // review needs no recovery — its modal preview/confirmation is the
  // session, closing it (or reloading the window) cancels with nothing
  // committed.
  // Runs after initNotificationRouter (above) so status routing is live.
  void recoverRevertJournals(async (prompt) => {
    const name = prompt.artifactPath.split(/[\\/]/).pop() ?? prompt.artifactPath;
    const artifactTaskFolder = path.dirname(prompt.artifactPath);
    const boundTask = inventory.getTaskByPath(artifactTaskFolder);
    const artifactTaskLabel = formatNotificationTaskLabelV1(
      boundTask?.progress.displayName,
      artifactTaskFolder
    );
    const detail = prompt.artifactDiverged
      ? `${name} was changed after the revert was interrupted; completing the revert would overwrite those changes.`
      : prompt.backupDiverged
        ? `The previous-version backup of ${name} was changed after the revert was interrupted; completing the revert would overwrite that backup.`
        : `An interrupted revert of ${name} was found from a previous session.`;
    const target = boundTask
      ? {
          canonicalId: boundTask.canonicalId,
          taskFolderPath: boundTask.taskFolderPath,
          stage: boundTask.progress.currentStage,
        }
      : await resolveGlobalChatTargetOrDefaultV1(artifactTaskFolder);
    const choice = await askChatChoiceV1({
      target,
      decisionKey: "recoverInterruptedRevertJournal",
      whatHappened: `${artifactTaskLabel} — ${detail} Complete the revert, or keep the file as it is now?`,
      whyUserNeeded: "An interrupted revert from a previous session cannot be finalized without choosing which version to keep.",
      options: [
        { optionId: "restore", label: "Complete Revert" },
        { optionId: "keep", label: "Keep Current File" },
        { optionId: "defer", label: "Ask Later" },
      ],
    });
    if (choice === "restore") return "restore";
    if (choice === "keep") return "keep";
    return "defer";
  }).then((recovered) => {
    if (recovered > 0) {
      NotificationRouter.showInformation(
        `Recovered ${recovered} interrupted stage-revert operation(s) from a previous session.`
      );
    }
  }).catch((err) => console.error("Revert-journal recovery failed", err));

  // NOTE: The initial "using plans" popup has been intentionally removed.
  // Discovery is silent; no folder is created until a task is actually made.
}

/**
 * Reveal the current task node in the tree view after the provider has
 * finished re-rendering.
 *
 * The provider fires `onDidChangeTreeData` synchronously when the current
 * task changes. VS Code's tree widget re-renders asynchronously on the next
 * event-loop turn. We therefore wait for the provider's `onDidLoadTasks`
 * event — which fires at the end of `loadTasks()`, after new nodes have been
 * built and cached — before attempting the reveal. This avoids the race
 * where `getTaskNodesForReveal()` returns the pre-refresh node list.
 */
async function revealCurrentTask(
  treeView: vscode.TreeView<TaskNode | StageNode | EmptyTasksNode>,
  provider: TaskTreeProvider,
  store: CurrentTaskStore
): Promise<void> {
  const canonicalId = store.get();
  if (!canonicalId) {
    return;
  }

  // Wait for the provider to complete its next load cycle so the node for
  // the new current task exists in the rendered node cache.
  await new Promise<void>((resolve) => {
    const sub = provider.onDidLoadTasks(() => {
      sub.dispose();
      resolve();
    });
  });

  const node = provider.getTaskNodeById(canonicalId);
  if (!node) {
    return;
  }

  try {
    await treeView.reveal(node, {
      expand: true,
      focus: false,
      select: false,
    });
  } catch {
    // Reveal can fail if the view is not visible — ignore silently.
  }
}

/**
 * This method is called when your extension is deactivated.
 */
export function deactivate(): void {
  // Cleanup code here
}
