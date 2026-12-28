/**
 * The headline at the top of Chat With AI (owner request, 2026-12-28) that says when the open chat is
 * not where the work is: "Not in sync with current task" or "Not in sync with current stage", with a
 * button that opens the current one.
 *
 * The panel never follows the current task by itself: it only moves when something opens a chat, so
 * that it cannot pull the owner out of a conversation they are in. After moving on to another task the
 * old task's chat therefore stays up, and this headline is the way out of it. Nothing is deleted.
 *
 * "Current" is the task that the status bar shows and that "current task" actions act on, at the stage
 * its own progress says. A completed or archived task is not a place to jump to (its chat is
 * hidden), and the Global Assistant belongs to no task, so neither gives a headline.
 */
import * as vscode from "vscode";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import type { TaskInventory, TaskWithProgress } from "../state/taskInventory";
import { STAGE_DISPLAY_NAMES, TaskStage, TaskStatus } from "../types/taskProgress";
import type { CurrentTaskStore } from "../utils/currentTaskStore";
import { formatNotificationTaskLabelV1 } from "../utils/notificationTaskContextV1";
import { normalizePath } from "../utils/taskRoot";

/** Where the work is: the current task, at its current stage. */
export interface CurrentChatPlaceV1 {
  readonly canonicalId: string;
  readonly taskFolderPath: string;
  readonly stage: TaskStage;
  readonly taskName?: string;
  readonly status?: TaskStatus;
}

export interface CurrentChatPlaceSourceV1 {
  read(): Promise<CurrentChatPlaceV1 | undefined>;
  /** Fires whenever `read` may answer differently. */
  onDidChange(listener: () => void): { dispose(): void };
}

export interface ChatSyncNoticeV1 {
  readonly kind: "task" | "stage";
  readonly text: string;
  readonly button: string;
  /** Names the chat the button opens. */
  readonly tooltip: string;
}

/** The part of the open chat's target that decides the headline. */
interface ShownChatV1 {
  readonly canonicalId: string;
  readonly taskFolderPath: string;
  readonly stage: TaskStage;
  readonly kind?: "stage" | "global";
}

/** The headline for the open chat; undefined when it is where the work is, or there is nowhere to jump to. */
export function buildChatSyncNoticeV1(
  shown: ShownChatV1 | undefined,
  current: CurrentChatPlaceV1 | undefined
): ChatSyncNoticeV1 | undefined {
  if (!shown || shown.kind === "global" || !current) {
    return undefined;
  }
  if (current.status === "completed" || current.status === "archived") {
    return undefined;
  }
  const sameTask =
    shown.canonicalId === current.canonicalId ||
    normalizePath(shown.taskFolderPath) === normalizePath(current.taskFolderPath);
  if (sameTask && shown.stage === current.stage) {
    return undefined;
  }
  const kind = sameTask ? "stage" : "task";
  return {
    kind,
    text: `Not in sync with current ${kind}`,
    button: `Jump to current ${kind}`,
    tooltip: `Open the ${STAGE_DISPLAY_NAMES[current.stage]} chat of ${formatNotificationTaskLabelV1(current.taskName, current.taskFolderPath)}. Nothing here is deleted.`,
  };
}

/**
 * The current task as the actions that act on "the current task" resolve it (resolveTaskContext.ts):
 * the stored one, and, when that is missing or paused, the only active task. The second half matters
 * after a window reload, which can lose the stored one.
 */
function resolveCurrentTaskV1(
  currentId: string | undefined,
  inventory: Pick<TaskInventory, "getTaskById" | "getTasks">
): TaskWithProgress | undefined {
  const stored = currentId === undefined ? undefined : inventory.getTaskById(currentId);
  if (stored && stored.progress.status !== "paused") {
    return stored;
  }
  const active = inventory.getTasks().filter((task) => task.progress.status === "active");
  return active.length === 1 ? active[0] : stored;
}

/**
 * The shared current task, read the way the panel's own paint reads its task: the stage comes from the
 * progress file, because the inventory catches up only a moment after a stage change and the headline
 * would flash up in between.
 */
export function createCurrentChatPlaceSourceV1(
  store: Pick<CurrentTaskStore, "get" | "onDidChange">,
  inventory: Pick<TaskInventory, "getTaskById" | "getTasks" | "onDidChange">
): CurrentChatPlaceSourceV1 {
  return {
    read: async (): Promise<CurrentChatPlaceV1 | undefined> => {
      const task = resolveCurrentTaskV1(store.get(), inventory);
      if (!task) {
        return undefined;
      }
      const fresh = await readTaskProgressStrictV1(vscode.Uri.file(task.taskFolderPath)).catch(() => undefined);
      const progress = fresh?.ok ? fresh.decoded.progress : task.progress;
      return {
        canonicalId: task.canonicalId,
        taskFolderPath: task.taskFolderPath,
        stage: progress.currentStage,
        taskName: progress.displayName,
        status: progress.status,
      };
    },
    onDidChange: (listener): vscode.Disposable => {
      const subs = [store.onDidChange(() => listener()), inventory.onDidChange(() => listener())];
      return {
        dispose: (): void => {
          for (const sub of subs) {
            sub.dispose();
          }
        },
      };
    },
  };
}
