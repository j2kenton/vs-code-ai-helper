import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import type { PlanItemEvidenceV1 } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { getPlanRevisionV1 } from "../utils/implementationChecklist";
import { isOwnerDecisionBlockerV1 } from "../utils/reviewEscalation";
import { normalizePlanOfRecordForDigestV1 } from "../utils/reviewInputsChangedV1";
import { parseReviewBlockers } from "../utils/reviewReadiness";
import {
  countParentsHeldOpenV1,
  countUntickedPlanItemsV1,
  describeCardNotesV1,
  describeCountChangeV1,
  describeCountNowV1,
  describePlanNumbersV1,
  describeReviewCoverageV1,
  describeStuckScoreV1,
  reviewAsksOwnerV1,
} from "../utils/taskDiagnosisFactsV1";

const PLAN = "<!-- ensemble:implementation-checklist -->\n\n- [x] One\n- [x] Two\n- [ ] Three\n\n## Manual hand-offs\n\n- [ ] Check it <!-- ensemble:excluded -->\n";
const digest = (text: string): string => createHash("sha256").update(normalizePlanOfRecordForDigestV1(text)).digest("hex");
const at = (time: string): string => `2026-11-05T${time}:00.000Z`;
const ms = (time: string): number => Date.parse(at(time));

const history = [
  { at: at("14:00"), stage: "impl-high-review" as const, settledItemCount: 2 },
  { at: at("15:00"), stage: "impl-high-review" as const, settledItemCount: 0 },
];

function evidence(itemKey: string, planRevision: string, claimAt?: string, verified = false): PlanItemEvidenceV1 {
  return {
    planRevision,
    itemKey,
    itemText: itemKey,
    claims: claimAt ? [{ source: "implementation", at: at(claimAt) }] : [],
    ...(verified ? { verifications: [{ at: at(claimAt ?? "09:00"), evidence: "seen" }] } : {}),
  };
}

const current = getPlanRevisionV1(PLAN);
const cleared = [evidence("one", "old", "09:00"), evidence("two", "old", "09:00")];

const change = (extra: Partial<Parameters<typeof describeCountChangeV1>[0]>): ReturnType<typeof describeCountChangeV1> =>
  describeCountChangeV1({
    history,
    settledNow: 0,
    now: ms("16:00"),
    planText: PLAN,
    planDigestNow: digest(PLAN),
    evidence: cleared,
    reviewInputs: [],
    ...extra,
  });

const record = (time: string, planText: string, answers: { cardId: string; planDigest: string }[] = []) => ({
  reviewFile: "impl-high-review.md",
  recordedAtMs: ms(time),
  planDigest: digest(planText),
  answers,
});

void describe("what changed the count", () => {
  void it("proof 1: the plan differs from what the last review was sent", () => {
    const result = change({
      history: [history[0]!],
      reviewInputs: [record("13:50", "older plan")],
    });
    assert.strictEqual(result?.cause, "plan write");
    assert.deepStrictEqual([result?.before, result?.after], [2, 0]);
  });

  void it("proof 2: recorded digests differ on each side of the drop", () => {
    const result = change({ reviewInputs: [record("13:50", "older plan"), { ...record("14:30", PLAN), reviewFile: "impl-low-review.md" }] });
    assert.strictEqual(result?.cause, "plan write");
    assert.match(result.statement, /2 \(2026-11-05T14:00.*0 \(2026-11-05T15:00/);
  });

  void it("proof 3: a new revision's first evidence is dated inside the interval", () => {
    assert.strictEqual(change({ evidence: [...cleared, evidence("three", current, "14:30")] })?.cause, "plan write");
  });

  void it("doesn't blame a plan write for a later, unrelated drop over old cleared rows", () => {
    const result = change({
      history: [
        { at: at("17:00"), stage: "impl-high-review", settledItemCount: 2 },
        { at: at("18:00"), stage: "impl-high-review", settledItemCount: 0 },
      ],
      now: ms("19:00"),
      evidence: [...cleared, evidence("three", current, "14:30")],
    });
    assert.strictEqual(result?.cause, "not recorded");
  });

  void it("gives no cause when the newer revision has an undated row", () => {
    const result = change({ evidence: [...cleared, evidence("three", current, "14:30"), evidence("four", current)] });
    assert.strictEqual(result?.cause, "not recorded");
    assert.match(result.statement, /isn't recorded.*Possibly, not a finding/);
  });

  void it("says evidence was withdrawn only for equal digests", () => {
    const result = change({ reviewInputs: [record("13:50", PLAN), record("14:30", PLAN)] });
    assert.strictEqual(result?.cause, "evidence withdrawn");
  });

  void it("doesn't count an appended round summary as a plan change", () => {
    const withSummary = `${PLAN}\n---\n\n## Latest implementation round summary\n\ntext`;
    const result = change({ history: [history[0]!], planText: withSummary, planDigestNow: digest(withSummary), reviewInputs: [record("13:50", PLAN)] });
    assert.strictEqual(result?.cause, "evidence withdrawn");
  });

  void it("doesn't compare with a placeholder digest or another review's record", () => {
    for (const planDigest of ["absent", "unreadable", digest("a much older plan")]) {
      const early = { reviewFile: "plan-low-review.md", recordedAtMs: ms("09:00"), planDigest, answers: [] };
      const result = change({ reviewInputs: [early, record("14:30", PLAN)] });
      assert.strictEqual(result?.cause, "not recorded", planDigest);
    }
    const overwritten = change({
      history: [{ at: at("13:00"), stage: "impl-high-review", settledItemCount: 2 }, ...history],
      reviewInputs: [record("12:00", "a much older plan"), { ...record("14:30", PLAN), reviewFile: "impl-low-review.md" }],
    });
    assert.strictEqual(overwritten?.cause, "not recorded");
  });

  void it("reads a Publish Review's record, saved as publish-review.md", () => {
    const publishHistory = history.map((entry) => ({ ...entry, stage: "publish" as const }));
    const saved = (time: string, planText: string): ReturnType<typeof record> => ({ ...record(time, planText), reviewFile: "publish-review.md" });
    const sinceLast = change({ history: [publishHistory[0]!], reviewInputs: [saved("13:50", "older plan")] });
    assert.strictEqual(sinceLast?.cause, "plan write");
    const between = change({ history: publishHistory, reviewInputs: [saved("13:50", PLAN), saved("14:30", PLAN)] });
    assert.strictEqual(between?.cause, "evidence withdrawn");
  });

  void it("names your own card answers when they account for the whole change", () => {
    const result = change({
      history: [history[0]!],
      reviewInputs: [record("13:50", "older plan", [{ cardId: "card-1", planDigest: digest(PLAN) }])],
    });
    assert.strictEqual(result?.cause, "card answers");
    assert.match(result.statement, /card-1/);
  });
});

void describe("numbers, coverage, score and cards", () => {
  void it("notices when a review asks the owner to decide, and not for a plain spec-defect blocker", () => {
    const asks = (text: string): boolean => reviewAsksOwnerV1(text, parseReviewBlockers(text), isOwnerDecisionBlockerV1);
    const blocked = (line: string): string => `<!-- blockers:start -->\n${line}\n<!-- blockers:end -->\n`;
    assert.ok(asks(blocked("- [completion] [environmental] [new] Owner evidence needed: a signed-in account")));
    assert.ok(asks(blocked("- [completion] [environmental] [new] Narrowing needs an owner decision: drop the Windows case")));
    assert.ok(asks("## Owner decisions needed\n\n### Windows case\n\nWhat is undecided: whether to keep it.\n"));
    assert.ok(!asks("## Owner decisions needed\n\nNone.\n"));
    assert.ok(!asks(blocked("- [completion] [spec-defect] [new] The acceptance test cannot pass as written")));
  });

  void it("tells the Tasks pane count from the gate count and lists hand-offs", () => {
    const numbers = describePlanNumbersV1(PLAN, [evidence("one", current, "09:00", true)], [])!;
    // The excluded hand-off counts in both.
    assert.deepStrictEqual([numbers.ticked, numbers.settled, numbers.unticked], [3, 2, 1]);
    assert.deepStrictEqual(numbers.provisionalItems, ["Two"]);
    assert.deepStrictEqual(numbers.handOffs, ["Check it"]);
    assert.match(numbers.explanation, /1 verified by review/);
  });

  void it("counts unticked items and hand-offs as the gate does, quoted markers and any heading included", () => {
    const plan = [
      "<!-- ensemble:implementation-checklist -->",
      "",
      "- [x] Done",
      "- [ ] Keep the marker `<!-- ensemble:excluded -->` out of the prompt",
      "- [ ] Scope to the last `<!-- ensemble:implementation-checklist -->` marker",
      "",
      "## Checks before release",
      "",
      "- [ ] **Try it on the box.** <!-- ensemble:excluded -->",
      "",
    ].join("\n");
    assert.strictEqual(countUntickedPlanItemsV1(plan), 2);
    const numbers = describePlanNumbersV1(plan, [], [])!;
    assert.strictEqual(numbers.unticked, 2);
    assert.deepStrictEqual(numbers.handOffs, ["Try it on the box."]);
  });

  void it("gives the count now against the last review even when nothing dropped", () => {
    const rising = [history[1]!, { ...history[0]!, at: at("16:00") }];
    assert.strictEqual(change({ history: rising, settledNow: 3 }), undefined);
    assert.match(describeCountNowV1(rising, 3)!, /^3 settled now, 2 at the last review/);
    assert.strictEqual(describeCountNowV1([], 3), undefined);
  });

  void it("reads coverage from the session, then the review, then estimates", () => {
    const line = "given 40 of 207 changed files in full; 167 dropped for size";
    assert.deepStrictEqual(describeReviewCoverageV1({ sessionRecord: line }), {
      read: 40,
      changed: 207,
      text: `the review was ${line}`,
    });
    assert.strictEqual(describeReviewCoverageV1({ sessionRecord: "read 40 of 207 changed files" })?.read, 40);
    assert.strictEqual(
      describeReviewCoverageV1({ scopeNote: "partial. Reviewed 4 of 9 changed files" })?.text,
      "4 of 9 changed files were in the review's list"
    );
    assert.strictEqual(describeReviewCoverageV1({ ledgerChangedFiles: ["a", "b"], implReviewFiles: ["a"] })?.estimate, true);
  });

  void it("links a stuck score to partial coverage only with a review-confidence blocker", () => {
    const base = {
      history: [6, 6].map((score) => ({ stage: "impl-high-review" as const, score })),
      stage: "impl-high-review" as const,
      coverage: describeReviewCoverageV1({ sessionRecord: "given 40 of 207 changed files in full; 167 dropped for size" }),
    };
    assert.match(
      describeStuckScoreV1({ ...base, blockers: [{ category: "review-confidence", description: "unseen" }, { category: "completion", description: "x" }] })!,
      /was given only 40 of 207 changed files in full[\s\S]*Other open blockers: x/
    );
    assert.match(
      describeStuckScoreV1({
        ...base,
        coverage: describeReviewCoverageV1({ scopeNote: "Reviewed 4 of 9 changed files" }),
        blockers: [{ category: "review-confidence", description: "unseen" }],
      })!,
      /only 4 of 9 changed files were in the review's list/
    );
    assert.strictEqual(describeStuckScoreV1({ ...base, blockers: [{ category: "completion", description: "x" }] }), undefined);
  });

  void it("doesn't call a build pointless while unticked sub-items hold their parent open", () => {
    const plan = "<!-- ensemble:implementation-checklist -->\n\n- [x] One\n  - [ ] Sub\n- [x] Two\n";
    assert.deepStrictEqual([countUntickedPlanItemsV1(plan), countParentsHeldOpenV1(plan)], [0, 1]);
    const card = {
      decisionKey: "k",
      whatHappened: "",
      options: [{ optionId: "a", label: "Build the 1 open plan item" }],
      recommendation: { kind: "none", reasoning: "" },
    } as unknown as WorkflowDecisionV1;
    const notes = describeCardNotesV1(card, 0, 1).join("\n");
    assert.match(notes, /sub-items still hold 1 of them open/);
    assert.doesNotMatch(notes, /changes nothing/);
  });

  void it("flags a build card with nothing unticked, a non-deviation card and a disabled recommendation", () => {
    const card = {
      decisionKey: "ownerPlanDecision:plan-deviation-1234",
      whatHappened: "None.",
      options: [
        { optionId: "a", label: "Build the 69 open plan items", consequence: "", resumeKind: "continue", disabled: true, disabledReason: "busy", effect: { kind: "doNothing" } },
      ],
      recommendation: { kind: "option", optionId: "a", reasoning: "" },
    } as unknown as WorkflowDecisionV1;
    const notes = describeCardNotesV1(card, 0).join("\n");
    assert.match(notes, /all ticked and only wait for verification/);
    assert.match(notes, /not a decision[\s\S]*Dismiss, no deviation[\s\S]*Approve would write/);
    assert.match(notes, /recommended option .* is disabled: busy/);
  });
});
