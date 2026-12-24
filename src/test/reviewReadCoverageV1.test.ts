/** v1 fixes item 3: a review that could not read every changed file says so beside its score. */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeReadCoverageV1 } from "../utils/reviewScopeGapV1";
import { formatRoundOutcomeMessageV1 } from "../utils/roundLedgerV1";

const changed = Array.from({ length: 34 }, (_, index) => `src/f${index}.ts`);

function endedLine(readCoverage: string | undefined): string {
  return formatRoundOutcomeMessageV1(
    {
      roundId: "r",
      intentId: "r",
      attemptIds: [],
      stage: "impl-low-review",
      mode: "review",
      startedAt: "2026-01-01T00:00:00.000Z",
      state: "completed",
      outcome: { score: 9 },
    } as never,
    undefined,
    undefined,
    undefined,
    readCoverage
  );
}

void describe("how many changed files a review read", () => {
  void it("counts 30 of 34 omitted, counts a file once, and ignores files that did not change", () => {
    assert.equal(describeReadCoverageV1(changed, [], changed.slice(0, 30)), "read 4 of 34 changed files");
    assert.equal(describeReadCoverageV1(changed, changed.slice(0, 5), changed.slice(0, 30)), "read 4 of 34 changed files");
    assert.equal(describeReadCoverageV1(changed, [], []), undefined);
    assert.equal(describeReadCoverageV1(changed, [], ["docs/unchanged.md"]), undefined);
  });

  void it("shows it beside the score on the ended line, and only the score with full coverage", () => {
    assert.match(endedLine("read 4 of 34 changed files"), /score 9\/10, read 4 of 34 changed files · /);
    assert.match(endedLine(undefined), /score 9 · /);
    assert.doesNotMatch(endedLine(undefined), /changed files/);
  });
});
