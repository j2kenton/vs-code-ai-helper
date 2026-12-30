/**
 * The Global Assistant's four fixing actions. Each does what an existing button or setting does,
 * says exactly what will change before asking, and checks again after the yes. Nothing here writes
 * under a task's folder, answers a card or edits code or plans.
 */
import * as vscode from "vscode";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  getModelSettings,
  isModelProviderEnabled,
  isProviderSelectionConfigured,
  setModelSettings,
} from "../config/settings";
import { normalizeQualifiedModelId } from "../runners/providers";
import { backupModelsForStage } from "../runners/runnerRegistry";
import { isRunnerHostV1 } from "../state/hostRoleV1";
import type { TaskWithProgress } from "../state/taskInventory";
import { AI_MODEL_STAGES, STAGE_DISPLAY_NAMES, type TaskStage } from "../types/taskProgress";
import { chainModelReadinessProbeV1 } from "./chainModelReadinessV1";
import { CHAT_HISTORY_FILENAME } from "./chatHistoryConstants";
import type {
  GlobalActionOutcome,
  GlobalActionPreparationV1,
  GlobalAssistantContext,
  GlobalAssistantOperation,
} from "./globalAssistantActions";
import type { StageModelSetting } from "./modelFallback";
import { resolveEffectiveStageChainV1 } from "./modelSelection";
import {
  defaultRetryPlanDepsV1,
  EXHAUSTED_CHAIN_CARD_KEY_V1,
  isCardHoldingTaskV1,
  loadFastForwardResumePlanV1,
  loadRetryRoundPlanV1,
  type RetryPlanDepsV1,
  type RunPlanV1,
} from "./retryRoundPlanV1";
import { planStageModelChangeV1, type StageModelChangesV1 } from "./stageModelChangeV1";
import { startTaskCommandV1, type StartTaskCommandResultV1 } from "./startTaskCommandV1";

type FindTaskV1 = (ctx: GlobalAssistantContext, taskFolder: string) => TaskWithProgress | undefined;

interface FixActionDepsV1 extends RetryPlanDepsV1 {
  readonly waitMs?: number;
}

let depsOverride: Partial<FixActionDepsV1> | undefined;
const deps = (): FixActionDepsV1 => ({ ...defaultRetryPlanDepsV1, ...depsOverride });

export const __globalAssistantFixDepsTestOnly = {
  set(override: Partial<FixActionDepsV1>): void {
    depsOverride = override;
  },
  reset(): void {
    depsOverride = undefined;
  },
};

interface ModelChangePayloadV1 extends StageModelChangesV1 {
  readonly stage: TaskStage;
  readonly thenRetry?: string;
}

const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function unknownFieldV1(payload: unknown, allowed: readonly string[]): string | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return Object.keys(payload).find((key) => !allowed.includes(key));
}

function parseModelChangeV1(payload: unknown): ModelChangePayloadV1 | string {
  const shape =
    'changeStageModels requires {"stage": "<stage id>"} with at least one of "fallback" (true or false), "switchOn" or "switchOff" (a model id), and optionally "thenRetry" (a task).';
  if (!payload || typeof payload !== "object") return shape;
  const extra = unknownFieldV1(payload, ["stage", "fallback", "switchOn", "switchOff", "thenRetry"]);
  if (extra !== undefined) return `changeStageModels does not accept a "${extra}" field.`;
  const record = payload as Record<string, unknown>;
  if (!AI_MODEL_STAGES.includes(record.stage as TaskStage)) {
    return `changeStageModels "stage" must be one of: ${AI_MODEL_STAGES.join(", ")}.`;
  }
  if (record.fallback !== undefined && typeof record.fallback !== "boolean") return shape;
  for (const key of ["switchOn", "switchOff", "thenRetry"]) {
    if (record[key] !== undefined && !isText(record[key])) return shape;
  }
  if (record.fallback === undefined && record.switchOn === undefined && record.switchOff === undefined) return shape;
  return record as unknown as ModelChangePayloadV1;
}

const providerEnabledV1 = (modelId: string): boolean => !isProviderSelectionConfigured() || isModelProviderEnabled(modelId);

async function unreadyReasonV1(modelId: string): Promise<string | undefined> {
  if (!providerEnabledV1(modelId)) return "its provider is switched off in Provider Selection";
  try {
    const readiness = await chainModelReadinessProbeV1()(modelId);
    return readiness.ready ? undefined : readiness.reason?.trim() || "its provider is not available or not signed in";
  } catch (error) {
    return `its provider could not be checked (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Two equal keys mean the stage runs the same way. */
function stageSettingKeyV1(setting: StageModelSetting | undefined): string {
  if (!setting) return "none";
  const backups = setting.backups?.length ? setting.backups : setting.backup ? [setting.backup] : [];
  return JSON.stringify([
    setting.primary ?? null,
    setting.primaryEnabled !== false,
    backups,
    backups.map((_, index) => setting.backupsEnabled?.[index] !== false),
    setting.strategy,
  ]);
}

const labelOfV1 = (task: TaskWithProgress): string => task.progress.displayName ?? task.folderName;

const notFoundV1 = (taskFolder: string): GlobalActionPreparationV1 => ({
  kind: "refused",
  reason: `No task named "${taskFolder}" exists in this workspace.`,
});

async function startRunV1(
  task: TaskWithProgress,
  plan: Extract<RunPlanV1, { kind: "ready" }>
): Promise<StartTaskCommandResultV1> {
  const { waitMs, listDecisions } = deps();
  const result = await startTaskCommandV1({
    taskFolderPath: task.taskFolderPath,
    resumesTask: plan.paused,
    ...(waitMs !== undefined ? { waitMs } : {}),
    // Only the chain's first model can be taken over from; a reported backup is already the takeover.
    mayFallBack: (modelId) => {
      const { primary } = resolveEffectiveStageChainV1(plan.modelsStage);
      return (
        primary !== undefined &&
        normalizeQualifiedModelId(modelId) === normalizeQualifiedModelId(primary) &&
        backupModelsForStage(plan.modelsStage, modelId).length > 0
      );
    },
    run: () => vscode.commands.executeCommand(plan.command, { taskFolderPath: task.taskFolderPath }),
  });
  const cardStillOpen =
    result.started && listDecisions(task.canonicalId).some((d) => d.decisionKey === EXHAUSTED_CHAIN_CARD_KEY_V1);
  return cardStillOpen
    ? { ...result, message: `${result.message} The usage-limit card stays open; you can dismiss it.` }
    : result;
}

function runOutcomeV1(summary: string, task: string, result: StartTaskCommandResultV1): GlobalActionOutcome {
  return {
    summary,
    succeeded: result.started ? [task] : [],
    failed: result.started ? [] : [{ task, reason: result.message }],
  };
}

async function prepareModelChangeV1(
  findTask: FindTaskV1,
  ctx: GlobalAssistantContext,
  payload: unknown
): Promise<GlobalActionPreparationV1> {
  const parsed = parseModelChangeV1(payload);
  if (typeof parsed === "string") return { kind: "refused", reason: parsed };
  const { stage } = parsed;
  const stageName = STAGE_DISPLAY_NAMES[stage];
  const settings = getModelSettings();
  const change = planStageModelChangeV1(stage, parsed, settings, providerEnabledV1);

  const retryTask = parsed.thenRetry === undefined ? undefined : findTask(ctx, parsed.thenRetry);
  if (parsed.thenRetry !== undefined && !retryTask) return notFoundV1(parsed.thenRetry);
  if (change.kind === "refused") {
    return {
      kind: "refused",
      reason:
        change.alreadySet && retryTask
          ? `${change.reason} Reply 'retry ${labelOfV1(retryTask)}' to retry it without changing any setting.`
          : change.reason,
    };
  }

  for (const modelId of change.switchedOn) {
    const reason = await unreadyReasonV1(modelId);
    if (reason) return { kind: "refused", reason: `${modelId} can't run right now: ${reason}.` };
  }
  const unreadyBackups: string[] = [];
  if (change.fallbackTurnedOn) {
    const { backups } = resolveEffectiveStageChainV1(stage, change.settings);
    for (const modelId of backups) {
      const reason = await unreadyReasonV1(modelId);
      if (reason) unreadyBackups.push(`${modelId} (${reason})`);
    }
    if (unreadyBackups.length === backups.length) {
      return { kind: "refused", reason: `No backup of ${stageName} can run right now: ${unreadyBackups.join("; ")}.` };
    }
  }

  let retry: Extract<RunPlanV1, { kind: "ready" }> | undefined;
  if (retryTask) {
    const planned = await loadRetryRoundPlanV1(retryTask, deps());
    if (planned.kind === "refused") {
      return { kind: "refused", reason: `Nothing would be changed, because the retry can't run: ${planned.reason}` };
    }
    retry = planned;
  }
  const retryOrigin = retry ? resolveEffectiveStageChainV1(retry.modelsStage, change.settings).originStage : undefined;

  const card = [
    `Change the ${stageName} models.`,
    `Before: ${change.before}`,
    `After: ${change.after}`,
    "This applies to every task.",
    isRunnerHostV1()
      ? "It changes the settings of the runner (the machine that runs the workflow). The next round uses them at once; Settings Sync carries them to other machines only if it is on."
      : "It changes this machine's settings.",
    ...(unreadyBackups.length ? [`These backups can't run right now: ${unreadyBackups.join("; ")}.`] : []),
    ...(retry ? [retry.card] : []),
    ...(retryOrigin && retryOrigin !== stage
      ? [`Note: the retry uses the ${STAGE_DISPLAY_NAMES[retryOrigin]} models, not the ${stageName} models being changed.`]
      : []),
  ].join("\n");
  const shown = stageSettingKeyV1(settings[stage]);

  return {
    kind: "ready",
    card,
    buttonLabel: retry ? "Change it and retry" : "Change it",
    async run(): Promise<GlobalActionOutcome> {
      const stopped = (summary: string): GlobalActionOutcome => ({
        summary,
        succeeded: [],
        failed: [{ task: retryTask ? labelOfV1(retryTask) : `${stageName} models`, reason: summary }],
      });
      let retryNow: Extract<RunPlanV1, { kind: "ready" }> | undefined;
      if (retry && retryTask) {
        const again = await loadRetryRoundPlanV1(retryTask, deps());
        if (again.kind === "refused" || again.key !== retry.key) {
          const why = again.kind === "refused" ? again.reason : "the task changed since the card was shown.";
          return stopped(
            `Neither happened: no setting was changed and nothing was retried, because ${why} You can ask for the model change on its own.`
          );
        }
        retryNow = again;
      }
      const fresh = getModelSettings();
      if (stageSettingKeyV1(fresh[stage]) !== shown) {
        return stopped(
          `Nothing was changed${retry ? " or retried" : ""}: the ${stageName} models changed after the card was shown. Ask again.`
        );
      }
      await setModelSettings({ ...fresh, [stage]: change.settings[stage] });
      if (stageSettingKeyV1(getModelSettings()[stage]) !== stageSettingKeyV1(change.settings[stage])) {
        return stopped(
          `The change to the ${stageName} models didn't take effect: another setting, such as a workspace one, overrides it.` +
            (retry ? " Nothing was retried." : "")
        );
      }
      const changed = `Changed the ${stageName} models. ${change.after}`;
      if (!retryNow || !retryTask) return { summary: changed, succeeded: [], failed: [] };
      const result = await startRunV1(retryTask, retryNow);
      const label = labelOfV1(retryTask);
      return runOutcomeV1(
        result.started
          ? `${changed}\nRetry of "${label}": ${result.message}`
          : `${changed}\nThe setting changed, but the retry of "${label}" didn't start. ${result.message}`,
        label,
        result
      );
    },
  };
}

async function prepareRunV1(
  task: TaskWithProgress,
  what: string,
  buttonLabel: string,
  load: (task: TaskWithProgress, planDeps: RetryPlanDepsV1) => Promise<RunPlanV1>
): Promise<GlobalActionPreparationV1> {
  const plan = await load(task, deps());
  if (plan.kind === "refused") return plan;
  const label = labelOfV1(task);
  return {
    kind: "ready",
    card: plan.card,
    buttonLabel,
    async run(): Promise<GlobalActionOutcome> {
      const again = await load(task, deps());
      if (again.kind === "refused" || again.key !== plan.key) {
        const why = again.kind === "refused" ? again.reason : "the task changed since the card was shown. Ask again.";
        const summary = `Nothing was started on "${label}": ${why}`;
        return { summary, succeeded: [], failed: [{ task: label, reason: why }] };
      }
      const result = await startRunV1(task, again);
      return runOutcomeV1(`${what} on "${label}": ${result.message}`, label, result);
    },
  };
}

interface WaitingV1 {
  readonly stage: TaskStage;
  readonly what: string;
}

async function findWaitingV1(task: TaskWithProgress): Promise<WaitingV1 | undefined> {
  const cards = [...deps().listDecisions(task.canonicalId)].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  const card = cards.find(isCardHoldingTaskV1) ?? cards[0];
  if (card) return { stage: card.stage, what: `the card "${card.whatHappened}"` };
  try {
    // Read directly: the chat store's own reader can write while reconciling.
    const chat = JSON.parse(await fs.readFile(path.join(task.taskFolderPath, CHAT_HISTORY_FILENAME), "utf8")) as {
      interactions?: { stage: TaskStage; state?: string; answers?: unknown[]; postedAt: string }[];
    };
    const question = (chat.interactions ?? [])
      .filter((i) => i.state === "unresolved" && !i.answers?.length && i.stage in STAGE_DISPLAY_NAMES)
      .sort((a, b) => Date.parse(b.postedAt) - Date.parse(a.postedAt))[0];
    return question ? { stage: question.stage, what: "an unanswered question" } : undefined;
  } catch {
    return undefined;
  }
}

async function prepareOpenCardV1(task: TaskWithProgress): Promise<GlobalActionPreparationV1> {
  const label = labelOfV1(task);
  const waiting = await findWaitingV1(task);
  if (!waiting) return { kind: "refused", reason: `Nothing is waiting on "${label}".` };
  return {
    kind: "ready",
    card: `Open ${waiting.what} on "${label}" (${STAGE_DISPLAY_NAMES[waiting.stage]}). Opening it answers nothing.`,
    buttonLabel: "Open the card",
    async run(): Promise<GlobalActionOutcome> {
      const now = await findWaitingV1(task);
      if (!now) return { summary: `Nothing is waiting on "${label}" now.`, succeeded: [], failed: [] };
      await vscode.commands.executeCommand("vs-code-ai-helper.openWorkflowDecision", {
        canonicalId: task.canonicalId,
        taskFolderPath: task.taskFolderPath,
        stage: now.stage,
        taskName: label,
      });
      return {
        summary: `Opened ${now.what} on "${label}" (${STAGE_DISPLAY_NAMES[now.stage]}). It is not answered.`,
        succeeded: [label],
        failed: [],
      };
    },
  };
}

const notConfirmedV1 = (): Promise<GlobalActionOutcome> =>
  Promise.resolve({ summary: "This action runs only from its confirmation card.", succeeded: [], failed: [] });

export function createGlobalAssistantFixOperationsV1(findTask: FindTaskV1): GlobalAssistantOperation[] {
  const singleTask = (
    id: string,
    description: string,
    prepare: (task: TaskWithProgress) => Promise<GlobalActionPreparationV1>
  ): GlobalAssistantOperation => {
    const taskFolderOf = (payload: unknown): string | undefined => {
      const taskFolder = (payload as { taskFolder?: unknown } | null | undefined)?.taskFolder;
      return isText(taskFolder) && unknownFieldV1(payload, ["taskFolder"]) === undefined ? taskFolder : undefined;
    };
    return {
      id,
      description: `${description} Payload: {"taskFolder": "<folder name or task name>"}.`,
      requiresConfirmation: true,
      validatePayload: (payload) =>
        taskFolderOf(payload) === undefined ? `${id} requires exactly {"taskFolder": "<folder name or task name>"}.` : undefined,
      affectedTasks: (ctx, payload) => {
        const task = findTask(ctx, taskFolderOf(payload) ?? "");
        return task ? [task] : [];
      },
      execute: notConfirmedV1,
      prepare: async (ctx, payload) => {
        const taskFolder = taskFolderOf(payload) ?? "";
        const task = findTask(ctx, taskFolder);
        return task ? prepare(task) : notFoundV1(taskFolder);
      },
    };
  };

  const changeStageModels: GlobalAssistantOperation = {
    id: "changeStageModels",
    description:
      'Change one stage\'s models for every task: tick or untick "Fall back to backup models", or switch a model on or off. ' +
      'Payload: {"stage": "<stage id>", "fallback": true|false, "switchOn": "<model id>", "switchOff": "<model id>", "thenRetry": "<task name>"}; ' +
      `give at least one of fallback, switchOn or switchOff; "thenRetry" retries that task afterwards. Stage ids: ${AI_MODEL_STAGES.join(", ")}.`,
    requiresConfirmation: true,
    validatePayload: (payload) => {
      const parsed = parseModelChangeV1(payload);
      return typeof parsed === "string" ? parsed : undefined;
    },
    affectedTasks: (ctx, payload) => {
      const parsed = parseModelChangeV1(payload);
      if (typeof parsed === "string" || parsed.thenRetry === undefined) return [];
      const task = findTask(ctx, parsed.thenRetry);
      return task ? [task] : [];
    },
    execute: notConfirmedV1,
    prepare: (ctx, payload) => prepareModelChangeV1(findTask, ctx, payload),
  };

  return [
    changeStageModels,
    singleTask("retryRound", "Run one task's failed step again now (uses provider quota).", (task) =>
      prepareRunV1(task, "Retry", "Retry now", loadRetryRoundPlanV1)
    ),
    singleTask(
      "resumeFastForward",
      "Start Fast Forward again on one task that stopped, resuming it first if it is paused (uses provider quota).",
      (task) => prepareRunV1(task, "Fast Forward", "Resume Fast Forward", loadFastForwardResumePlanV1)
    ),
    singleTask("openWaitingCard", "Open the card a task is waiting on, without answering it.", prepareOpenCardV1),
  ];
}
