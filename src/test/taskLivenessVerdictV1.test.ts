import * as assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import { setPidExistsCheckOverrideForTestV1 } from "../state/processLivenessClassifierV1";
import { setProcessStartTimeIoOverrideForTestV1 } from "../state/processStartTimeProbeV1";
import { setPidLivenessCheckOverrideForTestV1, type WorkAdmissionClaimInfoV1 } from "../state/workAdmissionV1";
import { resolveHostIdentityV1 } from "../state/hostIdentityV1";
import { buildDiagnosisRoundHistoryV1, type DiagnosisRoundV1 } from "../utils/diagnosisRoundHistoryV1";
import { taskLivenessVerdictV1, type LivenessInputsV1 } from "../utils/taskLivenessVerdictV1";
import type { RoundLedgerEntryV1 } from "../types/taskProgress";

const NOW = Date.parse("2026-11-05T12:00:00.000Z");
const ago = (minutes: number): number => NOW - minutes * 60_000;
const OWNER_PID = 111;
const DEAD_OWNER_PID = 222;
const CLI_PID = 333;
const GONE_CLI_PID = 444;

beforeEach(() => {
  setPidLivenessCheckOverrideForTestV1((pid) => (pid === DEAD_OWNER_PID ? "dead" : "alive"));
  setPidExistsCheckOverrideForTestV1((pid) => (pid === GONE_CLI_PID ? "gone" : "exists"));
  // No start time can be read, so a live owner stays "alive" and a live CLI is at worst unclear.
  setProcessStartTimeIoOverrideForTestV1({
    readFileUtf8Sync: () => undefined,
    execFileCapture: () => Promise.resolve(undefined),
  });
});

afterEach(() => {
  setPidLivenessCheckOverrideForTestV1(undefined);
  setPidExistsCheckOverrideForTestV1(undefined);
  setProcessStartTimeIoOverrideForTestV1(undefined);
});

async function claim(pid: number, hostId?: string): Promise<WorkAdmissionClaimInfoV1> {
  return {
    claimId: "c",
    purpose: "admission",
    ownerToken: "t",
    pid,
    processStartTime: ago(120),
    hostId: hostId ?? (await resolveHostIdentityV1()),
    commandId: "x",
    startedAt: new Date(ago(60)).toISOString(),
  };
}

const live = async (pid = OWNER_PID, processPid?: number): Promise<LivenessInputsV1["claims"]> => [
  {
    claim: await claim(pid),
    processes: processPid === undefined ? [] : [{ pid: processPid, processStartTime: ago(30) }],
    unconfirmedSpawns: 0,
  },
];

function inputs(extra: Partial<LivenessInputsV1>): LivenessInputsV1 {
  return {
    now: NOW,
    currentStage: "impl",
    currentPid: OWNER_PID,
    claims: [],
    operations: [],
    roundQuestionUnanswered: false,
    openCardTitles: [],
    openQuestionCount: 0,
    lastSignAt: ago(1),
    ...extra,
  };
}

const openRound: DiagnosisRoundV1 = {
  roundId: "r",
  stage: "impl",
  startedAt: new Date(ago(60)).toISOString(),
  state: "open",
  attemptIds: [],
  dispatch: [],
  source: "ledger",
};

const verdict = async (extra: Partial<LivenessInputsV1>): Promise<string> =>
  (await taskLivenessVerdictV1(inputs(extra))).verdict;

void describe("liveness verdict", () => {
  void it("waiting for you, inside a round", async () => {
    assert.strictEqual(
      await verdict({ claims: await live(), newestRound: openRound, roundQuestionUnanswered: true }),
      "waiting for you, inside a round"
    );
  });

  void it("running: a live owner with no recorded process and a recent sign", async () => {
    assert.strictEqual(await verdict({ claims: await live() }), "running");
  });

  void it("running but quiet: a live process with 40 minutes of silence", async () => {
    const result = await taskLivenessVerdictV1(inputs({ claims: await live(OWNER_PID, CLI_PID), lastSignAt: ago(40) }));
    assert.strictEqual(result.verdict, "running but quiet");
    assert.match(result.evidence.join(" "), /40 minutes[\s\S]*60 minutes/);
  });

  void it("a live owner with a dead process: finishing up, died, or can't tell", async () => {
    const claims = await live(OWNER_PID, GONE_CLI_PID);
    assert.strictEqual(await verdict({ claims, lastSignAt: ago(5) }), "running, finishing up");
    const died = await taskLivenessVerdictV1(inputs({ claims, lastSignAt: ago(15) }));
    assert.strictEqual(died.verdict, "died");
    assert.match(died.restart!, /Apply Current Stage Action[\s\S]*Release Stuck Admission Markers/);
    const unknown = await taskLivenessVerdictV1(inputs({ claims, lastSignAt: ago(15), currentPid: 999 }));
    assert.strictEqual(unknown.verdict, "can't tell");
    assert.match(unknown.evidence.join(" "), /Cancel Operation/);
  });

  void it("can't tell: another machine, or a round opened moments ago", async () => {
    const claims = [{ claim: await claim(OWNER_PID, "another-host"), processes: [], unconfirmedSpawns: 0 }];
    assert.strictEqual(await verdict({ claims }), "can't tell");
    const fresh = { ...openRound, startedAt: new Date(ago(2)).toISOString() };
    assert.strictEqual(await verdict({ newestRound: fresh }), "can't tell");
  });

  void it("died: the owner is gone, naming the open card after it", async () => {
    const result = await taskLivenessVerdictV1(
      inputs({ claims: await live(DEAD_OWNER_PID), newestRound: openRound, openCardTitles: ["Pick one"] })
    );
    assert.strictEqual(result.verdict, "died");
    assert.match(result.thenCard!, /Pick one/);
  });

  void it("died: an open round with nothing behind it", async () => {
    assert.strictEqual(await verdict({ newestRound: openRound }), "died");
  });

  void it("died: this window's own Publish Checks record with no run left", async () => {
    const result = await taskLivenessVerdictV1(inputs({ publishChecks: { outcome: "running", pid: OWNER_PID } }));
    assert.strictEqual(result.verdict, "died");
    assert.match(result.evidence.join(" "), /nothing is running them/);
  });

  void it("an open row with a matching Ended line isn't dead", async () => {
    assert.strictEqual(await verdict({ newestRound: openRound, endedEvidence: "an 'Ended' chat line" }), "stopped");
  });

  void it("a superseded open row gives stopped, or waiting when a card is open", async () => {
    const rows: RoundLedgerEntryV1[] = [
      { roundId: "old", stage: "impl", mode: "implementation", startedAt: new Date(ago(90)).toISOString(), state: "open", attemptIds: [] },
      { roundId: "new", stage: "impl", mode: "implementation", startedAt: new Date(ago(60)).toISOString(), state: "completed", attemptIds: [] },
    ];
    const newestRound = buildDiagnosisRoundHistoryV1({ ledger: rows, currentStage: "impl" }).rounds.at(-1)!;
    assert.strictEqual(await verdict({ newestRound }), "stopped");
    assert.strictEqual(await verdict({ newestRound, openCardTitles: ["Pick one"] }), "waiting for you");
  });

  void it("never reports died for a round known only by its dispatch file", async () => {
    const dispatchOnly: DiagnosisRoundV1 = { ...openRound, state: undefined, source: "dispatchOnly" };
    assert.strictEqual(await verdict({ newestRound: dispatchOnly }), "stopped");
  });
});
