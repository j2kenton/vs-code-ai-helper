/**
 * Runs one command for one task and says truthfully whether it started, without waiting for the
 * whole run: it returns at the first outcome that is known, and lets the run carry on.
 */
import * as vscode from "vscode";
import { describeModelWithProviderV1 } from "../runners/providers";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { getLiveTaskOperationV1 } from "./liveTaskOperationLookupV1";
import { captureRaisedNoticesV1, runOutsideNotificationTaskContextV1 } from "./notificationTaskContextV1";
import { peekRecentStageActionRefusalReasonV1 } from "./stageActionRefusalV1";
import { watchTaskOperationV1 } from "./taskOperationWatchV1";

export const START_TASK_COMMAND_WAIT_MS_V1 = 10_000;

export interface StartTaskCommandInputV1 {
  readonly taskFolderPath: string;
  readonly run: () => PromiseLike<unknown>;
  /** The command resumes the task first. */
  readonly resumesTask?: boolean;
  readonly waitMs?: number;
  /** True when a backup may take over from the first model the run reports. */
  readonly mayFallBack?: (modelId: string) => boolean;
}

export interface StartTaskCommandResultV1 {
  readonly started: boolean;
  readonly message: string;
}

const NO_REASON_V1 = "no reason was given";

const sentence = (text: string): string => (/[.!?]$/.test(text) ? text : `${text}.`);

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function activeWithNothingRunningV1(taskFolderPath: string): Promise<boolean> {
  if (getLiveTaskOperationV1(taskFolderPath)) return false;
  try {
    const read = await readTaskProgressStrictV1(vscode.Uri.file(taskFolderPath));
    return read.ok && (read.decoded.progress.status ?? "active") === "active";
  } catch {
    return false;
  }
}

export function startTaskCommandV1(input: StartTaskCommandInputV1): Promise<StartTaskCommandResultV1> {
  const folder = input.taskFolderPath;
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const watch = watchTaskOperationV1(folder);
    let settled: { readonly error?: unknown; readonly notices: readonly string[] } | undefined;
    let waited = false;
    let done = false;

    const finish = (started: boolean, message: string, checkTask = false): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watch.dispose();
      void (async (): Promise<void> => {
        const stranded = checkTask && input.resumesTask === true && (await activeWithNothingRunningV1(folder));
        resolve({
          started,
          message: stranded ? `${message} The task was resumed and is now active with nothing running.` : message,
        });
      })();
    };

    const reasonFor = (ownReason: string | undefined): string | undefined =>
      ownReason ??
      (settled?.error !== undefined ? errorText(settled.error) : undefined) ??
      peekRecentStageActionRefusalReasonV1(folder, Date.now() - startedAt) ??
      settled?.notices.at(-1);

    const evaluate = (): void => {
      if (done) return;
      const operation = watch.current();
      if (operation?.modelId) {
        const model = describeModelWithProviderV1(operation.modelId);
        return finish(
          true,
          input.mayFallBack?.(operation.modelId)
            ? `Started: ${model} is tried first, and a backup takes over if it is out of usage.`
            : `Started on ${model}.`
        );
      }
      if (operation?.ended) {
        const reason = reasonFor(operation.ended.reason);
        const { state } = operation.ended;
        // Give the command the rest of the short wait: its notices can be read only once it returns,
        // and a resuming command may still be pausing the task again.
        if (!settled && !waited && (input.resumesTask || (!reason && state !== "cancelled"))) return;
        if (state === "cancelled") return finish(false, "Not started: it was cancelled.", true);
        if (state === "refused") return finish(false, `Not started: ${sentence(reason ?? NO_REASON_V1)}`, true);
        if (state === "failed" || settled?.error !== undefined) {
          return finish(false, `Not started: it failed before any model ran: ${sentence(reason ?? NO_REASON_V1)}`, true);
        }
        return finish(false, `It ended without running a model${reason ? `: ${sentence(reason)}` : "."}`, true);
      }
      if (settled?.error !== undefined) {
        return finish(false, `Not started: it failed before any model ran: ${sentence(errorText(settled.error))}`, true);
      }
      if (settled && !operation) {
        return finish(false, `Not started: ${sentence(reasonFor(undefined) ?? NO_REASON_V1)}`, true);
      }
      if (waited) {
        if (operation?.waitingForUser) {
          return finish(true, "Started; it is waiting for your answer, so look at the task's own chat.");
        }
        return operation
          ? finish(true, "Started; it is still doing its first checks, so no model is running yet.")
          : finish(
              false,
              "Not started yet: it may be waiting for an answer or a slow check, so look at the task's own chat."
            );
      }
    };

    watch.onChange(evaluate);
    const timer = setTimeout(() => {
      waited = true;
      evaluate();
    }, input.waitMs ?? START_TASK_COMMAND_WAIT_MS_V1);

    const command = async (): Promise<{ error?: unknown }> => {
      try {
        await input.run();
        return {};
      } catch (error) {
        if (done) console.warn("[startTaskCommandV1] the run failed after its start was reported", error);
        return { error };
      }
    };
    // Outside the caller's notification context, so the run's notices name its own task.
    void runOutsideNotificationTaskContextV1(() => captureRaisedNoticesV1(command)).then(({ result, notices }) => {
      settled = { ...result, notices };
      evaluate();
    });
  });
}
