/**
 * Why a task stopped, which models each stage would run now, and which layer the evidence points
 * to. Pure: every fact is passed in.
 */
import { STAGE_DISPLAY_NAMES, type TaskStage } from "../types/taskProgress";
import type { DiagnosisRoundV1 } from "./diagnosisRoundHistoryV1";
import type { StageModelSetting } from "./modelFallback";
import { isAuthenticationFailure, isExplicitProviderUsageLimitV1, isPaymentRequiredFailureV1, isQuotaError } from "./quota";
import { CHAIN_SIGN_IN_ADVICE_V1 } from "./stopBehaviourV1";

export type StopCategoryV1 =
  | "not stopped"
  | "usage limit"
  | "payment"
  | "sign-in"
  | "timeout"
  | "cancelled"
  | "owner decision"
  | "lost round"
  | "finished with nothing queued"
  | "outcome not recorded"
  | "failed for another reason";

const TIMEOUT_TEXT_V1 = /wall-clock limit|inactivity watchdog|timed out after \d+(?:\.\d+)? minutes?|print timeout after/i;
const WATCHDOG_PAUSE_V1 = "ended without finishing";
const LOST_ROUND_TEXT_V1 = "the extension host stopped or the round was lost";
// The wordings the response and review validators produce (implementationArtifactResolver.ts, reviewRouting.ts).
const REJECTED_REPLY_V1 =
  /the final response (?:is missing|declares|has a `## Files Changed` section)|the provider's final response was cut short|the provider returned no final (?:response|summary) text|the provider ended its turn deferring|the model replied with a summary, not a review/i;

export function isTimeoutFailureTextV1(text: string | undefined): boolean {
  return TIMEOUT_TEXT_V1.test(text ?? "");
}

/** The failure kind the text names, checked in the order that keeps one kind from hiding another. */
export function classifyFailureTextV1(
  text: string | undefined,
  state?: string
): "cancelled" | "payment" | "usage limit" | "timeout" | "sign-in" | undefined {
  if (state === "cancelled" || /^\s*cancelled/i.test(text ?? "")) return "cancelled";
  // An all-failed message opens with the first model's limit; its closing advice says a sign-in is needed.
  if (CHAIN_SIGN_IN_ADVICE_V1.test(text ?? "")) return "sign-in";
  if (isPaymentRequiredFailureV1(text)) return "payment";
  if (isExplicitProviderUsageLimitV1(text)) return "usage limit";
  if (isTimeoutFailureTextV1(text)) return "timeout";
  if (isQuotaError(text)) return "usage limit";
  if (isAuthenticationFailure(text)) return "sign-in";
  return undefined;
}

/** A reset time as local date, time and zone, with whether it has passed. */
export function formatResetTimeV1(resetAtIso: string, now: number, timeZone?: string): string {
  const at = new Date(resetAtIso);
  if (!Number.isFinite(at.getTime())) return "unknown";
  const text = new Intl.DateTimeFormat("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
    ...(timeZone ? { timeZone } : {}),
  }).format(at);
  return `${text} (${at.getTime() <= now ? "that time has passed" : "still ahead"})`;
}

export interface StageChainFactsV1 {
  readonly stage: TaskStage;
  readonly primary?: string;
  readonly backups: readonly string[];
  readonly switchedOff: readonly string[];
  readonly providerOff: readonly string[];
  readonly usesGeneralModel: boolean;
  readonly fallbackOn: boolean;
  readonly rememberedFallback?: string;
}

const BACKUP_WONT_RUN_V1 = "the backup will not take over, because Fall back to backup models is off";

export function describeStageChainV1(input: {
  readonly stage: TaskStage;
  readonly effective: {
    readonly source: "stage" | "general" | "none";
    readonly primary?: string;
    readonly backups: readonly string[];
    readonly strategy?: StageModelSetting["strategy"];
  };
  readonly disabledPrimary?: string;
  readonly disabledBackups: readonly string[];
  readonly isProviderEnabled: (modelId: string) => boolean;
  readonly rememberedFallback?: string;
}): StageChainFactsV1 {
  const { effective } = input;
  const all = [effective.primary, ...effective.backups].filter((model): model is string => !!model);
  return {
    stage: input.stage,
    ...(effective.primary ? { primary: effective.primary } : {}),
    backups: effective.backups,
    switchedOff: [...(input.disabledPrimary ? [input.disabledPrimary] : []), ...input.disabledBackups],
    providerOff: all.filter((model) => !input.isProviderEnabled(model)),
    usesGeneralModel: effective.source === "general",
    fallbackOn: effective.strategy === "switch-to-backup",
    ...(input.rememberedFallback ? { rememberedFallback: input.rememberedFallback } : {}),
  };
}

export function formatStageChainV1(chain: StageChainFactsV1): string {
  const parts = [
    `${STAGE_DISPLAY_NAMES[chain.stage]}: primary ${chain.primary ?? "none"}`,
    `backups ${chain.backups.length ? chain.backups.join(" then ") : "none"}`,
    `Fall back to backup models: ${chain.fallbackOn ? "on" : "off"}`,
  ];
  if (chain.switchedOff.length) parts.push(`switched off: ${chain.switchedOff.join(", ")}`);
  if (chain.providerOff.length) parts.push(`provider switched off: ${chain.providerOff.join(", ")}`);
  if (chain.usesGeneralModel) parts.push("borrows the general model");
  if (chain.rememberedFallback) parts.push(`remembered fallback: ${chain.rememberedFallback}`);
  const enabledBackups = chain.backups.filter((model) => !chain.providerOff.includes(model));
  if (!chain.fallbackOn && enabledBackups.length > 0) parts.push(BACKUP_WONT_RUN_V1);
  return parts.join("; ");
}

/** The chain the last round really used against the chain now. */
export function compareLastRoundModelsV1(
  round: DiagnosisRoundV1 | undefined,
  chains: readonly StageChainFactsV1[]
): string | undefined {
  if (!round || round.dispatch.length === 0) return undefined;
  const used = [...new Set(round.dispatch.flatMap((file) => (file.modelId ? [file.modelId] : [])))];
  if (used.length === 0) return undefined;
  const stage = round.dispatch[0]!.stage;
  const now = chains.find((chain) => chain.stage === stage);
  const matched = round.dispatchMatchedByTime ? " (matched to the round by time, not id)" : "";
  const same = now && used.every((model) => model === now.primary || now.backups.includes(model)) && used[0] === now.primary;
  return `the last round used ${used.join(" then ")} at ${STAGE_DISPLAY_NAMES[stage]}${matched}; ${
    !now ? "the chain now is unknown" : same ? "the chain now starts with the same model" : `the chain now differs: it starts with ${now.primary ?? "no model"}`
  }`;
}

export type DiagnosisLayerV1 = "Provider" | "Model" | "Ensemble" | "The machine" | "The repo" | "The plan" | "The user";

export interface LayerFindingV1 {
  readonly layer: DiagnosisLayerV1;
  readonly evidence: string;
}

export interface StopReasonInputsV1 {
  readonly now: number;
  readonly timeZone?: string;
  readonly rounds: readonly DiagnosisRoundV1[];
  readonly running: boolean;
  /** The liveness verdict is "died". */
  readonly died?: boolean;
  readonly status?: string;
  readonly pausedReason?: string;
  readonly escalation?: { readonly stage: TaskStage; readonly reason: string; readonly kind: string };
  readonly quotaPark?: { readonly modelId: string; readonly resetAt?: string; readonly observedAt: string };
  readonly owedContinuation?: { readonly reason: string; readonly ownerHold?: "cancelled" | "paused" };
  readonly scheduledRun?: { readonly runAt: string };
  readonly blockingCardTitles: readonly string[];
  readonly quotaLedger?: readonly { readonly modelId: string; readonly observedAt: string; readonly resetAt?: string }[];
  readonly openPlanItems?: number;
  readonly repeatedBlockers?: readonly string[];
  readonly reviewerAsksOwner?: boolean;
  readonly onlyHandOffsLeft?: boolean;
  readonly recordMismatches?: readonly string[];
  readonly ownerGone?: boolean;
  readonly newerVersion?: string;
  readonly failedCheckCommand?: string;
  readonly chains: readonly StageChainFactsV1[];
}

export interface StopReasonV1 {
  readonly category: StopCategoryV1;
  readonly lines: readonly string[];
  readonly layers: readonly LayerFindingV1[];
  readonly layerUnknown?: string;
}

const ENDED_V1 = (round: DiagnosisRoundV1): boolean => round.state !== "scheduled" && round.state !== "open";

const isLostRoundV1 = (round: DiagnosisRoundV1): boolean =>
  round.state === "interrupted" || round.state === "dropped" || !!round.rejectionReason?.includes(LOST_ROUND_TEXT_V1);

function describeRoundV1(round: DiagnosisRoundV1): string {
  const outcome = round.state ?? "outcome not recorded";
  return `${STAGE_DISPLAY_NAMES[round.stage]} round started ${round.startedAt}: ${outcome}${
    round.rejectionReason ? ` (${round.rejectionReason})` : ""
  }`;
}

export function buildStopReasonV1(input: StopReasonInputsV1): StopReasonV1 {
  const lines: string[] = [];
  const ended = input.rounds.filter(ENDED_V1);
  const newest = input.rounds.at(-1);
  const last = newest?.source === "dispatchOnly" ? newest : ended.at(-1);
  const mismatches = [...(input.recordMismatches ?? [])];
  const watchdog = !!input.pausedReason?.includes(WATCHDOG_PAUSE_V1);
  if (watchdog && last?.state === "completed") {
    mismatches.push("the pause reason says the last round ended without finishing, but it finished normally");
    lines.push(`the pause reason and the last round disagree; the real outcome: ${describeRoundV1(last)}`);
  }

  // Ensemble records a reason for every pause it imposes, so a bare one is the user's own action.
  const heldByYou = input.owedContinuation?.ownerHold === "paused";
  const manualPause = input.status === "paused" && !watchdog && (heldByYou || (!input.pausedReason && !input.escalation));
  const whoPaused = heldByYou ? "you paused it" : "you paused it, or starting another task did";
  if (manualPause) lines.push(`the task is paused: ${whoPaused}. To carry on, click 'Resume Task'`);

  // A quota record explains the last round only when it was observed during or after it.
  const quotaCurrent = !!input.quotaPark && (!last || input.quotaPark.observedAt >= last.startedAt);
  const waitingOnYou = !!input.escalation || input.blockingCardTitles.length > 0;
  const pauseText = watchdog ? undefined : input.pausedReason;
  const failureText =
    last && last.state !== "completed" ? (last.rejectionReason ?? pauseText) : waitingOnYou ? undefined : pauseText;

  let category: StopCategoryV1;
  if (input.running) {
    category = "not stopped";
  } else if (input.died) {
    // The dead round never ended, so the last ended one isn't why it stopped.
    category = "lost round";
    lines.push("the run died before it could record an ending");
    if (last) lines.push(`the round before: ${describeRoundV1(last)}`);
  } else if (newest && !ENDED_V1(newest) && newest.source === "ledger") {
    category = "outcome not recorded";
    lines.push(`the round started ${newest.startedAt} has no recorded ending`);
    if (last) lines.push(`the round before: ${describeRoundV1(last)}`);
  } else if (last?.source === "dispatchOnly") {
    category = "outcome not recorded";
    const before = input.rounds.at(-2);
    lines.push(
      `the last round started ${last.startedAt} with ${last.dispatch.map((file) => file.modelId).filter(Boolean).join(" then ") || "an unknown model"}; its outcome isn't recorded`
    );
    if (before) lines.push(`the round before: ${describeRoundV1(before)}`);
  } else {
    const kind = classifyFailureTextV1(failureText, last?.state);
    if (kind) category = kind;
    else if (last?.state === "quota-blocked" || (quotaCurrent && last?.state !== "completed")) category = "usage limit";
    else if (last && isLostRoundV1(last)) category = "lost round";
    else if (input.blockingCardTitles.length > 0 || input.escalation) category = "owner decision";
    else if (last?.state === "failed" || last?.state === "rejected") category = "failed for another reason";
    else category = last ? "finished with nothing queued" : "outcome not recorded";
    if (last) lines.push(`last round: ${describeRoundV1(last)}`);
    else lines.push("no round is recorded");
  }

  if (manualPause && (category === "finished with nothing queued" || !newest)) category = "owner decision";

  if (category === "lost round") {
    let run = 0;
    for (let i = input.rounds.length - 1; i >= 0 && isLostRoundV1(input.rounds[i]!); i--) run++;
    if (run > 1) lines.push(`${run} rounds in a row were lost`);
  }
  if (input.pausedReason) lines.push(`pause reason: ${input.pausedReason}`);
  if (input.escalation) lines.push(`escalation (${input.escalation.kind}): ${input.escalation.reason}`);
  if (input.blockingCardTitles.length) lines.push(`waiting on card(s): ${input.blockingCardTitles.join("; ")}`);
  if (input.owedContinuation) lines.push(`a continuation is owed: ${input.owedContinuation.reason}`);
  if (input.scheduledRun) lines.push(`a run is scheduled for ${formatResetTimeV1(input.scheduledRun.runAt, input.now, input.timeZone)}`);
  if (input.quotaPark) {
    const reset = input.quotaPark.resetAt
      ? `resets ${formatResetTimeV1(input.quotaPark.resetAt, input.now, input.timeZone)}`
      : "no reset time was given";
    lines.push(
      `${quotaCurrent ? "usage limit" : "an earlier usage limit, from before the last round,"} on ${input.quotaPark.modelId}; ${reset}`
    );
  }
  for (const entry of input.quotaLedger ?? []) {
    lines.push(
      `quota record for ${entry.modelId}: last seen exhausted ${formatResetTimeV1(entry.observedAt, input.now, input.timeZone).replace(/ \(.*\)$/, "")}${
        entry.resetAt ? `, reset given as ${formatResetTimeV1(entry.resetAt, input.now, input.timeZone)}` : ""
      }`
    );
  }
  if (category === "sign-in") lines.push("a sign-in failure never switches model, whatever the fallback setting is");

  // Layers, ordered so the one that started it comes first.
  const layers: LayerFindingV1[] = [];
  const add = (layer: DiagnosisLayerV1, evidence: string): void => {
    if (!layers.some((entry) => entry.layer === layer && entry.evidence === evidence)) layers.push({ layer, evidence });
  };
  const failed =
    category !== "not stopped" &&
    category !== "finished with nothing queued" &&
    category !== "owner decision" &&
    !(category === "outcome not recorded" && !last);
  if (failed && (category === "usage limit" || category === "payment" || category === "sign-in")) {
    add("Provider", `${category} reply`);
  }
  const text = failureText ?? "";
  if (/at capacity|not available for this account|not available to this account/i.test(text)) {
    add("Provider", "the provider replied that the model isn't available");
  }
  if (category === "timeout" && /print timeout after|no output/i.test(text) && (last?.filesChanged?.length ?? 0) === 0) {
    add("Provider", "the CLI gave no output before its own time limit");
  }
  if (category !== "cancelled" && REJECTED_REPLY_V1.test(text)) {
    add("Model", "the reply arrived but was rejected");
  }
  const building = ended.filter((round) => round.mode !== "review");
  const lastTwo = building.slice(-2);
  if ((input.openPlanItems ?? 0) > 0 && lastTwo.length === 2 && lastTwo.every((round) => round.filesChanged?.length === 0)) {
    add("Model", `the last 2 building rounds changed nothing while ${input.openPlanItems} plan items were still open`);
  }
  for (const mismatch of mismatches) add("Ensemble", mismatch);
  if (input.ownerGone) add("The machine", "the process that owned the run is gone");
  if (category === "lost round" && !input.died) add("The machine", "the round was closed with no ending recorded");
  if (input.newerVersion) add("The machine", `version ${input.newerVersion} is installed but not loaded`);
  if (input.failedCheckCommand) add("The repo", `Publish Checks command failed: ${input.failedCheckCommand}`);
  if (input.repeatedBlockers?.length) add("The plan", `the same blocker is open in the last 3 or more reviews: ${input.repeatedBlockers[0]}`);
  if (input.reviewerAsksOwner) add("The plan", "a reviewer asks for your decision");
  if (input.onlyHandOffsLeft) add("The plan", "only owner hand-offs are left");
  if (category === "cancelled") add("The user", "you cancelled it (your action, not a fault)");
  const pauseEvidence = `${whoPaused} (your action, not a fault)`;
  if (manualPause) add("The user", pauseEvidence);
  const failedStage = last?.dispatch[0]?.stage ?? last?.stage;
  const chain = input.chains.find((entry) => entry.stage === failedStage);
  if (chain && (category === "usage limit" || category === "payment" || category === "timeout")) {
    if (!chain.fallbackOn && chain.backups.length > 0) add("The user", `your setting: ${BACKUP_WONT_RUN_V1}`);
    else if (chain.backups.length === 0 && chain.switchedOff.length > 0) add("The user", `your setting: ${chain.switchedOff.join(", ")} switched off`);
  }

  const timeoutAfterEdits = category === "timeout" && (last?.filesChanged?.length ?? 0) > 0 && !layers.some((l) => l.layer !== "The user");
  // With no failure there's no layer to name.
  const layerUnknown =
    // A pause stops the task, but it says nothing about why the round failed.
    !failed || (layers.some((l) => l.evidence !== pauseEvidence) && !timeoutAfterEdits)
      ? undefined
      : timeoutAfterEdits
        ? "unknown: the time limit passed after files were changed, so it's either a slow model or too much work for one round; another run with a faster model would tell them apart"
        : "unknown: nothing recorded points to one layer; the run log of the last round would settle it";
  return { category, lines, layers, ...(layerUnknown ? { layerUnknown } : {}) };
}
