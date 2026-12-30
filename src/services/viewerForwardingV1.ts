import { isViewerHostV1 } from "../state/hostRoleV1";
import { NotificationRouter } from "../utils/notificationRouter";
import { STAGE_DISPLAY_NAMES } from "../types/taskProgress";

/**
 * In a VIEWER window (hostRoleV1.ts) the workflow's action buttons, tree
 * rows and keyboard shortcuts must do what their label says — on the
 * runner. Without this, pressing "Run Review" in a viewer hit the route
 * gate and surfaced VS Code's raw "Error running command …" toast
 * (confirmed live, 2026-09-17).
 *
 * Each forwardable command is registered through `forwardInViewerV1`: in a
 * standalone or runner host the wrapper is transparent; in a viewer it hands
 * the command id and the task it was invoked for to the forwarder
 * extension.ts configures (the file relay, hostRelayV1.ts). The runner
 * re-invokes the command with a `{ taskFolderPath }` argument — the shape
 * every one of these commands already accepts from the keyboard-shortcut
 * router.
 *
 * `RELAYABLE_COMMAND_IDS_V1` is also the runner's allow-list: a relay request
 * naming any other command is refused, so nothing that can write the relay
 * directory gets arbitrary command execution in the runner.
 */
export const RELAYABLE_COMMAND_IDS_V1: ReadonlySet<string> = new Set([
  "vs-code-ai-helper.draftTaskWithAI",
  "vs-code-ai-helper.generatePlanWithAI",
  "vs-code-ai-helper.generateImplementationWithAI",
  "vs-code-ai-helper.runImplementationWithAI",
  "vs-code-ai-helper.runReviewWithAI",
  "vs-code-ai-helper.applyReviewWithAI",
  "vs-code-ai-helper.applyReviewEditWithAI",
  "vs-code-ai-helper.fastForwardReviewWithAI",
  "vs-code-ai-helper.applyHighLevelReviewChanges",
  "vs-code-ai-helper.applyLowLevelReviewChanges",
  "vs-code-ai-helper.applyCurrentStageAction",
  "vs-code-ai-helper.reviewCurrentTask",
  "vs-code-ai-helper.fastForwardCurrentTaskReview",
  "vs-code-ai-helper.nextStage",
  "vs-code-ai-helper.runPublishChecks",
  "vs-code-ai-helper.runLintingFixes",
  "vs-code-ai-helper.renameTaskWithAI",
  "vs-code-ai-helper.recoverLastAiResponse",
  // A chat send (its stage and message travel as the command argument);
  // chatWithStage forwards only a send, opening the panel stays local.
  "vs-code-ai-helper.chatWithStage",
  "vs-code-ai-helper.reconcilePlanChecklistConfirmed",
  // A Global Assistant message. It belongs to no task, and the runner only ever answers it.
  "vs-code-ai-helper.globalAssistantSend",
  // Only writes a commit message: a viewer's Commit & Push confirms, commits and pushes itself.
  "vs-code-ai-helper.writeCommitMessage",
]);

export const WRITE_COMMIT_MESSAGE_COMMAND_V1 = "vs-code-ai-helper.writeCommitMessage";
/** The most changed files a commit message request carries. A longer list is refused whole, never cut. */
export const MAX_RELAYED_COMMIT_MESSAGE_FILES_V1 = 500;
const MAX_RELAYED_PATH_LENGTH_V1 = 1024;

export const GLOBAL_ASSISTANT_SEND_COMMAND_V1 = "vs-code-ai-helper.globalAssistantSend";

/** Commands relayed without a task: neither side may fill in its current one. */
export function isTasklessRelayCommandV1(commandId: string): boolean {
  return commandId === GLOBAL_ASSISTANT_SEND_COMMAND_V1;
}

/**
 * What the runner does with a relayed command: the task to make current, if any, and the
 * command's argument. `relayed` is set here by the runner and never read from the request.
 */
export function planRelayedInvocationV1(
  commandId: string,
  taskFolderPath: string | undefined,
  arg: unknown
): { readonly currentTask?: string; readonly commandArg?: Record<string, unknown> } {
  const decoded = decodeRelayedCommandArgV1(commandId, arg);
  if (isTasklessRelayCommandV1(commandId)) {
    return { commandArg: { ...decoded, relayed: true } };
  }
  // The viewer is mid Commit & Push: writing its message must not move the runner's current task.
  if (commandId === WRITE_COMMIT_MESSAGE_COMMAND_V1) {
    return taskFolderPath !== undefined
      ? { commandArg: { ...decoded, taskFolderPath, canonicalId: taskFolderPath } }
      : {};
  }
  return taskFolderPath !== undefined
    ? { currentTask: taskFolderPath, commandArg: { ...decoded, taskFolderPath, canonicalId: taskFolderPath } }
    : {};
}

export const VIEWER_ASSISTANT_STILL_WORKING_V1 =
  "The window that runs the workflow is still working on your question. The reply will appear in this chat.";
export const VIEWER_ASSISTANT_NOT_DELIVERED_V1 =
  "Your question didn't reach the assistant: the window that runs the workflow isn't reporting, or it refused the message. See the Notifications view, then send it again.";

/**
 * A viewer's Global Assistant send. The runner writes its own chat line once it has the message,
 * so the viewer writes one only when the message never got there or the reply is still pending.
 */
export async function sendGlobalAssistantFromViewerV1(
  message: string,
  appendLine: (text: string) => Promise<void>
): Promise<void> {
  const result = await forwardToRunnerV1(GLOBAL_ASSISTANT_SEND_COMMAND_V1, undefined, { message });
  if (result.indeterminate) {
    await appendLine(VIEWER_ASSISTANT_STILL_WORKING_V1);
  } else if (!result.ok) {
    await appendLine(VIEWER_ASSISTANT_NOT_DELIVERED_V1);
  }
}

/**
 * A relayed command's argument, decoded field by field.
 *
 * The runner used to spread the request's first argument into the command's
 * own argument. Anything that can write the relay directory — including the
 * provider CLIs the workflow runs in this very workspace — could therefore
 * set internal fields the commands trust as provenance: `automationDispatch:
 * true` alone makes an Implementation request advance the stage and dispatch
 * Apply Review instead (review, 2026-09-17). Only the fields a relayed
 * command is DEFINED to carry are accepted, and only for the command that
 * defines them; the task always comes from the request's own validated path.
 */
export function decodeRelayedCommandArgV1(commandId: string, arg: unknown): Record<string, unknown> {
  const record = typeof arg === "object" && arg !== null ? (arg as Record<string, unknown>) : {};
  if (commandId === GLOBAL_ASSISTANT_SEND_COMMAND_V1) {
    return typeof record.message === "string" && record.message.length > 0 ? { message: record.message } : {};
  }
  if (commandId === WRITE_COMMIT_MESSAGE_COMMAND_V1) {
    const files = record.files;
    if (!Array.isArray(files) || files.length > MAX_RELAYED_COMMIT_MESSAGE_FILES_V1) {
      return {};
    }
    return { files: files.filter(isRelayablePathV1) };
  }
  if (commandId !== "vs-code-ai-helper.chatWithStage") {
    return {};
  }
  const decoded: Record<string, unknown> = {};
  if (typeof record.message === "string" && record.message.length > 0) {
    decoded.message = record.message;
  }
  if (typeof record.stage === "string" && Object.prototype.hasOwnProperty.call(STAGE_DISPLAY_NAMES, record.stage)) {
    decoded.stage = record.stage;
  }
  if (typeof record.taskName === "string") {
    decoded.taskName = record.taskName;
  }
  // The send's identity (bugs2 finding 8): lets the runner keep a message for
  // a paused task under one id and never write or send it twice.
  if (typeof record.sendId === "string" && /^[0-9a-f]{32}$/.test(record.sendId)) {
    decoded.sendId = record.sendId;
  }
  return decoded;
}

/**
 * A repo-relative file path that is safe to hand to git as a pathspec: never absolute, never an
 * option or pathspec magic, never one that leaves the repository or covers the whole tree.
 */
function isRelayablePathV1(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_RELAYED_PATH_LENGTH_V1) {
    return false;
  }
  if (/^[-:/\\]/.test(value) || /^[A-Za-z]:/.test(value) || value.includes("*")) {
    return false;
  }
  const segments = value.split(/[/\\]/);
  return !segments.includes("..") && segments.some((segment) => segment !== "" && segment !== ".");
}

/**
 * Decision effects that must run where the USER is, not on the runner.
 *
 * Answering a decision relays it to the runner, which resolves the record and
 * then runs the chosen option's effect. That is right for effects that are
 * workflow work (resume, apply, advance) — they belong to the window that
 * runs the workflow. It is wrong for effects that only open a view or ask for
 * a confirmation: those would open on a desktop nobody is watching, so the
 * card would vanish and nothing would appear to happen (review, 2026-09-17).
 * The runner hands these back and the viewer runs them itself.
 */
export const VIEWER_DECISION_EFFECT_COMMANDS_V1: ReadonlySet<string> = new Set([
  "vs-code-ai-helper.openAiModels",
  "vs-code-ai-helper.openSettings",
  "vs-code-ai-helper.openPlanFinal",
  "vs-code-ai-helper.openPlanNonGoals",
  "vs-code-ai-helper.viewStageChanges",
  "vs-code-ai-helper.setStageBackupModel",
  // Commit & Push confirms with a modal and is deliberately not relayable at
  // all — the user answers it in their own window.
  "vs-code-ai-helper.commitAndPushTask",
]);

/**
 * What a forwarded action came back as. `indeterminate` means the runner took
 * the request and did not finish within the wait: it may still be running, so
 * a caller must NOT treat it as "did not happen" and retry it (verification
 * review, 2026-09-17).
 */
export interface ViewerForwardResultV1 {
  readonly ok: boolean;
  readonly indeterminate?: boolean;
  /** What the relayed command returned on the runner. */
  readonly result?: unknown;
  /** Why it did not run or finish, when known. */
  readonly reason?: string;
}

export type ViewerCommandForwarderV1 = (
  commandId: string,
  taskFolderPath: string | undefined,
  /** Extra fields for the runner's command argument, beside the task. */
  commandArg?: Readonly<Record<string, unknown>>
) => Promise<ViewerForwardResultV1>;

let forwarder: ViewerCommandForwarderV1 | undefined;

/** extension.ts installs the relay-backed forwarder during activation. */
export function configureViewerCommandForwarderV1(next: ViewerCommandForwarderV1 | undefined): void {
  forwarder = next;
}

/**
 * Forward one invocation to the runner directly (for a command that forwards
 * only some of its invocations). Resolves false when the action did not run,
 * having already reported why — it never rejects, because a rejection from a
 * webview handler or command handler surfaces as VS Code's raw "Error running
 * command" toast, which is what this module exists to avoid.
 */
export async function forwardToRunnerV1(
  commandId: string,
  taskFolderPath: string | undefined,
  commandArg?: Readonly<Record<string, unknown>>
): Promise<ViewerForwardResultV1> {
  if (!RELAYABLE_COMMAND_IDS_V1.has(commandId)) {
    throw new Error(`${commandId} is not in RELAYABLE_COMMAND_IDS_V1 — the runner would refuse to run it`);
  }
  if (forwarder === undefined) {
    NotificationRouter.showWarning("This viewer window has no connection to the runner yet.");
    return { ok: false };
  }
  return forwarder(commandId, taskFolderPath, commandArg);
}

/**
 * The task a command was invoked for, from any of the argument shapes the
 * workflow's commands receive: a tree row (`{ task: { folderUri } }`), the
 * keyboard-shortcut router (`{ taskFolderPath }`), or `{ canonicalId }` (a
 * canonical id IS the normalized folder path). Undefined when the command
 * was invoked bare (command palette): the forwarder then uses the viewer's
 * current task.
 */
export function taskFolderPathFromCommandArgV1(arg: unknown): string | undefined {
  if (typeof arg !== "object" || arg === null) {
    return undefined;
  }
  const record = arg as Record<string, unknown>;
  const task = record.task;
  if (typeof task === "object" && task !== null) {
    const folderUri = (task as Record<string, unknown>).folderUri;
    if (typeof folderUri === "object" && folderUri !== null) {
      const fsPath = (folderUri as Record<string, unknown>).fsPath;
      if (typeof fsPath === "string" && fsPath.length > 0) {
        return fsPath;
      }
    }
  }
  for (const key of ["taskFolderPath", "canonicalId"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Wrap a command handler so that, in a viewer host, invoking it forwards the
 * action to the runner instead of running (and being refused) here.
 */
export function forwardInViewerV1<A extends unknown[], R>(
  commandId: string,
  handler: (...args: A) => R
): (...args: A) => R | Promise<boolean> {
  if (!RELAYABLE_COMMAND_IDS_V1.has(commandId)) {
    throw new Error(`${commandId} is not in RELAYABLE_COMMAND_IDS_V1 — the runner would refuse to run it`);
  }
  return (...args: A): R | Promise<boolean> => {
    if (!isViewerHostV1()) {
      return handler(...args);
    }
    if (forwarder === undefined) {
      NotificationRouter.showWarning("This viewer window has no connection to the runner yet.");
      return Promise.resolve(false);
    }
    return forwarder(commandId, taskFolderPathFromCommandArgV1(args[0])).then(
      (res) => res.ok === true && !res.indeterminate
    );
  };
}
