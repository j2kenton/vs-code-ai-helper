/**
 * The Tasks pane's row buttons, read from the shipped manifest: a row shows only what its stage needs next, and
 * everything else the row offers is in its right-click menu.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { buildStageContextValue, buildTaskContextValue } from "../utils/contextTokens";

interface MenuEntryV1 {
  readonly command: string;
  readonly when: string;
  readonly group: string;
}

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as {
  contributes: { menus: Record<string, MenuEntryV1[]> };
};
const MENU = manifest.contributes.menus["view/item/context"] ?? [];

/** Works out one of the menu's `when` clauses: comparisons, `!`, `&&`, `||` and brackets. */
function holds(when: string, viewItem: string): boolean {
  const tokens = when.match(/&&|\|\||!|\(|\)|(?:view|viewItem) (?:==|=~) (?:\/[^/]+\/|'[^']+'|[\w.-]+)/g) ?? [];
  assert.equal(tokens.join("").replace(/\s/g, ""), when.replace(/\s/g, ""), `cannot read: ${when}`);
  let at = 0;
  const any = (): boolean => {
    let value = all();
    while (tokens[at] === "||") {
      at += 1;
      const right = all();
      value = value || right;
    }
    return value;
  };
  const all = (): boolean => {
    let value = one();
    while (tokens[at] === "&&") {
      at += 1;
      const right = one();
      value = value && right;
    }
    return value;
  };
  const one = (): boolean => {
    const token = tokens[at]!;
    at += 1;
    if (token === "!") return !one();
    if (token === "(") {
      const value = any();
      at += 1;
      return value;
    }
    const [key, operator, ...rest] = token.split(" ");
    const wanted = rest.join(" ");
    const actual = key === "view" ? "vs-code-ai-helper.tasksView" : viewItem;
    return operator === "=~" ? new RegExp(wanted.slice(1, -1)).test(actual) : actual === wanted.replace(/'/g, "");
  };
  return any();
}

function rowOf(viewItem: string): { readonly buttons: string[]; readonly menu: string[] } {
  const entries = MENU.filter((entry) => holds(entry.when, viewItem));
  const name = (entry: MenuEntryV1): string => entry.command.replace("vs-code-ai-helper.", "");
  const order = (entry: MenuEntryV1): number => Number(entry.group.split("@")[1]);
  return {
    buttons: entries.filter((entry) => entry.group.startsWith("inline")).sort((a, b) => order(a) - order(b)).map(name),
    menu: entries.filter((entry) => !entry.group.startsWith("inline")).map(name),
  };
}

const stage = (name: string, more: Record<string, unknown> = {}): string =>
  buildStageContextValue({ stage: name, status: "current", ...more } as Parameters<typeof buildStageContextValue>[0]);

void describe("Tasks pane row buttons", () => {
  void it("shows only the next steps on each stage's current row", () => {
    const review = ["runReviewWithAI", "applyReviewEditWithAI", "fastForwardReviewWithAI", "nextStage"];
    const planReview = ["runReviewWithAI", "applyReviewWithAI", "fastForwardReviewWithAI", "nextStage"];
    const expected: Record<string, string[]> = {
      desc: ["draftTaskWithAI", "chatWithStage", "nextStage"],
      plan: ["generatePlanWithAI", "chatWithStage", "nextStage"],
      "plan-high-review": planReview,
      "plan-low-review": planReview,
      impl: ["runImplementationWithAI", "chatWithStage", "nextStage"],
      "impl-high-review": review,
      "impl-low-review": review,
      publish: ["checkAndReviewPublish", "runLintingFixes", "commitAndPushTaskInline", "markTaskDone"],
    };
    for (const [name, buttons] of Object.entries(expected)) {
      assert.deepEqual(rowOf(stage(name)).buttons, buttons, name);
    }
  });

  void it("keeps everything else in the right-click menu", () => {
    for (const name of ["desc", "plan", "plan-high-review", "impl", "impl-high-review", "impl-low-review", "publish"]) {
      const { menu } = rowOf(stage(name, { hasBackup: true }));
      for (const command of ["chatWithStage", "viewStageChanges", "revertStageChanges", "deleteStageBackup"]) {
        assert.ok(menu.includes(command), `${command} on ${name}: ${menu.join()}`);
      }
      assert.ok(rowOf(stage(name, { hasBackup: true, redoAvailable: true })).menu.includes("redoStageChanges"), name);
    }
    const { menu } = rowOf(stage("publish"));
    for (const command of ["release", "runPublishChecks", "runReviewWithAI"]) {
      assert.ok(menu.includes(command), command);
    }
  });

  void it("shows a waiting decision as a button on every stage, and no chat entry beside it", () => {
    for (const name of ["desc", "plan-high-review", "impl", "impl-high-review", "publish"]) {
      const { buttons, menu } = rowOf(stage(name, { hasPendingDecision: true }));
      assert.ok(buttons.includes("respondToStageDecision"), name);
      assert.ok(![...buttons, ...menu].includes("chatWithStage"), name);
    }
  });

  void it("keeps the chat button on a paused row, where the stage's own buttons are gone", () => {
    for (const name of ["desc", "plan-high-review", "impl-high-review", "publish"]) {
      assert.deepEqual(rowOf(stage(name, { isPaused: true })).buttons, ["chatWithStage"], name);
    }
  });

  void it("leaves a stage that is not current with Set as Current Stage and the chat", () => {
    const { buttons, menu } = rowOf(buildStageContextValue({ stage: "impl", status: "done" }));
    assert.deepEqual(buttons, ["setStageAsCurrent", "chatWithStage"]);
    assert.ok(menu.includes("viewStageChanges"));
  });

  void it("shows two buttons on a task's row, and the rest on right-click", () => {
    const rows: [string, string[], string[]][] = [
      [buildTaskContextValue({ status: "active", currentStage: "impl" }), ["pauseTask", "renameTask"], ["pinTask", "archiveTask"]],
      [buildTaskContextValue({ status: "paused", currentStage: "impl", isPinned: true }), ["resumeTask", "renameTask"], ["unpinTask", "archiveTask"]],
      [buildTaskContextValue({ status: "archived", currentStage: "impl" }), ["unarchiveTask", "renameTask"], []],
    ];
    for (const [viewItem, buttons, menu] of rows) {
      const row = rowOf(viewItem);
      assert.deepEqual(row.buttons, buttons, viewItem);
      for (const command of ["renameTask", "renameTaskWithAI", ...menu]) {
        assert.ok(row.menu.includes(command), `${command} on ${viewItem}: ${row.menu.join()}`);
      }
    }
  });
});
