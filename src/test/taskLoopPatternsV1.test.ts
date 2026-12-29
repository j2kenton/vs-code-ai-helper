import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { buildDiagnosisRoundHistoryV1, type DiagnosisRoundV1 } from "../utils/diagnosisRoundHistoryV1";
import { findLoopPatternsV1, type LoopInputsV1 } from "../utils/taskLoopPatternsV1";

const NOW = Date.parse("2026-11-05T12:00:00.000Z");
const at = (minute: number): string => new Date(NOW - 180 * 60_000 + minute * 60_000).toISOString();

const round = (minute: number, extra: Partial<DiagnosisRoundV1> = {}): DiagnosisRoundV1 => ({
  roundId: String(minute),
  stage: "impl",
  mode: "implementation",
  startedAt: at(minute),
  endedAt: at(minute + 1),
  state: "completed",
  filesChanged: ["a.ts"],
  attemptIds: [],
  dispatch: [],
  source: "ledger",
  ...extra,
});

const review = (minute: number, score: number, blockerCount: number) => ({
  at: at(minute),
  stage: "impl" as const,
  score,
  blockerCount,
});

const find = (extra: Partial<LoopInputsV1>): ReturnType<typeof findLoopPatternsV1> =>
  findLoopPatternsV1({
    rounds: [],
    droppedLeftovers: 0,
    currentStage: "impl",
    now: NOW,
    rearmLineTimes: [],
    reviews: [],
    owedContinuation: false,
    stopLevel: 8,
    openCardButtons: [],
    ...extra,
  });
const names = (extra: Partial<LoopInputsV1>): string[] => find(extra).map((f) => f.pattern);

void describe("loop patterns", () => {
  const empty = { filesChanged: [] as string[] };

  void it("empty rounds: three, not two, and not when the change list is unknown", () => {
    const rounds = [round(1, empty), round(2, empty), round(3, empty)];
    assert.match(find({ rounds, untickedItems: 0 })[0]!.click, /Complete Stage & Move On/);
    assert.match(find({ rounds, untickedItems: 4 })[0]!.click, /AI Models/);
    assert.deepStrictEqual(names({ rounds: rounds.slice(1) }), []);
    assert.deepStrictEqual(names({ rounds: [rounds[0]!, rounds[1]!, round(3, { filesChanged: undefined })] }), []);
    assert.deepStrictEqual(names({ rounds: [rounds[0]!, rounds[1]!, round(3, { ...empty, source: "dispatchOnly" })] }), []);
  });

  void it("owed continuation: three continuation rounds or three re-arm lines in 3 hours", () => {
    const rounds = [1, 2, 3].map((m) => round(m, { mode: "continuation" }));
    assert.match(find({ rounds, owedContinuation: true })[0]!.click, /Pause Task[\s\S]*if Ensemble offers it/);
    assert.match(
      find({ rounds, owedContinuation: true, openCardButtons: ["Discard the owed report"] })[0]!.click,
      /'Discard the owed report' on its card\./
    );
    assert.deepStrictEqual(names({ rearmLineTimes: [at(1), at(2), at(3)] }), ["owed continuation"]);
    assert.deepStrictEqual(names({ rounds: rounds.slice(1), owedContinuation: true, rearmLineTimes: [at(1), at(2)] }), []);
  });

  void it("cancel overridden: re-armed within 15 seconds", () => {
    const cancelled = round(1, { state: "cancelled", endedAt: at(2) });
    const rearm = (seconds: number): DiagnosisRoundV1 =>
      round(2, { mode: "continuation", startedAt: new Date(Date.parse(at(2)) + seconds * 1000).toISOString() });
    assert.match(find({ rounds: [cancelled, rearm(5)] })[0]!.click, /Pause Task/);
    assert.deepStrictEqual(names({ rounds: [cancelled, rearm(60)] }), []);
  });

  void it("polish loop: two clean reviews each followed by edits", () => {
    const reviews = [review(1, 9, 0), review(10, 9, 0)];
    const applied = [round(2, { mode: "apply-review" }), round(11, { mode: "apply-review" })];
    assert.match(find({ reviews, rounds: applied })[0]!.click, /Pause Task.*Complete Stage & Move On/);
    assert.deepStrictEqual(names({ reviews, rounds: [applied[0]!] }), []);
  });

  void it("polish loop: not once the newest review has blockers, or its fix round changed nothing", () => {
    const reviews = [review(1, 9, 0), review(10, 9, 0)];
    const applied = [round(2, { mode: "apply-review" }), round(11, { mode: "apply-review" })];
    assert.deepStrictEqual(names({ reviews: [...reviews, review(20, 5, 3)], rounds: applied }), []);
    const newest = [...reviews, review(20, 9, 0)];
    assert.deepStrictEqual(names({ reviews: newest, rounds: applied }), ["polish loop"]);
    const idle = round(21, { mode: "apply-review", filesChanged: [] });
    assert.deepStrictEqual(names({ reviews: newest, rounds: [...applied, idle] }), []);
  });

  void it("oscillating score: the last six use at most two scores and still have blockers", () => {
    const reviews = [6, 7, 6, 7, 6, 7].map((score, i) => review(i * 10, score, 2));
    assert.match(find({ reviews })[0]!.click, /Review Pending Decision[\s\S]*Implement Actual Work/);
    const plan = reviews.map((r) => ({ ...r, stage: "plan-low-review" as const }));
    assert.match(find({ reviews: plan, currentStage: "plan-low-review" })[0]!.click, /Apply Review with AI/);
    assert.deepStrictEqual(names({ reviews: [...reviews.slice(1), review(70, 8, 2)] }), []);
  });

  void it("refused rounds: the last two ended rounds were refused or failed", () => {
    const rounds = [round(1, { state: "rejected" }), round(2, { state: "failed" })];
    const [found] = find({ rounds });
    assert.match(found!.click, /Apply Current Stage Action/);
    assert.strictEqual(found!.rounds, 2);
    assert.deepStrictEqual(names({ rounds: [rounds[0]!, round(2)] }), []);
  });

  void it("finds nothing in a healthy history with superseded leftovers", () => {
    const history = buildDiagnosisRoundHistoryV1({
      ledger: [
        { roundId: "a", stage: "impl", mode: "implementation", startedAt: at(1), state: "interrupted", attemptIds: [] },
        { roundId: "b", stage: "impl", mode: "implementation", startedAt: at(2), state: "interrupted", attemptIds: [] },
        { roundId: "c", stage: "impl", mode: "implementation", startedAt: at(3), state: "completed", attemptIds: [], outcome: { filesChanged: ["a"] } },
      ],
      currentStage: "impl",
    });
    assert.deepStrictEqual(names({ rounds: history.rounds, droppedLeftovers: history.droppedLeftovers }), []);
  });
});
