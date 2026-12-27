/**
 * v1f4 item 4 and 1.19.8 report item 11: a round's "Plan deviations: None." followed by one sentence of explanation was raised as
 * a plan-deviation card with "Approve plan deviation" recommended.
 */
import * as assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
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

// The sections of v1f3 runs 017, 021, 025 and 029 (.ensemble/2026-12-23_task_9/runs), as written.
const V1F3_SECTIONS = [
  [
    "None from the plan. Two choices differ from the review's suggested fixes:",
    "",
    "- **Failures in a separate bullet:** a failure counts against the command above it when it is in that command's own block of lines. In a new bullet it counts only if the bullet reads as a re-run or a bare result. Vetoing on every such bullet would have refused several truthful saved reports about other, wider runs. The catch is that a failed re-run described some other way in its own bullet is still missed, as it is today.",
    "- **Quoted text owning counts:** besides text that opens the line, text starting with a known command word (`make`, `npm`, `git` and so on) still owns its line's counts. This stops `make check` counts being lent to another command.",
    "",
    "One review suggestion is not taken. When Fast Forward uses up all its attempts with only test evidence missing, it still posts no card. Attempts can also run out because of blockers, and a card saying only test runs are missing would then mislead.",
  ],
  [
    "No new ones. The earlier choice about failures in a separate bullet stays, and the review accepted it. The earlier difference over which quoted text keeps its counts is now gone.",
    "",
    "The stricter rules can refuse a truthful report in two rare layouts:",
    "",
    "- A counts line that also quotes a non-command phrase with a space, such as `Files Changed`.",
    "- A command whose older failing run is listed after the newer passing one.",
  ],
  [
    "No new ones. The two stricter layouts from the last round are unchanged, and their cards are still open. A quoted result is now read like unquoted text, so a quoted failure mentioned in passing also counts as a failure.",
    "",
    "I left both non-blocking suggestions unchanged, as each behaves the same in 1.19.11:",
    "",
    "- **Indented `then ruff check src` line:** the plan also says indented lines belong to the command above, so changing this risks refusing truthful reports.",
    "- **Same command run in two folders:** reports have no settled way of naming the folder to tell the runs apart.",
  ],
  [
    "None from the plan. The two stricter layouts from the earlier round are unchanged, and their cards are still open.",
    "",
    "The fix differs from the review's suggestion in two ways:",
    "",
    "- **Test file names:** the review excluded results that name a test file. That would have let a quoted failing run naming its file still count, so these are read as results too.",
    "- **Command flags:** a span with a flag such as `--max-fail 2` stays a command, so custom runners outside the command-word list are not mistaken for results.",
    "",
    "One effect to know about: quoted code that states a count, such as an object with `passed` and `failed` fields, is now read as a result. A failure quoted that way refuses the report.",
  ],
].map((lines) => lines.join("\n"));

void describe("an introduction saying there is no deviation (v1f4 item 4)", () => {
  void it("v1f3's four sections raise no card", () => {
    for (const body of V1F3_SECTIONS) {
      assert.deepEqual(parsePlanDeviationsV1(withDeviations(body)), [], body);
    }
  });

  void it("a real departure, with or without an introduction, raises one card", () => {
    const departure = "- Used a helper instead of the named file.";
    for (const body of [
      departure,
      `One deviation:\n\n${departure}`,
      `None, but one thing changed:\n\n${departure}`,
      `None. However, one thing changed:\n\n${departure}`,
      `None. I changed one thing:\n\n${departure}`,
    ]) {
      assert.equal(parsePlanDeviationsV1(withDeviations(body)).length, 1, body);
    }
  });
});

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
      "No deviations from the plan.",
      "No deviations from the plan. Two notes:\n\n- Used a shorter test name.",
      "No new deviations from the approved plan.\n\n- The earlier card is still open.",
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

const fixture = (name: string): string =>
  readFileSync(path.join(process.cwd(), "src", "test", "fixtures", "f6-2026-12-26", name), "utf8");

void describe("item 1: plan deviations are read by their indentation", () => {
  void it("v1f5's section gives six deviations and none for the introducing line", () => {
    const deviations = parsePlanDeviationsV1(fixture("v1f5-apply-review-summary.md"));
    assert.equal(deviations.length, 6);
    assert.ok(!deviations.some((d) => d.problem.startsWith("Earlier rounds")));
    assert.equal(deviations.filter((d) => d.carriedOver).length, 4);
  });

  void it("chat2's 'Carried from the last round:' section gives seven", () => {
    const deviations = parsePlanDeviationsV1(fixture("chat2-apply-review-run.md"));
    assert.equal(deviations.length, 7);
    assert.equal(deviations.filter((d) => d.carriedOver).length, 4);
  });

  void it("keeps a real deviation and its detail sub-bullets together", () => {
    const deviations = parsePlanDeviationsV1(
      withDeviations("- The retry limit is 5 instead of 3.\n  - The API allows 5.\n  - The test says 5.")
    );
    assert.equal(deviations.length, 1);
    assert.match(deviations[0]!.problem, /retry limit is 5[\s\S]*API allows 5[\s\S]*test says 5/);
  });

  void it("keeps a title-only parent with its details as one deviation", () => {
    for (const title of ["**Extra row break:**", "Retry handling differs:"]) {
      const deviations = parsePlanDeviationsV1(
        withDeviations(`- ${title}\n  - A new row starts.\n  - The plan has no such rule.`)
      );
      assert.equal(deviations.length, 1, title);
      assert.ok(deviations[0]!.problem.startsWith(title), title);
      assert.match(deviations[0]!.problem, /A new row starts[\s\S]*no such rule/);
    }
  });

  void it("does not read a statement ending in a colon as carried over", () => {
    const deviations = parsePlanDeviationsV1(
      withDeviations("- The id is unchanged but the label differs:\n  - The label says Accept.\n  - The id says approve.")
    );
    assert.equal(deviations.length, 1);
    assert.equal(deviations[0]!.carriedOver, undefined);
  });

  void it("reads each sub-bullet under 'Other deviations:' as its own deviation", () => {
    const deviations = parsePlanDeviationsV1(
      withDeviations("- Other deviations:\n  - The cache was removed.\n  - The log was added.")
    );
    assert.deepEqual(
      deviations.map((d) => d.problem),
      ["The cache was removed.", "The log was added."]
    );
    assert.ok(deviations.every((d) => !d.carriedOver));
  });

  void it("never lets a 'none new' lead-in hide the deviations listed under it", () => {
    const listed = "  - `ship.ps1` says to check the Marketplace.\n  - The limit matcher accepts three words.";
    for (const leadIn of [
      "No new deviations. Earlier rounds' deviations are unchanged:",
      "None this round. Carried from the last round:",
      "None. Earlier rounds' deviations, unchanged:",
      "**No new deviations.** Earlier rounds' deviations, unchanged:",
      "None — carried over from earlier rounds:",
    ]) {
      const deviations = parsePlanDeviationsV1(withDeviations(`- ${leadIn}\n${listed}`));
      assert.equal(deviations.length, 2, leadIn);
      assert.ok(deviations.every((d) => d.carriedOver), leadIn);
    }
  });

  void it("keeps the bullets when a plain introduction lists earlier rounds' deviations", () => {
    const listed = "- `ship.ps1` says to check the Marketplace.\n- The limit matcher accepts three words.";
    for (const introduction of [
      "No new deviations. Earlier rounds' deviations are unchanged:",
      "None this round.\n\nEarlier rounds' deviations, unchanged:",
      "Carried from the last round:",
    ]) {
      const deviations = parsePlanDeviationsV1(withDeviations(`${introduction}\n\n${listed}`));
      assert.equal(deviations.length, 2, introduction);
      assert.ok(deviations.every((d) => d.carriedOver), introduction);
    }
  });

  void it("only the sentence directly above the bullets makes them earlier rounds' ones", () => {
    const notes = "- A counts line that quotes a phrase with a space is refused.\n- An older failing run is refused.";
    const body = [
      "No new deviations. Earlier rounds' deviations, unchanged: both cards are still open.",
      "",
      "Two side effects to know about:",
      "",
      notes,
    ].join("\n");
    assert.deepEqual(parsePlanDeviationsV1(withDeviations(body)), []);

    const deviations = parsePlanDeviationsV1(
      withDeviations(`Earlier rounds' deviations, unchanged: both cards are still open.\n\n${notes}`)
    );
    assert.deepEqual(deviations.map((d) => d.carriedOver), [undefined, undefined]);
  });

  void it("stops marking bullets as carried over when a later line introduces another list", () => {
    const earlier = "- The retry limit is 5 instead of the planned 3.";
    const added = "- The retry limit is 10 instead of the planned 3.";
    for (const between of ["\n\nNew this round:\n\n", "\nNew this round:\n", "\n\nAlso changed.\n\n"]) {
      const deviations = parsePlanDeviationsV1(
        withDeviations(`Earlier rounds' deviations, unchanged:\n\n${earlier}${between}${added}`)
      );
      assert.deepEqual(deviations.map((d) => d.carriedOver), [true, undefined], JSON.stringify(between));
    }
  });

  void it("after 'no new deviations', a later list of notes raises no card", () => {
    const body = [
      "No new deviations. Earlier rounds' deviations, unchanged:",
      "",
      "- The limit matcher accepts three words.",
      "",
      "Two side effects to know about:",
      "",
      "- An older failing run is refused.",
    ].join("\n");
    assert.deepEqual(
      parsePlanDeviationsV1(withDeviations(body)).map((d) => [d.problem, d.carriedOver]),
      [["The limit matcher accepts three words.", true]]
    );
  });

  void it("reads the sub-bullets of any other 'none' bullet, without marking them as carried over", () => {
    const deviations = parsePlanDeviationsV1(withDeviations("- None.\n  - The cache was removed."));
    assert.deepEqual(deviations.map((d) => [d.problem, d.carriedOver]), [["The cache was removed.", undefined]]);
  });

  void it("reads a 'none new' lead-in nested under another lead-in the same way", () => {
    const deviations = parsePlanDeviationsV1(
      withDeviations("- Other deviations:\n  - No new deviations. Carried from the last round:\n    - The log was added.")
    );
    assert.deepEqual(deviations.map((d) => [d.problem, d.carriedOver]), [["The log was added.", true]]);
  });

  void it("keeps a carried-over deviation with its own sub-bullets as one", () => {
    const deviations = parsePlanDeviationsV1(
      withDeviations("- Carried from the last round:\n  - The cache was removed.\n    - It was never read.")
    );
    assert.equal(deviations.length, 1);
    assert.equal(deviations[0]!.carriedOver, true);
    assert.match(deviations[0]!.problem, /cache was removed[\s\S]*never read/);
  });
});

