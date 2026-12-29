/**
 * Is a task's work really running? One verdict with its evidence, read-only: the only process
 * signal is the existing signal-0 existence check.
 */
import * as os from "os";
import { probeWorkAdmissionOwnerLivenessV1, type WorkAdmissionClaimInfoV1 } from "../state/workAdmissionV1";
import { classifyRecordedProcessesV1, type RecordedProcessIdentityV1 } from "../state/processLivenessClassifierV1";
import type { TaskStage } from "../types/taskProgress";
import type { DiagnosisRoundV1 } from "./diagnosisRoundHistoryV1";

export const QUIET_AFTER_MS_V1 = 20 * 60 * 1000;
export const DEAD_AFTER_MS_V1 = 10 * 60 * 1000;

export type LivenessVerdictKindV1 =
  | "waiting for you, inside a round"
  | "running"
  | "running but quiet"
  | "running, finishing up"
  | "can't tell"
  | "died"
  | "waiting for you"
  | "stopped";

export interface LivenessClaimV1 {
  readonly claim: WorkAdmissionClaimInfoV1 | undefined;
  readonly processes: readonly RecordedProcessIdentityV1[];
  /** Processes still being started, not yet recorded. */
  readonly unconfirmedSpawns: number;
}

export interface LivenessInputsV1 {
  readonly now: number;
  readonly currentStage: TaskStage;
  /** This window's process id: only for its own claim are the open operations known. */
  readonly currentPid: number;
  readonly claims: readonly LivenessClaimV1[];
  /** The task's running operations, as this window sees them. */
  readonly operations: readonly { readonly label: string; readonly waitingForUser: boolean }[];
  readonly publishChecks?: { readonly outcome: string; readonly pid?: number; readonly hostname?: string };
  readonly newestRound?: DiagnosisRoundV1;
  readonly lastSignAt?: number;
  readonly roundQuestionUnanswered: boolean;
  readonly openCardTitles: readonly string[];
  readonly openQuestionCount: number;
  /** An "Ended" chat line or a later run file shows the newest round really ended. */
  readonly endedEvidence?: string;
}

export interface LivenessVerdictV1 {
  readonly verdict: LivenessVerdictKindV1;
  readonly evidence: readonly string[];
  readonly restart?: string;
  /** With "died" and an open card: what to say about the card, after the death. */
  readonly thenCard?: string;
}

const RESTART_V1 =
  "Restart with 'Apply Current Stage Action'. If Ensemble refuses because the old run still holds the task, run 'Release Stuck Admission Markers' first.";

const minutesV1 = (ms: number): number => Math.max(0, Math.round(ms / 60_000));

export async function taskLivenessVerdictV1(input: LivenessInputsV1): Promise<LivenessVerdictV1> {
  const probed = await Promise.all(
    input.claims.map(async (entry) => {
      const liveness = await probeWorkAdmissionOwnerLivenessV1(entry.claim);
      const states = liveness.kind === "sameHostAlive" ? await classifyRecordedProcessesV1(entry.processes, input.now) : [];
      return { ...entry, liveness, states };
    })
  );
  const alive = probed.filter((entry) => entry.liveness.kind === "sameHostAlive");
  const liveOwner = alive.length > 0 || input.operations.length > 0;
  const sinceSign = input.lastSignAt === undefined ? undefined : input.now - input.lastSignAt;
  const signText = sinceSign === undefined ? "no recorded sign" : `last recorded sign ${minutesV1(sinceSign)} minutes ago`;
  const states = alive.flatMap((entry) => entry.states);
  const unconfirmed = alive.reduce((sum, entry) => sum + entry.unconfirmedSpawns, 0);
  const processEnded = states.length > 0 && states.every((state) => state === "gone") && unconfirmed === 0;
  const processText =
    states.length === 0 && unconfirmed === 0
      ? "model process not recorded"
      : states.includes("alive")
        ? "model process is alive"
        : processEnded
          ? "model process has ended"
          : "model process state is unclear";

  const waitingOperation = input.operations.find((op) => op.waitingForUser);
  if (input.roundQuestionUnanswered || waitingOperation) {
    return {
      verdict: "waiting for you, inside a round",
      evidence: [
        input.roundQuestionUnanswered
          ? "the newest round asked a question that is still unanswered"
          : `"${waitingOperation!.label}" is waiting for your answer`,
      ],
    };
  }
  if (liveOwner && !processEnded) {
    const owner = input.operations.length > 0 ? `operation "${input.operations[0]!.label}" is running` : "the run's owner is alive";
    if (sinceSign === undefined || sinceSign >= QUIET_AFTER_MS_V1) {
      return {
        verdict: "running but quiet",
        evidence: [
          owner,
          signText,
          processText,
          "this can be normal because output isn't saved while a model works; a CLI run is stopped at 60 minutes",
        ],
      };
    }
    return { verdict: "running", evidence: [owner, signText, processText] };
  }
  if (liveOwner) {
    if (sinceSign !== undefined && sinceSign < DEAD_AFTER_MS_V1) {
      return { verdict: "running, finishing up", evidence: ["the model process has ended", signText] };
    }
    const noOperationOpen =
      input.operations.length === 0 && alive.every((entry) => entry.claim?.pid === input.currentPid);
    if (noOperationOpen) {
      return {
        verdict: "died",
        evidence: ["the model process is gone", "this window has no operation open for the task", signText],
        restart: RESTART_V1,
        ...cardAfterV1(input),
      };
    }
    return {
      verdict: "can't tell",
      evidence: [
        "the model's process ended but the round isn't closed",
        signText,
        "if this is unchanged 10 minutes from now, treat it as dead: 'Cancel Operation', then run the stage again",
      ],
    };
  }

  const inconclusive = probed.find((entry) =>
    ["foreignHost", "indeterminate", "corrupt"].includes(entry.liveness.kind)
  );
  if (inconclusive) {
    return {
      verdict: "can't tell",
      evidence: [
        inconclusive.liveness.kind === "foreignHost"
          ? "the run belongs to another machine"
          : "the check of the run's owner was inconclusive",
      ],
    };
  }
  const checksRunning = input.publishChecks?.outcome === "running" ? input.publishChecks : undefined;
  let checksState: "gone" | "unclear" | undefined;
  if (checksRunning?.pid !== undefined) {
    if (checksRunning.hostname !== undefined && checksRunning.hostname !== os.hostname()) {
      return { verdict: "can't tell", evidence: ["Publish Checks are recorded as running on another machine"] };
    }
    // This window's own record with no operation open was left behind, as `recoverAbandonedPublishChecksRunV1` reads it.
    if (checksRunning.pid === input.currentPid && input.operations.length === 0) {
      checksState = "gone";
    } else {
      const [state] = await classifyRecordedProcessesV1(
        [{ pid: checksRunning.pid, processStartTime: Number.NaN }],
        input.now
      );
      checksState = state === "gone" ? "gone" : "unclear";
    }
  }
  const round = input.newestRound;
  const roundOpen = (round?.state === "scheduled" || round?.state === "open") && !input.endedEvidence;
  const ownerGone = probed.some((entry) => entry.liveness.kind === "sameHostDead");
  if (!ownerGone && checksState === "unclear") {
    return { verdict: "can't tell", evidence: ["Publish Checks are recorded as running and their process could not be confirmed"] };
  }
  if (!ownerGone && checksState !== "gone" && roundOpen && input.now - Date.parse(round.startedAt) < DEAD_AFTER_MS_V1) {
    return { verdict: "can't tell", evidence: ["a round was opened under 10 minutes ago with nothing behind it yet"] };
  }
  const rowDead = roundOpen && round.stage === input.currentStage;
  if (ownerGone || checksState === "gone" || rowDead) {
    return {
      verdict: "died",
      evidence: [
        ...(ownerGone ? ["the process that owned the run is gone"] : []),
        ...(checksState === "gone" ? ["Publish Checks are recorded as running but nothing is running them"] : []),
        ...(rowDead ? [`the newest round (started ${round.startedAt}) is still ${round.state} with nothing running behind it`] : []),
        signText,
      ],
      restart: RESTART_V1,
      ...cardAfterV1(input),
    };
  }
  const ended = input.endedEvidence ? [`the newest round ended (${input.endedEvidence}); only its record was left open`] : [];
  if (input.openCardTitles.length > 0 || input.openQuestionCount > 0) {
    return {
      verdict: "waiting for you",
      evidence: [
        "no work is running",
        ...input.openCardTitles.map((title) => `open card: ${title}`),
        ...(input.openQuestionCount > 0 ? [`${input.openQuestionCount} unanswered question(s)`] : []),
        ...ended,
      ],
    };
  }
  return { verdict: "stopped", evidence: ["nothing is running and nothing is open", ...ended] };
}

function cardAfterV1(input: LivenessInputsV1): { thenCard?: string } {
  return input.openCardTitles.length > 0 ? { thenCard: `then the open card: ${input.openCardTitles.join("; ")}` } : {};
}
