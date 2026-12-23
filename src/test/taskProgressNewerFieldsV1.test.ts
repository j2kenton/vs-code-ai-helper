/**
 * bugs10 item 10: tasks touched by the 1.19.0–1.19.7 pre-releases carry eight fields this loader does not know.
 * The loader now drops exactly those before validation; any other unknown property still fails as before.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decodeTaskProgressTextV1 } from "../services/taskProgressDecoderV1";
import { stripKnownNewerVersionFieldsV1 } from "../services/taskProgressNewerFieldsV1";

const BASE = {
  ensembleProgressVersion: 1,
  taskFolder: "2026-11-25_task_1",
  currentStage: "impl",
  createdAt: "2026-11-25T10:00:00.000Z",
  updatedAt: "2026-11-26T11:30:00.000Z",
};

function ledgerEntry(extra: Record<string, unknown> = {}, outcomeExtra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    roundId: "round-1",
    attemptIds: ["round-1"],
    stage: "impl",
    mode: "implementation",
    startedAt: "2026-11-26T17:37:00.000Z",
    endedAt: "2026-11-26T17:54:00.000Z",
    state: "completed",
    outcome: { filesChanged: ["apps/server/src/processor.ts"], ...outcomeExtra },
    ...extra,
  };
}

function evidenceEntry(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    planRevision: "b".repeat(64),
    itemKey: "step 10b: compare expires_at with a typed date",
    itemText: "Step 10b: Compare expires_at with a typed date",
    claims: [{ source: "retroactive", at: "2026-11-26T17:54:00.000Z", roundId: "round-1", evidence: "built" }],
    ...extra,
  };
}

/** A 1.19.x-shaped task file with all eight newer fields. */
function newerTaskFile(): Record<string, unknown> {
  return {
    ...BASE,
    roundLedger: [
      ledgerEntry(
        { fastForwardStampedV1: true, fastForwardRunV1: { sessionId: "ff-1", attemptNumber: 2, maxAttempts: 30 } },
        {
          processStartedAt: "2026-11-26T17:37:02.000Z",
          processEndedAt: "2026-11-26T17:53:58.000Z",
          attributedFiles: ["apps/server/src/processor.ts"],
        }
      ),
    ],
    planItemEvidence: [evidenceEntry({ itemContentHash: "c".repeat(64), itemOccurrence: 1, itemNested: false })],
  };
}

void describe("fields written by a newer Ensemble (bugs10 item 10)", () => {
  void it("a 1.19.x task file with all eight fields decodes ok, and those fields are absent from the result", () => {
    const decoded = decodeTaskProgressTextV1(JSON.stringify(newerTaskFile(), null, 2));
    assert.equal(decoded.ok, true, decoded.ok ? "" : decoded.reason);
    if (!decoded.ok) {return;}
    const progress = decoded.decoded.progress;
    const entry = (progress.roundLedger ?? [])[0] as unknown as Record<string, unknown>;
    assert.ok(entry);
    for (const field of ["fastForwardStampedV1", "fastForwardRunV1"]) {assert.ok(!(field in entry), field);}
    const outcome = entry["outcome"] as Record<string, unknown>;
    for (const field of ["processStartedAt", "processEndedAt", "attributedFiles"]) {assert.ok(!(field in outcome), field);}
    assert.deepEqual(outcome["filesChanged"], ["apps/server/src/processor.ts"], "known fields are kept");
    const evidence = (progress.planItemEvidence ?? [])[0] as unknown as Record<string, unknown>;
    assert.ok(evidence);
    for (const field of ["itemContentHash", "itemOccurrence", "itemNested"]) {assert.ok(!(field in evidence), field);}
    assert.equal(evidence["itemText"], "Step 10b: Compare expires_at with a typed date");
  });

  void it("a different unknown property still fails exactly as before", () => {
    const withOther = (doc: Record<string, unknown>): string => JSON.stringify(doc);
    const ledgerOther = decodeTaskProgressTextV1(withOther({ ...BASE, roundLedger: [ledgerEntry({ someFutureField: 1 })] }));
    const outcomeOther = decodeTaskProgressTextV1(withOther({ ...BASE, roundLedger: [ledgerEntry({}, { someFutureField: 1 })] }));
    const evidenceOther = decodeTaskProgressTextV1(withOther({ ...BASE, planItemEvidence: [evidenceEntry({ someFutureField: 1 })] }));
    for (const result of [ledgerOther, outcomeOther, evidenceOther]) {
      assert.equal(result.ok, false);
      if (!result.ok) {assert.equal(result.code, "invalidFieldValue");}
    }
    // Even next to the known newer fields.
    const mixed = newerTaskFile();
    (mixed["planItemEvidence"] as Record<string, unknown>[])[0]!["someFutureField"] = 1;
    const mixedResult = decodeTaskProgressTextV1(JSON.stringify(mixed));
    assert.equal(mixedResult.ok, false);
  });

  void it("the stripper names each field it removed once, and touches nothing else", () => {
    const doc = newerTaskFile();
    (doc["roundLedger"] as unknown[]).push(ledgerEntry({ fastForwardStampedV1: false }));
    const removed = stripKnownNewerVersionFieldsV1(doc);
    assert.deepEqual(removed, [
      "planItemEvidence[].itemContentHash",
      "planItemEvidence[].itemNested",
      "planItemEvidence[].itemOccurrence",
      "roundLedger[].fastForwardRunV1",
      "roundLedger[].fastForwardStampedV1",
      "roundLedger[].outcome.attributedFiles",
      "roundLedger[].outcome.processEndedAt",
      "roundLedger[].outcome.processStartedAt",
    ]);
    assert.deepEqual(stripKnownNewerVersionFieldsV1({ ...BASE }), []);
  });
});
