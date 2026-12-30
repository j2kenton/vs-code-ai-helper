import * as vscode from "vscode";
import {
  getModelSettings,
  isModelProviderEnabled,
  isOpenCodeConnectedProvidersRowOnV1,
  isProviderEnabled,
  isProviderSelectionConfigured,
} from "../config/settings";
import { getConfiguredTaskRoot } from "./taskRoot";
import { NotificationRouter } from "./notificationRouter";
import { formatNotificationTaskLabelV1 } from "./notificationTaskContextV1";
import { type FallbackStrategy, type ModelSettings, type StageModelSetting } from "./modelFallback";
import { cliCommandExists, resolveCliCommand } from "../runners/cliAgentRunner";
import { findAllTasksStrictV1 } from "../services/taskProgressDiscoveryV1";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { patchTaskProgressStrictV1 } from "../services/taskProgressWriterV1";
import { clearStageFallbackReservation } from "./taskProgressTransforms";
import {
  ConfiguredCandidateV1,
  RememberedFallbackInfoV1,
  SkippedCandidateV1,
  collectSkippedCandidatesV1,
  describeRememberedFallbackV1,
  describeSkippedCandidatesV1,
  fingerprintStageChainV1,
  getModelResolutionNoteV1,
  judgeRememberedFallbackV1,
  setModelResolutionNoteV1,
} from "./rememberedFallbackV1";
import {
  CLI_PROVIDERS,
  CODEX_MODEL_CAPABILITIES,
  type CliProviderId,
  type CliProviderDefinition,
  describeModelWithProviderV1,
  providerAccountIdForModelId,
  toQualifiedModelId,
} from "../runners/providers";
import { AI_MODEL_STAGES, REVIEW_STAGES, STAGE_DISPLAY_NAMES, TaskProgress, TaskStage } from "../types/taskProgress";
import {
  describeCliDiscoveryFailureReasonV1,
  latestCliDiscoveryFailureV1,
  parseKimiModelsOutput,
  parseOpencodeModelsOutput,
  type DiscoveredCliModel,
} from "./cliModelDiscovery";
import { clearCliMajorVersionCacheV1 } from "./cliMajorVersionV1";

export const TASK_MODEL_CONFIG_FILENAME = "task-models.json";

interface TaskModelSelectionFile {
  stageModels: Partial<Record<TaskStage, string>>;
  updatedAt: string;
}

export interface ResolvedStageModel {
  modelId?: string;
  /** "general" = resolved through the general model's chain because the
   * stage itself has no (enabled) model of its own. */
  source: "task" | "workspace" | "general" | "none";
  /** bugs5 Step 25: set when the model is a remembered fallback rather than the chain's primary. */
  rememberedFallback?: RememberedFallbackInfoV1;
  /** bugs5 Step 25: chain candidates ahead of `modelId` that were not tried, each with the reason. */
  skippedCandidates?: SkippedCandidateV1[];
}

/**
 * The stage whose configured chain doubles as the general model (§2 of the
 * AI Models rework): "desc" heads the AI Models list, is used for the Global
 * Assistant and task-description processing, and is the default for any
 * stage with no model of its own.
 */
export const GENERAL_MODEL_STAGE: TaskStage = "desc";

export type EffectiveChainSourceV1 = "stage" | "general" | "none";

/** The effective, skip-filtered model chain a stage resolves to. */
export interface EffectiveStageChainV1 {
  /** Stage whose configured chain actually supplies the models
   * (=== the requested stage unless source is "general"). */
  originStage: TaskStage;
  source: EffectiveChainSourceV1;
  primary?: string;
  backups: string[];
  strategy?: FallbackStrategy;
}

/**
 * Skip-filtered view of one stage's OWN configured chain: backups whose
 * `backupsEnabled` flag is false are dropped, and a skipped (or absent)
 * primary promotes the first enabled backup into the effective primary slot
 * with the rest kept in order.
 */
function skipFilteredChainOf(
  setting: StageModelSetting | undefined
): { primary?: string; backups: string[] } {
  if (!setting) {
    return { backups: [] };
  }
  const configured =
    Array.isArray(setting.backups) && setting.backups.length > 0
      ? setting.backups
      : setting.backup
        ? [setting.backup]
        : [];
  const flags = setting.backupsEnabled;
  const seen = new Set<string>();
  let backups: string[] = [];
  configured.forEach((model, index) => {
    if (typeof model !== "string" || model.trim().length === 0) {
      return;
    }
    if (flags && flags[index] === false) {
      return;
    }
    const trimmed = model.trim();
    if (seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    backups.push(trimmed);
  });
  let primary = setting.primaryEnabled === false ? undefined : setting.primary;
  if (!primary && backups.length > 0) {
    primary = backups[0];
    backups = backups.slice(1);
  }
  return { primary, backups: backups.filter((model) => model !== primary) };
}

/**
 * RC4 item 1: backups the owner configured on the stage's own chain but
 * switched off (`backupsEnabled[i] === false`). `skipFilteredChainOf` drops
 * them, so diagnostics read them from the raw setting. Never dispatched.
 */
export function listStageDisabledBackupsV1(stage: TaskStage, settings: ModelSettings = getModelSettings()): string[] {
  const setting = settings[stage];
  if (!setting) {
    return [];
  }
  const configured =
    Array.isArray(setting.backups) && setting.backups.length > 0
      ? setting.backups
      : setting.backup
        ? [setting.backup]
        : [];
  const flags = setting.backupsEnabled;
  const out: string[] = [];
  configured.forEach((model, index) => {
    if (typeof model === "string" && model.trim().length > 0 && flags && flags[index] === false) {
      if (!out.includes(model.trim())) {
        out.push(model.trim());
      }
    }
  });
  return out;
}

/**
 * The stage's own configured primary when the owner switched it off
 * (`primaryEnabled === false`). `skipFilteredChainOf` drops it from the
 * effective chain, so failure explanations read it from the raw setting to
 * list it as disabled. Never dispatched.
 */
export function getStageDisabledPrimaryV1(stage: TaskStage, settings: ModelSettings = getModelSettings()): string | undefined {
  const setting = settings[stage];
  return setting?.primaryEnabled === false &&
    typeof setting.primary === "string" &&
    setting.primary.trim().length > 0
    ? setting.primary.trim()
    : undefined;
}

/**
 * Whether a stage has any configured candidate at all — a primary or backup
 * model id present in settings, REGARDLESS of its enabled flag. Distinct from
 * `skipFilteredChainOf(...).primary`, which is undefined both when nothing
 * was ever configured AND when everything configured was explicitly
 * disabled; this helper tells those two apart.
 */
function hasAnyConfiguredCandidate(setting: StageModelSetting | undefined): boolean {
  if (!setting) {
    return false;
  }
  if (typeof setting.primary === "string" && setting.primary.trim().length > 0) {
    return true;
  }
  if (typeof setting.backup === "string" && setting.backup.trim().length > 0) {
    return true;
  }
  return (
    Array.isArray(setting.backups) &&
    setting.backups.some((model) => typeof model === "string" && model.trim().length > 0)
  );
}

export const ALL_SWITCHED_OFF_REASON_V1 = "because every model on this stage is switched off";

/** True when the stage lists models and every one of them is switched off. */
export function isStageAllSwitchedOffV1(stage: TaskStage, settings: ModelSettings = getModelSettings()): boolean {
  return hasAnyConfiguredCandidate(settings[stage]) && !skipFilteredChainOf(settings[stage]).primary;
}

/**
 * Added to a "no model is configured" message: the stage and the general model are both named. Empty when a
 * model does resolve, so a refusal for a disabled provider never says there is none.
 */
export function describeGeneralModelAlsoMissingV1(stage: TaskStage, settings: ModelSettings = getModelSettings()): string {
  if (stage === GENERAL_MODEL_STAGE || resolveEffectiveStageChainV1(stage, settings).primary) return "";
  const own = isStageAllSwitchedOffV1(stage, settings) ? "has every model switched off" : "has no model";
  return ` The ${STAGE_DISPLAY_NAMES[stage]} stage ${own}, and the general model (${STAGE_DISPLAY_NAMES[GENERAL_MODEL_STAGE]}) has none available either.`;
}

/** The AI Models row text for each stage that runs on the general model because its own models are all off. */
export function describeSwitchedOffStageLabelsV1(
  settings: ModelSettings = getModelSettings()
): Partial<Record<TaskStage, string>> {
  const labels: Partial<Record<TaskStage, string>> = {};
  for (const stage of AI_MODEL_STAGES) {
    if (stage === GENERAL_MODEL_STAGE || !isStageAllSwitchedOffV1(stage, settings)) continue;
    const chain = resolveEffectiveStageChainV1(stage, settings);
    if (!chain.primary) continue;
    const uses = `uses the general model (${describeModelWithProviderV1(chain.primary)})`;
    labels[stage] = OPTIONAL_REVIEW_STAGES.includes(stage) ? `skipped automatically; ${uses} if you start it` : uses;
  }
  return labels;
}

/**
 * The single, central resolver for "which model chain does this stage
 * actually run with". Synchronous and settings-only: it reads exclusively
 * from getModelSettings() output (which already folds in the legacy
 * `aiModelDefaults` import for stages with no explicit entry) and never
 * consults per-task state.
 *
 * Tier order:
 *  1. the stage's own skip-filtered chain (`source: "stage"`);
 *  2. the general model's chain, itself skip-filtered, with the general
 *     chain's backups and strategy (`source: "general"`, `originStage`
 *     = GENERAL_MODEL_STAGE) — so a blank, cleared, or fully-skipped stage
 *     is never silently unresolvable;
 *  3. nothing configured anywhere (`source: "none"`).
 *
 * Owner decision (v1 fixes item 12, 2026-11-12): a stage whose models are all
 * switched off falls through to the general chain exactly like a blank stage.
 * What went wrong in August (runs 060/061) was that the fallback was silent, so
 * it is now always named: in AI Models, the start line and the run record.
 *
 * Skip filtering lives ONLY here (and in the identical per-stage helper
 * above): `getBackupModels` in modelFallback.ts stays raw, and
 * provider-disabled filtering (`filterEnabledBackupModels`) stays layered on
 * top by callers.
 */
export function resolveEffectiveStageChainV1(stage: TaskStage, settings: ModelSettings = getModelSettings()): EffectiveStageChainV1 {
  const own = skipFilteredChainOf(settings[stage]);
  if (own.primary) {
    return {
      originStage: stage,
      source: "stage",
      primary: own.primary,
      backups: own.backups,
      strategy: settings[stage]?.strategy,
    };
  }
  if (stage !== GENERAL_MODEL_STAGE) {
    const general = skipFilteredChainOf(settings[GENERAL_MODEL_STAGE]);
    if (general.primary) {
      return {
        originStage: GENERAL_MODEL_STAGE,
        source: "general",
        primary: general.primary,
        backups: general.backups,
        strategy: settings[GENERAL_MODEL_STAGE]?.strategy,
      };
    }
  }
  return { originStage: stage, source: "none", backups: [] };
}

/**
 * Every configurable stage (`AI_MODEL_STAGES`) whose effective PRIMARY chain
 * currently resolves to a model on the SAME blocked provider account as
 * `modelId` — Part 5 step 3b: when a quota/entitlement block is expected to
 * persist a long time (beyond `ensemble.resilience.quotaResetNearThresholdHours`),
 * the operator needs to know every OTHER stage silently affected too — each
 * either fell through to a different backup model already, or is equally
 * blocked and hasn't run yet — rather than discovering them one at a time as
 * each stage's own run fails.
 *
 * Review completion blocker: a prior version compared by exact stored model
 * id, which missed the plan's own contract ("stages whose effective primary
 * chain uses the blocked PROVIDER") — a provider-wide quota/entitlement
 * block on, say, `claude-cli` affects every stage primary'd to a
 * `claude-cli:*` model, not only the one exact model id that happened to
 * fail first. Compared by `providerAccountIdForModelId` (provider, refined
 * by OpenCode's Zen/Go account split) rather than provider name alone, so
 * two stages on genuinely distinct billed accounts of the same CLI adapter
 * are not conflated — that finer account-context binding is the same
 * granularity `resolveQuotaAccountKeyV1` already uses elsewhere.
 */
export function findStagesSharingBlockedPrimaryV1(modelId: string): TaskStage[] {
  const blockedAccount = providerAccountIdForModelId(modelId);
  return AI_MODEL_STAGES.filter((stage) => {
    const primary = resolveEffectiveStageChainV1(stage).primary;
    return primary !== undefined && providerAccountIdForModelId(primary) === blockedAccount;
  });
}

/**
 * Workflow 3 continuation, first item ("Consequence worth surfacing
 * separately"): one line per stage returned by
 * findStagesSharingBlockedPrimaryV1, naming what that stage will ACTUALLY
 * run now that its primary is blocked — the first enabled backup model not
 * on the same blocked provider account, or an explicit statement that no
 * such backup exists and the stage will pause. Losing a provider for a
 * billing period silently changes which model serves every stage primary'd
 * to it; without this, the operator only learns each substitution one stage
 * failure at a time instead of all at once from the outage notice.
 *
 * `excludeStage` omits the stage that is itself reporting the outage (its
 * own remedy text already covers its own fate) — shared by both callers
 * that enumerate this (the withheld-cascade notice in runnerRegistry.ts and
 * pauseTaskForExhaustedChainV1 in reviewActions.ts) so the two never phrase
 * this differently.
 */
export function describeStageSubstitutesV1(
  modelId: string,
  excludeStage?: TaskStage
): string[] {
  const blockedAccount = providerAccountIdForModelId(modelId);
  // Mirrors runnerRegistry.ts's isModelProviderDisabled: the disabled-
  // provider guard is only active once a provider selection actually
  // exists, matching migrateEnabledProvidersForExistingModels's semantics —
  // a fresh pre-migration state must not report every backup as unusable.
  const isBackupUsable = (candidate: string): boolean =>
    !isProviderSelectionConfigured() || isModelProviderEnabled(candidate);
  return findStagesSharingBlockedPrimaryV1(modelId)
    .filter((stage) => stage !== excludeStage)
    .map((stage) => {
      const backups = resolveEffectiveStageChainV1(stage).backups.filter(isBackupUsable);
      const substitute = backups.find(
        (candidate) => providerAccountIdForModelId(candidate) !== blockedAccount
      );
      return substitute
        ? `${STAGE_DISPLAY_NAMES[stage]} → ${describeModelWithProviderV1(substitute)}`
        : `${STAGE_DISPLAY_NAMES[stage]}: no backup configured — this stage will pause`;
    });
}

interface ResolveStageModelOptions {
  ignoreActiveFallback?: boolean;
}

function isConfigurableStage(stage: TaskStage): boolean {
  return AI_MODEL_STAGES.includes(stage);
}

function sanitizeStageMap(
  value: unknown
): Partial<Record<TaskStage, string>> {
  const sanitized: Partial<Record<TaskStage, string>> = {};
  if (!value || typeof value !== "object") {
    return sanitized;
  }

  const record = value as Record<string, unknown>;
  for (const stage of AI_MODEL_STAGES) {
    const stageValue = record[stage];
    if (typeof stageValue === "string" && stageValue.trim().length > 0) {
      sanitized[stage] = stageValue;
    }
  }

  return sanitized;
}

export async function readTaskStageModels(
  taskFolderUri: vscode.Uri
): Promise<Partial<Record<TaskStage, string>>> {
  const modelFileUri = vscode.Uri.joinPath(
    taskFolderUri,
    TASK_MODEL_CONFIG_FILENAME
  );

  try {
    const content = await vscode.workspace.fs.readFile(modelFileUri);
    const parsed = JSON.parse(new TextDecoder().decode(content)) as
      | TaskModelSelectionFile
      | undefined;
    return sanitizeStageMap(parsed?.stageModels);
  } catch {
    return {};
  }
}

export async function setTaskStageModel(
  taskFolderUri: vscode.Uri,
  stage: TaskStage,
  modelId: string | undefined
): Promise<void> {
  if (!isConfigurableStage(stage)) {
    return;
  }

  const current = await readTaskStageModels(taskFolderUri);
  if (modelId && modelId.trim().length > 0) {
    current[stage] = modelId;
  } else {
    delete current[stage];
  }

  const hasValues = AI_MODEL_STAGES.some((candidate) => {
    const value = current[candidate];
    return typeof value === "string" && value.length > 0;
  });

  const modelFileUri = vscode.Uri.joinPath(
    taskFolderUri,
    TASK_MODEL_CONFIG_FILENAME
  );

  if (!hasValues) {
    try {
      await vscode.workspace.fs.delete(modelFileUri);
    } catch {
      // Ignore if the file was not present.
    }
    return;
  }

  const payload: TaskModelSelectionFile = {
    stageModels: current,
    updatedAt: new Date().toISOString(),
  };

  await vscode.workspace.fs.writeFile(
    modelFileUri,
    new TextEncoder().encode(JSON.stringify(payload, null, 2))
  );
}

/** A task carrying a leftover per-task model override file (see below). */
export interface TaskModelConflict {
  taskFolderUri: vscode.Uri;
  folderName: string;
  stages: TaskStage[];
}

/**
 * Scan every discoverable task (active and paused) for a leftover per-task
 * model override file (`task-models.json`). Per-task overrides were removed
 * in favor of workspace-wide model configuration in the Settings panel —
 * `resolveModelForStage` above no longer reads this file at all — so a task
 * that still has one is a stale artifact from before that migration, not a
 * live override. The Settings panel surfaces this so the user can choose to
 * clear it (it's otherwise silently inert, which is confusing to find later)
 * rather than the extension silently ignoring files it once wrote.
 */
export async function findTaskModelConflicts(): Promise<TaskModelConflict[]> {
  const conflicts: TaskModelConflict[] = [];
  for (const ws of vscode.workspace.workspaceFolders ?? []) {
    const metaFolderUri = vscode.Uri.joinPath(ws.uri, getConfiguredTaskRoot());

    let tasks;
    try {
      tasks = (await findAllTasksStrictV1(metaFolderUri)).tasks;
    } catch {
      continue;
    }

    for (const task of tasks) {
      // Completed tasks are done — a leftover per-task override there is not
      // a live conflict a user needs to resolve, so don't surface it.
      if (task.progress.status === "completed") {
        continue;
      }
      const stageModels = await readTaskStageModels(task.folderUri);
      const stages = Object.keys(stageModels) as TaskStage[];
      if (stages.length > 0) {
        conflicts.push({ taskFolderUri: task.folderUri, folderName: task.folderName, stages });
      }
    }
  }
  return conflicts;
}

/** Clear a task's leftover per-task model override for the given stages. */
export async function clearTaskStageModels(
  taskFolderUri: vscode.Uri,
  stages: readonly TaskStage[]
): Promise<void> {
  for (const stage of stages) {
    await setTaskStageModel(taskFolderUri, stage, undefined);
  }
}

export async function resolveModelForStage(
  taskFolderUri: vscode.Uri,
  stage: TaskStage,
  options: ResolveStageModelOptions = {}
): Promise<ResolvedStageModel> {
  if (!isConfigurableStage(stage)) {
    return { source: "none" };
  }

  // The effective chain (the stage's own skip-filtered chain, else the
  // general model's) is the single source of the primary and the backup list;
  // the task-progress fallbackActive layer only chooses AMONG that chain's
  // backups.
  const chain = resolveEffectiveStageChainV1(stage);
  if (!chain.primary) {
    return { source: "none" };
  }
  const source = chain.source === "general" ? "general" : "workspace";
  // v1 fixes item 12: a fallback the owner didn't ask for is always named in the start line and run record.
  const allOffNote =
    chain.source === "general" && isStageAllSwitchedOffV1(stage)
      ? `model: ${describeModelWithProviderV1(chain.primary)}, from the general model, ${ALL_SWITCHED_OFF_REASON_V1}`
      : undefined;
  let progressRead = false;
  let progressForSkips: TaskProgress | undefined;
  // bugs5 Step 25: configured candidates the chain passes over, each with the reason, for the run log and
  // the round's starting line. Not computed for the availability probes that ignore the pin.
  const reasonedSkipsFor = (chosenModelId: string | undefined): SkippedCandidateV1[] =>
    options.ignoreActiveFallback
      ? []
      : collectSkippedCandidatesV1({
          configured: configuredCandidatesOfStageV1(getModelSettings()[chain.originStage]),
          chosenModelId,
          isProviderEnabled: isModelProviderEnabled,
          quotaBlockedUntil: quotaBlockLookupV1(progressForSkips),
          // The Implementation chain also serves Apply Review, Fix Linting and Fast Forward, which edit code
          // unattended. A Copilot backup is never picked for that (its sealed pipeline reported available while
          // producing zero-file rounds), though Copilot configured as the primary is still used.
          modeUnsupportedReason: (modelId) =>
            chain.originStage === "impl" &&
            modelId !== chain.primary &&
            providerAccountIdForModelId(modelId) === "copilot"
              ? "Copilot is not used as a backup for unattended code edits"
              : undefined,
        });
  if (
    !options.ignoreActiveFallback &&
    chain.strategy === "switch-to-backup" &&
    chain.backups.length > 0
  ) {
    // If fallback is enabled, check if task progress has fallback active
    // for this stage.
    try {
      const readResult = await readTaskProgressStrictV1(taskFolderUri);
      const progress = readResult.ok ? readResult.decoded.progress : undefined;
      progressRead = true;
      progressForSkips = progress;
      if (progress && progress.fallbackActive && progress.fallbackActive[stage]) {
        const verdict = judgeRememberedFallbackV1({
          progress,
          stage,
          currentFingerprint: fingerprintStageChainV1(chain, isModelProviderEnabled),
          now: new Date(),
        });
        if (verdict.kind === "clear") {
          // bugs5 Step 25: the pin was made for a chain that no longer exists (or its provider's reset has
          // passed). Drop it for this task and start at the chain's primary.
          await patchTaskProgressStrictV1(taskFolderUri, (current) => clearStageFallbackReservation(current, stage)).catch(
            () => undefined
          );
          setModelResolutionNoteV1(taskFolderUri.fsPath, stage, `remembered fallback cleared: ${verdict.reason}`);
        } else if (verdict.kind === "keep") {
          const activeFallbackModel = progress.fallbackModelId?.[stage];
          const modelId =
            (activeFallbackModel && chain.backups.includes(activeFallbackModel)
              ? activeFallbackModel
              : chain.backups[0]) ?? chain.primary;
          const candidates = [chain.primary, ...chain.backups];
          const ahead = candidates.slice(0, candidates.indexOf(modelId));
          const notTried: SkippedCandidateV1[] = ahead.map((id) => ({
            modelId: id,
            reason: "not tried: a remembered fallback is in use",
          }));
          const otherSkips = reasonedSkipsFor(modelId).filter((s) => !ahead.includes(s.modelId));
          const skippedCandidates: SkippedCandidateV1[] = [...notTried, ...otherSkips];
          const rememberedFallback: RememberedFallbackInfoV1 = {
            modelId,
            ...(progress.fallbackFailedModelId?.[stage] ? { failedModelId: progress.fallbackFailedModelId[stage] } : {}),
            ...(progress.fallbackFailureReason?.[stage] ? { failureReason: progress.fallbackFailureReason[stage] } : {}),
            ...(progress.fallbackFailedAt?.[stage] ? { failedAt: progress.fallbackFailedAt[stage] } : {}),
          };
          const otherNote = describeSkippedCandidatesV1(otherSkips, describeModelWithProviderV1);
          setModelResolutionNoteV1(
            taskFolderUri.fsPath,
            stage,
            (allOffNote ? `${allOffNote}; ` : "") +
              describeRememberedFallbackV1(rememberedFallback, notTried, describeModelWithProviderV1) +
              (otherNote ? `; ${otherNote}` : "")
          );
          return { modelId, source, rememberedFallback, skippedCandidates };
        }
      } else {
        setModelResolutionNoteV1(taskFolderUri.fsPath, stage, undefined);
      }
    } catch {
      // No persisted progress (or unreadable) — fall through to the primary model.
    }
  }
  if (options.ignoreActiveFallback) {
    if (allOffNote) {
      const existing = getModelResolutionNoteV1(taskFolderUri.fsPath, stage);
      if (!existing?.includes(allOffNote)) {
        setModelResolutionNoteV1(taskFolderUri.fsPath, stage, existing ? `${existing}; ${allOffNote}` : allOffNote);
      }
    }
    return { modelId: chain.primary, source };
  }
  if (!progressRead) {
    try {
      const readResult = await readTaskProgressStrictV1(taskFolderUri);
      progressForSkips = readResult.ok ? readResult.decoded.progress : undefined;
    } catch {
      progressForSkips = undefined;
    }
  }
  const skippedCandidates = reasonedSkipsFor(chain.primary);
  const skipNote = describeSkippedCandidatesV1(skippedCandidates, describeModelWithProviderV1);
  const existing = getModelResolutionNoteV1(taskFolderUri.fsPath, stage);
  const added = [allOffNote, skipNote].filter((note) => note && !(allOffNote && existing?.includes(note))).join("; ");
  if (added) {
    // Keep a "remembered fallback cleared" note set just above; add what else was passed over.
    setModelResolutionNoteV1(taskFolderUri.fsPath, stage, existing ? `${existing}; ${added}` : added);
  } else if (!allOffNote && existing?.includes(ALL_SWITCHED_OFF_REASON_V1)) {
    setModelResolutionNoteV1(taskFolderUri.fsPath, stage, undefined);
  }
  if (skipNote) {
    return { modelId: chain.primary, source, skippedCandidates };
  }
  return { modelId: chain.primary, source };
}

/** The configured entries of a stage in order (primary first), with the owner's enabled flag for each. */
function configuredCandidatesOfStageV1(setting: StageModelSetting | undefined): ConfiguredCandidateV1[] {
  if (!setting) {
    return [];
  }
  const entries: ConfiguredCandidateV1[] = [];
  const seen = new Set<string>();
  const add = (modelId: unknown, enabled: boolean): void => {
    if (typeof modelId !== "string" || modelId.trim().length === 0 || seen.has(modelId.trim())) {
      return;
    }
    seen.add(modelId.trim());
    entries.push({ modelId: modelId.trim(), enabled });
  };
  add(setting.primary, setting.primaryEnabled !== false);
  const backups = Array.isArray(setting.backups) && setting.backups.length > 0 ? setting.backups : setting.backup ? [setting.backup] : [];
  backups.forEach((model, index) => add(model, setting.backupsEnabled?.[index] !== false));
  return entries;
}

/** Answers, for a model id, the reset time of a quota block on its account that has not reset yet. */
function quotaBlockLookupV1(progress: TaskProgress | undefined): ((modelId: string) => string | undefined) | undefined {
  const record = progress?.quotaParkRecord;
  if (!record) {
    return undefined;
  }
  const resetMs = record.resetAt ? Date.parse(record.resetAt) : undefined;
  if (resetMs !== undefined && Number.isFinite(resetMs) && resetMs <= Date.now()) {
    return undefined;
  }
  const blockedAccount = providerAccountIdForModelId(record.modelId);
  return (modelId) =>
    providerAccountIdForModelId(modelId) === blockedAccount
      ? record.resetAt && resetMs !== undefined && Number.isFinite(resetMs)
        ? `${new Date(resetMs).toISOString().slice(0, 16).replace("T", " ")} UTC`
        : "unknown"
      : undefined;
}

/**
 * Run-time guard for launching a stage: a stage with no configured model —
 * or whose configured model belongs to a provider that is currently
 * disabled in Provider Selection — must not run silently. Shows a warning
 * and opens the AI Models configuration instead. The stored model id is
 * never touched (disabled-provider selections are preserved byte-for-byte);
 * the stage is merely treated as unconfigured at run time.
 *
 * Returns true when the stage has a usable model and the caller may proceed.
 */
export async function ensureStageModelConfigured(
  taskFolderUri: vscode.Uri,
  stage: TaskStage,
  taskDisplayName?: string
): Promise<boolean> {
  if (!isConfigurableStage(stage)) {
    return true;
  }
  const resolved = await resolveModelForStage(taskFolderUri, stage, {
    ignoreActiveFallback: true,
  });
  const stageName = STAGE_DISPLAY_NAMES[stage];
  const taskLabel = formatNotificationTaskLabelV1(taskDisplayName, taskFolderUri.fsPath);
  if (!resolved.modelId) {
    // A stage with no model of its own resolves through the general model
    // (source "general"), so this warns/blocks ONLY when the resolver
    // reports source "none" — nothing configured for the stage OR the
    // general model.
    if (resolved.source === "none") {
      NotificationRouter.showWarning(
        `${taskLabel}: no AI model is configured for the ${stageName} stage. Configure one in AI Models.` +
          describeGeneralModelAlsoMissingV1(stage)
      );
      void vscode.commands.executeCommand("vs-code-ai-helper.openAiModels");
      return false;
    }
    return true;
  }
  if (!isModelProviderEnabled(resolved.modelId)) {
    NotificationRouter.showWarning(
      `${taskLabel}: the model configured for the ${stageName} stage (${describeModelWithProviderV1(resolved.modelId)}) belongs to a disabled provider. ` +
        "Enable the provider or choose another model in AI Models."
    );
    void vscode.commands.executeCommand("vs-code-ai-helper.openAiModels");
    return false;
  }
  return true;
}

/**
 * A fresh user-invoked run should always retry the primary model first. Clear
 * any stale active fallback reservation from an earlier run, then resolve the
 * configured model without honoring fallbackActive for this lookup.
 */
export async function resolveFreshModelForStage(
  taskFolderUri: vscode.Uri,
  stage: TaskStage
): Promise<ResolvedStageModel> {
  if (isConfigurableStage(stage)) {
    setModelResolutionNoteV1(taskFolderUri.fsPath, stage, undefined);
    try {
      const readResult = await readTaskProgressStrictV1(taskFolderUri);
      if (readResult.ok && readResult.decoded.progress.fallbackActive?.[stage]) {
        await patchTaskProgressStrictV1(
          taskFolderUri,
          (current) => clearStageFallbackReservation(current, stage)
        );
        setModelResolutionNoteV1(
          taskFolderUri.fsPath,
          stage,
          "remembered fallback cleared: this run was started fresh, so the chain's first model is tried first"
        );
      }
    } catch {
      // Ignore unreadable/missing progress; model resolution will fall back to
      // the configured primary below.
    }
  }

  return resolveModelForStage(taskFolderUri, stage, { ignoreActiveFallback: true });
}

/**
 * "plan-low-review" and "impl-low-review" are optional deep-dive reviews:
 * unlike the other review stages, auto-advance should skip straight past
 * them ONLY when they have no usable model at all — neither their own
 * chain NOR the General Model's chain. A stage with no chain of its own
 * inherits the General Model exactly like every other configurable stage
 * (resolveEffectiveStageChainV1's "general" fallback tier); these two
 * stages are optional only in the sense that leaving BOTH tiers blank is
 * the opt-out signal auto-advance relies on to skip them. Other review
 * stages (high-level reviews, publish) are never skipped this way — they
 * already always resolve through the General Model when left blank.
 *
 * Returns the set of review stages that auto-advance is allowed to land on
 * for this task — every review stage except an optional one with no usable
 * model anywhere — for use as `computeNextStage`'s `configuredStages`.
 */
const OPTIONAL_REVIEW_STAGES: readonly TaskStage[] = [
  "plan-low-review",
  "impl-low-review",
];

export function resolveConfiguredReviewStages(
  _taskFolderUri: vscode.Uri
): Promise<ReadonlySet<TaskStage>> {
  const configured = new Set<TaskStage>(REVIEW_STAGES);
  for (const stage of OPTIONAL_REVIEW_STAGES) {
    // Skip only when NEITHER this stage's own chain NOR the General Model's
    // chain resolves to a primary — i.e. resolveEffectiveStageChainV1's
    // overall source is "none". A stage left blank still inherits the
    // General Model like any other stage (source "general"); it is only
    // skipped when there is truly no model configured anywhere for it.
    // v1 fixes item 12: switching every model off still skips an optional review.
    if (isStageAllSwitchedOffV1(stage) || resolveEffectiveStageChainV1(stage).source === "none") {
      configured.delete(stage);
    }
  }
  // Still Promise-shaped for its awaiting callers, though the resolver made
  // it synchronous (settings-only, no per-task read).
  return Promise.resolve(configured);
}

/**
 * RC2 item 14, Step 11: no longer called from this file now that "auto" is
 * listed and labelled like any other Copilot model (see
 * `normalizeCopilotModelName` and `getAvailableCopilotModels`). Exported,
 * not deleted, so the label and the splice-to-end reordering this replaced
 * are a one-line revert each if gate G1 finds a stage "auto" still fails.
 */
export function isAutoModel(model: vscode.LanguageModelChat): boolean {
  return model.id.toLowerCase() === "auto" || model.name.toLowerCase() === "auto";
}

/**
 * A model the user can pick for a stage, from any provider. `id` is the
 * stored form: bare Copilot model IDs (legacy format) or provider-qualified
 * IDs like "claude-cli:sonnet" for subscription CLI providers.
 */
export interface SelectableModel {
  id: string;
  name: string;
  /** Display name of where the model runs, e.g. "GitHub Copilot". */
  providerLabel: string;
  /** OpenCode price classification from its live model.list catalog. */
  priceTierV1?: "Free" | "Paid";
}

interface ModelSelectionTestOverrides {
  getAvailableCopilotModels?: typeof getAvailableCopilotModels;
  cliCommandExists?: typeof cliCommandExists;
  getDiscoveredCliModels?: (
    def: CliProviderDefinition
  ) => Promise<readonly DiscoveredCliModel[]>;
}

let modelSelectionTestOverrides: ModelSelectionTestOverrides | undefined;

function pushSelectableModel(
  target: SelectableModel[],
  seenIds: Set<string>,
  model: SelectableModel
): void {
  if (seenIds.has(model.id)) {
    return;
  }
  seenIds.add(model.id);
  target.push(model);
}

function normalizeCopilotModelName(model: vscode.LanguageModelChat): string {
  // RC2 item 14: "auto" used to be labelled "(provider-chosen)" and moved to
  // the end of the list (workflow 3 continuation, sixth item: a Copilot draft
  // on "auto" produced a contentSchemaMismatch on its first attempt). The
  // cause is now fixed at the request-building boundary
  // (`createLmUserMessageWithPartsV1`, `TOOL_RESULTS_USER_TEXT_V1`), so "auto"
  // is listed like any other Copilot model once G1 confirms it works at every
  // stage. `isAutoModel` stays defined so this is a one-line revert if G1
  // finds a remaining gap.
  return model.name;
}

// v1 fixes 2, item 19: Copilot models are offered by base id only. Copilot's
// LM provider ignores `model_reasoning_effort` and `model_context_window`
// (see MAX_TOOL_SESSION_CONTEXT_TOKENS_V1), so `@effort` / `+long` variants
// would be settings that silently do nothing. Effort and context size for a
// Copilot model are set in VS Code's own per-model configuration (the model
// picker's "Manage Models" entry in Copilot Chat).

function createCodexReasoningVariant(
  model: string,
  label: string,
  effort: string,
  effortLabel: string
): DiscoveredCliModel {
  return {
    model: `${model}@${effort}`,
    name: `${label} (${effortLabel})`,
  };
}

function createCodexSpeedVariant(
  model: string,
  label: string,
  effort: string,
  effortLabel: string
): DiscoveredCliModel {
  return {
    model: `${model}@${effort}+fast`,
    name: `${label} (${effortLabel}, Fast)`,
  };
}

function createClaudeCliReasoningVariant(
  model: string,
  label: string,
  effort: string,
  effortLabel: string,
  availabilityNote?: string
): DiscoveredCliModel {
  return {
    model: `${model}@${effort}`,
    // Keep availability text at the end and in brackets. The settings search
    // intentionally ignores bracketed metadata, while the actual model name
    // and reasoning level remain searchable.
    name: `${label} (${effortLabel})${availabilityNote ? ` [${availabilityNote}]` : ""}`,
  };
}

function createSeededClaudeCliModels(): readonly DiscoveredCliModel[] {
  const createVariants = (
    model: string,
    label: string,
    efforts: readonly (readonly [string, string])[],
    availabilityNote?: string
  ): DiscoveredCliModel[] => {
    const variants: DiscoveredCliModel[] = [];
    for (const [effort, effortLabel] of efforts) {
      variants.push(
        createClaudeCliReasoningVariant(model, label, effort, effortLabel, availabilityNote)
      );
    }
    return variants;
  };

  return [
    { model: "sonnet", name: "Sonnet 5" },
    ...createVariants("sonnet", "Sonnet 5", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-sonnet-5-5", name: "Sonnet 5.5" },
    ...createVariants("claude-sonnet-5-5", "Sonnet 5.5", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    // Sonnet 5.6 and Opus 5.6: Anthropic's models overview and Claude Code's model configuration page,
    // checked 2026-12-23 (IDs `claude-sonnet-5-6`, `claude-opus-5-6`; --effort low to max).
    { model: "claude-sonnet-5-6", name: "Sonnet 5.6" },
    ...createVariants("claude-sonnet-5-6", "Sonnet 5.6", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-opus-5-6", name: "Opus 5.6" },
    ...createVariants("claude-opus-5-6", "Opus 5.6", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-fable-5-2", name: "Fable 5.2" },
    ...createVariants("claude-fable-5-2", "Fable 5.2", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-fable-5-1", name: "Fable 5.1" },
    ...createVariants("claude-fable-5-1", "Fable 5.1", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-fable-5", name: "Fable 5" },
    ...createVariants("claude-fable-5", "Fable 5", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    // `fable` is Claude Code's floating alias for the newest Fable model, so
    // its label carries no version number that could go stale again.
    { model: "fable", name: "Fable (latest)" },
    ...createVariants("fable", "Fable (latest)", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "opus", name: "Opus 5" },
    ...createVariants("opus", "Opus 5", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "claude-opus-5-5", name: "Opus 5.5" },
    ...createVariants("claude-opus-5-5", "Opus 5.5", [
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "Extra High"],
      ["max", "Max"],
    ]),
    { model: "haiku", name: "Haiku 4.5" },
  ];
}

function createSeededCodexModels(): readonly DiscoveredCliModel[] {
  const models: DiscoveredCliModel[] = [];
  for (const [model, capability] of Object.entries(CODEX_MODEL_CAPABILITIES)) {
    for (const [effort, effortLabel] of capability.efforts) {
      models.push(
        createCodexReasoningVariant(model, capability.label, effort, effortLabel)
      );
      if (capability.supportsFast) {
        models.push(
          createCodexSpeedVariant(model, capability.label, effort, effortLabel)
        );
      }
    }
  }
  return models;
}

function createClineReasoningVariant(
  model: string,
  label: string,
  effort: string,
  effortLabel: string
): DiscoveredCliModel {
  return {
    model: `${model}@${effort}`,
    name: `${label} (${effortLabel})`,
  };
}

/**
 * ClinePass catalog snapshot: the "cline-pass" group of the Cline CLI's own
 * bundled model catalog (`@cline/llms/dist/index.js` inside the installed
 * `cline` package), cline 3.0.74, captured 2026-11-01. The previous snapshot
 * was cline 3.0.46 (2026-07-23); the `cline-pass/<model>` id prefix is
 * confirmed by https://docs.cline.bot/getting-started/clinepass. No
 * `cline models`-style listing subcommand exists to discover this live the
 * way opencode's does (see cline-cli's absent discoverModels in
 * providers.ts), so this is a static list and goes stale as ClinePass's
 * catalog changes: regenerate it from that bundled catalog. Models the
 * catalog no longer lists were dropped (GLM-5.2 and its free promo, Kimi
 * K2.7 Code, Kimi K2.6, MiMo-V2.5-Pro, MiMo-V2.5, DeepSeek V4 Flash and its
 * free promo, Step 3.7 Flash, Laguna M.1).
 *
 * Cline's `--thinking` flag (none|low|medium|high|xhigh, per `cline --help`)
 * is ONE fixed ladder applied uniformly to every model. The catalog records a
 * narrower per-model effort list (Kimi K3.1 Pro: none|low|high|max), but the
 * CLI accepts any ladder rung for any model: `--thinking medium` on
 * `cline-pass/kimi-k3.1-pro` answered normally (verified 2026-11-01). So, like
 * Codex/Claude, each model gets a bare entry (provider default reasoning)
 * plus one variant per ladder rung, via parseClineModelSelection's
 * "model@effort" convention (providers.ts).
 *
 * The "(Free)" entries are separately namespaced $0 promotional models inside
 * the SAME catalog group ("reflection/beam-free", "cline-free/...",
 * "nvidia/...", "poolside/..."). They are kept separate from the ClinePass
 * models because they are distinct ids that can disappear independently.
 */
function createSeededClineModels(): readonly DiscoveredCliModel[] {
  const CLINE_THINKING_LEVELS: readonly (readonly [string, string])[] = [
    ["none", "No Thinking"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra High"],
  ];

  const createModelWithVariants = (
    model: string,
    label: string
  ): DiscoveredCliModel[] => {
    const entries: DiscoveredCliModel[] = [{ model, name: label }];
    for (const [effort, effortLabel] of CLINE_THINKING_LEVELS) {
      entries.push(
        createClineReasoningVariant(model, label, effort, effortLabel)
      );
    }
    return entries;
  };

  return [
    ...createModelWithVariants("cline-pass/kimi-k3.1-pro", "Kimi K3.1 Pro"),
    ...createModelWithVariants("cline-pass/kimi-k3", "Kimi K3"),
    ...createModelWithVariants("cline-pass/glm-5.3", "GLM-5.3"),
    ...createModelWithVariants("cline-pass/glm-5.3-flash", "GLM-5.3-Flash"),
    ...createModelWithVariants("cline-pass/deepseek-v4-pro", "DeepSeek V4 Pro"),
    ...createModelWithVariants(
      "cline-pass/deepseek-v4.1-flash",
      "DeepSeek V4.1 Flash"
    ),
    ...createModelWithVariants(
      "cline-pass/deepseek-v4.1-flash-1017",
      "DeepSeek V4.1 Flash 1017"
    ),
    ...createModelWithVariants("cline-pass/qwen3.8-max", "Qwen 3.8 Max"),
    ...createModelWithVariants("cline-pass/qwen3.7-max", "Qwen3.7 Max"),
    ...createModelWithVariants("cline-pass/qwen3.7-plus", "Qwen3.7 Plus"),
    ...createModelWithVariants("cline-pass/mimo-v2.6-pro", "MiMo-V2.6-Pro"),
    ...createModelWithVariants("cline-pass/mimo-v2.6-flash", "MiMo-V2.6-Flash"),
    ...createModelWithVariants(
      "cline-pass/minimax-m3.1-flash",
      "MiniMax-M3.1-Flash"
    ),
    ...createModelWithVariants("cline-pass/minimax-m3", "MiniMax-M3"),
    ...createModelWithVariants(
      "cline-pass/muse-spark-1.3-contributor",
      "Muse Spark 1.3 Contributor"
    ),
    ...createModelWithVariants("reflection/beam-free", "Beam 1.0 (Free)"),
    ...createModelWithVariants(
      "cline-free/nemotron-3.5-super-vl",
      "Nemotron 3.5 Super VL (Free)"
    ),
    ...createModelWithVariants(
      "nvidia/nemotron-3.5-lightning-free",
      "Nemotron 3.5 Lightning (Free)"
    ),
    ...createModelWithVariants(
      "poolside/laguna-s-2.1-free",
      "Laguna S 2.1 (Free)"
    ),
    ...createModelWithVariants("cline-free/solar-mini4", "Solar Mini 4 (Free)"),
  ];
}

/**
 * Raw `opencode models --verbose` catalog snapshot (opencode 1.18.4,
 * captured 2026-07-21, refreshed 2026-07-21 to add the "opencode-go" and
 * "github-copilot" provider tiers that appeared in the live catalog after
 * the first capture — the catalog is server-side and grows over time; the
 * opencode/claude-opus-5-5 and opencode/gpt-6-* lines were added 2026-09-27
 * from an opencode 1.18.31 capture, without regenerating the rest),
 * 2026-10-21: added GPT-6.1 Sol and Gemini 4 Argon base IDs from the
 * official Console / Go endpoint tables; 2026-10-26: added the Kimi K3.1 Pro
 * OpenCode Go base ID from the local CLI listing (see audit-2026-10-additions.md);
 * 2026-11-11: added the Claude Fable 5.2 Zen base ID from the local
 * `opencode models` listing (opencode 2.1.4); 2026-11-19: added the Gemini 4
 * Neon Zen base ID from the box's `opencode models` listing.
 * Their variant ladders await a live capture; empty variants here mean
 * provider defaults, not disabled thinking.
 * Compacted to one minified JSON object per line (only the fields
 * parseOpencodeModelsOutput reads: id, providerID, name, variants —
 * cost/limit/capabilities/etc. are dropped, they're irrelevant to model
 * selection) and run through parseOpencodeModelsOutput at module load,
 * rather than a hand-expanded array of {model, name} pairs. That was OpenCode
 * 1's live-discovery parser; OpenCode 2 discovery uses
 * parseOpencodeApiModelListOutput, which emits the same
 * "<provider>/<model>@<variant>" shape (pinned by a test in
 * cliModelDiscovery.test.ts). Regenerate by piping a fresh `opencode
 * models --verbose` through the same id/providerID/name/variants compaction
 * when the catalog changes.
 */
const OPENCODE_SEEDED_CATALOG_RAW = `
opencode/big-pickle
{"id":"big-pickle","providerID":"opencode","name":"Big Pickle","variants":{}}
opencode/claude-fable-5
{"id":"claude-fable-5","providerID":"opencode","name":"Claude Fable 5","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/claude-fable-5-2
{"id":"claude-fable-5-2","providerID":"opencode","name":"Claude Fable 5.2","variants":{}}
opencode/claude-haiku-4-5
{"id":"claude-haiku-4-5","providerID":"opencode","name":"Claude Haiku 4.5","variants":{"high":{},"max":{}}}
opencode/claude-opus-4-1
{"id":"claude-opus-4-1","providerID":"opencode","name":"Claude Opus 4.1","variants":{"high":{},"max":{}}}
opencode/claude-opus-4-5
{"id":"claude-opus-4-5","providerID":"opencode","name":"Claude Opus 4.5","variants":{"low":{},"medium":{},"high":{}}}
opencode/claude-opus-4-6
{"id":"claude-opus-4-6","providerID":"opencode","name":"Claude Opus 4.6","variants":{"low":{},"medium":{},"high":{},"max":{}}}
opencode/claude-opus-4-7
{"id":"claude-opus-4-7","providerID":"opencode","name":"Claude Opus 4.7","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/claude-opus-4-8
{"id":"claude-opus-4-8","providerID":"opencode","name":"Claude Opus 4.8","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/claude-opus-5
{"id":"claude-opus-5","providerID":"opencode","name":"Claude Opus 5","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/claude-opus-5-5
{"id":"claude-opus-5-5","providerID":"opencode","name":"Claude Opus 5.5","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/claude-sonnet-4
{"id":"claude-sonnet-4","providerID":"opencode","name":"Claude Sonnet 4","variants":{"high":{},"max":{}}}
opencode/claude-sonnet-4-5
{"id":"claude-sonnet-4-5","providerID":"opencode","name":"Claude Sonnet 4.5","variants":{"high":{},"max":{}}}
opencode/claude-sonnet-4-6
{"id":"claude-sonnet-4-6","providerID":"opencode","name":"Claude Sonnet 4.6","variants":{"low":{},"medium":{},"high":{},"max":{}}}
opencode/claude-sonnet-5
{"id":"claude-sonnet-5","providerID":"opencode","name":"Claude Sonnet 5","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/deepseek-v4-flash
{"id":"deepseek-v4-flash","providerID":"opencode","name":"DeepSeek V4 Flash","variants":{"high":{},"max":{}}}
opencode/deepseek-v4-flash-free
{"id":"deepseek-v4-flash-free","providerID":"opencode","name":"DeepSeek V4 Flash Free","variants":{"high":{},"max":{}}}
opencode/deepseek-v4-pro
{"id":"deepseek-v4-pro","providerID":"opencode","name":"DeepSeek V4 Pro","variants":{"high":{},"max":{}}}
opencode/gemini-4-argon
{"id":"gemini-4-argon","providerID":"opencode","name":"Gemini 4 Argon","variants":{}}
opencode/gemini-4-neon
{"id":"gemini-4-neon","providerID":"opencode","name":"Gemini 4 Neon","variants":{}}
opencode/gemini-3.8-flash
{"id":"gemini-3.8-flash","providerID":"opencode","name":"Gemini 3.8 Flash","variants":{"low":{},"medium":{},"high":{}}}
opencode/gemini-3-flash
{"id":"gemini-3-flash","providerID":"opencode","name":"Gemini 3 Flash","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
opencode/gemini-3.1-pro
{"id":"gemini-3.1-pro","providerID":"opencode","name":"Gemini 3.1 Pro Preview","variants":{"low":{},"medium":{},"high":{}}}
opencode/gemini-3.5-flash
{"id":"gemini-3.5-flash","providerID":"opencode","name":"Gemini 3.5 Flash","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
opencode/glm-5
{"id":"glm-5","providerID":"opencode","name":"GLM-5","variants":{}}
opencode/glm-5.1
{"id":"glm-5.1","providerID":"opencode","name":"GLM-5.1","variants":{}}
opencode/glm-5.2
{"id":"glm-5.2","providerID":"opencode","name":"GLM-5.2","variants":{"high":{},"max":{}}}
opencode/gpt-5
{"id":"gpt-5","providerID":"opencode","name":"GPT-5","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
opencode/gpt-5-codex
{"id":"gpt-5-codex","providerID":"opencode","name":"GPT-5 Codex","variants":{"low":{},"medium":{},"high":{}}}
opencode/gpt-5-nano
{"id":"gpt-5-nano","providerID":"opencode","name":"GPT-5 Nano","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
opencode/gpt-5.1
{"id":"gpt-5.1","providerID":"opencode","name":"GPT-5.1","variants":{"none":{},"low":{},"medium":{},"high":{}}}
opencode/gpt-5.1-codex
{"id":"gpt-5.1-codex","providerID":"opencode","name":"GPT-5.1 Codex","variants":{"low":{},"medium":{},"high":{}}}
opencode/gpt-5.1-codex-max
{"id":"gpt-5.1-codex-max","providerID":"opencode","name":"GPT-5.1 Codex Max","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.1-codex-mini
{"id":"gpt-5.1-codex-mini","providerID":"opencode","name":"GPT-5.1 Codex Mini","variants":{"low":{},"medium":{},"high":{}}}
opencode/gpt-5.2
{"id":"gpt-5.2","providerID":"opencode","name":"GPT-5.2","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.2-codex
{"id":"gpt-5.2-codex","providerID":"opencode","name":"GPT-5.2 Codex","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.3-codex
{"id":"gpt-5.3-codex","providerID":"opencode","name":"GPT-5.3 Codex","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.3-codex-spark
{"id":"gpt-5.3-codex-spark","providerID":"opencode","name":"GPT-5.3 Codex Spark","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.4
{"id":"gpt-5.4","providerID":"opencode","name":"GPT-5.4","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.4-mini
{"id":"gpt-5.4-mini","providerID":"opencode","name":"GPT-5.4 Mini","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.4-nano
{"id":"gpt-5.4-nano","providerID":"opencode","name":"GPT-5.4 Nano","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.4-pro
{"id":"gpt-5.4-pro","providerID":"opencode","name":"GPT-5.4 Pro","variants":{"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.5
{"id":"gpt-5.5","providerID":"opencode","name":"GPT-5.5","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.5-pro
{"id":"gpt-5.5-pro","providerID":"opencode","name":"GPT-5.5 Pro","variants":{"medium":{},"high":{},"xhigh":{}}}
opencode/gpt-5.6-luna
{"id":"gpt-5.6-luna","providerID":"opencode","name":"GPT-5.6 Luna","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/gpt-5.6-sol
{"id":"gpt-5.6-sol","providerID":"opencode","name":"GPT-5.6 Sol","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/gpt-5.6-terra
{"id":"gpt-5.6-terra","providerID":"opencode","name":"GPT-5.6 Terra","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/gpt-6.1-sol
{"id":"gpt-6.1-sol","providerID":"opencode","name":"GPT-6.1 Sol","variants":{}}
opencode/gpt-6-astra
{"id":"gpt-6-astra","providerID":"opencode","name":"GPT-6 Astra","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/gpt-6-luna
{"id":"gpt-6-luna","providerID":"opencode","name":"GPT-6 Luna","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/gpt-6-sol
{"id":"gpt-6-sol","providerID":"opencode","name":"GPT-6 Sol","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
opencode/grok-4.5
{"id":"grok-4.5","providerID":"opencode","name":"Grok 4.5","variants":{"low":{},"medium":{},"high":{}}}
opencode/grok-build-0.1
{"id":"grok-build-0.1","providerID":"opencode","name":"Grok Build 0.1","variants":{}}
opencode/kimi-k2.5
{"id":"kimi-k2.5","providerID":"opencode","name":"Kimi K2.5","variants":{}}
opencode/kimi-k2.6
{"id":"kimi-k2.6","providerID":"opencode","name":"Kimi K2.6","variants":{}}
opencode/kimi-k2.7-code
{"id":"kimi-k2.7-code","providerID":"opencode","name":"Kimi K2.7 Code","variants":{}}
opencode/mimo-v2.5-free
{"id":"mimo-v2.5-free","providerID":"opencode","name":"MiMo V2.5 Free","variants":{}}
opencode/minimax-m2.5
{"id":"minimax-m2.5","providerID":"opencode","name":"MiniMax-M2.5","variants":{}}
opencode/minimax-m2.7
{"id":"minimax-m2.7","providerID":"opencode","name":"MiniMax-M2.7","variants":{}}
opencode/minimax-m3
{"id":"minimax-m3","providerID":"opencode","name":"MiniMax-M3","variants":{}}
opencode/nemotron-3-ultra-free
{"id":"nemotron-3-ultra-free","providerID":"opencode","name":"Nemotron 3 Ultra Free","variants":{}}
opencode/north-mini-code-free
{"id":"north-mini-code-free","providerID":"opencode","name":"North Mini Code Free","variants":{"none":{},"high":{}}}
opencode/qwen3.5-plus
{"id":"qwen3.5-plus","providerID":"opencode","name":"Qwen3.5 Plus","variants":{"high":{},"max":{}}}
opencode/qwen3.6-plus
{"id":"qwen3.6-plus","providerID":"opencode","name":"Qwen3.6 Plus","variants":{"high":{},"max":{}}}
opencode-go/gemini-4-argon-contributor
{"id":"gemini-4-argon-contributor","providerID":"opencode-go","name":"Gemini 4 Argon Contributor","variants":{}}
opencode-go/deepseek-v4-flash
{"id":"deepseek-v4-flash","providerID":"opencode-go","name":"DeepSeek V4 Flash","variants":{"high":{},"max":{}}}
opencode-go/deepseek-v4-pro
{"id":"deepseek-v4-pro","providerID":"opencode-go","name":"DeepSeek V4 Pro","variants":{"high":{},"max":{}}}
opencode-go/glm-5.1
{"id":"glm-5.1","providerID":"opencode-go","name":"GLM-5.1","variants":{}}
opencode-go/glm-5.2
{"id":"glm-5.2","providerID":"opencode-go","name":"GLM-5.2","variants":{"high":{},"max":{}}}
opencode-go/grok-4.5
{"id":"grok-4.5","providerID":"opencode-go","name":"Grok 4.5","variants":{"low":{},"medium":{},"high":{}}}
opencode-go/kimi-k2.6
{"id":"kimi-k2.6","providerID":"opencode-go","name":"Kimi K2.6","variants":{}}
opencode-go/kimi-k2.7-code
{"id":"kimi-k2.7-code","providerID":"opencode-go","name":"Kimi K2.7 Code","variants":{}}
opencode-go/kimi-k3
{"id":"kimi-k3","providerID":"opencode-go","name":"Kimi K3 (2x usage)","variants":{"max":{}}}
opencode-go/kimi-k3.1-pro
{"id":"kimi-k3.1-pro","providerID":"opencode-go","name":"Kimi K3.1 Pro","variants":{"low":{},"high":{},"max":{}}}
opencode-go/mimo-v2.5
{"id":"mimo-v2.5","providerID":"opencode-go","name":"MiMo V2.5","variants":{}}
opencode-go/mimo-v2.5-pro
{"id":"mimo-v2.5-pro","providerID":"opencode-go","name":"MiMo V2.5 Pro","variants":{}}
opencode-go/minimax-m2.7
{"id":"minimax-m2.7","providerID":"opencode-go","name":"MiniMax-M2.7","variants":{}}
opencode-go/minimax-m3
{"id":"minimax-m3","providerID":"opencode-go","name":"MiniMax-M3","variants":{"none":{},"thinking":{}}}
opencode-go/qwen3.6-plus
{"id":"qwen3.6-plus","providerID":"opencode-go","name":"Qwen3.6 Plus","variants":{"high":{},"max":{}}}
opencode-go/qwen3.7-max
{"id":"qwen3.7-max","providerID":"opencode-go","name":"Qwen3.7 Max","variants":{"high":{},"max":{}}}
opencode-go/qwen3.7-plus
{"id":"qwen3.7-plus","providerID":"opencode-go","name":"Qwen3.7 Plus","variants":{"high":{},"max":{}}}
github-copilot/claude-haiku-4.5
{"id":"claude-haiku-4.5","providerID":"github-copilot","name":"Claude Haiku 4.5 (latest)","variants":{"max":{},"high":{}}}
github-copilot/claude-sonnet-4.5
{"id":"claude-sonnet-4.5","providerID":"github-copilot","name":"Claude Sonnet 4.5 (latest)","variants":{"max":{},"high":{}}}
github-copilot/claude-sonnet-4.6
{"id":"claude-sonnet-4.6","providerID":"github-copilot","name":"Claude Sonnet 4.6","variants":{"low":{},"medium":{},"high":{},"max":{}}}
github-copilot/claude-sonnet-5
{"id":"claude-sonnet-5","providerID":"github-copilot","name":"Claude Sonnet 5","variants":{"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
github-copilot/gemini-2.5-pro
{"id":"gemini-2.5-pro","providerID":"github-copilot","name":"Gemini 2.5 Pro","variants":{"max":{},"high":{}}}
github-copilot/gemini-3-flash-preview
{"id":"gemini-3-flash-preview","providerID":"github-copilot","name":"Gemini 3 Flash Preview","variants":{"low":{},"medium":{},"high":{}}}
github-copilot/gemini-3.1-pro-preview
{"id":"gemini-3.1-pro-preview","providerID":"github-copilot","name":"Gemini 3.1 Pro Preview","variants":{"low":{},"medium":{},"high":{}}}
github-copilot/gemini-3.5-flash
{"id":"gemini-3.5-flash","providerID":"github-copilot","name":"Gemini 3.5 Flash","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
github-copilot/gpt-5-mini
{"id":"gpt-5-mini","providerID":"github-copilot","name":"GPT-5 Mini","variants":{"low":{},"medium":{},"high":{}}}
github-copilot/gpt-5.3-codex
{"id":"gpt-5.3-codex","providerID":"github-copilot","name":"GPT-5.3 Codex","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
github-copilot/gpt-5.4
{"id":"gpt-5.4","providerID":"github-copilot","name":"GPT-5.4","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
github-copilot/gpt-5.4-mini
{"id":"gpt-5.4-mini","providerID":"github-copilot","name":"GPT-5.4 mini","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
github-copilot/gpt-5.6-luna
{"id":"gpt-5.6-luna","providerID":"github-copilot","name":"GPT-5.6 Luna","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
github-copilot/gpt-5.6-terra
{"id":"gpt-5.6-terra","providerID":"github-copilot","name":"GPT-5.6 Terra","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
github-copilot/kimi-k2.7-code
{"id":"kimi-k2.7-code","providerID":"github-copilot","name":"Kimi K2.7 Code","variants":{}}
github-copilot/mai-code-1-flash-picker
{"id":"mai-code-1-flash-picker","providerID":"github-copilot","name":"MAI-Code-1-Flash","variants":{"low":{},"medium":{},"high":{}}}
openai/chatgpt-image-latest
{"id":"chatgpt-image-latest","providerID":"openai","name":"chatgpt-image-latest","variants":{}}
openai/gpt-3.5-turbo
{"id":"gpt-3.5-turbo","providerID":"openai","name":"GPT-3.5-turbo","variants":{}}
openai/gpt-4
{"id":"gpt-4","providerID":"openai","name":"GPT-4","variants":{}}
openai/gpt-4-turbo
{"id":"gpt-4-turbo","providerID":"openai","name":"GPT-4 Turbo","variants":{}}
openai/gpt-4.1
{"id":"gpt-4.1","providerID":"openai","name":"GPT-4.1","variants":{}}
openai/gpt-4.1-mini
{"id":"gpt-4.1-mini","providerID":"openai","name":"GPT-4.1 mini","variants":{}}
openai/gpt-4.1-nano
{"id":"gpt-4.1-nano","providerID":"openai","name":"GPT-4.1 nano","variants":{}}
openai/gpt-4o
{"id":"gpt-4o","providerID":"openai","name":"GPT-4o","variants":{}}
openai/gpt-4o-2024-05-13
{"id":"gpt-4o-2024-05-13","providerID":"openai","name":"GPT-4o (2024-05-13)","variants":{}}
openai/gpt-4o-2024-08-06
{"id":"gpt-4o-2024-08-06","providerID":"openai","name":"GPT-4o (2024-08-06)","variants":{}}
openai/gpt-4o-2024-11-20
{"id":"gpt-4o-2024-11-20","providerID":"openai","name":"GPT-4o (2024-11-20)","variants":{}}
openai/gpt-4o-mini
{"id":"gpt-4o-mini","providerID":"openai","name":"GPT-4o mini","variants":{}}
openai/gpt-5
{"id":"gpt-5","providerID":"openai","name":"GPT-5","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
openai/gpt-5-codex
{"id":"gpt-5-codex","providerID":"openai","name":"GPT-5-Codex","variants":{"low":{},"medium":{},"high":{}}}
openai/gpt-5-mini
{"id":"gpt-5-mini","providerID":"openai","name":"GPT-5 Mini","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
openai/gpt-5-nano
{"id":"gpt-5-nano","providerID":"openai","name":"GPT-5 Nano","variants":{"minimal":{},"low":{},"medium":{},"high":{}}}
openai/gpt-5-pro
{"id":"gpt-5-pro","providerID":"openai","name":"GPT-5 Pro","variants":{"high":{}}}
openai/gpt-5.1
{"id":"gpt-5.1","providerID":"openai","name":"GPT-5.1","variants":{"none":{},"low":{},"medium":{},"high":{}}}
openai/gpt-5.1-chat-latest
{"id":"gpt-5.1-chat-latest","providerID":"openai","name":"GPT-5.1 Chat","variants":{"medium":{}}}
openai/gpt-5.1-codex
{"id":"gpt-5.1-codex","providerID":"openai","name":"GPT-5.1 Codex","variants":{"low":{},"medium":{},"high":{}}}
openai/gpt-5.1-codex-max
{"id":"gpt-5.1-codex-max","providerID":"openai","name":"GPT-5.1 Codex Max","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.1-codex-mini
{"id":"gpt-5.1-codex-mini","providerID":"openai","name":"GPT-5.1 Codex mini","variants":{"low":{},"medium":{},"high":{}}}
openai/gpt-5.2
{"id":"gpt-5.2","providerID":"openai","name":"GPT-5.2","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.2-chat-latest
{"id":"gpt-5.2-chat-latest","providerID":"openai","name":"GPT-5.2 Chat","variants":{"medium":{}}}
openai/gpt-5.2-codex
{"id":"gpt-5.2-codex","providerID":"openai","name":"GPT-5.2 Codex","variants":{"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.2-pro
{"id":"gpt-5.2-pro","providerID":"openai","name":"GPT-5.2 Pro","variants":{"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.3-chat-latest
{"id":"gpt-5.3-chat-latest","providerID":"openai","name":"GPT-5.3 Chat (latest)","variants":{}}
openai/gpt-5.3-codex
{"id":"gpt-5.3-codex","providerID":"openai","name":"GPT-5.3 Codex","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.3-codex-spark
{"id":"gpt-5.3-codex-spark","providerID":"openai","name":"GPT-5.3 Codex Spark","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4
{"id":"gpt-5.4","providerID":"openai","name":"GPT-5.4","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4-fast
{"id":"gpt-5.4-fast","providerID":"openai","name":"GPT-5.4 Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4-mini
{"id":"gpt-5.4-mini","providerID":"openai","name":"GPT-5.4 mini","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4-mini-fast
{"id":"gpt-5.4-mini-fast","providerID":"openai","name":"GPT-5.4 mini Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4-nano
{"id":"gpt-5.4-nano","providerID":"openai","name":"GPT-5.4 nano","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.4-pro
{"id":"gpt-5.4-pro","providerID":"openai","name":"GPT-5.4 Pro","variants":{"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.5
{"id":"gpt-5.5","providerID":"openai","name":"GPT-5.5","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.5-fast
{"id":"gpt-5.5-fast","providerID":"openai","name":"GPT-5.5 Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.5-pro
{"id":"gpt-5.5-pro","providerID":"openai","name":"GPT-5.5 Pro","variants":{"medium":{},"high":{},"xhigh":{}}}
openai/gpt-5.6
{"id":"gpt-5.6","providerID":"openai","name":"GPT-5.6","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-fast
{"id":"gpt-5.6-fast","providerID":"openai","name":"GPT-5.6 Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-luna
{"id":"gpt-5.6-luna","providerID":"openai","name":"GPT-5.6 Luna","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-luna-fast
{"id":"gpt-5.6-luna-fast","providerID":"openai","name":"GPT-5.6 Luna Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-luna-pro
{"id":"gpt-5.6-luna-pro","providerID":"openai","name":"GPT-5.6 Luna Pro","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-pro
{"id":"gpt-5.6-pro","providerID":"openai","name":"GPT-5.6 Pro","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-sol
{"id":"gpt-5.6-sol","providerID":"openai","name":"GPT-5.6 Sol","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-sol-fast
{"id":"gpt-5.6-sol-fast","providerID":"openai","name":"GPT-5.6 Sol Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-sol-pro
{"id":"gpt-5.6-sol-pro","providerID":"openai","name":"GPT-5.6 Sol Pro","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-terra
{"id":"gpt-5.6-terra","providerID":"openai","name":"GPT-5.6 Terra","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-terra-fast
{"id":"gpt-5.6-terra-fast","providerID":"openai","name":"GPT-5.6 Terra Fast","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-5.6-terra-pro
{"id":"gpt-5.6-terra-pro","providerID":"openai","name":"GPT-5.6 Terra Pro","variants":{"none":{},"low":{},"medium":{},"high":{},"xhigh":{},"max":{}}}
openai/gpt-image-1
{"id":"gpt-image-1","providerID":"openai","name":"gpt-image-1","variants":{}}
openai/gpt-image-1-mini
{"id":"gpt-image-1-mini","providerID":"openai","name":"gpt-image-1-mini","variants":{}}
openai/gpt-image-1.5
{"id":"gpt-image-1.5","providerID":"openai","name":"gpt-image-1.5","variants":{}}
openai/gpt-image-2
{"id":"gpt-image-2","providerID":"openai","name":"gpt-image-2","variants":{}}
openai/gpt-realtime-2.1
{"id":"gpt-realtime-2.1","providerID":"openai","name":"GPT-Realtime-2.1","variants":{"minimal":{},"low":{},"medium":{},"high":{},"xhigh":{}}}
openai/o1
{"id":"o1","providerID":"openai","name":"o1","variants":{"low":{},"medium":{},"high":{}}}
openai/o1-pro
{"id":"o1-pro","providerID":"openai","name":"o1-pro","variants":{"low":{},"medium":{},"high":{}}}
openai/o3
{"id":"o3","providerID":"openai","name":"o3","variants":{"low":{},"medium":{},"high":{}}}
openai/o3-deep-research
{"id":"o3-deep-research","providerID":"openai","name":"o3-deep-research","variants":{"medium":{}}}
openai/o3-mini
{"id":"o3-mini","providerID":"openai","name":"o3-mini","variants":{"low":{},"medium":{},"high":{}}}
openai/o3-pro
{"id":"o3-pro","providerID":"openai","name":"o3-pro","variants":{"low":{},"medium":{},"high":{}}}
openai/o4-mini
{"id":"o4-mini","providerID":"openai","name":"o4-mini","variants":{"low":{},"medium":{},"high":{}}}
openai/o4-mini-deep-research
{"id":"o4-mini-deep-research","providerID":"openai","name":"o4-mini-deep-research","variants":{"medium":{}}}
openai/text-embedding-3-large
{"id":"text-embedding-3-large","providerID":"openai","name":"text-embedding-3-large","variants":{}}
openai/text-embedding-3-small
{"id":"text-embedding-3-small","providerID":"openai","name":"text-embedding-3-small","variants":{}}
openai/text-embedding-ada-002
{"id":"text-embedding-ada-002","providerID":"openai","name":"text-embedding-ada-002","variants":{}}
`;

function createSeededOpencodeModels(): readonly DiscoveredCliModel[] {
  return parseOpencodeModelsOutput(OPENCODE_SEEDED_CATALOG_RAW);
}

/**
 * Raw `devpass-code models --verbose` catalog snapshot, regenerated
 * 2026-10-31 from the owner's devpass-code 1.18.11 capture of 2026-10-28
 * (`.ensemble/2026-10-25_task_1/evidence/devpass-1.18.11-models-verbose.txt`,
 * sha256 7af9e682…8f4404; 241 devpass models, 170 kept) with each model's
 * variant ladder exactly as captured. Compacted the same way as
 * OPENCODE_SEEDED_CATALOG_RAW above and run through the SAME
 * parseOpencodeModelsOutput parser — devpass-code is a rebrand/fork of
 * OpenCode with a byte-for-byte identical `models --verbose` shape (see
 * discoverDevpassModels in cliModelDiscovery.ts). Filtered to models whose
 * `capabilities.toolcall` was true in the live capture: the full catalog
 * includes embedding, image-generation, transcription, and reranker models
 * with no tool-calling support at all, which this agentic coding
 * integration can never usefully drive. Five realtime audio models that
 * pass even that filter — gemini-2.5-flash-native-audio-preview-12-2025,
 * gemini-3.1-flash-live-preview, gpt-realtime-2.1, gpt-realtime-2.1-mini
 * and grok-voice-3-0 (audio in/out session shapes) — are additionally
 * excluded: none can be driven by this integration's headless
 * text-in/text-out contract. Regenerate with `.scratch/regen-devpass-seed.js`
 * (same compaction, toolcall filter and exclusions) from a fresh capture
 * when the catalog changes.
 */
const DEVPASS_SEEDED_CATALOG_RAW = `
llmgateway-devpass/auto
{"id":"auto","providerID":"llmgateway-devpass","name":"Auto Route","variants":{}}
llmgateway-devpass/claude-fable-5
{"id":"claude-fable-5","providerID":"llmgateway-devpass","name":"Claude Fable 5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-fable-5-1
{"id":"claude-fable-5-1","providerID":"llmgateway-devpass","name":"Claude Fable 5.1","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-haiku-4-5
{"id":"claude-haiku-4-5","providerID":"llmgateway-devpass","name":"Claude Haiku 4.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-haiku-4-5-20251001
{"id":"claude-haiku-4-5-20251001","providerID":"llmgateway-devpass","name":"Claude Haiku 4.5 (2025-10-01)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-haiku-5-5
{"id":"claude-haiku-5-5","providerID":"llmgateway-devpass","name":"Claude Haiku 5.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-4-5-20251101
{"id":"claude-opus-4-5-20251101","providerID":"llmgateway-devpass","name":"Claude Opus 4.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-4-6
{"id":"claude-opus-4-6","providerID":"llmgateway-devpass","name":"Claude Opus 4.6","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-4-7
{"id":"claude-opus-4-7","providerID":"llmgateway-devpass","name":"Claude Opus 4.7","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-4-8
{"id":"claude-opus-4-8","providerID":"llmgateway-devpass","name":"Claude Opus 4.8","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-5
{"id":"claude-opus-5","providerID":"llmgateway-devpass","name":"Claude Opus 5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-opus-5-5
{"id":"claude-opus-5-5","providerID":"llmgateway-devpass","name":"Claude Opus 5.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-sonnet-4-5
{"id":"claude-sonnet-4-5","providerID":"llmgateway-devpass","name":"Claude Sonnet 4.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-sonnet-4-5-20250929
{"id":"claude-sonnet-4-5-20250929","providerID":"llmgateway-devpass","name":"Claude Sonnet 4.5 (2025-09-29)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-sonnet-4-6
{"id":"claude-sonnet-4-6","providerID":"llmgateway-devpass","name":"Claude Sonnet 4.6","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-sonnet-5
{"id":"claude-sonnet-5","providerID":"llmgateway-devpass","name":"Claude Sonnet 5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/claude-sonnet-5-5
{"id":"claude-sonnet-5-5","providerID":"llmgateway-devpass","name":"Claude Sonnet 5.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/deepseek-v3.2
{"id":"deepseek-v3.2","providerID":"llmgateway-devpass","name":"DeepSeek V3.2","variants":{}}
llmgateway-devpass/deepseek-v4-flash
{"id":"deepseek-v4-flash","providerID":"llmgateway-devpass","name":"DeepSeek V4 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/deepseek-v4-pro
{"id":"deepseek-v4-pro","providerID":"llmgateway-devpass","name":"DeepSeek V4 Pro","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/deepseek-v4.1-flash
{"id":"deepseek-v4.1-flash","providerID":"llmgateway-devpass","name":"DeepSeek V4.1 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/deepseek-v4.1-flash-1017
{"id":"deepseek-v4.1-flash-1017","providerID":"llmgateway-devpass","name":"DeepSeek V4.1 Flash 1017","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/fugu-max
{"id":"fugu-max","providerID":"llmgateway-devpass","name":"Fugu Max","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/fugu-ultra
{"id":"fugu-ultra","providerID":"llmgateway-devpass","name":"Fugu Ultra","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/fugu-ultra-v2.0
{"id":"fugu-ultra-v2.0","providerID":"llmgateway-devpass","name":"Fugu Ultra v2.0","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3-flash-preview
{"id":"gemini-3-flash-preview","providerID":"llmgateway-devpass","name":"Gemini 3 Flash (Preview)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.1-flash-lite
{"id":"gemini-3.1-flash-lite","providerID":"llmgateway-devpass","name":"Gemini 3.1 Flash Lite","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.1-pro-preview
{"id":"gemini-3.1-pro-preview","providerID":"llmgateway-devpass","name":"Gemini 3.1 Pro (Preview)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.5-flash
{"id":"gemini-3.5-flash","providerID":"llmgateway-devpass","name":"Gemini 3.5 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.5-flash-lite
{"id":"gemini-3.5-flash-lite","providerID":"llmgateway-devpass","name":"Gemini 3.5 Flash Lite","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.6-flash
{"id":"gemini-3.6-flash","providerID":"llmgateway-devpass","name":"Gemini 3.6 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-3.8-flash
{"id":"gemini-3.8-flash","providerID":"llmgateway-devpass","name":"Gemini 3.8 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-4-argon
{"id":"gemini-4-argon","providerID":"llmgateway-devpass","name":"Gemini 4 Argon","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemini-pro-latest
{"id":"gemini-pro-latest","providerID":"llmgateway-devpass","name":"Gemini Pro Latest","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemma-4-26b-a4b-it
{"id":"gemma-4-26b-a4b-it","providerID":"llmgateway-devpass","name":"Gemma 4 26B A4B IT","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gemma-4-31b-it
{"id":"gemma-4-31b-it","providerID":"llmgateway-devpass","name":"Gemma 4 31B IT","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/glm-4-32b-0414-128k
{"id":"glm-4-32b-0414-128k","providerID":"llmgateway-devpass","name":"GLM-4 32B (0414-128k)","variants":{}}
llmgateway-devpass/glm-4.5
{"id":"glm-4.5","providerID":"llmgateway-devpass","name":"GLM-4.5","variants":{}}
llmgateway-devpass/glm-4.5-air
{"id":"glm-4.5-air","providerID":"llmgateway-devpass","name":"GLM-4.5 Air","variants":{}}
llmgateway-devpass/glm-4.5-airx
{"id":"glm-4.5-airx","providerID":"llmgateway-devpass","name":"GLM-4.5 AirX","variants":{}}
llmgateway-devpass/glm-4.5-x
{"id":"glm-4.5-x","providerID":"llmgateway-devpass","name":"GLM-4.5 X","variants":{}}
llmgateway-devpass/glm-4.5v
{"id":"glm-4.5v","providerID":"llmgateway-devpass","name":"GLM-4.5V","variants":{}}
llmgateway-devpass/glm-4.6
{"id":"glm-4.6","providerID":"llmgateway-devpass","name":"GLM-4.6","variants":{}}
llmgateway-devpass/glm-4.6v
{"id":"glm-4.6v","providerID":"llmgateway-devpass","name":"GLM-4.6V","variants":{}}
llmgateway-devpass/glm-4.6v-flashx
{"id":"glm-4.6v-flashx","providerID":"llmgateway-devpass","name":"GLM-4.6V FlashX","variants":{}}
llmgateway-devpass/glm-4.7
{"id":"glm-4.7","providerID":"llmgateway-devpass","name":"GLM-4.7","variants":{}}
llmgateway-devpass/glm-4.7-flashx
{"id":"glm-4.7-flashx","providerID":"llmgateway-devpass","name":"GLM-4.7 FlashX","variants":{}}
llmgateway-devpass/glm-5
{"id":"glm-5","providerID":"llmgateway-devpass","name":"GLM-5","variants":{}}
llmgateway-devpass/glm-5-turbo
{"id":"glm-5-turbo","providerID":"llmgateway-devpass","name":"GLM-5 Turbo","variants":{}}
llmgateway-devpass/glm-5.1
{"id":"glm-5.1","providerID":"llmgateway-devpass","name":"GLM-5.1","variants":{}}
llmgateway-devpass/glm-5.2
{"id":"glm-5.2","providerID":"llmgateway-devpass","name":"GLM-5.2","variants":{"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/glm-5.2-fast
{"id":"glm-5.2-fast","providerID":"llmgateway-devpass","name":"GLM-5.2 Turbo","variants":{"high":{"reasoningEffort":"high"},"max":{"reasoningEffort":"max"}}}
llmgateway-devpass/glm-5.3
{"id":"glm-5.3","providerID":"llmgateway-devpass","name":"GLM-5.3","variants":{}}
llmgateway-devpass/glm-5.3-flash
{"id":"glm-5.3-flash","providerID":"llmgateway-devpass","name":"GLM-5.3 Flash","variants":{}}
llmgateway-devpass/glm-5v-turbo
{"id":"glm-5v-turbo","providerID":"llmgateway-devpass","name":"GLM-5V Turbo","variants":{}}
llmgateway-devpass/gpt-4.1
{"id":"gpt-4.1","providerID":"llmgateway-devpass","name":"GPT-4.1","variants":{}}
llmgateway-devpass/gpt-4.1-mini
{"id":"gpt-4.1-mini","providerID":"llmgateway-devpass","name":"GPT-4.1 Mini","variants":{}}
llmgateway-devpass/gpt-4o
{"id":"gpt-4o","providerID":"llmgateway-devpass","name":"GPT-4o","variants":{}}
llmgateway-devpass/gpt-4o-mini
{"id":"gpt-4o-mini","providerID":"llmgateway-devpass","name":"GPT-4o Mini","variants":{}}
llmgateway-devpass/gpt-5.2
{"id":"gpt-5.2","providerID":"llmgateway-devpass","name":"GPT-5.2","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.2-pro
{"id":"gpt-5.2-pro","providerID":"llmgateway-devpass","name":"GPT-5.2 Pro","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.4
{"id":"gpt-5.4","providerID":"llmgateway-devpass","name":"GPT-5.4","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.4-mini
{"id":"gpt-5.4-mini","providerID":"llmgateway-devpass","name":"GPT-5.4 Mini","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.4-pro
{"id":"gpt-5.4-pro","providerID":"llmgateway-devpass","name":"GPT-5.4 Pro","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.5
{"id":"gpt-5.5","providerID":"llmgateway-devpass","name":"GPT-5.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.5-pro
{"id":"gpt-5.5-pro","providerID":"llmgateway-devpass","name":"GPT-5.5 Pro","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.6-luna
{"id":"gpt-5.6-luna","providerID":"llmgateway-devpass","name":"GPT-5.6 Luna","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.6-sol
{"id":"gpt-5.6-sol","providerID":"llmgateway-devpass","name":"GPT-5.6 Sol","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-5.6-terra
{"id":"gpt-5.6-terra","providerID":"llmgateway-devpass","name":"GPT-5.6 Terra","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-6-astra
{"id":"gpt-6-astra","providerID":"llmgateway-devpass","name":"GPT-6 Astra","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-6-luna
{"id":"gpt-6-luna","providerID":"llmgateway-devpass","name":"GPT-6 Luna","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-6-sol
{"id":"gpt-6-sol","providerID":"llmgateway-devpass","name":"GPT-6 Sol","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-6.1-sol
{"id":"gpt-6.1-sol","providerID":"llmgateway-devpass","name":"GPT-6.1 Sol","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-6.1-terra
{"id":"gpt-6.1-terra","providerID":"llmgateway-devpass","name":"GPT-6.1 Terra","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-oss-120b
{"id":"gpt-oss-120b","providerID":"llmgateway-devpass","name":"GPT OSS 120B","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/gpt-oss-20b
{"id":"gpt-oss-20b","providerID":"llmgateway-devpass","name":"GPT OSS 20B","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/granite-4.2-8b
{"id":"granite-4.2-8b","providerID":"llmgateway-devpass","name":"Granite 4.2 8B","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4
{"id":"grok-4","providerID":"llmgateway-devpass","name":"Grok 4","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-1-fast-non-reasoning
{"id":"grok-4-1-fast-non-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.1 Fast Non-Reasoning","variants":{}}
llmgateway-devpass/grok-4-1-fast-reasoning
{"id":"grok-4-1-fast-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.1 Fast Reasoning","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-20-beta-0309-non-reasoning
{"id":"grok-4-20-beta-0309-non-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.20 Beta Non-Reasoning (0309)","variants":{}}
llmgateway-devpass/grok-4-20-beta-0309-reasoning
{"id":"grok-4-20-beta-0309-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.20 Beta Reasoning (0309)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-20-non-reasoning
{"id":"grok-4-20-non-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.20 Non-Reasoning","variants":{}}
llmgateway-devpass/grok-4-20-reasoning
{"id":"grok-4-20-reasoning","providerID":"llmgateway-devpass","name":"Grok 4.20 Reasoning","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-3
{"id":"grok-4-3","providerID":"llmgateway-devpass","name":"Grok 4.3","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-5
{"id":"grok-4-5","providerID":"llmgateway-devpass","name":"Grok 4.5","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-6
{"id":"grok-4-6","providerID":"llmgateway-devpass","name":"Grok 4.6","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-4-7
{"id":"grok-4-7","providerID":"llmgateway-devpass","name":"Grok 4.7","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/grok-build-0-1
{"id":"grok-build-0-1","providerID":"llmgateway-devpass","name":"Grok Build 0.1","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/hy3
{"id":"hy3","providerID":"llmgateway-devpass","name":"Hy3","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/hy4-preview
{"id":"hy4-preview","providerID":"llmgateway-devpass","name":"Hy4 Preview","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/kimi-k2
{"id":"kimi-k2","providerID":"llmgateway-devpass","name":"Kimi K2","variants":{}}
llmgateway-devpass/kimi-k2.5
{"id":"kimi-k2.5","providerID":"llmgateway-devpass","name":"Kimi K2.5","variants":{}}
llmgateway-devpass/kimi-k2.6
{"id":"kimi-k2.6","providerID":"llmgateway-devpass","name":"Kimi K2.6","variants":{}}
llmgateway-devpass/kimi-k2.7-code
{"id":"kimi-k2.7-code","providerID":"llmgateway-devpass","name":"Kimi K2.7 Code","variants":{}}
llmgateway-devpass/kimi-k2.7-code-highspeed
{"id":"kimi-k2.7-code-highspeed","providerID":"llmgateway-devpass","name":"Kimi K2.7 Code Highspeed","variants":{}}
llmgateway-devpass/kimi-k3
{"id":"kimi-k3","providerID":"llmgateway-devpass","name":"Kimi K3","variants":{}}
llmgateway-devpass/kimi-k3-fast
{"id":"kimi-k3-fast","providerID":"llmgateway-devpass","name":"Kimi K3 Fast","variants":{}}
llmgateway-devpass/kimi-k3.1-pro
{"id":"kimi-k3.1-pro","providerID":"llmgateway-devpass","name":"Kimi K3.1 Pro","variants":{}}
llmgateway-devpass/kimi-k3.1-pro-highspeed
{"id":"kimi-k3.1-pro-highspeed","providerID":"llmgateway-devpass","name":"Kimi K3.1 Pro Highspeed","variants":{}}
llmgateway-devpass/ling-3.0-flash
{"id":"ling-3.0-flash","providerID":"llmgateway-devpass","name":"Ling 3.0 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/ling-3.0-flash-vl
{"id":"ling-3.0-flash-vl","providerID":"llmgateway-devpass","name":"Ling 3.0 Flash VL","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/llama-3.3-70b-instruct
{"id":"llama-3.3-70b-instruct","providerID":"llmgateway-devpass","name":"Llama 3.3 70B Instruct","variants":{}}
llmgateway-devpass/mimo-v2.6-flash
{"id":"mimo-v2.6-flash","providerID":"llmgateway-devpass","name":"MiMo V2.6 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/mimo-v2.6-pro
{"id":"mimo-v2.6-pro","providerID":"llmgateway-devpass","name":"MiMo V2.6 Pro","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/minimax-m2
{"id":"minimax-m2","providerID":"llmgateway-devpass","name":"MiniMax M2","variants":{}}
llmgateway-devpass/minimax-m2.1
{"id":"minimax-m2.1","providerID":"llmgateway-devpass","name":"MiniMax M2.1","variants":{}}
llmgateway-devpass/minimax-m2.1-lightning
{"id":"minimax-m2.1-lightning","providerID":"llmgateway-devpass","name":"MiniMax M2.1 Lightning","variants":{}}
llmgateway-devpass/minimax-m2.5
{"id":"minimax-m2.5","providerID":"llmgateway-devpass","name":"MiniMax M2.5","variants":{}}
llmgateway-devpass/minimax-m2.5-highspeed
{"id":"minimax-m2.5-highspeed","providerID":"llmgateway-devpass","name":"MiniMax M2.5 Highspeed","variants":{}}
llmgateway-devpass/minimax-m2.7
{"id":"minimax-m2.7","providerID":"llmgateway-devpass","name":"MiniMax M2.7","variants":{}}
llmgateway-devpass/minimax-m2.7-highspeed
{"id":"minimax-m2.7-highspeed","providerID":"llmgateway-devpass","name":"MiniMax M2.7 Highspeed","variants":{}}
llmgateway-devpass/minimax-m3
{"id":"minimax-m3","providerID":"llmgateway-devpass","name":"MiniMax M3","variants":{"none":{"thinking":{"type":"disabled"}},"thinking":{"thinking":{"type":"adaptive"}}}}
llmgateway-devpass/minimax-m3.1-flash
{"id":"minimax-m3.1-flash","providerID":"llmgateway-devpass","name":"MiniMax M3.1 Flash","variants":{"none":{"thinking":{"type":"disabled"}},"thinking":{"thinking":{"type":"adaptive"}}}}
llmgateway-devpass/minimax-text-01
{"id":"minimax-text-01","providerID":"llmgateway-devpass","name":"MiniMax Text 01","variants":{}}
llmgateway-devpass/mistral-large-4
{"id":"mistral-large-4","providerID":"llmgateway-devpass","name":"Mistral Large 4","variants":{}}
llmgateway-devpass/mistral-medium-3-5
{"id":"mistral-medium-3-5","providerID":"llmgateway-devpass","name":"Mistral Medium 3.5","variants":{}}
llmgateway-devpass/mistral-small-2603
{"id":"mistral-small-2603","providerID":"llmgateway-devpass","name":"Mistral Small 4","variants":{}}
llmgateway-devpass/muse-glimmer-30b
{"id":"muse-glimmer-30b","providerID":"llmgateway-devpass","name":"Muse Glimmer 30B","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-spark-1.1
{"id":"muse-spark-1.1","providerID":"llmgateway-devpass","name":"Muse Spark 1.1","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-spark-1.2
{"id":"muse-spark-1.2","providerID":"llmgateway-devpass","name":"Muse Spark 1.2","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-spark-1.2-contributor
{"id":"muse-spark-1.2-contributor","providerID":"llmgateway-devpass","name":"Muse Spark 1.2 Contributor","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-spark-1.3
{"id":"muse-spark-1.3","providerID":"llmgateway-devpass","name":"Muse Spark 1.3","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-spark-1.3-contributor
{"id":"muse-spark-1.3-contributor","providerID":"llmgateway-devpass","name":"Muse Spark 1.3 Contributor","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/muse-wonder-1.0
{"id":"muse-wonder-1.0","providerID":"llmgateway-devpass","name":"Muse Wonder 1.0","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/nemotron-3-ultra-550b
{"id":"nemotron-3-ultra-550b","providerID":"llmgateway-devpass","name":"Nemotron 3 Ultra 550B","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/qwen-flash
{"id":"qwen-flash","providerID":"llmgateway-devpass","name":"Qwen Flash","variants":{}}
llmgateway-devpass/qwen-max
{"id":"qwen-max","providerID":"llmgateway-devpass","name":"Qwen Max","variants":{}}
llmgateway-devpass/qwen-plus
{"id":"qwen-plus","providerID":"llmgateway-devpass","name":"Qwen Plus","variants":{}}
llmgateway-devpass/qwen-plus-latest
{"id":"qwen-plus-latest","providerID":"llmgateway-devpass","name":"Qwen Plus Latest","variants":{}}
llmgateway-devpass/qwen3-14b
{"id":"qwen3-14b","providerID":"llmgateway-devpass","name":"Qwen3 14B","variants":{}}
llmgateway-devpass/qwen3-235b-a22b-thinking-2507
{"id":"qwen3-235b-a22b-thinking-2507","providerID":"llmgateway-devpass","name":"Qwen3 235B A22B Thinking 2507","variants":{}}
llmgateway-devpass/qwen3-30b-a3b
{"id":"qwen3-30b-a3b","providerID":"llmgateway-devpass","name":"Qwen3 30B A3B","variants":{}}
llmgateway-devpass/qwen3-32b
{"id":"qwen3-32b","providerID":"llmgateway-devpass","name":"Qwen3 32B","variants":{}}
llmgateway-devpass/qwen3-coder-30b-a3b-instruct
{"id":"qwen3-coder-30b-a3b-instruct","providerID":"llmgateway-devpass","name":"Qwen3 Coder 30B A3B Instruct","variants":{}}
llmgateway-devpass/qwen3-coder-480b-a35b-instruct
{"id":"qwen3-coder-480b-a35b-instruct","providerID":"llmgateway-devpass","name":"Qwen3 Coder 480B A35B Instruct","variants":{}}
llmgateway-devpass/qwen3-coder-flash
{"id":"qwen3-coder-flash","providerID":"llmgateway-devpass","name":"Qwen3 Coder Flash","variants":{}}
llmgateway-devpass/qwen3-max
{"id":"qwen3-max","providerID":"llmgateway-devpass","name":"Qwen3 Max","variants":{}}
llmgateway-devpass/qwen3-next-80b-a3b-instruct
{"id":"qwen3-next-80b-a3b-instruct","providerID":"llmgateway-devpass","name":"Qwen3 Next 80B A3B Instruct","variants":{}}
llmgateway-devpass/qwen3-vl-235b-a22b-instruct
{"id":"qwen3-vl-235b-a22b-instruct","providerID":"llmgateway-devpass","name":"Qwen3 VL 235B A22B Instruct","variants":{}}
llmgateway-devpass/qwen3-vl-30b-a3b-instruct
{"id":"qwen3-vl-30b-a3b-instruct","providerID":"llmgateway-devpass","name":"Qwen3 VL 30B A3B Instruct","variants":{}}
llmgateway-devpass/qwen3.5-122b-a10b
{"id":"qwen3.5-122b-a10b","providerID":"llmgateway-devpass","name":"Qwen3.5 122B A10B","variants":{}}
llmgateway-devpass/qwen3.5-27b
{"id":"qwen3.5-27b","providerID":"llmgateway-devpass","name":"Qwen3.5 27B","variants":{}}
llmgateway-devpass/qwen3.5-35b-a3b
{"id":"qwen3.5-35b-a3b","providerID":"llmgateway-devpass","name":"Qwen3.5 35B A3B","variants":{}}
llmgateway-devpass/qwen3.5-9b
{"id":"qwen3.5-9b","providerID":"llmgateway-devpass","name":"Qwen3.5 9B","variants":{}}
llmgateway-devpass/qwen3.6-27b
{"id":"qwen3.6-27b","providerID":"llmgateway-devpass","name":"Qwen3.6 27B","variants":{}}
llmgateway-devpass/qwen3.6-35b-a3b
{"id":"qwen3.6-35b-a3b","providerID":"llmgateway-devpass","name":"Qwen3.6 35B A3B","variants":{}}
llmgateway-devpass/qwen3.6-flash
{"id":"qwen3.6-flash","providerID":"llmgateway-devpass","name":"Qwen3.6 Flash","variants":{}}
llmgateway-devpass/qwen3.6-plus
{"id":"qwen3.6-plus","providerID":"llmgateway-devpass","name":"Qwen3.6 Plus","variants":{}}
llmgateway-devpass/qwen3.7-flash
{"id":"qwen3.7-flash","providerID":"llmgateway-devpass","name":"Qwen3.7 Flash","variants":{}}
llmgateway-devpass/qwen3.7-max
{"id":"qwen3.7-max","providerID":"llmgateway-devpass","name":"Qwen3.7 Max","variants":{}}
llmgateway-devpass/qwen3.7-plus
{"id":"qwen3.7-plus","providerID":"llmgateway-devpass","name":"Qwen3.7 Plus","variants":{}}
llmgateway-devpass/qwen3.8-2.4t-a95b
{"id":"qwen3.8-2.4t-a95b","providerID":"llmgateway-devpass","name":"Qwen3.8 2.4T A95B","variants":{}}
llmgateway-devpass/qwen3.8-27b
{"id":"qwen3.8-27b","providerID":"llmgateway-devpass","name":"Qwen3.8 27B","variants":{}}
llmgateway-devpass/Qwen3.8-27B
{"id":"Qwen3.8-27B","providerID":"llmgateway-devpass","name":"Qwen3.8 27B","variants":{}}
llmgateway-devpass/qwen3.8-flash
{"id":"qwen3.8-flash","providerID":"llmgateway-devpass","name":"Qwen3.8 Flash","variants":{}}
llmgateway-devpass/qwen3.8-max
{"id":"qwen3.8-max","providerID":"llmgateway-devpass","name":"Qwen3.8 Max","variants":{}}
llmgateway-devpass/qwen3.8-omni-flash
{"id":"qwen3.8-omni-flash","providerID":"llmgateway-devpass","name":"Qwen3.8 Omni Flash","variants":{}}
llmgateway-devpass/qwen35-397b-a17b
{"id":"qwen35-397b-a17b","providerID":"llmgateway-devpass","name":"Qwen3.5 397B A17B","variants":{}}
llmgateway-devpass/reka-edge-2603
{"id":"reka-edge-2603","providerID":"llmgateway-devpass","name":"Reka Edge 2603","variants":{}}
llmgateway-devpass/seed-1-6-250615
{"id":"seed-1-6-250615","providerID":"llmgateway-devpass","name":"Seed 1.6 (250615)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-1-6-250915
{"id":"seed-1-6-250915","providerID":"llmgateway-devpass","name":"Seed 1.6 (250915)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-1-6-flash-250715
{"id":"seed-1-6-flash-250715","providerID":"llmgateway-devpass","name":"Seed 1.6 Flash (250715)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-1-8-251228
{"id":"seed-1-8-251228","providerID":"llmgateway-devpass","name":"Seed 1.8 (251228)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-2-0-code-preview-260328
{"id":"seed-2-0-code-preview-260328","providerID":"llmgateway-devpass","name":"Seed 2.0 Code Preview (260328)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-2-0-lite-260428
{"id":"seed-2-0-lite-260428","providerID":"llmgateway-devpass","name":"Seed 2.0 Lite (260428)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-2-0-mini-260428
{"id":"seed-2-0-mini-260428","providerID":"llmgateway-devpass","name":"Seed 2.0 Mini (260428)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/seed-2-0-pro-260328
{"id":"seed-2-0-pro-260328","providerID":"llmgateway-devpass","name":"Seed 2.0 Pro (260328)","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
llmgateway-devpass/smart
{"id":"smart","providerID":"llmgateway-devpass","name":"Smart Route","variants":{}}
llmgateway-devpass/step-3.7-flash
{"id":"step-3.7-flash","providerID":"llmgateway-devpass","name":"Step 3.7 Flash","variants":{"low":{"reasoningEffort":"low"},"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}
`;

function createSeededDevpassModels(): readonly DiscoveredCliModel[] {
  return parseOpencodeModelsOutput(DEVPASS_SEEDED_CATALOG_RAW);
}

/**
 * Verified-free allowlist: `<ProviderId>:<baseModelId>` of every seeded model
 * whose "Free" label is backed by dated $0 evidence in the audit manifest
 * (test-fixtures/model-catalog/audit-2026-09.json). In an audited block a
 * model's name carries a free marker if and only if its base id is listed
 * here; modelCatalogAudit.ts enforces that, and an unaudited block is frozen
 * by its own pins instead.
 */
export const VERIFIED_FREE_MODEL_IDS: readonly string[] = [];

/**
 * Base ids (same `<ProviderId>:<baseModelId>` form) whose free marker the
 * seed builders strip from the parsed name because $0 could not be
 * confirmed; each needs a `relabelled` manifest entry.
 */
export const STRIPPED_FREE_MARKER_IDS: readonly string[] = [];

/*
 * Seeded catalog availability policy (full text, with the evidence rules, in
 * test-fixtures/model-catalog/audit-2026-09.md):
 *  - Add a model only when the provider CLI's own output or an official page
 *    confirms its id for the provider's default auth path.
 *  - Remove one only on a documented retirement, an entitlement-independent
 *    catalog, or captures covering every supported path class. A single
 *    account's listing that omits an id is context, not proof: keep the entry
 *    (with a label qualifier when conditional).
 *  - A free label needs dated $0 evidence and a VERIFIED_FREE_MODEL_IDS entry.
 *  - Never alias a removed free id to a paid id.
 */
const SEEDED_CLI_MODELS: Readonly<
  Partial<Record<CliProviderId, readonly DiscoveredCliModel[]>>
> = {
  "claude-cli": [
    ...createSeededClaudeCliModels(),
  ],
  // `model` must be the exact string `agy --model` accepts — Antigravity has
  // no separate slug/id form, its CLI takes the human display name verbatim
  // (verified live: `agy --model "Gemini 3.5 Flash (Medium)"` works, while a
  // slug like `gemini-3.5-flash-medium` fails with "invalid --model" on the
  // builds tested). Newer models Google documents only by CLI id (Gemini
  // Helium) are seeded under that id. Keep these in sync with `agy models`'
  // own output — see cliModelDiscovery.ts.
  "antigravity-cli": [
    // Gemini 4 Neon: `agy models` (agy 1.5.12) lists Low/Medium/High/XHigh,
    // and `agy --model "Gemini 4 Neon (Low)"` / "(XHigh)" ran, 2026-11-19.
    { model: "Gemini 4 Neon (Low)", name: "Gemini 4 Neon (Low)" },
    { model: "Gemini 4 Neon (Medium)", name: "Gemini 4 Neon (Medium)" },
    { model: "Gemini 4 Neon (High)", name: "Gemini 4 Neon (High)" },
    { model: "Gemini 4 Neon (XHigh)", name: "Gemini 4 Neon (XHigh)" },
    // Gemini Helium: Google's Antigravity model page (checked 2026-12-23)
    // gives the CLI ids gemini-helium-low/-medium/-high/-xhigh ("for example,
    // `--model gemini-helium-xhigh`"), High being the default. Newer agy
    // builds take these ids directly; Helium itself needs agy v1.5.32+ and
    // admin enablement on business plans. Live `agy models` still wins.
    { model: "gemini-helium-low", name: "Gemini Helium (Low)" },
    { model: "gemini-helium-medium", name: "Gemini Helium (Medium)" },
    { model: "gemini-helium-high", name: "Gemini Helium (High)" },
    { model: "gemini-helium-xhigh", name: "Gemini Helium (XHigh)" },
    // Official model picker / thinking levels, checked 2026-10-21.
    { model: "Gemini 3.8 Flash (Low)", name: "Gemini 3.8 Flash (Low)" },
    { model: "Gemini 3.8 Flash (Medium)", name: "Gemini 3.8 Flash (Medium)" },
    { model: "Gemini 3.8 Flash (High)", name: "Gemini 3.8 Flash (High)" },
    { model: "Gemini 4 Argon (Low)", name: "Gemini 4 Argon (Low)" },
    { model: "Gemini 4 Argon (Medium)", name: "Gemini 4 Argon (Medium)" },
    { model: "Gemini 4 Argon (High)", name: "Gemini 4 Argon (High)" },
    { model: "Gemini 3.7 Flash (Low)", name: "Gemini 3.7 Flash (Low)" },
    { model: "Gemini 3.7 Flash (Medium)", name: "Gemini 3.7 Flash (Medium)" },
    { model: "Gemini 3.7 Flash (High)", name: "Gemini 3.7 Flash (High)" },
    { model: "Gemini 3.6 Flash (Low)", name: "Gemini 3.6 Flash (Low)" },
    { model: "Gemini 3.6 Flash (Medium)", name: "Gemini 3.6 Flash (Medium)" },
    { model: "Gemini 3.6 Flash (High)", name: "Gemini 3.6 Flash (High)" },
    { model: "Gemini 3.5 Flash (Medium)", name: "Gemini 3.5 Flash (Medium)" },
    { model: "Gemini 3.5 Flash (High)", name: "Gemini 3.5 Flash (High)" },
    { model: "Gemini 3.5 Flash (Low)", name: "Gemini 3.5 Flash (Low)" },
    { model: "Gemini 3.1 Pro (Low)", name: "Gemini 3.1 Pro (Low)" },
    { model: "Gemini 3.1 Pro (High)", name: "Gemini 3.1 Pro (High)" },
    {
      model: "Claude Sonnet 4.6 (Thinking)",
      name: "Claude Sonnet 4.6 (Thinking)",
    },
    {
      model: "Claude Opus 4.6 (Thinking)",
      name: "Claude Opus 4.6 (Thinking)",
    },
    { model: "GPT-OSS 120B (Medium)", name: "GPT-OSS 120B (Medium)" },
  ],
  "kiro-cli": [
    { model: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
    { model: "claude-sonnet-4", name: "Claude Sonnet 4" },
    { model: "claude-haiku-4.5", name: "Claude Haiku 4.5" },
    { model: "deepseek-3.2", name: "DeepSeek 3.2" },
    { model: "minimax-m2.5", name: "MiniMax M2.5" },
    { model: "minimax-m2.1", name: "MiniMax M2.1" },
    { model: "glm-5", name: "GLM-5" },
    { model: "qwen3-coder-next", name: "Qwen3 Coder Next" },
  ],
  // Snapshot of `opencode models --verbose`'s full catalog (opencode 1.18.4,
  // captured 2026-07-21), including each model's own reasoning-effort
  // variants expanded to "<provider>/<model>@<variant>" entries — the same
  // shape OpenCode 2 live discovery (parseOpencodeApiModelListOutput in
  // cliModelDiscovery.ts) produces. This is a MUCH larger catalog
  // than Claude's/Codex's curated lists (466 entries vs ~2 base models)
  // because opencode proxies dozens of upstream providers rather than
  // exposing one vendor's own lineup, and it goes stale as models.dev's
  // catalog changes — unlike the small hand-curated lists above, this block
  // is meant to be regenerated wholesale, not hand-edited entry-by-entry.
  // Regenerate from OpenCode 2 with `opencode api --standalone model.list`,
  // compacted to the `<provider>/<id>` + `{id,providerID,name,variants}`
  // text blocks createSeededOpencodeModels expects (variants as an object
  // keyed by variant id), and paste them into OPENCODE_SEEDED_CATALOG_RAW.
  "opencode-cli": createSeededOpencodeModels(),
  "devpass-cli": createSeededDevpassModels(),
  "cline-cli": createSeededClineModels(),
  // Snapshot of `kimi provider list --json`'s "models" map (kimi-code
  // 0.29.2, re-captured 2026-08-03 against the managed `kimi-code` OAuth
  // provider, with K3.1 additions from the official Kimi Code model docs on
  // 2026-10-26), run through the real parseKimiModelsOutput (cliModelDiscovery.ts)
  // so the seeded catalog and live discovery share one code path and can't
  // drift in shape. K2.7 Coding / K2.7 Coding Highspeed have no
  // `supportEfforts` (always-on thinking), so they get one entry each; K3 /
  // K3-256k and K3.1 Pro / K3.1 Pro Highspeed each expand into a bare entry
  // plus @low/@high/@max variants —
  // reasoning effort is applied via KIMI_MODEL_THINKING_EFFORT, an
  // operational environment-variable override, not a CLI flag — see
  // parseKimiModelSelection's doc comment in providers.ts.
  "kimi-cli": parseKimiModelsOutput(`{
  "models": {
    "kimi-code/kimi-for-coding": { "displayName": "K2.7 Coding" },
    "kimi-code/kimi-for-coding-highspeed": { "displayName": "K2.7 Coding Highspeed" },
    "kimi-code/k3-256k": { "displayName": "K3-256k", "supportEfforts": ["low", "high", "max"], "defaultEffort": "high" },
    "kimi-code/k3": { "displayName": "K3", "supportEfforts": ["low", "high", "max"], "defaultEffort": "high" },
    "kimi-code/k3.1-pro": { "displayName": "K3.1 Pro", "supportEfforts": ["low", "high", "max"], "defaultEffort": "high" },
    "kimi-code/k3.1-pro-highspeed": { "displayName": "K3.1 Pro Highspeed", "supportEfforts": ["low", "high", "max"], "defaultEffort": "high" }
  }
}`),
};

/**
 * Read-only view of the seeded catalog for the audit tests and the drift
 * script: the seed map, the Gemini CLI fallback ids from its provider
 * definition, and the ids whose free marker was stripped. Touches no
 * `vscode` API.
 *
 * Copilot is deliberately absent: since v1 fixes 2 item 19 its models are
 * offered by base id only, discovered through the VS Code LM API, so there is
 * no static Copilot seed left for the audit to partition.
 */
export function getSeededCatalogForAudit(): {
  seeded: Readonly<Partial<Record<CliProviderId, readonly DiscoveredCliModel[]>>>;
  geminiFallbackIds: readonly string[];
  strippedFreeMarkerIds: readonly string[];
} {
  const gemini = CLI_PROVIDERS.find((def) => def.id === "gemini-cli");
  return {
    // Codex's fixed capability list remains the picker fallback when live
    // discovery is unavailable, even though it is not merged with a live list.
    seeded: { ...SEEDED_CLI_MODELS, "codex-cli": createSeededCodexModels() },
    geminiFallbackIds: (gemini?.models ?? []).flatMap((m) => (m.model ? [m.model] : [])),
    strippedFreeMarkerIds: STRIPPED_FREE_MARKER_IDS,
  };
}

/**
 * The built-in (seeded) model lists, by identity. A cache entry still holding one of these means the CLI's own
 * listing never replaced it (or failed), so it says nothing about which upstream providers are connected.
 */
const SEEDED_CLI_MODEL_LISTS_V1 = new WeakSet<readonly DiscoveredCliModel[]>();

function seededCliModelListV1(models: readonly DiscoveredCliModel[]): readonly DiscoveredCliModel[] {
  const list = [...models];
  SEEDED_CLI_MODEL_LISTS_V1.add(list);
  return list;
}


function createSeededCliModelCache(): Map<
  string,
  {
    models: readonly DiscoveredCliModel[];
    inFlight?: Promise<readonly DiscoveredCliModel[]>;
  }
> {
  return new Map(
    Object.entries(SEEDED_CLI_MODELS).map(([providerId, models]) => [
      providerId,
      { models: seededCliModelListV1(models) },
    ])
  );
}

const cliModelCache = new Map<
  string,
  {
    models: readonly DiscoveredCliModel[];
    inFlight?: Promise<readonly DiscoveredCliModel[]>;
  }
>();

for (const [providerId, entry] of createSeededCliModelCache()) {
  cliModelCache.set(providerId, entry);
}

function resetCliModelCache(): void {
  cliModelCache.clear();
}

function restoreSeededCliModelCache(): void {
  resetCliModelCache();
  for (const [providerId, entry] of createSeededCliModelCache()) {
    cliModelCache.set(providerId, entry);
  }
}

function resolveRefreshedCliModels(
  currentModels: readonly DiscoveredCliModel[],
  discoveredModels: readonly DiscoveredCliModel[]
): readonly DiscoveredCliModel[] {
  return discoveredModels.length > 0 ? discoveredModels : currentModels;
}

/**
 * How a provider's model list was last obtained. `live` means the CLI's own
 * listing replaced the built-in one; `fallback` means the picker is showing the
 * built-in list and `reason` says why the live one is unavailable. A provider
 * with no entry has not been discovered yet in this window.
 */
export type CliDiscoveryStatusV1 =
  | { readonly status: "live"; readonly at: string }
  | {
      readonly status: "fallback";
      readonly reason: string;
      readonly at: string;
      /**
       * When an earlier discovery in this window succeeded, the picker keeps that
       * live list through a later failure; this is when it was captured. Absent
       * means the picker is showing the built-in list.
       */
      readonly liveCatalogAt?: string;
    };

const cliDiscoveryStatus = new Map<string, CliDiscoveryStatusV1>();

function setCliDiscoveryStatus(providerId: string, status: CliDiscoveryStatusV1): void {
  cliDiscoveryStatus.set(providerId, status);
}

/** A failed discovery's status, remembering the last live catalog the picker still holds. */
function failedDiscoveryStatus(providerId: string, reason: string): CliDiscoveryStatusV1 {
  const prior = cliDiscoveryStatus.get(providerId);
  const liveCatalogAt = prior?.status === "live" ? prior.at : prior?.liveCatalogAt;
  return {
    status: "fallback",
    reason,
    at: new Date().toISOString(),
    ...(liveCatalogAt !== undefined ? { liveCatalogAt } : {}),
  };
}

/** The last discovery outcome for a CLI provider, or undefined before its first one. */
export function getCliDiscoveryStatusV1(providerId: string): CliDiscoveryStatusV1 | undefined {
  return cliDiscoveryStatus.get(providerId);
}

/** "showing the built-in list; live list unavailable: <reason>" for a fallback provider, else undefined. */
export function describeCliDiscoveryFallbackV1(providerId: string): string | undefined {
  const status = cliDiscoveryStatus.get(providerId);
  if (status?.status !== "fallback") {
    return undefined;
  }
  return status.liveCatalogAt !== undefined
    ? `Showing the last live list (captured ${status.liveCatalogAt}); refreshing it failed: ${status.reason}.`
    : `Showing the built-in list; live list unavailable: ${status.reason}.`;
}

function queueCliModelRefresh(
  def: CliProviderDefinition
): Promise<readonly DiscoveredCliModel[]> {
  const cached = cliModelCache.get(def.id);
  if (cached?.inFlight) {
    return cached.inFlight;
  }

  const refresh = (async (): Promise<readonly DiscoveredCliModel[]> => {
    const startedAt = Date.now();
    const resolvedCommand = await resolveCliCommand(
      def.command,
      def.commandAliases
    );
    if (!resolvedCommand) {
      const discovered = resolveRefreshedCliModels(cached?.models ?? [], []);
      cliModelCache.set(def.id, {
        models: discovered,
      });
      setCliDiscoveryStatus(def.id, failedDiscoveryStatus(def.id, `\`${def.command}\` was not found on PATH`));
      return discovered;
    }

    const live = def.discoverModels ? await def.discoverModels(resolvedCommand) : [];
    const discovered = resolveRefreshedCliModels(cached?.models ?? [], live);
    cliModelCache.set(def.id, {
      models: discovered,
    });
    if (live.length > 0) {
      setCliDiscoveryStatus(def.id, { status: "live", at: new Date().toISOString() });
    } else {
      const failure = latestCliDiscoveryFailureV1(resolvedCommand, startedAt);
      setCliDiscoveryStatus(
        def.id,
        failedDiscoveryStatus(
          def.id,
          failure !== undefined ? describeCliDiscoveryFailureReasonV1(failure) : "the model listing returned no models"
        )
      );
    }
    return discovered;
  })();

  cliModelCache.set(def.id, {
    models: cached?.models ?? [],
    inFlight: refresh,
  });

  void refresh.finally(() => {
    const latest = cliModelCache.get(def.id);
    if (latest?.inFlight === refresh) {
      cliModelCache.set(def.id, {
        models: latest.models,
      });
    }
  });

  return refresh;
}

function getDiscoveredCliModels(
  def: CliProviderDefinition
): Promise<readonly DiscoveredCliModel[]> {
  const cached = cliModelCache.get(def.id);
  if (cached) {
    return Promise.resolve(cached.models);
  }
  return Promise.resolve([]);
}

export const __testOnly = {
  resetCliModelCache,
  primeCliModelCache(
    providerId: string,
    value: {
      models: readonly DiscoveredCliModel[];
      inFlight?: Promise<readonly DiscoveredCliModel[]>;
    }
  ): void {
    cliModelCache.set(providerId, value);
  },
  setModelSelectionTestOverrides(overrides: ModelSelectionTestOverrides): void {
    modelSelectionTestOverrides = overrides;
  },
  clearModelSelectionTestOverrides(): void {
    modelSelectionTestOverrides = undefined;
  },
  restoreSeededCliModelCache,
  resolveRefreshedCliModels,
  resetCliDiscoveryStatus(): void {
    cliDiscoveryStatus.clear();
  },
};

export async function warmCliModelCache(): Promise<void> {
  const refreshes: Promise<readonly DiscoveredCliModel[]>[] = [];
  for (const def of CLI_PROVIDERS) {
    if (def.discoverModels) {
      refreshes.push(queueCliModelRefresh(def));
    }
  }
  await Promise.allSettled(refreshes);
}

/** Whether some provider that can list its models has not been asked in this window yet. */
export function hasUndiscoveredCliProvidersV1(): boolean {
  return CLI_PROVIDERS.some((def) => def.discoverModels !== undefined && !cliDiscoveryStatus.has(def.id));
}

/** One provider's outcome from {@link refreshCliModelsV1}. */
export interface CliModelRefreshOutcomeV1 {
  readonly providerId: string;
  readonly label: string;
  readonly status: CliDiscoveryStatusV1 | undefined;
}

/**
 * "Refresh models": re-run every provider's discovery now and report each
 * provider's outcome, without reloading the window. A refresh already in flight
 * is joined, not duplicated; the CLI-version cache is dropped first so an
 * upgraded CLI is re-probed. A provider whose discovery fails keeps the models
 * it already had, and its status says why.
 */
export async function refreshCliModelsV1(): Promise<readonly CliModelRefreshOutcomeV1[]> {
  clearCliMajorVersionCacheV1();
  await warmCliModelCache();
  return CLI_PROVIDERS.filter((def) => def.discoverModels).map((def) => ({
    providerId: def.id,
    label: def.label,
    status: cliDiscoveryStatus.get(def.id),
  }));
}

export async function getAvailableCopilotModels(): Promise<
  vscode.LanguageModelChat[]
> {
  // RC2 item 14: "auto" used to be moved to the end of the list (workflow 3
  // continuation, sixth item — a Copilot draft on "auto" produced a
  // contentSchemaMismatch on the FIRST attempt). The cause — every User
  // message Copilot's `auto` router reads must carry non-empty text — is now
  // fixed at the request-building boundary, so "auto" is listed in whatever
  // order the provider returns it, like any other Copilot model.
  return vscode.lm.selectChatModels({ vendor: "copilot" });
}

/** Label a CLI model by the service that will actually authorize and bill it. */
/** Display names for OpenCode's upstream provider namespaces; any other namespace is shown as written. */
const OPENCODE_UPSTREAM_PROVIDER_NAMES_V1: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  "github-copilot": "GitHub Copilot",
  openrouter: "OpenRouter",
  xai: "xAI",
  mistral: "Mistral",
  deepseek: "DeepSeek",
};

/**
 * The picker group for a model OpenCode serves through a provider the owner connected themselves (not Zen or Go),
 * e.g. `anthropic/claude-opus-5-5` -> "OpenCode · Anthropic (your own key)". It bills to that provider's account.
 */
export function openCodeConnectedProviderLabelV1(model: string | undefined): string {
  const namespace = (model ?? "").split("/")[0] ?? "";
  const name = OPENCODE_UPSTREAM_PROVIDER_NAMES_V1[namespace] ?? (namespace || "other provider");
  return `OpenCode · ${name} (your own key)`;
}

function modelProviderLabel(
  def: CliProviderDefinition,
  model: string | undefined
): string {
  if (def.id === "opencode-cli") {
    const account = providerAccountIdForModelId(toQualifiedModelId(def.id, model));
    if (account === "opencode-go") return "OpenCode Go (shared OpenCode account; subscription)";
    if (account === "opencode-cli") return openCodeConnectedProviderLabelV1(model);
    return "OpenCode Zen (shared OpenCode account; pay as you go)";
  }
  return `${def.label} (subscription CLI)`;
}

/**
 * All models selectable for a stage: Copilot models from the LM API plus,
 * for each vendor CLI that is installed (Claude Code, Codex, Gemini,
 * Antigravity, Kiro), that provider's model choices. Copilot being
 * unavailable is not an error — CLI providers still work without it,
 * and vice versa.
 */
export async function getAvailableModels(includeModelDisabled = false): Promise<SelectableModel[]> {
  const result: SelectableModel[] = [];
  const seenIds = new Set<string>();
  const getCopilotModels =
    modelSelectionTestOverrides?.getAvailableCopilotModels ??
    getAvailableCopilotModels;
  const commandExists =
    modelSelectionTestOverrides?.cliCommandExists ?? cliCommandExists;
  const discoverCliModels =
    modelSelectionTestOverrides?.getDiscoveredCliModels ??
    getDiscoveredCliModels;

  try {
    // Copilot is part of the provider selection too: enabled by default,
    // but an explicit disable removes its models from every picker.
    const copilotModels = isProviderEnabled("copilot") ? await getCopilotModels() : [];
    for (const model of copilotModels) {
      const baseName = normalizeCopilotModelName(model);
      pushSelectableModel(result, seenIds, {
        id: model.id,
        name: baseName,
        providerLabel: "GitHub Copilot",
      });
    }
  } catch {
    // Copilot not signed in / not installed — CLI providers may still work.
  }

  const availability = await Promise.all(
    CLI_PROVIDERS.map((def) => {
      const enabled =
        def.id === "opencode-cli"
          ? isProviderEnabled("opencode-zen") || isProviderEnabled("opencode-go") || isOpenCodeConnectedProvidersRowOnV1()
          : isProviderEnabled(def.id);
      return enabled && commandExists(def.command, def.commandAliases);
    })
  );
  for (const [index, def] of CLI_PROVIDERS.entries()) {
    if (!availability[index]) {
      continue;
    }

    // Codex's installed CLI catalog is authoritative when discovery returns
    // models. Keep the seeded capability table only for installations where
    // discovery cannot produce a usable catalog (older CLI, missing command,
    // or malformed output).
    const discoveredChoices = await discoverCliModels(def);
    const seededChoices =
      discoveredChoices.length > 0 && (def.id === "codex-cli" || def.id === "opencode-cli")
        ? []
        : def.id === "codex-cli"
          ? [...def.models, ...createSeededCodexModels()]
          : def.models;
    for (const choice of seededChoices) {
      const id = toQualifiedModelId(def.id, choice.model);
      // OpenCode CLI can also list external upstream providers such as
      // `openai/...` and `github-copilot/...`. This integration deliberately
      // offers only its two explicit OpenCode services, Zen and Go; exposing
      // those external namespaces under the Zen checkbox would misstate both
      // the required credentials and billing route.
      if (
        def.id === "opencode-cli" &&
        providerAccountIdForModelId(id) === "opencode-cli"
      ) {
        continue;
      }
      if (!includeModelDisabled && !isModelProviderEnabled(id)) {
        continue;
      }
      pushSelectableModel(result, seenIds, {
        id,
        name: choice.name,
        providerLabel: modelProviderLabel(def, choice.model),
      });
    }

    for (const choice of discoveredChoices) {
      const id = toQualifiedModelId(def.id, choice.model);
      // Discovered OpenCode models outside Zen and Go come only from providers the owner connected in OpenCode
      // (`opencode models` lists connected providers only), so they are offered under their own Provider Selection
      // row ("OpenCode · other connected providers", account id `opencode-cli`), off until the owner turns it on.
      // Seeded external entries stay hidden, here too while the cache still holds the built-in list (no live
      // listing yet, or it failed): a seed says nothing about what is connected.
      if (
        def.id === "opencode-cli" &&
        providerAccountIdForModelId(id) === "opencode-cli" &&
        (SEEDED_CLI_MODEL_LISTS_V1.has(discoveredChoices) ||
          (!includeModelDisabled && !isOpenCodeConnectedProvidersRowOnV1()))
      ) {
        continue;
      }
      if (!includeModelDisabled && !isModelProviderEnabled(id)) {
        continue;
      }
      pushSelectableModel(result, seenIds, {
        id,
        name: choice.name,
        providerLabel: modelProviderLabel(def, choice.model),
        ...(choice.priceTierV1 ? { priceTierV1: choice.priceTierV1 } : {}),
      });
    }
  }

  return result;
}

export function describeModel(
  modelId: string | undefined,
  availableModels: readonly SelectableModel[]
): string {
  if (!modelId) {
    return "Automatic (no explicit selection)";
  }

  const model = availableModels.find((candidate) => candidate.id === modelId);
  if (model) {
    return `${model.name} (${model.providerLabel})`;
  }

  return `${describeModelWithProviderV1(modelId)} — currently unavailable`;
}

export function getModelDisplayName(
  modelId: string | undefined,
  availableModels: readonly SelectableModel[]
): string {
  if (!modelId) {
    return "Automatic";
  }
  const model = availableModels.find((candidate) => candidate.id === modelId);
  if (model) {
    return model.name;
  }
  return modelId;
}

export function describeModelSource(
  source: "task" | "workspace" | "general" | "none"
): string {
  switch (source) {
    case "task":
      return "task override";
    case "workspace":
      return "workspace default";
    case "general":
      return "general model fallback";
    case "none":
      return "automatic selection";
  }
}
