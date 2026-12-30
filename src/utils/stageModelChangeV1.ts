/**
 * Works out a change to one stage's model or fallback setting before anyone is asked to confirm it.
 * Pure: it returns a copy of the settings and never writes.
 */
import { STAGE_DISPLAY_NAMES, type TaskStage } from "../types/taskProgress";
import { labelNamesModel } from "./enableChainModelV1";
import type { ModelSettings, StageModelSetting } from "./modelFallback";
import {
  GENERAL_MODEL_STAGE,
  getStageDisabledPrimaryV1,
  listStageDisabledBackupsV1,
  resolveEffectiveStageChainV1,
} from "./modelSelection";
import { describeStageChainV1, formatStageChainV1 } from "./taskStopReasonV1";

export interface StageModelChangesV1 {
  readonly fallback?: boolean;
  readonly switchOn?: string;
  readonly switchOff?: string;
}

export type StageModelChangePlanV1 =
  | {
      readonly kind: "change";
      readonly settings: ModelSettings;
      readonly before: string;
      readonly after: string;
      /** Stored ids that this change switches on. */
      readonly switchedOn: readonly string[];
      readonly fallbackTurnedOn: boolean;
    }
  | { readonly kind: "refused"; readonly reason: string; readonly alreadySet?: true };

const backupsOfV1 = (setting: StageModelSetting | undefined): string[] =>
  setting?.backups?.length ? [...setting.backups] : setting?.backup ? [setting.backup] : [];

export function describeStageSettingV1(
  stage: TaskStage,
  settings: ModelSettings,
  isProviderEnabled: (modelId: string) => boolean
): string {
  const disabledPrimary = getStageDisabledPrimaryV1(stage, settings);
  return formatStageChainV1(
    describeStageChainV1({
      stage,
      effective: resolveEffectiveStageChainV1(stage, settings),
      ...(disabledPrimary ? { disabledPrimary } : {}),
      disabledBackups: listStageDisabledBackupsV1(stage, settings),
      isProviderEnabled,
    })
  );
}

export function planStageModelChangeV1(
  stage: TaskStage,
  changes: StageModelChangesV1,
  settings: ModelSettings,
  isProviderEnabled: (modelId: string) => boolean
): StageModelChangePlanV1 {
  const refused = (reason: string): StageModelChangePlanV1 => ({ kind: "refused", reason });
  const stageName = STAGE_DISPLAY_NAMES[stage];
  const current = settings[stage];
  const backups = backupsOfV1(current);
  const rows = [...(current?.primary ? [current.primary] : []), ...backups];

  const switches: { readonly on: boolean; readonly modelId: string }[] = [];
  for (const [label, on] of [[changes.switchOn, true], [changes.switchOff, false]] as const) {
    if (label === undefined) continue;
    const ids = [...new Set(rows.filter((row) => labelNamesModel(label, row)))];
    if (ids.length === 0) {
      return refused(
        `"${label}" isn't in the ${stageName} list (${rows.length ? [...new Set(rows)].join(", ") : "it has no models of its own"}).`
      );
    }
    if (ids.length > 1) {
      return refused(`"${label}" fits more than one row in ${stageName}: ${ids.join(", ")}. Say which one by its full id.`);
    }
    switches.push({ on, modelId: ids[0]! });
  }
  if (switches.length === 2 && switches[0]!.modelId === switches[1]!.modelId) {
    return refused(`${switches[0]!.modelId} can't be switched on and off in the same change.`);
  }

  let primaryOn = current?.primaryEnabled !== false;
  const flags = backups.map((_, index) => current?.backupsEnabled?.[index] !== false);
  const applied: typeof switches = [];
  for (const change of switches) {
    let changed = false;
    if (current?.primary === change.modelId && primaryOn !== change.on) {
      primaryOn = change.on;
      changed = true;
    }
    backups.forEach((model, index) => {
      if (model === change.modelId && flags[index] !== change.on) {
        flags[index] = change.on;
        changed = true;
      }
    });
    if (changed) applied.push(change);
  }
  const fallbackNow = current?.strategy === "switch-to-backup";
  const fallbackChanges = changes.fallback !== undefined && changes.fallback !== fallbackNow;

  const next: StageModelSetting = {
    ...(current ?? { strategy: "never-switch" }),
    strategy: fallbackChanges ? (changes.fallback ? "switch-to-backup" : "never-switch") : current?.strategy ?? "never-switch",
  };
  if (backups.length > 0) next.backups = [...backups];
  delete next.primaryEnabled;
  if (!primaryOn) next.primaryEnabled = false;
  delete next.backupsEnabled;
  if (flags.some((flag) => !flag)) next.backupsEnabled = [...flags];
  const nextSettings: ModelSettings = { ...settings, [stage]: next };
  const after = resolveEffectiveStageChainV1(stage, nextSettings);

  if (changes.fallback !== undefined && stage !== GENERAL_MODEL_STAGE && after.source !== "stage") {
    return refused(
      `Fall back to backup models can't be changed for ${stageName}: it has no switched-on model of its own and borrows the general model. ` +
        `Change it on the ${STAGE_DISPLAY_NAMES[GENERAL_MODEL_STAGE]} stage (${GENERAL_MODEL_STAGE}) instead.`
    );
  }
  if (applied.length === 0 && !fallbackChanges) {
    return { kind: "refused", reason: `Nothing to change: ${stageName} is already set that way.`, alreadySet: true };
  }
  for (const change of applied) {
    if (!isProviderEnabled(change.modelId)) {
      return refused(`${change.modelId} can't be changed here: its provider is switched off in Provider Selection.`);
    }
  }
  if (fallbackChanges && changes.fallback) {
    if (after.backups.length === 0) {
      return refused(`Fall back to backup models can't be turned on for ${stageName}: it has no switched-on backup.`);
    }
    if (!after.backups.some(isProviderEnabled)) {
      return refused(
        `Fall back to backup models can't be turned on for ${stageName}: every switched-on backup's provider is switched off in Provider Selection.`
      );
    }
  }
  if (![after.primary, ...after.backups].some((model) => model !== undefined && isProviderEnabled(model))) {
    return refused(`That would leave ${stageName} with no usable model at all.`);
  }

  return {
    kind: "change",
    settings: nextSettings,
    before: describeStageSettingV1(stage, settings, isProviderEnabled),
    after: describeStageSettingV1(stage, nextSettings, isProviderEnabled),
    switchedOn: applied.filter((change) => change.on).map((change) => change.modelId),
    fallbackTurnedOn: fallbackChanges && changes.fallback === true,
  };
}
