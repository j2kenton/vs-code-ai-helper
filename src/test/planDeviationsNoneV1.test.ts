/**
 * 1.19.8 report item 11: a round's "Plan deviations: None." followed by one sentence of explanation was raised as
 * a plan-deviation card with "Approve plan deviation" recommended.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isNoDeviationStatementV1, parsePlanDeviationsV1 } from "../utils/reviewReadiness";

const ROUND_0457 = [
  "## Summary",
  "",
  "Made the January results send log only the top-3 submission ids.",
  "",
  "## Plan deviations",
  "",
  "None. The log-body change applies the task's privacy rule (\"collect and log as little personal data as possible\") and does not change what users receive.",
  "",
  "## Verification",
  "",
  "npx vitest run lib/competition/joke-of-the-year.test.ts: 22 passed, 0 failed.",
  "",
].join("\n");

function withDeviations(body: string): string {
  return `## Summary\n\nDone.\n\n## Plan deviations\n\n${body}\n\n## Verification\n\nok\n`;
}

void describe("plan deviations that say 'None' (1.19.8 item 11)", () => {
  void it("the 04:57 round's 'None.' plus explanation raises no card", () => {
    assert.deepEqual(parsePlanDeviationsV1(ROUND_0457), []);
  });

  void it("bare and explained 'None' forms raise no card", () => {
    for (const body of [
      "None",
      "None.",
      "- None.",
      "N/A",
      "No deviations.",
      "No plan deviations this round.",
      "None this round. The fix follows the review's suggestion.",
      "None — the rename only follows the plan's naming rule.",
      "**None.** Everything follows the plan.",
    ]) {
      assert.deepEqual(parsePlanDeviationsV1(withDeviations(body)), [], body);
    }
  });

  void it("a real deviation after 'None this round, but…' still raises one", () => {
    const items = parsePlanDeviationsV1(withDeviations("None this round, but the retry window moved from 24h to 48h to match the provider's limit."));
    assert.equal(items.length, 1);
    assert.equal(parsePlanDeviationsV1(withDeviations("None. However, the cache key now includes the locale.")).length, 1);
    assert.equal(parsePlanDeviationsV1(withDeviations("Moved the send to 09:00 instead of 08:00.")).length, 1);
    assert.equal(isNoDeviationStatementV1("None of the listed endpoints were kept; all moved to /v2."), false);
  });

  void it("PR #15 review item 1: 'None' followed by a description of a change keeps the card", () => {
    for (const body of [
      "None. I changed the retry limit from 3 to 5 instead of the planned 10.",
      "N/A; used Redis instead of the planned Postgres table.",
      "None. Used Redis rather than a Postgres table.",
      "None. The export step was skipped for now.",
      "None — the CSV export was deferred to the next task.",
      "No deviations. The cleanup job is not implemented yet.",
      "None this round. Swapped the queue library for the built-in one, which differs from the plan.",
    ]) {
      assert.equal(parsePlanDeviationsV1(withDeviations(body)).length, 1, body);
    }
  });

  void it("PR #15 review item 1: 'None' with an explanation that describes no change still raises no card", () => {
    assert.deepEqual(parsePlanDeviationsV1(ROUND_0457), []);
    for (const body of [
      "None. The fix follows the review's suggestion.",
      "None. Every step matches plan-final.md.",
      "N/A. Only tests were added this round.",
    ]) {
      assert.deepEqual(parsePlanDeviationsV1(withDeviations(body)), [], body);
    }
  });

  void it("PR #15 second review: 'None' followed by a statement that nothing changed raises no card", () => {
    for (const body of [
      "None. Implemented exactly as planned.",
      "None. Nothing deviates from the plan.",
      "None. All items in the plan were built.",
      "None. No step was skipped.",
      "None. Steps 43 and 44 now follow the plan wording, so the rejected deviations are gone.",
      "None this round. The earlier deviations stand, including the Step 12 hard stop, which is the open owner decision.",
      "None. The notes-only items (Steps 7 and 9) were not built, as instructed.",
    ]) {
      assert.deepEqual(parsePlanDeviationsV1(withDeviations(body)), [], body);
    }
  });

  void it("PR #15 second review: 'None' followed by a described action keeps the card", () => {
    for (const body of [
      "None. I changed the retry limit to 5.",
      "None. I used Redis for the cache.",
      "None. Removed the export step.",
      "None. We switched the queue to the built-in one.",
      "None. The import step was deferred to the next task.",
      "None. The CSV export is not implemented yet.",
      "None. The result is cached for an hour instead of the planned day.",
    ]) {
      assert.equal(parsePlanDeviationsV1(withDeviations(body)).length, 1, body);
    }
  });
});

