/**
 * bugs5 Step 27 (item 15): a review whose scope is known to miss changed files names the gap in its verdict, and
 * the owner's acceptance covers exactly that gap.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import {
  REVIEW_PARTIAL_SCOPE_MARKER_RE,
  hashMissingFilesV1,
  isPartialScopeAcceptedV1,
  parsePartialScopeAcceptanceV1,
  partialScopeFromVariablesV1,
  partialScopeVariablesV1,
  qualifyReviewForPartialScopeV1,
} from "../utils/reviewPartialScopeV1";
import { buildPartialScopeDecisionInputV1, resolvePartialReviewScopeV1 } from "../commands/partialScopeDecisionV1";

const SUMMARY = "Reviewed 40 of 88 changed files (25 of 88 production files)";
const MISSING = Array.from({ length: 63 }, (_, i) => `src/utils/file${i}.ts`);

void describe("adding the missing files reports what was saved", () => {
  async function addAndReadChat(count: number): Promise<string> {
    // Nested, because the state lock is taken two levels above the task folder.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-partial-scope-"));
    const folder = path.join(root, "plans", "task");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(
      path.join(folder, "task-progress.json"),
      JSON.stringify({
        taskFolder: path.basename(folder),
        currentStage: "impl",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      })
    );
    const target = vscode.workspace.fs as unknown as Record<string, unknown>;
    const commands = vscode.commands as unknown as Record<string, unknown>;
    const original = { ...target };
    const originalOverride = commands["_executeCommandOverride"];
    commands["_executeCommandOverride"] = () => Promise.resolve(undefined);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const chatStore = require("../utils/chatHistoryStore") as Record<string, unknown>;
    const originalAppend = chatStore["appendChatMessageV1"];
    const messages: string[] = [];
    chatStore["appendChatMessageV1"] = (_folder: string, message: { text: string }) => {
      messages.push(message.text);
      return Promise.resolve();
    };
    target["readFile"] = (uri: vscode.Uri) => fs.promises.readFile(uri.fsPath);
    target["rename"] = (from: vscode.Uri, to: vscode.Uri) => fs.promises.rename(from.fsPath, to.fsPath);
    target["delete"] = (uri: vscode.Uri) => fs.promises.rm(uri.fsPath, { force: true, recursive: true });
    target["createDirectory"] = (uri: vscode.Uri) => fs.promises.mkdir(uri.fsPath, { recursive: true });
    try {
      await resolvePartialReviewScopeV1({
        taskFolderPath: folder,
        stage: "impl-high-review",
        action: "addAndRereview",
        missingFiles: Array.from({ length: count }, (_, i) => `src/added/file${i}.ts`),
        hash: "",
      });
      return messages.join("\n");
    } finally {
      chatStore["appendChatMessageV1"] = originalAppend;
      for (const key of ["readFile", "rename", "delete", "createDirectory"]) target[key] = original[key];
      commands["_executeCommandOverride"] = originalOverride;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  void it("says 40 of 66 when the cap drops some", async () => {
    assert.match(await addAndReadChat(66), /Added 40 of the 66 changed files to this review's scope/);
  });

  void it("keeps today's wording when everything fits", async () => {
    assert.match(await addAndReadChat(10), /Added 10 changed file\(s\) to this review's scope/);
  });
});

void describe("partial review scope", () => {
  void it("travels through the variables and comes back for an implementation review only", () => {
    const variables = partialScopeVariablesV1(MISSING, SUMMARY);
    const scope = partialScopeFromVariablesV1(variables, "impl-high-review");
    assert.equal(scope?.missingCount, 63);
    assert.equal(scope?.summary, SUMMARY);
    assert.deepEqual(scope?.files, MISSING);
    assert.equal(partialScopeFromVariablesV1(variables, "plan-high-review"), undefined);
    assert.equal(partialScopeFromVariablesV1({}, "impl-high-review"), undefined);
  });

  void it("names the gap in the verdict once, and says whether the owner accepted it", () => {
    const scope = partialScopeFromVariablesV1(partialScopeVariablesV1(MISSING, SUMMARY), "impl-low-review");
    assert.ok(scope);
    const held = qualifyReviewForPartialScopeV1("Readiness: 8/10\n", scope, false);
    assert.match(held, /Review scope:\*\* partial\. Reviewed 40 of 88 changed files/);
    assert.match(held, /does not clear the stage/);
    assert.ok(REVIEW_PARTIAL_SCOPE_MARKER_RE.test(held));
    assert.equal(qualifyReviewForPartialScopeV1(held, scope, false), held);
    assert.match(qualifyReviewForPartialScopeV1("Readiness: 8/10\n", scope, true), /owner accepted this partial scope/);
  });

  void it("an acceptance covers only the stage and the exact set of files the owner saw", () => {
    const hash = hashMissingFilesV1(MISSING);
    const acceptance = parsePartialScopeAcceptanceV1({
      stage: "impl-high-review",
      hash,
      missingCount: 63,
      acceptedAt: "2026-11-02T10:00:00.000Z",
    });
    assert.ok(acceptance);
    assert.equal(isPartialScopeAcceptedV1(acceptance, "impl-high-review", hash), true);
    assert.equal(isPartialScopeAcceptedV1(acceptance, "impl-low-review", hash), false);
    assert.equal(isPartialScopeAcceptedV1(acceptance, "impl-high-review", hashMissingFilesV1(MISSING.slice(1))), false);
    assert.equal(isPartialScopeAcceptedV1(undefined, "impl-high-review", hash), false);
    assert.equal(parsePartialScopeAcceptanceV1({ stage: 1 }), undefined);
    assert.equal(hashMissingFilesV1(MISSING), hashMissingFilesV1([...MISSING].reverse()));
  });

  void it("the card offers add-and-review-again (recommended), accept, and not now, each naming the count", () => {
    const smallMissing = ["apps/server/lib/a.ts", "apps/server/lib/b.ts", "apps/server/lib/c.ts"];
    const scope = partialScopeFromVariablesV1(
      partialScopeVariablesV1(smallMissing, "Reviewed 6 of 9 changed files (2 of 5 production files)"),
      "impl-high-review"
    );
    assert.ok(scope);
    const input = buildPartialScopeDecisionInputV1({
      taskFolderPath: "/ws/.ensemble/t",
      stage: "impl-high-review",
      scope,
      score: 8,
      threshold: 8,
    });
    assert.deepEqual(
      input.options.map((o) => o.label),
      [
        "Add the 3 missing files and review again (Recommended)",
        "Accept the partial scope (3 files not reviewed)",
        "Not now",
      ]
    );
    assert.equal(input.recommendation?.kind === "option" ? input.recommendation.optionId : undefined, "addAndRereview");
    assert.match(input.whatHappened, /Reviewed 6 of 9 changed files/);
    assert.match(input.whatHappened, /not advanced/);
    assert.ok(input.decisionKey.includes(scope.hash));
  });

  void it("1.19.8 item 5: when the change is bigger than the 40-file cap, 'Add' is not recommended and the card says why", () => {
    const scope = partialScopeFromVariablesV1(partialScopeVariablesV1(MISSING, SUMMARY), "impl-high-review");
    assert.ok(scope);
    const input = buildPartialScopeDecisionInputV1({
      taskFolderPath: "/ws/.ensemble/t",
      stage: "impl-high-review",
      scope,
      score: 8,
      threshold: 8,
    });
    assert.deepEqual(
      input.options.map((o) => o.label),
      [
        "Add the 63 missing files and review again",
        "Accept the partial scope (63 files not reviewed)",
        "Not now",
      ]
    );
    assert.equal(input.recommendation?.kind, "none");
    assert.match(input.options[0]!.consequence, /at most 40 files and this change has 88/);
    assert.match(input.recommendation?.reasoning ?? "", /at most 40 files/);
  });
});
