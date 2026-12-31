/** v1 fixes item 2: the summary a card leads with when it offers moving on short of 100%. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import {
  getPlanRevisionV1,
  listOpenOwnerHandOffsV1,
  normalizeChecklistItemTextV1,
} from "../utils/implementationChecklist";
import { findMetHandOffsV1 } from "../utils/metHandOffsV1";
import { loadMoveOnSummaryV1 } from "../utils/moveOnSummaryLoaderV1";
import { buildMoveOnSummaryV1, classifyRoundItemNoteV1, stripMoveOnSummaryV1 } from "../utils/moveOnSummaryV1";
import { safeRemoveDir } from "./testFsUtils";

const built = Array.from({ length: 26 }, (_, index) => `Build part ${index}.`);
const PLAN = [
  "<!-- ensemble:implementation-checklist -->",
  ...built.map((item) => `- [x] ${item}`),
  ...Array.from({ length: 6 }, (_, index) => `- [ ] Check hand-off ${index} on your machine. <!-- ensemble:excluded -->`),
  "",
].join("\n");

function evidence(items: readonly string[]) {
  const planRevision = getPlanRevisionV1(PLAN);
  return items.map((item) => ({ planRevision, itemKey: normalizeChecklistItemTextV1(item), verifications: [{}] }));
}

const why = "both reviews are clean, and Publish Checks run the full suite.";

void describe("the move-on summary", () => {
  void it("31 of 32 with one provisional item and six hand-offs gives the five parts", () => {
    const summary = buildMoveOnSummaryV1({
      planOfRecord: PLAN,
      itemEvidence: evidence(built.slice(0, 25)),
      recommended: true,
      why,
      coverage: "given 42 of 48 changed files in full; 6 more were listed for it to open itself",
      nextReader: "Low-Level Code Review",
    }) ?? "";
    assert.match(summary, /^31 of 32 plan items are settled/);
    assert.match(
      summary,
      /The review was given 42 of 48 changed files in full; 6 more were listed for it to open itself; Low-Level Code Review reads the code next\./
    );
    assert.match(summary, /Low-Level Code Review covers the files it wasn't given in full/);
    assert.match(summary, /- Built but not checked \(1\): "Build part 25\."/);
    assert.match(summary, /- Owner hand-offs \(6\): "Check hand-off 0 on your machine\."/);
    assert.match(summary, /Why moving on is still right: both reviews are clean/);
    // These checks don't mention the install, so the card makes no install claim.
    assert.match(summary, /Who closes the gap: .*; you: 6 checks;/);
    assert.match(summary, /If the gap is real: /);
  });

  void it("only says what supports moving on when it is not recommended", () => {
    const summary = buildMoveOnSummaryV1({ planOfRecord: PLAN, recommended: false, why }) ?? "";
    assert.match(summary, /What supports moving on: /);
    assert.doesNotMatch(summary, /still right|The review /);
  });

  void it("does not call an unticked test item unbuilt", () => {
    const summary = buildMoveOnSummaryV1({
      planOfRecord: [
        "<!-- ensemble:implementation-checklist -->",
        "- [ ] Add a test that the saved progress still decodes.",
        "- [ ] Wire the new button.",
        "",
      ].join("\n"),
      recommended: false,
      why,
    }) ?? "";
    assert.match(summary, /- Not built \(1\): "Wire the new button\."/);
    assert.match(
      summary,
      /- Not ticked: not built, or built without a test report that counted \(1\): "Add a test that the saved progress still decodes\."/
    );
  });

  void it("32 of 32 is one line", () => {
    const facts = { planOfRecord: PLAN, itemEvidence: evidence(built), recommended: true, why };
    const full = buildMoveOnSummaryV1({ ...facts, coverage: "full" }) ?? "";
    assert.equal(full.split("\n").length, 1);
    assert.match(full, /All 32 of 32 plan items are settled and the review was given every changed file in full/);
    assert.doesNotMatch(buildMoveOnSummaryV1(facts) ?? "", /review was given/);
  });

  const f8 = (name: string): string =>
    fs.readFileSync(path.join(process.cwd(), "src", "test", "fixtures", "f8-2026-12-30", name), "utf8");
  const PARTIAL = "given 3 of 39 changed files in full; 36 more were listed for it to open itself";
  const factsFor = (name: "f7" | "ai2") => {
    const planOfRecord = f8(`${name}-plan-final.md`).replace(/\r\n/g, "\n");
    const planRevision = getPlanRevisionV1(planOfRecord);
    return {
      planOfRecord,
      itemEvidence: [...planOfRecord.matchAll(/^- \[x\] (.+)$/gm)].map((match) => ({
        planRevision,
        itemKey: normalizeChecklistItemTextV1(match[1]!),
        verifications: [{}],
      })),
      metHandOffs: findMetHandOffsV1(listOpenOwnerHandOffsV1(planOfRecord), f8(`${name}-publish-review.md`)),
      recommended: true,
      why,
    };
  };

  void it("f7's card lists four owner checks and says the full check run passed", () => {
    const summary = buildMoveOnSummaryV1({ ...factsFor("f7"), coverage: PARTIAL }) ?? "";
    assert.match(summary, /\(5 open, of which 5 are owner hand-offs, 1 of them already met\)\./);
    assert.match(summary, /- Owner hand-offs \(4\): "\*\*An edit after a pass is never skipped/);
    assert.doesNotMatch(/- Owner hand-offs.*$/m.exec(summary)![0], /full check run/);
    assert.match(
      summary,
      /\nAlready met: "The full check run passed" \(see Commands that ran in publish-review\.md\)\./
    );
    assert.match(summary, /Who closes the gap: you: 4 checks, 3 of them after install;/);
    assert.match(summary, /a hand-off check may fail;/);
    assert.doesNotMatch(summary, /may fail after install/);
    assert.equal(stripMoveOnSummaryV1(`${summary}\n\nThe card.`), "The card.");
  });

  void it("ai2's card lists four owner checks, all after install", () => {
    const summary = buildMoveOnSummaryV1({ ...factsFor("ai2"), coverage: PARTIAL }) ?? "";
    assert.match(summary, /- Owner hand-offs \(4\): /);
    assert.match(summary, /you, after install: 4 checks/);
    assert.match(summary, /a hand-off check may fail after install/);
  });

  void it("f7 with full coverage is one line with four to check and one met", () => {
    const facts = { ...factsFor("f7"), coverage: "full" };
    const summary = buildMoveOnSummaryV1(facts) ?? "";
    assert.equal(summary.split("\n").length, 1, summary);
    assert.match(summary, /\(4 owner hand-offs still to check, 1 already met\)\.$/);
    assert.equal(stripMoveOnSummaryV1(`${summary}\n\nThe card.`), "The card.");

    const allMet = `${summary.split(" (")[0]} (1 owner hand-off already met).`;
    assert.equal(stripMoveOnSummaryV1(`${allMet}\n\nThe card.`), "The card.");
    assert.match(
      buildMoveOnSummaryV1({ ...facts, metHandOffs: [] }) ?? "",
      /\(5 owner hand-offs still to check\)\.$/
    );
  });

  void it("loads the met checks from publish-review.md at Publish only", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-move-on-met-"));
    fs.writeFileSync(path.join(dir, "plan-final.md"), f8("f7-plan-final.md"), "utf8");
    fs.writeFileSync(path.join(dir, "publish-review.md"), f8("f7-publish-review.md"), "utf8");
    const target = vscode.workspace.fs as unknown as Record<string, unknown>;
    const readFile = target.readFile;
    target.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
    const load = async (stage: "publish" | "impl-low-review"): Promise<string> =>
      (await loadMoveOnSummaryV1(vscode.Uri.file(dir), { recommended: true, why, stage })) ?? "";
    try {
      assert.match(await load("publish"), /Already met: "The full check run passed"/);
      assert.doesNotMatch(await load("impl-low-review"), /already met|Already met/);
      fs.rmSync(path.join(dir, "publish-review.md"));
      assert.doesNotMatch(await load("publish"), /already met|Already met/);
    } finally {
      target.readFile = readFile;
      safeRemoveDir(dir);
    }
  });

  void it("still strips a one-line summary older cards contain", () => {
    for (const lead of [
      "All 32 of 32 plan items are settled and the review read every changed file.",
      "All 32 of 32 plan items are settled and the review was given every changed file in full.",
    ]) {
      assert.equal(stripMoveOnSummaryV1(`${lead}\n\nThe card.`), "The card.");
    }
  });

  /** v1f5's 12 open script-test items and the lines its last summary wrote about them. */
  const recorded = fs
    .readFileSync(
      path.join(process.cwd(), "src", "test", "fixtures", "f6-2026-12-26", "v1f5-apply-review-summary.md"),
      "utf8"
    )
    .split("\n")
    .filter((line) => / — deferred — /.test(line));
  const recordedItems = recorded.map((line) => line.replace(/^- /, "").split(" — deferred — ")[0]!);
  const openPlan = (items: readonly string[]): string =>
    ["<!-- ensemble:implementation-checklist -->", "- [x] Fix the script.", ...items.map((item) => `- [ ] ${item}`), ""].join(
      "\n"
    );
  const checklist = (...lines: string[]): string => `## Plan Item Checklist\n\n${lines.join("\n")}\n`;

  async function loaded(plan: string, files: Record<string, string>): Promise<string> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-move-on-notes-"));
    fs.mkdirSync(path.join(dir, "runs"));
    fs.writeFileSync(path.join(dir, "plan-final.md"), plan, "utf8");
    for (const [name, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), text, "utf8");
    }
    const target = vscode.workspace.fs as unknown as Record<string, unknown>;
    const readFile = target.readFile;
    target.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
    try {
      return (await loadMoveOnSummaryV1(vscode.Uri.file(dir), { recommended: true, why, stage: "impl-high-review" })) ?? "";
    } finally {
      target.readFile = readFile;
      safeRemoveDir(dir);
    }
  }

  const assertWrittenNotUnbuilt = (summary: string): void => {
    assert.match(summary, /- Written, but needs something this machine doesn't have \(12\): /);
    assert.match(summary, /needs Windows/);
    assert.doesNotMatch(summary, /- Not built|Implementation round builds|ships unbuilt/);
    assert.match(summary, /written items are proven where their tests can run/);
  };

  void it("does not call v1f5's 12 written items unbuilt", async () => {
    assert.equal(recordedItems.length, 12);
    assertWrittenNotUnbuilt(await loaded(openPlan(recordedItems), { "impl-summary.md": checklist(...recorded) }));
  });

  void it("finds the notes in an earlier log when the last summary only says nothing changed", async () => {
    assertWrittenNotUnbuilt(
      await loaded(openPlan(recordedItems), {
        "impl-summary.md": checklist("All other items are unchanged."),
        "runs/007-claude-cli-impl.md": checklist(...recorded),
      })
    );
  });

  void it("lets a newer 'not built' note win, and passes over 'not reached'", async () => {
    const plan = openPlan(["Wire the button.", "Wire the menu."]);
    const summary = await loaded(plan, {
      "impl-summary.md": checklist("- Wire the button. — deferred — not built after all"),
      "runs/009-claude-cli-impl.md": checklist("- Wire the menu. — not reached — ran out of time"),
      "runs/004-claude-cli-impl.md": checklist(
        "- Wire the button. — deferred — written, needs Windows",
        "- Wire the menu. — deferred — written, needs Windows"
      ),
    });
    assert.match(summary, /- Not built \(1\): "Wire the button\."/);
    assert.match(summary, /this machine doesn't have \(1\): "Wire the menu\./);
  });

  void it("reads 'still to be built' as not built", () => {
    for (const [status, note] of [
      // Recorded in v1's round logs.
      ["not reached", "settlement remains to be built."],
      ["not reached", "diagnostic remains to be built."],
      ["not reached", "only the interruption-persistence part exists; the lifecycle work isn't built."],
      ["deferred", "it wasn't written"],
      ["deferred", "the card hasn’t been implemented"],
      ["deferred", "has not been built"],
      ["deferred", "nothing was built"],
      ["deferred", "still to be written"],
      ["deferred", "will be implemented next round"],
      ["deferred", "yet to build"],
    ] as const) {
      assert.equal(classifyRoundItemNoteV1(status, note), false, note);
    }
  });

  void it("does not read a 'built' about something else as this item built", () => {
    for (const [status, note] of [
      ["not reached", "needs Step 5 built first"],
      ["not reached", "the helper it uses was built this round"],
      ["deferred", "needs Step 5 built first"],
      ["deferred", "blocked until the store method is implemented"],
    ] as const) {
      assert.equal(classifyRoundItemNoteV1(status, note), undefined, `${status}: ${note}`);
    }
    for (const note of ["written, needs Windows", "needs Windows — the test is written", "Written, never run"]) {
      assert.equal(classifyRoundItemNoteV1("deferred", note), true, note);
    }
    assert.equal(classifyRoundItemNoteV1("done", "the test asserts nothing is written to be read back"), true);
  });

  void it("reads a done line that quotes or describes unbuilt work as built", () => {
    for (const note of ["no longer calls written work unbuilt", "keeps 'Not built' for untouched items"]) {
      assert.equal(classifyRoundItemNoteV1("done", note), true, note);
    }
    assert.equal(classifyRoundItemNoteV1("done", "the Windows test isn't there and is not written"), false);
  });

  void it("does not call a needed test report or earlier step something the machine lacks", async () => {
    for (const need of ["needs a passing test report", "needs Step 5 first"]) {
      const summary = await loaded(openPlan(["Wire the button."]), {
        "impl-summary.md": checklist(`- Wire the button. — deferred — written, ${need}`),
      });
      assert.doesNotMatch(summary, /this machine doesn't have/, need);
      assert.match(summary, /- Not ticked: not built, or not yet proven \(1\)/, need);
    }
  });

  void it("keeps work a later line says remains to be built under 'Not built'", async () => {
    const summary = await loaded(openPlan(["Wire the lock."]), {
      "impl-summary.md": checklist("- Wire the lock. — not reached — settlement remains to be built."),
    });
    assert.match(summary, /- Not built \(1\): "Wire the lock\."/);
    assert.match(summary, /Implementation round builds/);
  });

  void it("still shows an untouched item as not built, with the same settled count", async () => {
    const plan = openPlan(["Wire the button.", "Wire the menu."]);
    const without = buildMoveOnSummaryV1({ planOfRecord: plan, recommended: true, why }) ?? "";
    const withNotes = await loaded(plan, {
      "impl-summary.md": checklist("- Wire the button. — deferred — written, waiting on a review"),
    });
    assert.match(withNotes, /- Not built \(1\): "Wire the menu\."/);
    assert.match(withNotes, /- Not ticked: not built, or not yet proven \(1\): "Wire the button\."/);
    assert.equal(withNotes.split("\n")[0], without.split("\n")[0]);
    assert.equal(stripMoveOnSummaryV1(`${withNotes}\n\nThe card's own text.`), "The card's own text.");
  });

  void it("lists an item awaiting an owner answer as built differently, not as not built", () => {
    const plan = [
      "<!-- ensemble:implementation-checklist -->",
      "- [ ] Check the message has a subject and a body.",
      "- [ ] Wire the new button.",
      "",
    ].join("\n");
    const facts = { planOfRecord: plan, recommended: false, why };
    const without = buildMoveOnSummaryV1(facts) ?? "";
    const awaiting = buildMoveOnSummaryV1({
      ...facts,
      awaitingOwnerAnswer: ["Check the message has a subject and a body."],
    }) ?? "";
    assert.match(
      awaiting,
      /- Built differently from the plan, waiting for your answer \(1\): "Check the message has a subject and a body\."/
    );
    assert.match(awaiting, /- Not built \(1\): "Wire the new button\."/);
    assert.match(awaiting, /you: answer the open plan-deviation card/);
    assert.match(awaiting, /the change may not be what you want/);
    assert.equal(awaiting.split("\n")[0], without.split("\n")[0]);
    assert.equal(buildMoveOnSummaryV1({ ...facts, awaitingOwnerAnswer: [] }), without);
    assert.doesNotMatch(without, /Built differently/);
  });

  void it("says nothing at a planning stage, where plan-final.md is a rolled-back leftover", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-move-on-"));
    fs.writeFileSync(path.join(dir, "plan-final.md"), PLAN, "utf8");
    const target = vscode.workspace.fs as unknown as Record<string, unknown>;
    const readFile = target.readFile;
    target.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
    try {
      const facts = { recommended: true, why };
      for (const stage of ["plan-high-review", "plan-low-review", "plan"] as const) {
        assert.equal(await loadMoveOnSummaryV1(vscode.Uri.file(dir), { ...facts, stage }), undefined, stage);
      }
      assert.match(
        (await loadMoveOnSummaryV1(vscode.Uri.file(dir), { ...facts, stage: "impl-low-review" })) ?? "",
        /plan items are settled/
      );
    } finally {
      target.readFile = readFile;
      safeRemoveDir(dir);
    }
  });
});
