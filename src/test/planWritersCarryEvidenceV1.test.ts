/**
 * Every card answer that edits the plan of record must keep the verified
 * records of the items it did not change.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vscode from "vscode";

import { acceptPlanItemNarrowingV1 } from "../commands/acceptPlanItemNarrowingV1";
import { applyOpenPlanItemsFormSubmissionV1, decideOpenPlanItemsV1 } from "../commands/decideOpenPlanItemsV1";
import { applyHandoffTicksV1 } from "../commands/handoffChecksV1";
import { executeOwnerPlanDecisionLockedV1 } from "../commands/ownerPlanDecisionCommandV1";
import { linkManualChecksToBlockerConfirmedV1 } from "../commands/reconcilePlanChecklist";
import { applySettleChecklistItemV1 } from "../commands/settleChecklistItem";
import { TaskInventory } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { readOpenPlanItemsFormsV1 } from "../utils/chatHistoryStore";
import { getPlanRevisionV1, normalizeChecklistItemTextV1 } from "../utils/implementationChecklist";
import { deactivateNotificationRouter, initNotificationRouter } from "../utils/notificationRouter";
import { writePlanCarryingEvidenceV1 } from "../utils/writePlanCarryingEvidenceV1";
import { makeOwnedTaskFolder } from "./taskFolderFixture";

const VERIFIED = ["Verified one", "Verified two", "Verified three"];

const planWith = (verified: readonly string[], rest: readonly string[]): string =>
  ["<!-- ensemble:implementation-checklist -->", "", "## Build", "", ...verified.map((t) => `- [x] ${t}`), ...rest, ""].join(
    "\n"
  );

const PLAN = planWith(VERIFIED, ["- [ ] Open item", "- [x] Narrow me", "", "## Verification", "", "- [ ] Hand check"]);

function makeTask(plan: string, verified: readonly string[]): string {
  const { folder } = makeOwnedTaskFolder("ensemble-plan-writers-");
  fs.writeFileSync(path.join(folder, "plan-final.md"), plan, "utf8");
  const progressPath = path.join(folder, "task-progress.json");
  const progress = JSON.parse(fs.readFileSync(progressPath, "utf8")) as Record<string, unknown>;
  progress["currentStage"] = "impl";
  progress["planItemEvidence"] = verified.map((itemText) => ({
    planRevision: getPlanRevisionV1(plan),
    itemKey: normalizeChecklistItemTextV1(itemText),
    itemText,
    claims: [{ source: "implementation", at: "2026-08-13T00:00:00.000Z" }],
    verifications: [{ at: "2026-08-13T00:00:00.000Z", evidence: "verified by review" }],
  }));
  fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), "utf8");
  return folder;
}

/** The items whose verified record counts under the plan text now on disk. */
function verifiedNow(folder: string): string[] {
  const revision = getPlanRevisionV1(fs.readFileSync(path.join(folder, "plan-final.md"), "utf8"));
  const progress = JSON.parse(fs.readFileSync(path.join(folder, "task-progress.json"), "utf8")) as {
    planItemEvidence?: { planRevision: string; itemText: string; verifications?: unknown[] }[];
  };
  return (progress.planItemEvidence ?? [])
    .filter((row) => row.planRevision === revision && (row.verifications?.length ?? 0) > 0)
    .map((row) => row.itemText);
}

const narrow = (folder: string, itemText: string) =>
  acceptPlanItemNarrowingV1(
    { taskFolderPath: folder, stage: "impl-high-review", itemText, reason: "smaller", blockerDescription: "b" },
    { readCurrentStage: () => Promise.resolve("impl"), rerunReview: () => Promise.resolve(true) }
  );

function inventoryFor(folder: string): TaskInventory {
  const progress = JSON.parse(fs.readFileSync(path.join(folder, "task-progress.json"), "utf8")) as unknown;
  const task = { canonicalId: folder, taskFolderPath: folder, folderName: path.basename(folder), sourceScopeKey: folder, progress };
  const inventory = Object.create(TaskInventory.prototype) as TaskInventory;
  Object.assign(inventory, {
    visibleTasks: [task],
    taskByCanonicalId: new Map([[folder, task]]),
    suppressionAliasMap: new Map(),
    refresh: () => Promise.resolve(),
    getTasks: () => [task],
    getTaskById: () => task,
    getTaskByPath: () => task,
    getVisibleTaskForSuppressedId: () => undefined,
    getVisibleTaskForSuppressedPath: () => undefined,
  });
  return inventory;
}

const WRITERS: ReadonlyArray<{ name: string; plan?: string; answer: (folder: string) => Promise<unknown> }> = [
  {
    name: "the owner-decision card",
    answer: (folder) =>
      executeOwnerPlanDecisionLockedV1({
        taskFolderPath: folder,
        stage: "impl-high-review",
        blockerId: "b1",
        optionId: "drop",
        optionLabel: "Drop it",
        planAction: { kind: "exclude", items: ["Open item"] },
      }),
  },
  {
    name: "the open plan items form",
    answer: async (folder) => {
      await decideOpenPlanItemsV1({ taskFolderPath: folder, stage: "impl", items: [{ itemText: "Open item", reason: "" }] });
      const form = (await readOpenPlanItemsFormsV1(folder, folder, "impl")).pop()!;
      await applyOpenPlanItemsFormSubmissionV1({
        taskFolderPath: folder,
        canonicalId: folder,
        formId: form.formId,
        answers: [{ itemId: form.items[0]!.itemId, choice: "exclude", note: "not needed" }],
      });
    },
  },
  { name: "Accept this narrowing", answer: (folder) => narrow(folder, "Narrow me") },
  { name: "settle by hand", answer: (folder) => applySettleChecklistItemV1(folder, "Open item", "exclude", "no") },
  { name: "hand-off ticks", answer: (folder) => applyHandoffTicksV1(folder, [{ itemText: "Hand check", note: "seen" }]) },
  {
    name: "link manual checks",
    plan: planWith(VERIFIED, ["- [x] Linked check", "- [ ] 26. Build the linked thing"]),
    answer: async (folder) => {
      const workspace = vscode.workspace as unknown as Record<string, unknown>;
      const previous = workspace["workspaceFolders"];
      workspace["workspaceFolders"] = [{ uri: vscode.Uri.file(path.dirname(path.dirname(folder))), name: "w", index: 0 }];
      const commands = vscode.commands as unknown as Record<string, unknown>;
      const previousOverride = commands["_executeCommandOverride"];
      commands["_executeCommandOverride"] = () => Promise.resolve(undefined);
      try {
        await linkManualChecksToBlockerConfirmedV1(
          inventoryFor(folder),
          Object.assign(Object.create(CurrentTaskStore.prototype) as CurrentTaskStore, { get: () => folder }),
          { taskFolderPath: folder, canonicalId: folder, stepNumber: 26, itemTexts: ["Linked check"] } as never
        );
      } finally {
        workspace["workspaceFolders"] = previous;
        commands["_executeCommandOverride"] = previousOverride;
      }
    },
  },
];

void describe("card answers that edit the plan keep verified records", () => {
  const notices: string[] = [];
  const target = vscode.workspace.fs as unknown as Record<string, unknown>;
  const original = { ...target };
  before(() => {
    initNotificationRouter({ addEntry: (message: string) => void notices.push(message) });
    target["readFile"] = async (uri: vscode.Uri) => new Uint8Array(await fs.promises.readFile(uri.fsPath));
    target["writeFile"] = (uri: vscode.Uri, data: Uint8Array) => fs.promises.writeFile(uri.fsPath, data);
    target["createDirectory"] = (uri: vscode.Uri) => fs.promises.mkdir(uri.fsPath, { recursive: true });
  });
  after(() => {
    deactivateNotificationRouter();
    for (const key of ["readFile", "writeFile", "createDirectory"]) target[key] = original[key];
  });

  for (const writer of WRITERS) {
    void it(writer.name, async () => {
      const plan = writer.plan ?? PLAN;
      const folder = makeTask(plan, VERIFIED);
      await writer.answer(folder);
      assert.notEqual(
        fs.readFileSync(path.join(folder, "plan-final.md"), "utf8"),
        plan,
        `the answer must edit the plan; got: ${notices.join(" | ")}`
      );
      assert.deepEqual(verifiedNow(folder), VERIFIED);
    });
  }

  void it("accepting a narrowing with 185 verified items keeps all 185 records", async () => {
    const many = Array.from({ length: 185 }, (_, i) => `Item number ${i + 1}`);
    const folder = makeTask(planWith(many, ["- [x] Narrow me"]), many);
    await narrow(folder, "Narrow me");
    assert.equal(verifiedNow(folder).length, 185);
  });

  void it("an item whose own text changed loses its record and the others keep theirs", async () => {
    const folder = makeTask(PLAN, VERIFIED);
    const written = await writePlanCarryingEvidenceV1(
      folder,
      vscode.Uri.file(path.join(folder, "plan-final.md")),
      PLAN,
      PLAN.replace("Verified two", "Verified two, reworded")
    );
    assert.equal(written, true);
    assert.deepEqual(verifiedNow(folder), ["Verified one", "Verified three"]);
  });
});

void describe("no command writes the plan of record without carrying records", () => {
  /** Raw plan writes allowed under src/commands, counted so that a new one is noticed. */
  const EXCEPTIONS: Readonly<Record<string, { writes: number; reason: string }>> = {
    "ownerPlanDecisionCommandV1.ts": { writes: 1, reason: "carries the records itself" },
    "decideOpenPlanItemsV1.ts": { writes: 1, reason: "carries the records itself" },
    "acceptPlanItemNarrowingV1.ts": { writes: 1, reason: "plan.md at plan stages, which has no records" },
    "applyReviewerVerifiedTicks.ts": { writes: 1, reason: "tick state only" },
    "reviewActions.ts": { writes: 2, reason: "the round's own checklist revert and tick merge" },
  };
  const COMMANDS = path.join(__dirname, "..", "..", "src", "commands");

  void it("every other plan write goes through the shared helper", () => {
    const found: Record<string, number> = {};
    for (const name of fs.readdirSync(COMMANDS).filter((file) => file.endsWith(".ts"))) {
      const source = fs.readFileSync(path.join(COMMANDS, name), "utf8");
      for (const call of source.matchAll(/(?:writeTextFile[A-Za-z0-9]*|fs\.writeFile)\(\s*([^,]*),/g)) {
        if (/planUri|planOfRecordUri|planFinal|getCanonicalImplementationUri/i.test(call[1]!)) {
          found[name] = (found[name] ?? 0) + 1;
        }
      }
    }
    assert.deepEqual(found, Object.fromEntries(Object.entries(EXCEPTIONS).map(([name, e]) => [name, e.writes])));
    for (const name of ["ownerPlanDecisionCommandV1.ts", "decideOpenPlanItemsV1.ts"]) {
      assert.ok(fs.readFileSync(path.join(COMMANDS, name), "utf8").includes("carryPlanItemEvidenceAcrossPlanEditV1("), name);
    }
  });
});
