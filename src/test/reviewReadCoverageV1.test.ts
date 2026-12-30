/**
 * The line beside a review's score says how many changed files the review was
 * given in full, never how many it read.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  readReviewReadCoverageV1,
  recordReviewFileAccessV1,
  recordReviewReadCoverageV1,
} from "../utils/moveOnSummaryLoaderV1";
import {
  countPackReviewCoverageV1,
  countReviewCoverageV1,
  formatReviewCoverageV1,
  parseReviewCoverageLineV1,
  type ReviewCoverageCountsV1,
} from "../utils/reviewScopeGapV1";
import { formatRoundOutcomeMessageV1 } from "../utils/roundLedgerV1";
import { describeReviewCoverageV1 } from "../utils/taskDiagnosisFactsV1";

const changed = Array.from({ length: 36 }, (_, index) => `src/f${index}.ts`);
const notInList = changed.slice(0, 11);
const dropped = changed.slice(11, 32);
const counts = countReviewCoverageV1(changed, notInList, dropped)!;

function endedLine(coverage: string | undefined): string {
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
    coverage
  );
}

void describe("how many changed files a review was given", () => {
  const canOpen =
    "given 4 of 36 changed files in full; 21 more were listed for it to open itself; 11 were not in its list";
  const cannotOpen =
    "given 4 of 36 changed files in full; the other 32 were not shown to it (21 dropped for size, 11 not in its list)";
  const unknown = "given 4 of 36 changed files in full; 21 dropped for size; 11 not in its list";

  void it("words the same counts for each kind of reviewer", () => {
    assert.equal(formatReviewCoverageV1(counts, true), canOpen);
    assert.equal(formatReviewCoverageV1(counts, false), cannotOpen);
    assert.equal(formatReviewCoverageV1(counts), unknown);
    for (const line of [canOpen, cannotOpen, unknown]) {
      assert.doesNotMatch(line, /\bread\b/);
      assert.ok(endedLine(line).includes(`score 9/10, ${line} · `), endedLine(line));
    }
  });

  void it("puts a file in the first group that applies and ignores files that did not change", () => {
    const overlapping = countReviewCoverageV1(
      changed,
      notInList,
      [...notInList.slice(0, 5), ...dropped, "docs/unchanged.md"],
      [...dropped.slice(0, 3), ...notInList.slice(0, 2)]
    );
    assert.deepEqual(overlapping, { changed: 36, notListed: 11, droppedForSize: 21, inPart: 0, full: 4 });
  });

  void it("counts files given in part on their own, never as not shown", () => {
    const partial = countReviewCoverageV1(changed, notInList, dropped.slice(0, 18), changed.slice(29, 32))!;
    assert.equal(
      formatReviewCoverageV1(partial, false),
      "given 4 of 36 changed files in full; 3 more in part; the other 29 were not shown to it (18 dropped for size, 11 not in its list)"
    );
    const onlyPartial = countReviewCoverageV1(["a.ts", "b.ts"], [], [], ["b.ts"])!;
    assert.equal(formatReviewCoverageV1(onlyPartial, false), "given 1 of 2 changed files in full; 1 more in part");
  });

  void it("counts a pack's note-only file as dropped for size and its excerpted file as in part", () => {
    const pack = {
      withheldRelPaths: [],
      omittedRelPaths: [],
      noteOnlyRelPaths: ["huge.ts"],
      partialRelPaths: ["excerpted.ts"],
    };
    const given = countPackReviewCoverageV1(["huge.ts", "excerpted.ts", "whole.ts"], [], pack)!;
    assert.deepEqual(given, { changed: 3, notListed: 0, droppedForSize: 1, inPart: 1, full: 1 });
    assert.equal(
      formatReviewCoverageV1(given),
      "given 1 of 3 changed files in full; 1 more in part; 1 dropped for size"
    );
    assert.deepEqual(
      countPackReviewCoverageV1(["huge.ts", "gone.ts", "kept.ts"], ["gone.ts"], { ...pack, withheldRelPaths: ["kept.ts"] }),
      { changed: 3, notListed: 2, droppedForSize: 1, inPart: 0, full: 0 }
    );
  });

  void it("says nothing but the score when every changed file was given in full", () => {
    assert.equal(countReviewCoverageV1(changed, [], []), undefined);
    assert.equal(countReviewCoverageV1(changed, ["docs/unchanged.md"], []), undefined);
    assert.match(endedLine(undefined), /score 9 · /);
    assert.doesNotMatch(endedLine(undefined), /changed files/);
  });

  void it("round-trips every form of the line to the Global Assistant with the same numbers", () => {
    const shapes: ReviewCoverageCountsV1[] = [
      counts,
      { changed: 36, notListed: 1, droppedForSize: 1, inPart: 1, full: 33 },
      { changed: 36, notListed: 0, droppedForSize: 36, inPart: 0, full: 0 },
      { changed: 36, notListed: 32, droppedForSize: 0, inPart: 0, full: 4 },
      { changed: 36, notListed: 0, droppedForSize: 0, inPart: 32, full: 4 },
    ];
    for (const shape of shapes) {
      for (const access of [true, false, undefined]) {
        const line = formatReviewCoverageV1(shape, access);
        assert.deepEqual(parseReviewCoverageLineV1(endedLine(line)), { full: shape.full, changed: 36, line });
        const coverage = describeReviewCoverageV1({ sessionRecord: line });
        assert.deepEqual(coverage, { read: shape.full, changed: 36, text: `the review was ${line}` });
      }
    }
  });

  void it("keeps the counts for the session and words them by who answered", () => {
    recordReviewReadCoverageV1("/t/coverage", "impl-high-review", counts);
    assert.equal(readReviewReadCoverageV1("/t/coverage", "impl-high-review"), unknown);
    recordReviewFileAccessV1("/t/coverage", "impl-high-review", true);
    assert.equal(readReviewReadCoverageV1("/t/coverage", "impl-high-review"), canOpen);
    recordReviewFileAccessV1("/t/coverage", "impl-high-review", false);
    assert.equal(readReviewReadCoverageV1("/t/coverage", "impl-high-review"), cannotOpen);
    recordReviewReadCoverageV1("/t/coverage", "impl-high-review", "full");
    assert.equal(readReviewReadCoverageV1("/t/coverage", "impl-high-review"), "full");
  });
});
