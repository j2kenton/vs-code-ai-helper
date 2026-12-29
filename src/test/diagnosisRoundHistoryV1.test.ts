import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RoundLedgerEntryV1 } from "../types/taskProgress";
import { buildDiagnosisRoundHistoryV1, type DiagnosisDispatchFileV1 } from "../utils/diagnosisRoundHistoryV1";

const at = (time: string): string => `2026-11-05T${time}:00.000Z`;

function row(roundId: string, started: string, extra: Partial<RoundLedgerEntryV1> = {}): RoundLedgerEntryV1 {
  return { roundId, stage: "impl", mode: "implementation", startedAt: at(started), state: "completed", attemptIds: [], ...extra };
}

const ids = (input: Parameters<typeof buildDiagnosisRoundHistoryV1>[0]): string[] =>
  buildDiagnosisRoundHistoryV1(input).rounds.map((round) => round.roundId);

const file = (capturedAt: string, extra: Partial<DiagnosisDispatchFileV1> = {}): DiagnosisDispatchFileV1 => ({
  fileName: `dispatch-model-chain-${capturedAt}`,
  capturedAt: at(capturedAt),
  stage: "impl",
  modelId: "claude-cli:opus",
  ...extra,
});

void describe("diagnosis round history", () => {
  void it("drops an open leftover from an earlier stage", () => {
    const history = buildDiagnosisRoundHistoryV1({
      ledger: [row("old", "08:00", { state: "open", stage: "plan", operationId: "a" })],
      currentStage: "impl",
    });
    assert.deepStrictEqual(history, { rounds: [], droppedLeftovers: 1 });
  });

  void it("drops a leftover closed two hours late after later rounds ran", () => {
    assert.deepStrictEqual(
      ids({
        ledger: [
          row("late", "08:00", { state: "interrupted", endedAt: at("11:00") }),
          row("real", "09:00", { operationId: "b" }),
        ],
        currentStage: "impl",
      }),
      ["real"]
    );
  });

  void it("keeps a row when the later round was only refused", () => {
    assert.deepStrictEqual(
      ids({
        ledger: [row("open", "08:00", { state: "interrupted" }), row("refused", "09:00", { state: "rejected" })],
        currentStage: "impl",
      }),
      ["open", "refused"]
    );
  });

  void it("never drops a live row", () => {
    assert.deepStrictEqual(
      ids({
        ledger: [row("live", "08:00", { state: "open", stage: "plan", operationId: "a" }), row("real", "09:00")],
        currentStage: "impl",
        liveOperationIds: new Set(["a"]),
      }),
      ["live", "real"]
    );
  });

  void it("keeps a completed row with no operation id", () => {
    assert.deepStrictEqual(ids({ ledger: [row("a", "08:00"), row("b", "09:00")], currentStage: "impl" }), ["a", "b"]);
  });

  void it("orders by start, so a row closed late is not the last round", () => {
    assert.deepStrictEqual(
      ids({
        ledger: [row("later", "09:00", { state: "failed", endedAt: at("09:10") }), row("closedLate", "08:00", { endedAt: at("12:00") })],
        currentStage: "impl",
      }),
      ["closedLate", "later"]
    );
  });

  void it("makes a plan fix with only a dispatch file the last round, past a leftover plan row", () => {
    const history = buildDiagnosisRoundHistoryV1({
      ledger: [row("leftover", "08:00", { state: "open", stage: "plan", operationId: "a" })],
      currentStage: "plan",
      dispatchFiles: [file("09:00", { stage: "plan", operationId: "fix", attemptId: "f1" })],
    });
    assert.strictEqual(history.droppedLeftovers, 1);
    assert.strictEqual(history.rounds.length, 1);
    const last = history.rounds[0]!;
    assert.strictEqual(last.source, "dispatchOnly");
    assert.strictEqual(last.state, undefined);
    assert.strictEqual(last.filesChanged, undefined);
    assert.strictEqual(last.dispatch[0]!.modelId, "claude-cli:opus");
  });

  void it("joins an Apply Review row with no operation id and its impl dispatch file into one round", () => {
    const history = buildDiagnosisRoundHistoryV1({
      ledger: [row("apply", "08:00", { stage: "impl-high-review", mode: "apply-review", state: "open" })],
      currentStage: "impl-high-review",
      dispatchFiles: [file("08:01", { operationId: "x", attemptId: "y" })],
    });
    assert.strictEqual(history.rounds.length, 1);
    assert.strictEqual(history.rounds[0]!.roundId, "apply");
    assert.strictEqual(history.rounds[0]!.dispatch.length, 1);
    assert.strictEqual(history.rounds[0]!.dispatchMatchedByTime, true);
  });
});
