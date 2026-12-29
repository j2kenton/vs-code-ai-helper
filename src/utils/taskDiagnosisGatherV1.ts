/**
 * One task's real state, gathered read-only for the Global Assistant. Each source is read on its
 * own, so one failure leaves only that fact "unknown". Nothing here writes a file, and the writing
 * readers (the chat view's transcript, `resolveEffectivePauseStatusV1`, `readPlanOfRecordV1`,
 * `resolveModelForStage`) are never called.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";
import * as vscode from "vscode";
import { getFastForwardStopLevel, getAutoAdvanceScoreThreshold, getModelSettings, isModelProviderEnabled, usesAcceptanceThresholdForFastForward } from "../config/settings";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { listWorkAdmissionClaimsReadOnlyV1 } from "../state/workAdmissionV1";
import { listLiveRoundLeaseIdsV1 } from "../state/roundLeaseV1";
import { listRoundProcessesV1, unconfirmedProcessSpawnCountV1 } from "../state/roundProcessRecordV1";
import { getStageDisabledPrimaryV1, listStageDisabledBackupsV1, resolveEffectiveStageChainV1 } from "./modelSelection";
import type { ModelSettings } from "./modelFallback";
import {
  AI_MODEL_STAGES,
  REVIEW_STAGES,
  RUNS_DIRNAME,
  STAGE_ARTIFACT_FILENAMES,
  STAGE_DISPLAY_NAMES,
  type TaskProgress,
  type TaskStage,
} from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { isBlockingDecisionV1 } from "../views/chatView";
import { CHAT_HISTORY_FILENAME } from "./chatHistoryConstants";
import { buildDiagnosisRoundHistoryV1, type DiagnosisDispatchFileV1, type DiagnosisRoundV1 } from "./diagnosisRoundHistoryV1";
import { getExtensionContextV1 } from "./extensionContextV1";
import { readPlanOfRecordForDisplayV1 } from "./implementationArtifactResolver";
import { readReviewReadCoverageV1 } from "./moveOnSummaryLoaderV1";
import { readPublishChecksOutcomeV1 } from "./publishChecksOutcomeV1";
import { listParkedQuotaLedgerEntriesV1 } from "./quota";
import { isOwnerDecisionBlockerV1 } from "./reviewEscalation";
import { normalizePlanOfRecordForDigestV1, REVIEW_INPUTS_RECORD_FILENAME_V1 } from "./reviewInputsChangedV1";
import { parseReadiness, parseReviewBlockers, type ReviewBlocker } from "./reviewReadiness";
import {
  capListV1,
  countParentsHeldOpenV1,
  countUntickedPlanItemsV1,
  describeCardNotesV1,
  describeCountChangeV1,
  describeCountNowV1,
  describePlanNumbersV1,
  describeReviewCoverageV1,
  describeStuckScoreV1,
  reviewAsksOwnerV1,
  type CountChangeV1,
  type PlanNumbersV1,
  type ReviewCoverageV1,
  type ReviewInputsDigestV1,
} from "./taskDiagnosisFactsV1";
import { taskLivenessVerdictV1, type LivenessVerdictV1 } from "./taskLivenessVerdictV1";
import { findLoopPatternsV1, type LoopFindingV1 } from "./taskLoopPatternsV1";
import { taskOperations } from "./taskOperations";
import {
  buildStopReasonV1,
  compareLastRoundModelsV1,
  describeStageChainV1,
  type StageChainFactsV1,
  type StopReasonV1,
} from "./taskStopReasonV1";
import { listPendingWorkflowDecisionsForTaskV1 } from "./workflowDecisionDispatchV1";

export interface DiagnosisGatherDepsV1 {
  readonly now: () => number;
  readonly timeZone?: string;
  readonly newerVersion?: string;
  readonly listDecisions: (canonicalId: string) => readonly WorkflowDecisionV1[];
  readonly modelSettings: () => ModelSettings;
  readonly disabledPrimary: (stage: TaskStage) => string | undefined;
  readonly disabledBackups: (stage: TaskStage) => readonly string[];
  readonly isModelProviderEnabled: (modelId: string) => boolean;
  readonly operations: (taskFolderPath: string) => readonly {
    readonly id: string;
    readonly label: string;
    readonly state: string;
    readonly startedAt: number;
    readonly activityStartedAt?: number;
    readonly waitingForUser: boolean;
  }[];
  readonly quotaLedger: () => readonly { readonly modelId: string; readonly observedAt: string; readonly resetAt?: string }[];
  readonly stopLevel: () => number;
  readonly reviewCoverage: (taskFolderPath: string, stage: TaskStage) => string | undefined;
}

export function defaultDiagnosisGatherDepsV1(newerVersion?: string): DiagnosisGatherDepsV1 {
  return {
    now: () => Date.now(),
    ...(newerVersion ? { newerVersion } : {}),
    listDecisions: listPendingWorkflowDecisionsForTaskV1,
    modelSettings: getModelSettings,
    disabledPrimary: getStageDisabledPrimaryV1,
    disabledBackups: listStageDisabledBackupsV1,
    isModelProviderEnabled,
    // This window's own only: a mirrored row isn't proof that anything runs here.
    operations: (taskFolderPath) => taskOperations.getLocalTaskOperations(taskFolderPath),
    quotaLedger: () => {
      const context = getExtensionContextV1();
      return context ? listParkedQuotaLedgerEntriesV1(context) : [];
    },
    stopLevel: () => (usesAcceptanceThresholdForFastForward() ? getAutoAdvanceScoreThreshold() : getFastForwardStopLevel()),
    reviewCoverage: readReviewReadCoverageV1,
  };
}

export interface DiagnosisTaskRefV1 {
  readonly taskFolderPath: string;
  readonly canonicalId: string;
  readonly folderName: string;
}

export interface DiagnosisCardV1 {
  readonly title: string;
  readonly stage: TaskStage;
  readonly ageMinutes?: number;
  readonly options: readonly { readonly label: string; readonly consequence: string; readonly disabledReason?: string }[];
  readonly recommendation: string;
  readonly holds: string;
  readonly notes: readonly string[];
}

export interface TaskDiagnosisFactsV1 {
  readonly name: string;
  readonly folderName: string;
  readonly status?: string;
  readonly stage?: string;
  /** Sources that couldn't be read. */
  readonly unknown: readonly string[];
  readonly liveness?: LivenessVerdictV1;
  readonly stop?: StopReasonV1;
  readonly cards: readonly DiagnosisCardV1[];
  readonly questions: readonly string[];
  readonly loops: readonly LoopFindingV1[];
  readonly numbers?: PlanNumbersV1;
  readonly countChange?: CountChangeV1;
  readonly countNow?: string;
  readonly review?: {
    readonly stage: string;
    readonly file: string;
    readonly score: number | null;
    readonly blockers: readonly string[];
    readonly scopeNote?: string;
  };
  readonly coverage?: ReviewCoverageV1;
  readonly stuckScore?: string;
  readonly chains: readonly StageChainFactsV1[];
  readonly lastRoundModels?: string;
  readonly recentRounds: readonly string[];
  readonly droppedLeftovers: number;
}

interface ChatMessageLineV1 {
  readonly role?: string;
  readonly text?: string;
  readonly at?: string;
  readonly kind?: string;
  readonly roundId?: string;
  readonly endedOperationId?: string;
}

interface ChatInteractionLineV1 {
  readonly state?: string;
  readonly operationId?: string;
  readonly sourceAttemptId?: string;
  readonly answers?: readonly unknown[];
  readonly questions?: readonly { readonly question?: string; readonly prompt?: string; readonly text?: string }[];
}

interface RunFileV1 {
  readonly name: string;
  readonly mtimeMs: number;
}

const safeIdentityV1 = (value: string): string => value.replace(/[^A-Za-z0-9_.-]/g, "_");

async function listRunFilesV1(taskFolderPath: string): Promise<RunFileV1[]> {
  const dir = path.join(taskFolderPath, RUNS_DIRNAME);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files = await Promise.all(
    names.map(async (name) => {
      try {
        return { name, mtimeMs: (await fs.stat(path.join(dir, name))).mtimeMs };
      } catch {
        return undefined;
      }
    })
  );
  return files.filter((file): file is RunFileV1 => file !== undefined);
}

async function readDispatchFilesV1(
  taskFolderPath: string,
  runFiles: readonly RunFileV1[],
  progress: TaskProgress
): Promise<DiagnosisDispatchFileV1[]> {
  const rows = [...(progress.roundLedger ?? [])].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const latest = rows.at(-1);
  const since = latest ? Date.parse(latest.startedAt) : 0;
  const operation = latest?.operationId ? safeIdentityV1(latest.operationId) : undefined;
  const wanted = runFiles.filter(
    (file) =>
      file.name.startsWith("dispatch-model-chain-") &&
      file.name.endsWith(".json") &&
      (file.mtimeMs >= since || (operation !== undefined && file.name.includes(operation)))
  );
  const out: DiagnosisDispatchFileV1[] = [];
  for (const file of wanted) {
    try {
      const raw = JSON.parse(await fs.readFile(path.join(taskFolderPath, RUNS_DIRNAME, file.name), "utf8")) as Partial<
        Omit<DiagnosisDispatchFileV1, "fileName" | "modelId" | "providerLabel">
      > & { readonly invoked?: { readonly storedModelId?: string; readonly providerLabel?: string } };
      if (typeof raw.capturedAt !== "string" || typeof raw.stage !== "string") continue;
      out.push({
        fileName: file.name,
        capturedAt: raw.capturedAt,
        stage: raw.stage,
        operationId: raw.operationId,
        attemptId: raw.attemptId,
        candidateOrdinal: raw.candidateOrdinal,
        modelId: raw.invoked?.storedModelId,
        providerLabel: raw.invoked?.providerLabel,
        modelSelectionNote: raw.modelSelectionNote,
      });
    } catch {
      // One unreadable file is one missing candidate, not a failed gather.
    }
  }
  return out;
}

function parseReviewInputsV1(raw: string): ReviewInputsDigestV1[] {
  const parsed = JSON.parse(raw) as Record<string, {
    recordedAtMs?: number;
    digests?: Record<string, string>;
    recordedAnswers?: { cardId: string; planDigest: string }[];
  }>;
  return Object.entries(parsed).flatMap(([reviewFile, entry]) =>
    typeof entry?.recordedAtMs === "number"
      ? [{ reviewFile, recordedAtMs: entry.recordedAtMs, planDigest: entry.digests?.["plan-final.md"], answers: entry.recordedAnswers ?? [] }]
      : []
  );
}

function describeCardV1(
  decision: WorkflowDecisionV1,
  untickedItems: number | undefined,
  heldParents: number,
  now: number
): DiagnosisCardV1 {
  const recommendation = decision.recommendation;
  const recommended =
    recommendation.kind === "option"
      ? decision.options.find((option) => option.optionId === recommendation.optionId)?.label
      : undefined;
  const blocks = isBlockingDecisionV1(decision) || decision.decisionKey.startsWith("ownerPlanDecision:");
  const created = Date.parse(decision.createdAt);
  return {
    title: decision.whatHappened,
    stage: decision.stage,
    ...(Number.isFinite(created) ? { ageMinutes: Math.max(0, Math.round((now - created) / 60_000)) } : {}),
    options: decision.options.map((option) => ({
      label: option.label,
      consequence: option.consequence,
      ...(option.disabled ? { disabledReason: option.disabledReason ?? "disabled" } : {}),
    })),
    recommendation: `${recommended ? `'${recommended}'` : "none"} (${recommendation.reasoning})`,
    holds: [
      blocks ? "holds Fast Forward" : "doesn't hold Fast Forward",
      ...(decision.gating?.holdsTaskPaused ? ["keeps the task paused"] : []),
    ].join("; "),
    notes: describeCardNotesV1(decision, untickedItems, heldParents),
  };
}

export async function gatherTaskDiagnosisV1(
  task: DiagnosisTaskRefV1,
  deps: DiagnosisGatherDepsV1 = defaultDiagnosisGatherDepsV1()
): Promise<TaskDiagnosisFactsV1> {
  const folder = task.taskFolderPath;
  const uri = vscode.Uri.file(folder);
  const now = deps.now();
  const unknown: string[] = [];
  const read = async <T>(what: string, body: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await body();
    } catch {
      unknown.push(what);
      return undefined;
    }
  };

  const progress = await read("task record (task-progress.json)", async () => {
    const result = await readTaskProgressStrictV1(uri);
    if (!result.ok) throw new Error("unreadable");
    return result.decoded.progress;
  });
  const plan = await read("plan", async () => (await readPlanOfRecordForDisplayV1(uri)).text);
  const chat = await read("chat history", async () => {
    let raw: string;
    try {
      raw = await fs.readFile(path.join(folder, CHAT_HISTORY_FILENAME), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { messages: [], interactions: [] };
      throw error;
    }
    const doc = JSON.parse(raw) as { messages?: ChatMessageLineV1[]; interactions?: ChatInteractionLineV1[] };
    return {
      messages: [...(doc.messages ?? [])].sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "")),
      interactions: doc.interactions ?? [],
    };
  });
  const decisions = (await read("open cards", () => deps.listDecisions(task.canonicalId))) ?? [];
  const runFiles = (await read("run files", () => listRunFilesV1(folder))) ?? [];
  const claims = (await read("work claim", () => listWorkAdmissionClaimsReadOnlyV1(folder, now))) ?? [];
  const operations = ((await read("running operations", () => deps.operations(folder))) ?? []).filter(
    (op) => op.state === "running"
  );
  const checks = await read("Publish Checks record", () => readPublishChecksOutcomeV1(folder));

  const stage = progress?.currentStage;
  const untickedItems = plan !== undefined ? await read("plan items", () => countUntickedPlanItemsV1(plan)) : undefined;
  const heldParents = (plan !== undefined ? await read("plan sub-items", () => countParentsHeldOpenV1(plan)) : undefined) ?? 0;
  const itemsLeft = untickedItems === undefined ? undefined : untickedItems + heldParents;
  const cards =
    (await read("card details", () => decisions.map((d) => describeCardV1(d, untickedItems, heldParents, now)))) ?? [];
  const unanswered = (chat?.interactions ?? []).filter((i) => i.state === "unresolved" && !i.answers?.length);
  const questions = unanswered.flatMap((i) =>
    (i.questions ?? []).map((q) => q.question ?? q.prompt ?? q.text ?? "a question")
  );

  const history = progress
    ? await read("round history", async () => {
        const dispatchFiles = await readDispatchFilesV1(folder, runFiles, progress);
        return buildDiagnosisRoundHistoryV1({
          ledger: progress.roundLedger ?? [],
          currentStage: progress.currentStage,
          liveOperationIds: new Set(operations.map((op) => op.id)),
          workIsRunning: operations.length > 0 || claims.length > 0,
          leasedRoundIds: new Set(listLiveRoundLeaseIdsV1(now)),
          dispatchFiles,
        });
      })
    : undefined;
  const rounds: readonly DiagnosisRoundV1[] = history?.rounds ?? [];
  const newest = rounds.at(-1);

  // Liveness.
  const liveness = progress
    ? await read("whether it is running", async () => {
        const signs = [
          ...runFiles.map((file) => file.mtimeMs),
          ...(chat?.messages ?? []).map((m) => Date.parse(m.at ?? "")),
          ...claims.map((c) => Date.parse(c.claim?.startedAt ?? "")),
          ...operations.flatMap((op) => [op.startedAt, op.activityStartedAt ?? op.startedAt]),
        ].filter((at) => Number.isFinite(at) && at <= now);
        const startedAt = newest ? Date.parse(newest.startedAt) : Number.NaN;
        const endedLine = newest
          ? chat?.messages.find(
              (m) =>
                (m.kind === "outcome" || m.text?.startsWith("_Ended:")) &&
                (m.roundId === newest.roundId || (newest.operationId !== undefined && m.endedOperationId === newest.operationId))
            )
          : undefined;
        const runLog = runFiles.find((file) => file.name.endsWith(".md") && file.mtimeMs > startedAt);
        return taskLivenessVerdictV1({
          now,
          currentStage: progress.currentStage,
          currentPid: process.pid,
          claims: claims.map((c) => ({
            claim: c.claim,
            processes: c.claim ? listRoundProcessesV1(folder, c.claim.claimId) : [],
            unconfirmedSpawns: c.claim ? unconfirmedProcessSpawnCountV1(folder, c.claim.claimId) : 0,
          })),
          operations,
          ...(checks ? { publishChecks: checks as { outcome: string; pid?: number; hostname?: string } } : {}),
          ...(newest ? { newestRound: newest } : {}),
          ...(signs.length ? { lastSignAt: Math.max(...signs) } : {}),
          roundQuestionUnanswered: unanswered.some(
            (i) =>
              (newest?.operationId !== undefined && i.operationId === newest.operationId) ||
              (i.sourceAttemptId !== undefined && !!newest?.attemptIds.includes(i.sourceAttemptId))
          ),
          openCardTitles: decisions.map((d) => d.whatHappened),
          openQuestionCount: questions.length,
          ...(endedLine ? { endedEvidence: "an 'Ended' chat line" } : runLog ? { endedEvidence: "a run log written after it started" } : {}),
        });
      })
    : undefined;

  // Review.
  const scoreHistory = [...(progress?.reviewScoreHistory ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const ownReviewExists =
    !!stage &&
    (REVIEW_STAGES.includes(stage) || stage === "publish") &&
    (await fs.access(path.join(folder, STAGE_ARTIFACT_FILENAMES[stage]!)).then(
      () => true,
      () => false
    ));
  const reviewStage: TaskStage | undefined = ownReviewExists ? stage : scoreHistory.at(-1)?.stage;
  let blockers: readonly ReviewBlocker[] = [];
  let reviewText: string | undefined;
  let scopeNote: string | undefined;
  const reviewFile = reviewStage ? STAGE_ARTIFACT_FILENAMES[reviewStage] : undefined;
  const review =
    reviewStage && reviewFile
      ? await read("last review", async () => {
          reviewText = await fs.readFile(path.join(folder, reviewFile), "utf8");
          blockers = parseReviewBlockers(reviewText);
          // Ensemble appends its note, so the last one is its own.
          scopeNote = [...reviewText.matchAll(/^>\s*\*\*Review scope:\*\*\s*(.+)$/gm)].at(-1)?.[1];
          return {
            stage: STAGE_DISPLAY_NAMES[reviewStage],
            file: reviewFile,
            score: parseReadiness(reviewText).score,
            blockers: capListV1(blockers.map((b) => `[${b.category}] [${b.resolver}] ${b.description}`)),
            ...(scopeNote ? { scopeNote } : {}),
          };
        })
      : undefined;
  const coverage = reviewStage
    ? await read("review coverage", () =>
        describeReviewCoverageV1({
          sessionRecord: deps.reviewCoverage(folder, reviewStage),
          scopeNote,
          ledgerChangedFiles: (progress?.roundLedger ?? []).flatMap((row) => row.outcome?.filesChanged ?? []),
          implReviewFiles: reviewStage.startsWith("impl") || reviewStage === "publish" ? progress?.implReviewFiles : undefined,
        })
      )
    : undefined;
  const stuckScore = reviewStage
    ? await read("score trend", () =>
        describeStuckScoreV1({ history: scoreHistory, stage: reviewStage, coverage, blockers })
      )
    : undefined;

  // Numbers.
  const evidence = progress?.planItemEvidence ?? [];
  const ownerDecisions = progress?.planItemOwnerDecisions ?? [];
  const numbers =
    plan !== undefined && progress
      ? await read("plan counts", () => describePlanNumbersV1(plan, evidence, ownerDecisions))
      : undefined;
  const countChange =
    plan !== undefined && progress
      ? await read("count change", async () => {
          let reviewInputs: ReviewInputsDigestV1[] = [];
          try {
            reviewInputs = parseReviewInputsV1(await fs.readFile(path.join(folder, REVIEW_INPUTS_RECORD_FILENAME_V1), "utf8"));
          } catch {
            // No record: the digests can prove nothing either way.
          }
          return describeCountChangeV1({
            history: scoreHistory,
            ...(numbers ? { settledNow: numbers.settled } : {}),
            now,
            planText: plan,
            // The same hash the review record holds, over the plan file's own bytes.
            planDigestNow: createHash("sha256")
              .update(normalizePlanOfRecordForDigestV1(await fs.readFile(path.join(folder, "plan-final.md"), "utf8")))
              .digest("hex"),
            evidence,
            reviewInputs,
            // A card is named by the chat line it was raised with.
            cardTitle: (cardId) =>
              (chat?.messages as readonly { decisionId?: string; text?: string }[] | undefined)?.find(
                (m) => m.decisionId === cardId
              )?.text ?? `an answered card (${cardId})`,
          });
        })
      : undefined;

  const countNow = describeCountNowV1(scoreHistory, numbers?.settled);

  // Models.
  const chains =
    (await read("model settings", () => {
      const settings = deps.modelSettings();
      return AI_MODEL_STAGES.map((modelStage) => {
        const remembered = progress?.fallbackActive?.[modelStage] ? progress.fallbackModelId?.[modelStage] : undefined;
        const disabledPrimary = deps.disabledPrimary(modelStage);
        return describeStageChainV1({
          stage: modelStage,
          effective: resolveEffectiveStageChainV1(modelStage, settings),
          ...(disabledPrimary ? { disabledPrimary } : {}),
          disabledBackups: deps.disabledBackups(modelStage),
          isProviderEnabled: deps.isModelProviderEnabled,
          ...(remembered ? { rememberedFallback: remembered } : {}),
        });
      });
    })) ?? [];

  const loops =
    progress && history
      ? ((await read("loop check", () =>
          findLoopPatternsV1({
            rounds,
            droppedLeftovers: history.droppedLeftovers,
            currentStage: progress.currentStage,
            now,
            rearmLineTimes: (chat?.messages ?? [])
              .filter((m) => m.text?.startsWith("_Auto-starting: owed implementation continuation"))
              .flatMap((m) => (m.at ? [m.at] : [])),
            reviews: scoreHistory,
            owedContinuation: !!progress.implRecovery,
            stopLevel: deps.stopLevel(),
            openCardButtons: decisions.flatMap((d) => d.options.map((o) => o.label)),
            ...(itemsLeft !== undefined ? { untickedItems: itemsLeft } : {}),
          })
        )) ?? [])
      : [];

  const stop = progress
    ? await read("stop reason", () => {
        const recent = scoreHistory.filter((entry) => entry.stage === reviewStage).slice(-3);
        const keyOf = (b: { id?: string; subject: string }): string => b.id ?? b.subject;
        const repeated =
          recent.length === 3
            ? (recent[2]!.blockers ?? [])
                .filter((b) => recent.slice(0, 2).every((entry) => entry.blockers?.some((other) => keyOf(other) === keyOf(b))))
                .map((b) => b.description ?? b.subject)
            : [];
        const running = !!liveness && /^(?:running|waiting for you, inside)/.test(liveness.verdict);
        const failedCheck = checks?.outcome === "failed" ? checks.failedCommands[0] : undefined;
        const ledger = deps.quotaLedger();
        const stageModels = new Set(chains.filter((c) => c.stage === stage).flatMap((c) => [c.primary, ...c.backups]));
        return buildStopReasonV1({
          now,
          ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
          rounds,
          running,
          died: liveness?.verdict === "died",
          status: progress.status,
          pausedReason: progress.pausedReason,
          escalation: progress.escalation,
          quotaPark: progress.quotaParkRecord,
          ...(progress.implRecovery
            ? { owedContinuation: { reason: progress.implRecovery.reason, ownerHold: progress.implRecovery.ownerHold?.cause } }
            : {}),
          scheduledRun: progress.scheduledRun,
          blockingCardTitles: decisions
            .filter((d) => isBlockingDecisionV1(d) || d.decisionKey.startsWith("ownerPlanDecision:"))
            .map((d) => d.whatHappened),
          quotaLedger: ledger.filter((entry) => stageModels.has(entry.modelId)),
          openPlanItems: itemsLeft,
          repeatedBlockers: repeated,
          reviewerAsksOwner: reviewText !== undefined && reviewAsksOwnerV1(reviewText, blockers, isOwnerDecisionBlockerV1),
          onlyHandOffsLeft: itemsLeft === 0 && !!numbers?.handOffs.length && blockers.length === 0,
          recordMismatches: cards.flatMap((card) => card.notes.filter((note) => /doesn't fit|out of date|is disabled/.test(note))),
          ownerGone: liveness?.verdict === "died" && liveness.evidence.includes("the process that owned the run is gone"),
          newerVersion: deps.newerVersion,
          failedCheckCommand: failedCheck,
          chains,
        });
      })
    : undefined;

  return {
    name: progress?.displayName ?? task.folderName,
    folderName: task.folderName,
    ...(progress ? { status: progress.status ?? "active", stage: STAGE_DISPLAY_NAMES[progress.currentStage] } : {}),
    unknown,
    ...(liveness ? { liveness } : {}),
    ...(stop ? { stop } : {}),
    cards,
    questions,
    loops,
    ...(numbers ? { numbers } : {}),
    ...(countChange ? { countChange } : {}),
    ...(countNow ? { countNow } : {}),
    ...(review ? { review } : {}),
    ...(coverage ? { coverage } : {}),
    ...(stuckScore ? { stuckScore } : {}),
    chains,
    lastRoundModels: compareLastRoundModelsV1(newest, chains),
    recentRounds: rounds.slice(-5).map(
      (r) =>
        `${r.startedAt} ${STAGE_DISPLAY_NAMES[r.stage]} ${r.mode ?? "round"}: ${r.state ?? "outcome not recorded"}; files changed: ${
          r.filesChanged ? r.filesChanged.length : "not recorded"
        }`
    ),
    droppedLeftovers: history?.droppedLeftovers ?? 0,
  };
}
