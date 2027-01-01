/**
 * f10 items 4 and 5: the plan and round prompts, and the places that set the plan-checklist flag.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

const read = (...parts: string[]): string => fs.readFileSync(path.join(process.cwd(), ...parts), "utf8");
const prompt = (name: string): string => read("resources", "prompts", name);

void describe("plan prompts write a Publish-only check once (f10 item 4)", () => {
  for (const name of ["create-plan.md", "apply-review.md", "create-implementation.md"]) {
    void it(`${name} forbids repeating it and drops a line that only points at an owner check`, () => {
      const text = prompt(name);
      assert.match(text, /only Publish can settle[^\n]*once/);
      assert.match(text, /[Nn]ever repeat|never repeats/);
      assert.match(text, /[Dd]rop a (?:plan )?line that only points at an owner check/);
    });
  }
});

void describe("round prompts keep unapplied suggestions out of Plan deviations (f10 item 5)", () => {
  for (const name of ["run-implementation.md", "apply-impl-review-code.md"]) {
    void it(`${name} names the Non-blocking suggestions section`, () => {
      const text = prompt(name);
      assert.match(text, /## Non-blocking suggestions/);
      assert.match(text, /never goes under `## Plan deviations`/);
    });
  }
});

void describe("the plan-checklist flag is set in one way (f10 item 4)", () => {
  const source = read("src", "commands", "reviewActions.ts");

  void it("all four places use the shared helper and withdraw the stale offer", () => {
    assert.equal(source.match(/checklistProgressUnreliable: true,/g)?.length, 1, "only the helper writes the flag");
    for (const latch of ["zeroChangeLatch", "breakerLatch", "unmergedLatch", "unrecordedLatch"]) {
      assert.match(source, new RegExp(`${latch}\\.apply\\(`), latch);
      assert.match(source, new RegExp(`await ${latch}\\.withdrawStaleOffer\\(\\)`), latch);
    }
  });

  void it("a card suppressed by a stop card raises no warning", () => {
    assert.equal(source.match(/reconcilePosted\.kind !== "posted"/g)?.length, 3);
    assert.equal(
      source.match(/reconcilePosted\.kind !== "posted" && reconcilePosted\.kind !== "suppressed-by-stop-card"/g)?.length,
      3
    );
  });
});
