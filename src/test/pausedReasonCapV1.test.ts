/**
 * bugs10 item 6: a long pause reason made the task unopenable. `pauseTaskWithReason` saved the providers' full
 * error texts (2,492 characters on 2026-11-26) and the loader refuses a `pausedReason` over 2,000 characters.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeTaskProgressTextV1 } from "../services/taskProgressDecoderV1";
import { pauseTaskWithReason } from "../utils/taskProgressTransforms";
import { PAUSED_REASON_MAX_CHARS_V1, capPausedReasonV1 } from "../utils/pausedReasonCapV1";
import type { TaskProgress } from "../types/taskProgress";

const BASE = {
  taskFolder: "2026-11-25_task_1",
  currentStage: "impl",
  createdAt: "2026-11-25T10:00:00.000Z",
  updatedAt: "2026-11-26T11:30:00.000Z",
};

function decodeBase(): TaskProgress {
  const decoded = decodeTaskProgressTextV1(JSON.stringify(BASE));
  assert.ok(decoded.ok, decoded.ok ? "" : decoded.reason);
  return decoded.decoded.progress;
}

void describe("pausedReason length (bugs10 item 6)", () => {
  void it("pauseTaskWithReason given a 5,000-character reason writes at most 2,000, and the result decodes ok", () => {
    const reason = `Every model in the chain failed: ${"quota exceeded for this account. ".repeat(200)}`.slice(0, 5000);
    assert.equal(reason.length, 5000);
    const paused = pauseTaskWithReason(decodeBase(), reason);
    assert.ok(paused.pausedReason !== undefined);
    assert.ok(paused.pausedReason.length <= PAUSED_REASON_MAX_CHARS_V1, `wrote ${paused.pausedReason.length}`);
    assert.ok(paused.pausedReason.startsWith("Every model in the chain failed: "), "the start of the reason is kept");
    assert.ok(paused.pausedReason.endsWith("…"));
    const roundTrip = decodeTaskProgressTextV1(JSON.stringify(paused));
    assert.equal(roundTrip.ok, true, roundTrip.ok ? "" : roundTrip.reason);
  });

  void it("a short reason is written unchanged", () => {
    assert.equal(pauseTaskWithReason(decodeBase(), "Quota reached.").pausedReason, "Quota reached.");
    assert.equal(capPausedReasonV1("x".repeat(PAUSED_REASON_MAX_CHARS_V1)), "x".repeat(PAUSED_REASON_MAX_CHARS_V1));
  });

  void it("the decoder trims a 2,492-character pausedReason to the limit instead of refusing the task", () => {
    const long = "a".repeat(2492);
    const decoded = decodeTaskProgressTextV1(JSON.stringify({ ...BASE, status: "paused", pausedReason: long }));
    assert.equal(decoded.ok, true, decoded.ok ? "" : decoded.reason);
    if (!decoded.ok) {return;}
    const reason = decoded.decoded.progress.pausedReason ?? "";
    assert.equal(reason.length, PAUSED_REASON_MAX_CHARS_V1);
    assert.ok(reason.startsWith("aaaa") && reason.endsWith("…"));
  });

  void it("an empty or non-string pausedReason still fails as before", () => {
    for (const value of ["", 42]) {
      const decoded = decodeTaskProgressTextV1(JSON.stringify({ ...BASE, status: "paused", pausedReason: value }));
      assert.equal(decoded.ok, false);
      if (!decoded.ok) {assert.equal(decoded.code, "invalidFieldValue");}
    }
  });
});
