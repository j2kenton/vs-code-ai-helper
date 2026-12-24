/** v1 fixes item 2: the summary a card leads with when it offers moving on short of 100%. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import { getPlanRevisionV1, normalizeChecklistItemTextV1 } from "../utils/implementationChecklist";
import { loadMoveOnSummaryV1 } from "../utils/moveOnSummaryLoaderV1";
import { buildMoveOnSummaryV1 } from "../utils/moveOnSummaryV1";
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
      coverage: "read 42 of 48 changed files",
      nextReader: "Low-Level Code Review",
    }) ?? "";
    assert.match(summary, /^31 of 32 plan items are settled/);
    assert.match(summary, /The review read 42 of 48 changed files; Low-Level Code Review reads the code next\./);
    assert.match(summary, /- Built but not checked \(1\): "Build part 25\."/);
    assert.match(summary, /- Owner hand-offs \(6\): "Check hand-off 0 on your machine\."/);
    assert.match(summary, /Why moving on is still right: both reviews are clean/);
    assert.match(summary, /Who closes the gap: .*you, after install: 6 checks/);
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
    assert.match(full, /All 32 of 32 plan items are settled and the review read every changed file/);
    assert.doesNotMatch(buildMoveOnSummaryV1(facts) ?? "", /review read/);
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
