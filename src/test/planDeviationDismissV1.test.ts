/** v1 fixes item 18: "Dismiss, no deviation" closes the card and writes nothing to the plan. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { postOwnerOnlyBlockersCardV1, postOwnerPlanDecisionCardV1 } from "../commands/ownerPlanDecisionCommandV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { parsePlanDeviationsV1 } from "../utils/reviewReadiness";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-dismiss-deviation-"));
after(() => safeRemoveDir(ROOT));

void describe("Dismiss, no deviation", () => {
  void it("closes the card, leaves plan-final.md unchanged and is not raised again", async () => {
    const backing = new Map<string, unknown>();
    const memento = {
      keys: (): readonly string[] => [...backing.keys()],
      get: <T>(key: string, fallback?: T): T | undefined => (backing.has(key) ? (backing.get(key) as T) : fallback),
      update: (key: string, value: unknown): Thenable<void> => {
        backing.set(key, value);
        return Promise.resolve();
      },
    } as vscode.Memento;
    __extensionContextV1TestOnly.set({
      subscriptions: [],
      extensionUri: vscode.Uri.file(ROOT),
      workspaceState: memento,
      globalState: memento,
    } as unknown as vscode.ExtensionContext);
    try {
      const folder = path.join(ROOT, "task");
      fs.mkdirSync(folder, { recursive: true });
      const plan = path.join(folder, "plan-final.md");
      fs.writeFileSync(plan, "# Plan\n", "utf8");
      const [block] = parsePlanDeviationsV1("## Plan deviations\n\n- Used a helper instead of the named file.\n");
      assert.ok(block);
      assert.equal(block.recommendation?.optionId, "approve-deviation");
      const options = { taskFolderPath: folder, stage: "impl" as const, block };
      const card = await postOwnerPlanDecisionCardV1(options);
      assert.ok(card);
      const dismiss = card.options.find((option) => option.label === "Dismiss, no deviation");
      assert.deepEqual(dismiss?.effect, { kind: "doNothing" });

      const store = new WorkflowDecisionStoreV1(memento);
      assert.ok(dismiss);
      await store.resolve(card.decisionId, dismiss.optionId);
      await postOwnerPlanDecisionCardV1(options);
      assert.equal(store.listPending(card.taskCanonicalId).length, 0);
      assert.equal(fs.readFileSync(plan, "utf8"), "# Plan\n");

      const owed = await postOwnerOnlyBlockersCardV1({ taskFolderPath: folder, stage: "impl-high-review", blockerDescriptions: ["x"] });
      const settle = owed?.options.find((option) => option.optionId === "settleItem");
      assert.equal(settle?.effect.kind === "command" ? settle.effect.command : "", "vs-code-ai-helper.settleChecklistItem");
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });
});
