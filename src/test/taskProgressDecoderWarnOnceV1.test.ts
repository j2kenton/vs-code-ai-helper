/**
 * PR #15 review item 5: the decoder's warnings for newer-version fields (bugs10 item 10) and an over-long
 * pausedReason (bugs10 item 6) are logged once per task, not on every read until the task is saved again.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { __resetTaskProgressDecoderWarningsForTestV1, decodeTaskProgressTextV1 } from "../services/taskProgressDecoderV1";

const BASE = {
  ensembleProgressVersion: 1,
  taskFolder: "2026-11-25_task_1",
  currentStage: "impl",
  createdAt: "2026-11-25T10:00:00.000Z",
  updatedAt: "2026-11-26T11:30:00.000Z",
};

const WITH_NEWER_FIELD = {
  ...BASE,
  roundLedger: [
    {
      roundId: "round-1",
      attemptIds: ["round-1"],
      stage: "impl",
      mode: "implementation",
      startedAt: "2026-11-26T17:37:00.000Z",
      endedAt: "2026-11-26T17:54:00.000Z",
      state: "completed",
      outcome: { filesChanged: ["a.ts"] },
      fastForwardStampedV1: true,
    },
  ],
};

function captureWarnings(t: import("node:test").TestContext): string[] {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: unknown) => {
    warnings.push(String(message));
  });
  return warnings;
}

void describe("decoder load warnings are logged once per task (PR #15 review item 5)", () => {
  void it("reading the same task with a newer-version field three times logs one line", (t) => {
    __resetTaskProgressDecoderWarningsForTestV1();
    const warnings = captureWarnings(t);
    for (let i = 0; i < 3; i++) {
      assert.equal(decodeTaskProgressTextV1(JSON.stringify(WITH_NEWER_FIELD)).ok, true);
    }
    assert.equal(warnings.filter((w) => w.includes("fields written by a newer Ensemble")).length, 1);
    assert.match(warnings[0] ?? "", /2026-11-25_task_1: ignored 1 fields/);
  });

  void it("another task still gets its own line", (t) => {
    __resetTaskProgressDecoderWarningsForTestV1();
    const warnings = captureWarnings(t);
    decodeTaskProgressTextV1(JSON.stringify(WITH_NEWER_FIELD));
    decodeTaskProgressTextV1(JSON.stringify({ ...WITH_NEWER_FIELD, taskFolder: "2026-12-10_task_3" }));
    assert.equal(warnings.length, 2);
  });

  void it("an over-long pausedReason is reported once per task, naming the task", (t) => {
    __resetTaskProgressDecoderWarningsForTestV1();
    const warnings = captureWarnings(t);
    const text = JSON.stringify({ ...BASE, status: "paused", pausedReason: "a".repeat(2492) });
    for (let i = 0; i < 3; i++) {
      assert.equal(decodeTaskProgressTextV1(text).ok, true);
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /2026-11-25_task_1: pausedReason was 2492 characters; trimmed to 2000\./);
  });
});
