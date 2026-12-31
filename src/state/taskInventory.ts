import * as path from "path";
import * as vscode from "vscode";
import { discoverAllTasks, DiscoveredTask } from "../utils/taskRoot";
import { NotificationRouter } from "../utils/notificationRouter";
import { formatNotificationTaskLabelV1 } from "../utils/notificationTaskContextV1";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { TaskProgressRecoveryEntryV1 } from "../services/taskProgressDiscoveryV1";
import { TaskProgress } from "../types/taskProgress";
import { repairLegacyOwnership } from "../utils/metaResourcesMigration";
import { TaskCreationStartupReconcilerV1 } from "./taskCreationStartupReconcilerV1";
import { deriveTaskBindingV1 } from "../types/taskBindingV1";

/**
 * A task with its progress metadata loaded
 */
export interface TaskWithProgress extends DiscoveredTask {
  progress: TaskProgress;
}

/**
 * Parse a task folder name into its canonical ordering key: the creation
 * date plus the per-day task number (e.g. `2026-07-08_task_12` →
 * `{ date: "2026-07-08", num: 12 }`). Returns undefined for names that do
 * not follow the generated convention.
 *
 * @internal exported for testing
 */
export function parseTaskOrderKey(
  folderName: string
): { date: string; num: number } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})_.*?(\d+)\s*$/.exec(folderName);
  const date = match?.[1];
  const num = match?.[2];
  if (!date || !num) {
    return undefined;
  }
  return { date, num: Number.parseInt(num, 10) };
}

/**
 * Ordering rule for the task list: strictly newest-to-oldest by the task's
 * ID (creation date, then task number). Status and activity never
 * participate, so completing/pausing a task can never reshuffle the list.
 * Non-conventional folder names fall back to a numeric-aware name compare
 * and sort after conventional ones.
 *
 * @internal exported for testing
 */
export function compareTasksNewestFirst(a: string, b: string): number {
  const keyA = parseTaskOrderKey(a);
  const keyB = parseTaskOrderKey(b);
  if (keyA && keyB) {
    if (keyA.date !== keyB.date) {
      return keyB.date.localeCompare(keyA.date);
    }
    if (keyA.num !== keyB.num) {
      return keyB.num - keyA.num;
    }
    return b.localeCompare(a, undefined, { numeric: true });
  }
  if (keyA) return -1;
  if (keyB) return 1;
  return b.localeCompare(a, undefined, { numeric: true });
}

/**
 * Centralized task inventory that manages discovery, duplicate suppression,
 * and provides lookup by canonical ID or path.
 */
export class TaskInventory {
  private visibleTasks: TaskWithProgress[] = [];
  private recoveryEntries: TaskProgressRecoveryEntryV1[] = [];
  private taskByCanonicalId = new Map<string, TaskWithProgress>();
  private suppressionAliasMap = new Map<string, string>();
  private readonly _onDidChange = new vscode.EventEmitter<void>();

  readonly onDidChange = this._onDidChange.event;

  /** Fires just before `onDidChange` when a row looks different, and not when a run only rewrote its progress file. */
  private readonly _onDidChangeRows = new vscode.EventEmitter<void>();
  readonly onDidChangeRows = this._onDidChangeRows.event;
  private rows = "";

  // Must match the normalization in taskRoot.ts's normalizePath, since
  // canonicalId (used as the map key) is produced there. path.normalize
  // preserves platform-native separators (backslashes on Windows), so
  // this cannot use a forward-slash replacement or lookups will never
  // match the stored keys.
  private static normalizePath(p: string): string {
    const normalized = path.normalize(p);
    return process.platform === "win32" ? normalized.toLowerCase() : normalized;
  }

  /**
   * True while a refresh() call is in flight. Mirrored to the
   * `vs-code-ai-helper.isLoadingTasks` context key so the tasks view's
   * "Loading tasks…" welcome content can distinguish "still discovering
   * tasks" from "discovery finished and found nothing".
   */
  private loading = false;

  /**
   * True once refresh() has completed (successfully or not) at least once.
   * Mirrored to `vs-code-ai-helper.tasksInitialized`. Kept separate from
   * TaskTreeProvider's onDidLoadTasks event, which can fire against a
   * still-empty inventory before the first refresh() resolves — using that
   * event to drive tasksInitialized let the tasks view flash its "No tasks
   * yet" empty state before the real (async) load had finished.
   */
  private loadedOnce = false;

  /** Whether a refresh() is currently in flight. */
  isLoading(): boolean {
    return this.loading;
  }

  /** Whether refresh() has completed at least once since construction. */
  hasLoadedOnce(): boolean {
    return this.loadedOnce;
  }

  private announcedUnloadable?: Set<string>;

  /** v1 fixes item 17: one Notifications entry per folder and reason; nothing is written to the folder. */
  private announceUnloadableTasksV1(entries: readonly TaskProgressRecoveryEntryV1[]): void {
    const announced = (this.announcedUnloadable ??= new Set<string>());
    for (const entry of entries) {
      const key = `${entry.taskFolderPath}\n${entry.reason}`;
      if (announced.has(key)) continue;
      try {
        const taskLabel = formatNotificationTaskLabelV1(undefined, entry.taskFolderPath);
        NotificationRouter.showWarning(`${taskLabel} couldn't be loaded: ${entry.reason}`);
        announced.add(key);
      } catch {
        // Notifications are not up yet; a later refresh announces it, and the row is there either way.
      }
    }
  }

  /**
   * Refresh the task inventory by discovering all tasks and loading their progress.
   */
  async refresh(): Promise<void> {
    this.loading = true;
    void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.isLoadingTasks", true);
    try {
      // Self-gate on the activation-order barrier (plan §1.4): the first
      // inventory publication must observe the startup gate's completed
      // read-only classification of legacy `creating` folders. extension.ts
      // also chains its refresh triggers on startupGateReady, but enforcing
      // the barrier here means a future refresh() caller that forgets that
      // chain still cannot publish inventory ahead of the classification
      // pass. Resolves immediately outside activation.
      await TaskCreationStartupReconcilerV1.waitUntilReady();
      const discovered = await discoverAllTasks();

      // Load progress for visible tasks — strictly (plan §3.12 step 4):
      // a missing file still means "not a task folder" (skipped, exactly
      // like before), but an invalid/unknown-version document now surfaces
      // as an explicit recovery entry instead of a silently omitted task.
      const withProgress: TaskWithProgress[] = [];
      const recovery: TaskProgressRecoveryEntryV1[] = [];

      for (const task of discovered) {
        try {
          const result = await readTaskProgressStrictV1(vscode.Uri.file(task.taskFolderPath), {
            expectedTaskFolder: task.folderName,
          });
          if (!result.ok) {
            if (result.code === "missing") {
              continue;
            }
            // Folders the creation reconciler already claims keep their
            // dedicated creation-recovery surface — one folder must never
            // render two competing recovery nodes.
            const claimedByCreationRecovery = TaskCreationStartupReconcilerV1.getLastKnownFootprint(
              path.dirname(task.taskFolderPath),
              task.taskFolderPath
            );
            if (!claimedByCreationRecovery) {
              recovery.push({
                folderName: task.folderName,
                taskFolderPath: task.taskFolderPath,
                code: result.code,
                reason: result.reason,
              });
            }
            continue;
          }

          const repaired = await repairLegacyOwnership(
            task.taskFolderPath,
            result.decoded.progress,
            task.resolvedTaskRootPath ?? path.dirname(task.taskFolderPath)
          );
          withProgress.push({
            ...task,
            progress: repaired.progress,
          });
        } catch (error) {
          recovery.push({
            folderName: task.folderName,
            taskFolderPath: task.taskFolderPath,
            code: "unexaminable",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      this.announceUnloadableTasksV1(recovery);

      // Keep a stable ID/date order, newest first. Status and activity must
      // not reshuffle tasks, which made paused tasks appear to move
      // unexpectedly.
      withProgress.sort((a, b) => compareTasksNewestFirst(a.folderName, b.folderName));

      this.visibleTasks = withProgress;
      this.recoveryEntries = recovery;

      // Rebuild lookup maps
      this.taskByCanonicalId.clear();
      for (const task of withProgress) {
        this.taskByCanonicalId.set(task.canonicalId, task);
      }

      // Suppression alias map is not currently implemented because
      // duplicate suppression happens in taskRoot.ts before we get here.
      // For now, clear it.
      this.suppressionAliasMap.clear();

      const rows = JSON.stringify([
        withProgress.map(({ canonicalId, progress }) => [
          canonicalId,
          progress.displayName,
          progress.status,
          progress.currentStage,
          progress.completedStages,
          progress.pinnedAt,
          progress.scheduledRun !== undefined,
          progress.escalation?.stage,
        ]),
        recovery.map((entry) => [entry.taskFolderPath, entry.code]),
      ]);
      if (rows !== this.rows) {
        this.rows = rows;
        this._onDidChangeRows.fire();
      }
      this._onDidChange.fire();
    } finally {
      // Runs on both the success path above and on a thrown error, so a
      // failed discovery still clears the loading state instead of leaving
      // the tasks view stuck on "Loading tasks…" forever. tasksInitialized
      // is intentionally monotonic (never reset back to false by a later
      // refresh) — once real data has been shown, subsequent background
      // refreshes must not make the tasks view flash back to a loading/empty
      // welcome state.
      this.loading = false;
      this.loadedOnce = true;
      void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.isLoadingTasks", false);
      void vscode.commands.executeCommand("setContext", "vs-code-ai-helper.tasksInitialized", true);
    }
  }

  /**
   * Get all visible tasks
   */
  getTasks(): readonly TaskWithProgress[] {
    return this.visibleTasks;
  }

  /**
   * Folders whose `task-progress.json` exists but did not strictly decode
   * (plan §3.12 step 4) — rendered by the task tree as inspection-only
   * recovery nodes rather than silently omitted tasks. Rebuilt per refresh.
   */
  getRecoveryEntries(): readonly TaskProgressRecoveryEntryV1[] {
    // Nullish fallback: test doubles built via Object.create(prototype)
    // inherit this method without running the field initializer.
    return this.recoveryEntries ?? [];
  }

  /**
   * Get a task by its canonical ID
   */
  getTaskById(canonicalId: string): TaskWithProgress | undefined {
    return this.taskByCanonicalId.get(canonicalId);
  }

  /**
   * Get a task by its absolute path
   */
  getTaskByPath(absolutePath: string): TaskWithProgress | undefined {
    return this.taskByCanonicalId.get(TaskInventory.normalizePath(absolutePath));
  }

  /**
   * Get a task by its ownership-derived `TaskBindingV1.bindingId` (plan
   * §3.9). Used where only the digest identity is available — never a raw
   * path — such as reconstructing a Chat interaction's owning task from its
   * durable transaction's `taskBindingId` (plan §3.1) for an explicit Resume.
   * `O(n)` over currently visible tasks; fine for the rare Resume path, not
   * meant for hot lookups.
   */
  getTaskByBindingId(taskBindingId: string): TaskWithProgress | undefined {
    for (const task of this.visibleTasks) {
      const derived = deriveTaskBindingV1(task.progress);
      if (derived.ok && derived.binding.bindingId === taskBindingId) {
        return task;
      }
    }
    return undefined;
  }

  /**
   * Get the visible task for a suppressed canonical ID (if any)
   */
  getVisibleTaskForSuppressedId(
    suppressedId: string
  ): TaskWithProgress | undefined {
    const keptId = this.suppressionAliasMap.get(suppressedId);
    if (keptId) {
      return this.taskByCanonicalId.get(keptId);
    }
    return undefined;
  }

  /**
   * Get the visible task for a suppressed path (if any)
   */
  getVisibleTaskForSuppressedPath(
    suppressedPath: string
  ): TaskWithProgress | undefined {
    return this.getVisibleTaskForSuppressedId(
      TaskInventory.normalizePath(suppressedPath)
    );
  }
}
