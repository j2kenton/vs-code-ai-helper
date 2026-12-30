import { AsyncLocalStorage } from "node:async_hooks";
import * as path from "node:path";
import { STAGE_DISPLAY_NAMES, type TaskStage } from "../types/taskProgress";

/**
 * Which task a notification belongs to (v1 fixes 2, item 6 — release half).
 *
 * A tracked operation establishes a context for its own asynchronous call
 * path; a notification raised inside that path is named for that task. This is
 * deliberately NOT a module-level "current task" variable: two operations on
 * different tasks overlap freely, and each must attribute only its own
 * notifications. The context also carries an `ended` flag, so a notification
 * emitted by a detached continuation (a timer or promise the operation left
 * behind) after the operation returned is left unattributed rather than named
 * for a task the emitter may no longer be working on. The task is never
 * inferred from the current selection.
 */
/*
 * Coverage of `NotificationRouter.show*` producers that fire OUTSIDE a tracked
 * operation (classification, v1 fixes 2 step 25c):
 *  - Scheduler `fire()` (scheduleTaskResume.ts): task-specific. Runs under an
 *    explicit context built from the armed task's display name.
 *  - Recovery sweep, watchdog escalation and stale-owner takeover
 *    (scheduleTaskResume.ts): task-specific; each message already quotes the
 *    task's display name in its own text, so no context is needed.
 *  - Busy refusal (`showTaskBusyWarning`, taskOperations.ts): task-specific and
 *    fires before any operation of its own exists, so it runs under a context
 *    built from the holder's snapshot (or the folder, reformatted).
 *  - Schedule-armed confirmations (scheduleTaskResume.ts): name the task in
 *    their own text.
 *  - Scheduling prompts and validation ("Enter a future date/time"), viewer-host
 *    refusals, and workspace activation notices (taskActivationCoordinator.ts):
 *    intentionally global — they are not about one task. Silence is the
 *    classification, not a hole.
 * A task is never inferred from the current selection.
 */
export interface NotificationTaskContextV1 {
  readonly taskName: string;
  /** The stage the operation works on, when it has one. */
  readonly stage?: TaskStage;
  ended: boolean;
}

const storage = new AsyncLocalStorage<NotificationTaskContextV1>();

/** The raw `YYYY-MM-DD_task_N` folder default — never an acceptable label as it stands. */
const FOLDER_DEFAULT_NAME_PATTERN = /^(\d{4}-\d{2}-\d{2})_task_(\d+)$/;

/**
 * The name a notification may show for a task: a real display name passes
 * through, the raw folder default is reformatted (`Task 3 (2026-08-14)`) so it
 * is never shown as if it were a name the user chose.
 */
export function notificationTaskDisplayNameV1(taskName: string | undefined, taskPath: string): string {
  const name = taskName ?? path.basename(taskPath);
  const match = FOLDER_DEFAULT_NAME_PATTERN.exec(name);
  return match ? `Task ${match[2]} (${match[1]})` : name;
}

/**
 * Render a task name for user-facing display, wrapped in straight double
 * quotes: Notifications rows and terminal entries read `Rename Task —
 * "ff for 1 pt 2": completed`. The semantic `taskName` stored on operation
 * snapshots (and in persisted entries) stays unquoted — quoting happens only
 * at the render boundary, so historical data never carries quote characters.
 * Lives here so the attribution prefix below and `taskOperations` quote a task
 * identically; `taskOperations` re-exports it for its existing importers.
 */
export function formatTaskNameForDisplay(taskName: string): string {
  return `"${taskName}"`;
}

/**
 * The quoted label a message that names its own task should lead with:
 * `displayName ?? folderName`, the raw `YYYY-MM-DD_task_N` default reformatted,
 * then quoted like the attribution prefix. `folderNameOrPath` may be a bare
 * folder name or a full path.
 */
export function formatNotificationTaskLabelV1(displayName: string | undefined, folderNameOrPath: string): string {
  return formatTaskNameForDisplay(notificationTaskDisplayNameV1(displayName, folderNameOrPath));
}

/**
 * Runs `fn` with the task as the notification context for everything it
 * awaits, then marks the context ended. A nested call (a child operation) keeps
 * the enclosing root's context.
 */
export async function runWithNotificationTaskContextV1<T>(
  taskName: string | undefined,
  taskPath: string,
  fn: () => Promise<T>,
  stage?: TaskStage
): Promise<T> {
  const name = notificationTaskDisplayNameV1(taskName, taskPath);
  const outer = storage.getStore();
  if (!name || outer?.ended === false) {
    // A nested call naming a different stage (a review routing its outcome
    // inside a chain that began elsewhere) labels its notices for that stage;
    // otherwise it keeps the enclosing root's context.
    if (!name || !outer || stage === undefined || outer.stage === stage) {
      return fn();
    }
    const derived: NotificationTaskContextV1 = { taskName: outer.taskName, stage, ended: false };
    try {
      return await storage.run(derived, fn);
    } finally {
      derived.ended = true;
    }
  }
  const context: NotificationTaskContextV1 = { taskName: name, ...(stage !== undefined ? { stage } : {}), ended: false };
  try {
    return await storage.run(context, fn);
  } finally {
    context.ended = true;
  }
}

/** Runs `fn` with no task context, for a run that outlives the operation that started it. */
export function runOutsideNotificationTaskContextV1<T>(fn: () => T): T {
  return storage.exit(fn);
}

/**
 * Warning/error notices raised while a command runs, so a caller that only
 * gets `false` back can name the command's own stated cause. Keyed to the
 * async call path like the task context, so overlapping calls never mix.
 */
const noticeCaptureStorage = new AsyncLocalStorage<string[]>();

/** Runs `fn`, returning its result plus the warning/error notices it raised (in order). */
export async function captureRaisedNoticesV1<T>(fn: () => Promise<T>): Promise<{ result: T; notices: string[] }> {
  const notices: string[] = [];
  const result = await noticeCaptureStorage.run(notices, fn);
  return { result, notices };
}

/**
 * Reason for a Publish Checks dispatch that left no fresh result and recorded
 * no terminal outcome: the last notice the command raised, or — when it raised
 * none — a diagnostic that says what could not be established. A refusal always
 * carries a reason; "declined to start without saying why" is never shown
 * (bugs2 finding 5).
 */
export function publishChecksDeclinedReasonV1(notices: readonly string[]): string {
  const lastNotice = notices[notices.length - 1];
  if (lastNotice === undefined) {
    return PUBLISH_CHECKS_NO_REASON_V1;
  }
  return lastNotice.startsWith("Publish Checks were not started")
    ? lastNotice
    : `Publish Checks declined to start: ${lastNotice}`;
}

/** Shown when Publish Checks left no result and nothing stated or recorded why. */
export const PUBLISH_CHECKS_NO_REASON_V1 =
  "Publish Checks left no fresh result, and neither a notice nor a recorded outcome says why " +
  "(whether they started could not be established) — open the Publish Checks report or the Output panel to see what ran";

/** Called by the router for every warning/error; a no-op outside a capture. */
export function recordRaisedNoticeV1(message: string): void {
  noticeCaptureStorage.getStore()?.push(message);
}

/** The live context for the current async call path, if any. */
export function currentNotificationTaskContextV1(): NotificationTaskContextV1 | undefined {
  const context = storage.getStore();
  return context && !context.ended ? context : undefined;
}

/**
 * Prefixes `message` with the task's name (and stage, where the operation has
 * one) when a live context exists and the message does not already name them
 * (the tracked-operation bridge already does, and must not be doubled).
 */
export function attributeNotificationMessageV1(message: string): string {
  const context = currentNotificationTaskContextV1();
  if (!context || message.includes(context.taskName)) {
    return message;
  }
  const stageName = context.stage !== undefined ? STAGE_DISPLAY_NAMES[context.stage] : undefined;
  const stageText = stageName !== undefined && !message.includes(stageName) ? ` (${stageName})` : "";
  return `${formatTaskNameForDisplay(context.taskName)}${stageText} — ${message}`;
}
