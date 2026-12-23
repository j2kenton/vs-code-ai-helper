/**
 * 1.19.8 report item 2: a High-Level Code Review wrote "Coverage is exactly 60/133 … 34 checked items remain
 * provisional" with `<!-- progress: 60/133 -->`, while the same round recorded 31 verifications (91/133 after it,
 * 3 provisional). Ensemble now brings the marker to the after-review count and names both numbers at the top.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  annotateReviewCoverageAfterRoundV1,
  COVERAGE_AFTER_REVIEW_MARKER_V1,
} from "../utils/reviewCoverageAfterRoundV1";
import { parseReviewProgress } from "../utils/reviewReadiness";

const REVIEW = [
  "# High-Level Code Review",
  "",
  "Readiness: 8/10",
  "",
  "Coverage is exactly **60/133**: 53 reviewer-verified items and 7 explicit exclusions. Another 34 checked items remain provisional.",
  "",
  "<!-- progress: 60/133 -->",
  "",
].join("\n");

const COUNTS = {
  before: { settled: 60, total: 133 },
  after: { settled: 91, total: 133 },
  verifiedThisRound: 31,
  provisionalAfter: 3,
};

void describe("review coverage after the round's own verifications (1.19.8 item 2)", () => {
  void it("the marker reads the after-review count, and the note names before and after", () => {
    const out = annotateReviewCoverageAfterRoundV1(REVIEW, COUNTS);
    assert.deepEqual(parseReviewProgress(out), { complete: 91, total: 133 });
    assert.match(out, /Coverage after this review: 91\/133\.\*\* It was 60\/133 before this review; this review verified 31 items\. Ticked items still provisional: 3\./);
    const lines = out.split("\n");
    assert.equal(lines[0], "# High-Level Code Review");
    assert.equal(lines[2], COVERAGE_AFTER_REVIEW_MARKER_V1, "the note sits right under the heading");
    assert.ok(out.includes("Coverage is exactly **60/133**"), "the reviewer's own words are kept");
  });

  void it("processing the review again replaces the note instead of stacking a second one", () => {
    const once = annotateReviewCoverageAfterRoundV1(REVIEW, COUNTS);
    const twice = annotateReviewCoverageAfterRoundV1(once, { ...COUNTS, after: { settled: 92, total: 133 }, verifiedThisRound: 32, provisionalAfter: 2 });
    assert.equal(twice.split(COVERAGE_AFTER_REVIEW_MARKER_V1).length - 1, 1);
    assert.equal((twice.match(/Coverage after this review/g) ?? []).length, 1);
    assert.deepEqual(parseReviewProgress(twice), { complete: 92, total: 133 });
  });

  void it("a round that verified nothing leaves the review untouched", () => {
    assert.equal(annotateReviewCoverageAfterRoundV1(REVIEW, { ...COUNTS, after: COUNTS.before, verifiedThisRound: 0 }), REVIEW);
  });

  void it("keeps CRLF line endings and adds a marker when the review had none", () => {
    const crlf = "Readiness: 9/10\r\n\r\nLooks good.\r\n";
    const out = annotateReviewCoverageAfterRoundV1(crlf, COUNTS);
    assert.ok(!/[^\r]\n/.test(out), "no bare LF introduced");
    assert.deepEqual(parseReviewProgress(out), { complete: 91, total: 133 });
    assert.ok(out.startsWith(COVERAGE_AFTER_REVIEW_MARKER_V1));
  });
});
