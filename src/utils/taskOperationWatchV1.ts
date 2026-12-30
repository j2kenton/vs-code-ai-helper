/**
 * A read-only watch on the operation a command opens for one task: whether it ever reported a model,
 * and how it ended.
 */
import { taskKey, taskOperations, type TaskOperationSnapshot, type TaskOperationState } from "./taskOperations";

export interface WatchedOperationV1 {
  readonly label: string;
  /** Set once the operation reports a model, and kept after that. */
  readonly modelId?: string;
  /** The running operation, or one of its steps, is waiting for an answer. */
  readonly waitingForUser?: boolean;
  readonly ended?: { readonly state: TaskOperationState; readonly reason?: string };
}

export interface TaskOperationWatchV1 {
  /** The operation opened since the watch started, if any. */
  current(): WatchedOperationV1 | undefined;
  onChange(listener: () => void): void;
  dispose(): void;
}

/** A new run's own operation: not a child, not advisory work such as chat, and not the short resume step. */
const isRunOperationV1 = (op: TaskOperationSnapshot): boolean =>
  op.parentId === undefined && op.exclusive && op.kind !== "resume-task";

export function watchTaskOperationV1(taskFolderPath: string): TaskOperationWatchV1 {
  const key = taskKey(taskFolderPath);
  const before = new Set(taskOperations.getLocalTaskOperations(taskFolderPath).map((op) => op.id));
  const listeners: (() => void)[] = [];
  let id: string | undefined;
  let watched: WatchedOperationV1 | undefined;

  const take = (op: TaskOperationSnapshot, ended: boolean): void => {
    if (before.has(op.id) || !isRunOperationV1(op) || (id !== undefined && id !== op.id)) return;
    id = op.id;
    const reason = op.endReasonV1 ?? op.cancelReasonV1;
    const modelId = op.modelId ?? watched?.modelId;
    watched = {
      label: op.label,
      ...(modelId ? { modelId } : {}),
      ...(ended ? { ended: { state: op.state, ...(reason ? { reason } : {}) } } : {}),
    };
  };
  const refresh = (): void => {
    if (watched?.ended) return;
    for (const op of taskOperations.getLocalTaskOperations(taskFolderPath)) take(op, false);
  };
  const notify = (): void => listeners.forEach((listener) => listener());
  const subscriptions = [
    taskOperations.onDidChange(() => {
      refresh();
      notify();
    }),
    taskOperations.onDidEnd((op) => {
      if (op.key !== key) return;
      take(op, true);
      notify();
    }),
  ];

  return {
    current: () => {
      refresh();
      if (!watched || watched.ended) return watched;
      const waitingForUser = taskOperations
        .getLocalTaskOperations(taskFolderPath)
        .some((op) => !before.has(op.id) && op.waitingForUser);
      return { ...watched, waitingForUser };
    },
    onChange: (listener) => {
      listeners.push(listener);
    },
    dispose: () => {
      listeners.length = 0;
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
}
