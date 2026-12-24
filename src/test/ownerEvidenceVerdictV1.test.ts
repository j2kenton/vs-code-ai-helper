/**
 * bugs4 item 19 / Step 27: the prompt label, the carried review verdict and the contradiction flag.
 * Fixture text is paraphrased from task.md item 19.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  detectOwnerEvidenceContradictionV1,
  formatOwnerEvidenceContradictionLineV1,
  formatOwnerEvidenceVerdictForRoundV1,
  OWNER_EVIDENCE_VERBS_V1,
  readOwnerEvidenceVerdictV1,
} from "../utils/ownerEvidenceVerdictV1";
import { USER_REQUEST_SOURCE_LABEL_V1 } from "../utils/userRequestLabelV1";

const SATISFIED_REVIEW = [
  "Readiness: 8/10",
  "",
  "## Summary verdict",
  "task.md now satisfies the owner-preservation prerequisite (section 3, Owner decision 2026-10-30).",
  "",
  "<!-- blockers:start -->",
  "- [completion] [task-fixable] Step 10 is unbuilt",
  "<!-- blockers:end -->",
].join("\n");

const UNMET_REVIEW = [
  "Readiness: 6/10",
  "<!-- blockers:start -->",
  "- [completion] [environmental] Owner evidence needed: selected historical export source key recorded in task.md before Step 10",
  "<!-- blockers:end -->",
].join("\n");

const CONTRADICTING_SUMMARY = [
  "## Files Changed",
  "None.",
  "task.md still has no owner-selected export source and version. The owner decision in the task description names the key and versions, but task.md does not record them, so I did not start Step 10.",
].join("\n");

void describe("prompt label (item 19)", () => {
  void it("says the User Request section is the current task.md and that it wins over the plan's present-tense claims", () => {
    assert.match(USER_REQUEST_SOURCE_LABEL_V1, /current contents of `task\.md`, read at dispatch time/);
    assert.match(USER_REQUEST_SOURCE_LABEL_V1, /this text is newer and wins/);
  });
});

void describe("carried verdict on an owner-evidence blocker", () => {
  void it("a satisfied verdict is carried and tells the round the plan's gate wording is superseded", () => {
    assert.equal(readOwnerEvidenceVerdictV1(SATISFIED_REVIEW)?.state, "satisfied");
    const block = formatOwnerEvidenceVerdictForRoundV1(SATISFIED_REVIEW);
    assert.match(block, /owner evidence: satisfied/);
    assert.match(block, /superseded/);
    assert.match(block, /section 3/);
  });

  void it("an unmet verdict is carried as unmet, without the superseded wording", () => {
    assert.equal(readOwnerEvidenceVerdictV1(UNMET_REVIEW)?.state, "unmet");
    const block = formatOwnerEvidenceVerdictForRoundV1(UNMET_REVIEW);
    assert.match(block, /owner evidence: not yet satisfied/);
    assert.doesNotMatch(block, /superseded/);
  });

  void it("a review that says nothing about owner evidence adds nothing", () => {
    assert.equal(formatOwnerEvidenceVerdictForRoundV1("Readiness: 7/10\n\n<!-- blockers:start -->\n- [completion] [task-fixable] x\n<!-- blockers:end -->"), "");
  });
});

const review = (line: string): string => `Readiness: 8/10\n\n${line}\n`;
const stateOf = (line: string, plan?: string): string | undefined => readOwnerEvidenceVerdictV1(review(line), plan)?.state;

void describe("a missing or denied approval is never read as satisfied", () => {
  const STEP_9_ROW = "| 9 | Left out as planned | Marked excluded; no owner yes is recorded |";

  void it("the Step 9 table row gives no verdict, no prompt text and no contradiction", () => {
    assert.equal(stateOf(STEP_9_ROW), undefined);
    assert.equal(formatOwnerEvidenceVerdictForRoundV1(review(STEP_9_ROW)), "");
    assert.equal(detectOwnerEvidenceContradictionV1(review(STEP_9_ROW), CONTRADICTING_SUMMARY), undefined);
  });

  for (const line of [
    "The owner evidence is not recorded.",
    "No owner approval for the change is recorded.",
    "`task.md` records no owner yes.",
    "Step 10 must wait until the owner evidence is recorded.",
    "`task.md` doesn't satisfy the owner-evidence prerequisite.",
    "`task.md` doesn’t satisfy the owner-evidence prerequisite.",
    "`task.md` does not meet the owner-evidence gate.",
    "`task.md` cannot satisfy the gate.",
    "`task.md` fails to satisfy the gate.",
    "Nothing in `task.md` satisfies the gate.",
    "`task.md` does **not** satisfy the owner-evidence gate.",
    "`task.md` does *not* satisfy the owner-evidence gate.",
    "`task.md` does _not_ satisfy the owner-evidence gate.",
    "**No** owner approval is recorded.",
    "Neither the owner approval nor the evidence is recorded.",
    "Neither `task.md` nor the plan satisfies the owner-evidence gate.",
    "None of the entries in `task.md` satisfies the owner-evidence gate.",
    "No line in `task.md` satisfies the owner-evidence gate.",
    "`task.md` does not sufficiently satisfy the owner-evidence gate.",
    "Nothing the owner has written so far satisfies the gate.",
    "Nothing the owner has written since then satisfies the gate.",
    "I see no sign in this round that the owner-evidence gate is satisfied.",
    "It is unclear whether the owner-evidence gate is satisfied.",
    "If the owner replies, the evidence is recorded.",
    "If `task.md` is updated and the owner-evidence gate is satisfied, Step 10 can start.",
    "The owner-evidence gate is satisfied for Step 9, but the Step 10 evidence is not recorded.",
    "The owner-evidence gate is met once `task.md` records a yes.",
    "The gate is met if `task.md` contains the owner yes.",
    "`task.md` satisfies the gate only if the owner confirms.",
    "The owner-evidence gate is satisfied once the owner signs off.",
    "Step 10 stays held: if the owner approves, the gate is met.",
    "`task.md` satisfies neither owner-evidence gate.",
    "`task.md` satisfies none of the owner-evidence gates.",
    "The owner-evidence gate is met — unless the owner withdraws the yes.",
    "The owner-evidence gate is met, but only if the owner confirms.",
    "The owner-evidence gate is satisfied, once the owner signs off.",
  ]) {
    void it(`no verdict: ${line}`, () => {
      assert.equal(stateOf(line), undefined);
    });
  }

  void it("every verb form with a negation gives no verdict", () => {
    for (const verb of OWNER_EVIDENCE_VERBS_V1) {
      assert.equal(stateOf(`\`task.md\` does not ${verb} the owner-evidence gate.`), undefined, verb);
      assert.equal(stateOf(`The owner evidence is not ${verb}.`), undefined, verb);
    }
  });

  for (const line of [
    "Step 10 is not built yet; `task.md` now satisfies the owner-evidence prerequisite.",
    "Step 10 is not built yet, but `task.md` now satisfies the owner-evidence prerequisite.",
    "The owner-evidence gate is satisfied, so Step 10 is no longer held.",
    "Step 10 isn't built yet, but `task.md` satisfies the owner-evidence prerequisite.",
    "Step 10 is no longer held because `task.md` satisfies the owner-evidence gate.",
    "The owner-evidence gate is satisfied, so no owner decision is needed.",
    "No blockers remain and the owner-evidence gate is satisfied.",
    "With no other blockers, the owner-evidence gate is satisfied.",
    "Step 10 is no longer held: `task.md` satisfies the owner-evidence gate.",
    "The owner-evidence gate is **satisfied**.",
    "Nothing blocks Step 10 now that `task.md` satisfies the owner-evidence gate.",
    "The owner-evidence gate is satisfied, so Step 10 can start once Step 9 lands.",
  ]) {
    void it(`still satisfied: ${line}`, () => {
      assert.equal(stateOf(line), "satisfied");
    });
  }
});

void describe("a step the plan left out", () => {
  const LINE = "Step 9: the owner-evidence gate is satisfied.";
  const excluded = "- [ ] Step 9: change the dispatch — no owner yes <!-- ensemble:excluded -->";
  const plan = (...items: string[]): string => `<!-- ensemble:implementation-checklist -->\n\n${items.join("\n")}\n`;

  void it("gives no line when nothing of it is left to build", () => {
    assert.equal(stateOf(LINE, plan(excluded)), undefined);
  });

  void it("still gives the line with open work left, for a line naming no step, and with no plan", () => {
    assert.equal(stateOf(LINE, plan(excluded, "- [ ] Step 9: the rest")), "satisfied");
    assert.equal(stateOf("The owner-evidence gate is satisfied.", plan(excluded)), "satisfied");
    assert.equal(stateOf(LINE), "satisfied");
  });
});

void describe("contradiction between a satisfied verdict and the round's summary", () => {
  void it("is detected, and the chat line names both sides and says the round is not a stall", () => {
    const contradiction = detectOwnerEvidenceContradictionV1(SATISFIED_REVIEW, CONTRADICTING_SUMMARY);
    assert.ok(contradiction);
    const line = formatOwnerEvidenceContradictionLineV1(contradiction);
    assert.match(line, /task\.md still has no owner-selected export source/);
    assert.match(line, /task\.md now satisfies the owner-preservation prerequisite/);
    assert.match(line, /not counted as a stall/);
  });

  void it("controls: an unmet review, or a summary that does not claim the gate is unmet, is not a contradiction", () => {
    assert.equal(detectOwnerEvidenceContradictionV1(UNMET_REVIEW, CONTRADICTING_SUMMARY), undefined);
    assert.equal(detectOwnerEvidenceContradictionV1(SATISFIED_REVIEW, "## Files Changed\n- src/a.ts\nBuilt Step 10."), undefined);
  });
});
