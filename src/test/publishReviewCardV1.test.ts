/** v1 fixes item 7: the card a Publish review that isn't clean raises. */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import {
  describePublishScoreHoldV1,
  postPublishReviewNotCleanCardV1,
  recommendForPublishReviewCardV1,
} from "../utils/publishReviewCardV1";

const CONFIDENCE = { category: "review-confidence", description: "The independent review covered at most 60 of 220 changed files" } as const;
const COMPLETION = { category: "completion", description: "Step 3 is missing" } as const;

function recommended(findings: Parameters<typeof recommendForPublishReviewCardV1>[0]): string {
  const result = recommendForPublishReviewCardV1(findings);
  return result.kind === "option" ? result.optionId : "none";
}

void describe("the Publish review card", () => {
  void it("recommends by what the blockers are", () => {
    assert.equal(recommended({ score: 7, blockers: [CONFIDENCE] }), "commitAndPush");
    assert.equal(recommended({ score: 7, blockers: [CONFIDENCE, COMPLETION] }), "backToImplementation");
    assert.equal(recommended({ score: 7, blockers: [CONFIDENCE], unreadableLines: ["- ???"] }), "backToImplementation");
    assert.equal(recommended({ score: 3, blockers: [] }), "none");
  });

  void it("gives the real hold reason when the score meets the threshold and there is no blocker", () => {
    const openItems = describePublishScoreHoldV1({ hasTrackedFileSet: true, openPlanItems: 1 });
    assert.equal(openItems, "The score meets the threshold, but 1 plan item is still open or unchecked.");
    assert.match(describePublishScoreHoldV1({ hasTrackedFileSet: false, openPlanItems: 0 }), /no tracked file set/);
    assert.match(
      describePublishScoreHoldV1({ hasTrackedFileSet: true, partialScope: "2 changed files were not read", openPlanItems: 0 }),
      /but 2 changed files were not read\.$/
    );
    const result = recommendForPublishReviewCardV1({ score: 9, blockers: [], holdReason: openItems });
    assert.equal(result.kind, "none");
    assert.match(result.reasoning, /1 plan item is still open/);
    assert.doesNotMatch(result.reasoning, /score is low/);
  });

  void it("replays 00:39: offers Commit & Push and names the one blocker", async () => {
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
      extensionUri: vscode.Uri.file("/ws"),
      workspaceState: memento,
      globalState: memento,
    } as unknown as vscode.ExtensionContext);
    try {
      const folder = vscode.Uri.file("/ws/.ensemble/review1");
      await postPublishReviewNotCleanCardV1(folder, { score: 7, blockers: [CONFIDENCE] });
      const [card] = new WorkflowDecisionStoreV1(memento).listPending(folder.fsPath);
      assert.ok(card);
      assert.match(card.whatHappened, /scored 7\/10 with 1 blocker\.\n- The independent review covered at most 60 of 220/);
      const option = (id: string) => card.options.find((candidate) => candidate.optionId === id);
      assert.deepEqual(option("commitAndPush")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.commitAndPushTask",
        args: [{ taskFolderPath: folder.fsPath }],
      });
      assert.deepEqual(option("backToImplementation")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.setTaskStage",
        args: [{ taskFolderPath: folder.fsPath, stage: "impl" }],
      });
      assert.deepEqual(option("notNow")?.effect, { kind: "doNothing" });
      assert.equal(card.gating?.holdsTaskPaused, false);
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });
});
