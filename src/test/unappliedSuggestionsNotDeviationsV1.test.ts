/**
 * f10 item 5: review suggestions a round chose not to apply raise no plan-deviation card.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { parsePlanDeviationsV1 } from "../utils/reviewReadiness";

const fixture = (name: string): string =>
  fs.readFileSync(path.join(process.cwd(), "src", "test", "fixtures", "f10-2026-12-31", name), "utf8");

const APPROVED = 'The plan says to keep the "one extra blocker or one open plan item" test passing unchanged.';

const section = (body: string): string => `## Plan deviations\n\n${body}\n`;
const LEAD_IN = "**Review suggestions not applied.** The review says the code follows the plan's wording.";
const LIST = "- **1:** narrowing it would depart from Step 5.\n- **2:** the plan chose this.\n- **3:** the label is the plan's exact wording.";

void describe("suggestions not applied are not deviations (f10 item 5)", () => {
  for (const run of ["021-claude-cli-impl.md", "024-claude-cli-impl.md"]) {
    void it(`replay ${run}: only the already approved, carried-over deviation is read`, () => {
      const cards = parsePlanDeviationsV1(fixture(run));
      // The approved one has its answered card already; the parser still returns it as carried over.
      assert.equal(cards.length, 1, cards.map((card) => card.rawContent).join("\n---\n"));
      assert.equal(cards[0]!.carriedOver, true);
      assert.ok(cards[0]!.rawContent?.startsWith(APPROVED));
    });
  }

  void it("raises no card for the list alone", () => {
    assert.deepEqual(parsePlanDeviationsV1(section(`${LEAD_IN}\n\n${LIST}`)), []);
  });

  for (const lead of ["Non-blocking suggestions not applied:", "The review's suggestions were not applied:"]) {
    void it(`does not raise cards for ${lead}`, () => {
      assert.deepEqual(parsePlanDeviationsV1(section(`${lead}\n\n${LIST}`)), []);
      assert.equal(parsePlanDeviationsV1(section(`${lead}\n\n${LIST}\n- The export writes CSV, not JSON.`)).length, 1);
    });
  }

  const REAL = "- I changed the export to write CSV.";
  const controls: readonly [string, string][] = [
    ["before the list", `${REAL}\n\n${LEAD_IN}\n\n${LIST}`],
    ["after the list, under its own lead-in", `${LEAD_IN}\n\n${LIST}\n\nDeviations this round:\n\n${REAL}`],
    ["inside the list", `${LEAD_IN}\n\n${LIST}\n${REAL}`],
    ["inside the list, in wording the change check does not know", `${LEAD_IN}\n\n${LIST}\n- The export writes CSV, not JSON.`],
    [
      "inside the list, a change that also quotes the plan's wording",
      `${LEAD_IN}\n\n${LIST}\n- I replaced the plan's exact wording on the button.`,
    ],
  ];
  for (const [name, body] of controls) {
    void it(`a real deviation ${name} still raises its card`, () => {
      const cards = parsePlanDeviationsV1(section(body));
      assert.equal(cards.length, 1, cards.map((card) => card.rawContent).join("\n---\n"));
      assert.match(cards[0]!.rawContent ?? "", /CSV|button/);
    });
  }

  void it("keeps every card when nothing says the suggestions were not applied", () => {
    assert.equal(parsePlanDeviationsV1(section(`Deviations:\n\n${LIST}`)).length, 3);
  });

  for (const lead of [
    "The code follows the plan with one exception:",
    "The code follows the plan, with two differences:",
    "The code follows the plan. One difference:",
    "The code follows the plan apart from this:",
    "The code follows the plan aside from this:",
    "Other than the item below, the code follows the plan:",
    "Save for the item below, the code follows the plan:",
    "Not all of the code follows the plan:",
    "The code follows the plan with one omission:",
    "Review suggestions not applied. The code follows the plan in most cases:",
  ]) {
    void it(`keeps a deviation after qualified lead-in: ${lead}`, () => {
      const cards = parsePlanDeviationsV1(section(`${lead}\n\n- The Windows path test was not done.`));
      assert.equal(cards.length, 1);
    });
  }
});
