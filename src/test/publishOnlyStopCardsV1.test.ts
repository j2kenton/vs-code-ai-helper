/**
 * f10 item 4: one plan item only Publish can settle gives one truthful stop card. Replays f9's plan,
 * reviews and last round from `fixtures/f10-2026-12-31/`.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { raisePlanDeviationCardsV1 } from "../commands/ownerPlanDecisionCommandV1";
import { postOpenPlanItemsCardV1 } from "../commands/postOpenPlanItemsCardV1";
import { postReconcilePlanChecklistDecisionV1 } from "../commands/reconcilePlanChecklist";
import { planChecklistLatchV1 } from "../commands/reviewActions";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import type { PlanItemOwnerDecisionV1, TaskProgress, TaskStage } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { offerActionInChatV1 } from "../utils/chatActionOfferV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import {
  getPlanRevisionV1,
  listProvisionalTickedItemsV1,
  listUncheckedChecklistItemTextsV1,
  normalizeChecklistItemTextV1,
} from "../utils/implementationChecklist";
import { shouldBuildIdleReconcileCardV1 } from "../utils/idleReconcileCardV1";
import { formatLatchAutoClearedLineV1 } from "../utils/latchAutoClearV1";
import { buildMoveOnSummaryV1 } from "../utils/moveOnSummaryV1";
import { assessPlanForMoveOnV1, isPublishOnlyMoveOnV1, isPublishSettledItemV1 } from "../utils/publishSettledItemV1";
import { escalateReviewToHuman, postLatchedOpenItemsDecisionV1 } from "../utils/reviewEscalation";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-publish-only-"));
after(() => safeRemoveDir(ROOT));

const fixture = (name: string): string =>
  fs.readFileSync(path.join(process.cwd(), "src", "test", "fixtures", "f10-2026-12-31", name), "utf8");

const F9_PLAN = fixture("plan-final.md");
const F9_ITEM = listUncheckedChecklistItemTextsV1(F9_PLAN, Number.MAX_SAFE_INTEGER).items.find((item) =>
  item.startsWith("Confirm the full check run")
)!;
const UNBUILT = "Add the missing wording to src/utils/example.ts.";

function makeMemento(): vscode.Memento {
  const backing = new Map<string, unknown>();
  return {
    keys: (): readonly string[] => [...backing.keys()],
    get: <T>(key: string, defaultValue?: T): T | undefined => (backing.has(key) ? (backing.get(key) as T) : defaultValue),
    update: (key: string, value: unknown): Thenable<void> => {
      if (value === undefined) backing.delete(key);
      else backing.set(key, value);
      return Promise.resolve();
    },
  } as vscode.Memento;
}

let counter = 0;
let memento: vscode.Memento | undefined;

/** Every ticked item settled, as f9's were (each had a review verification). */
function settledTicks(plan: string): PlanItemOwnerDecisionV1[] {
  return listProvisionalTickedItemsV1(plan, []).map((item) => ({
    planRevision: getPlanRevisionV1(plan),
    itemKey: normalizeChecklistItemTextV1(item.text),
    itemText: item.text,
    source: "owner",
    at: "2026-12-31T14:00:00.000Z",
    formId: "fixture",
    decision: "tick",
  }));
}

async function withTask(
  stage: TaskStage,
  plan: string,
  run: (dir: string, pending: () => readonly WorkflowDecisionV1[]) => Promise<void>,
  extra: Partial<TaskProgress> = {}
): Promise<void> {
  const dir = path.join(ROOT, `task_${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(
    path.join(dir, "task-progress.json"),
    JSON.stringify({
      taskFolder: path.basename(dir),
      currentStage: stage,
      status: "active",
      nextActor: "human",
      createdAt: now,
      updatedAt: now,
      ownership: fixtureOwnershipFor(dir),
      planItemOwnerDecisions: settledTicks(plan),
      ...extra,
    })
  );
  fs.writeFileSync(path.join(dir, "plan-final.md"), plan);
  fs.writeFileSync(path.join(dir, "impl-high-review.md"), fixture("impl-high-review.md"));
  fs.writeFileSync(path.join(dir, "impl-low-review.md"), fixture("impl-low-review.md"));
  const lastRound = stage === "impl-low-review" ? "024-claude-cli-impl.md" : "018-claude-cli-impl.md";
  fs.writeFileSync(path.join(dir, "impl-summary.md"), fixture(lastRound));

  const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
  const original = { readFile: workspaceFs.readFile, stat: workspaceFs.stat, writeFile: workspaceFs.writeFile };
  workspaceFs.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
  workspaceFs.stat = async (uri: vscode.Uri): Promise<unknown> => {
    const stat = await fs.promises.stat(uri.fsPath);
    return { type: stat.isDirectory() ? 2 : 1, ctime: stat.ctimeMs, mtime: stat.mtimeMs, size: stat.size };
  };
  workspaceFs.writeFile = (uri: vscode.Uri, bytes: Uint8Array): Promise<void> => fs.promises.writeFile(uri.fsPath, bytes);
  memento = makeMemento();
  __extensionContextV1TestOnly.set({ workspaceState: memento } as unknown as vscode.ExtensionContext);
  try {
    await run(dir, () => new WorkflowDecisionStoreV1(memento!).listPending(dir));
  } finally {
    __extensionContextV1TestOnly.set(undefined);
    Object.assign(workspaceFs, original);
  }
}

const offerCleared = (dir: string): Promise<unknown> =>
  offerActionInChatV1({
    taskFolderPath: dir,
    actionLabel: "Resume and continue stage",
    command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
    noticeText: formatLatchAutoClearedLineV1({ clear: true, reason: "a test" }),
    optional: true,
  });

const latched = (dir: string, items: readonly string[]): Promise<boolean> =>
  postLatchedOpenItemsDecisionV1(
    "impl-high-review",
    "impl-low-review",
    { items, total: items.length },
    { canonicalId: dir, taskFolderPath: dir }
  );

const openItems = (dir: string, plan: string, stage: TaskStage): Promise<unknown> =>
  postOpenPlanItemsCardV1({
    folderUri: vscode.Uri.file(dir),
    workspaceRootFsPath: ROOT,
    planChecklist: plan,
    stage,
    displayName: "f9",
    planItemEvidence: undefined,
    planItemOwnerDecisions: settledTicks(plan),
    editingRoundChangedNothing: true,
  });

const breaker = (dir: string, stage: TaskStage): Promise<boolean> =>
  escalateReviewToHuman(
    vscode.Uri.file(dir),
    stage,
    "plateau",
    "3 consecutive implementation round(s) changed zero files (no-progress breaker).",
    undefined,
    { displayName: "f9" },
    false,
    undefined,
    undefined,
    3
  );

const recommended = (card: WorkflowDecisionV1): string | undefined =>
  card.recommendation.kind === "option" ? card.recommendation.optionId : undefined;

void describe("isPublishSettledItemV1", () => {
  void it("accepts f9's item and a Verified by Publish Checks item", () => {
    assert.ok(isPublishSettledItemV1(F9_ITEM));
    assert.ok(isPublishSettledItemV1("Verified by Publish Checks: the unit tests pass"));
  });

  void it("rejects work, checks Publish does not run, and unclear items", () => {
    for (const item of [
      "Add a test for the card and confirm it under Publish Checks",
      "Confirm the new tests for the parser exist and pass in Publish Checks",
      "Verify the fix by running the unit tests on the dev box",
      "Confirm publish-review.md reads well",
      "Confirm the tests pass",
      "The test run, see publish-review.md",
      UNBUILT,
    ]) {
      assert.equal(isPublishSettledItemV1(item), false, item);
    }
  });

  void it("is publish-only just for f9's plan, not beside an unbuilt or an unverified item", () => {
    assert.equal(isPublishOnlyMoveOnV1({ publishItems: [F9_ITEM], buildItems: [], otherChecks: [], unverified: [] }), true);
    assert.equal(isPublishOnlyMoveOnV1(assessPlanForMoveOnV1(`${F9_PLAN}\n- [ ] ${UNBUILT}\n`)), false);
    assert.equal(
      isPublishOnlyMoveOnV1({ publishItems: [F9_ITEM], buildItems: [], otherChecks: [], unverified: ["x"] }),
      false
    );
  });

  void it("the move-on summary shows the item as waiting for Publish Checks, never as not built", () => {
    const summary = buildMoveOnSummaryV1({ planOfRecord: F9_PLAN, recommended: true, why: "w" })!;
    assert.match(summary, /Waiting for Publish Checks \(1\)/);
    assert.match(summary, /Publish settles it/);
    assert.doesNotMatch(summary, /Not built|ships unbuilt/);
  });
});

void describe("f9's stop (f10 item 4)", () => {
  for (const [stage, nextName] of [
    ["impl-high-review", "Low-Level"],
    ["impl-low-review", "Publish"],
  ] as const) {
    void it(`${stage}: one open card, recommending the move on`, async () => {
      await withTask(stage, F9_PLAN, async (dir, pending) => {
        await offerCleared(dir);
        if (stage === "impl-high-review") await latched(dir, [F9_ITEM]);
        await openItems(dir, F9_PLAN, stage);
        assert.equal(await breaker(dir, stage), true);
        const cards = pending();
        assert.equal(cards.length, 1, cards.map((card) => card.decisionKey).join(", "));
        const card = cards[0]!;
        assert.match(card.decisionKey, /^reviewEscalation:/);
        assert.equal(recommended(card), "advance", card.recommendation.reasoning);
        assert.match(card.recommendation.reasoning, new RegExp(nextName));
        assert.match(card.whatHappened, /Waiting for Publish Checks/);
        assert.doesNotMatch(card.whatHappened, /Not built/);
      });
    });
  }

  void it("the open-items card alone lists it as waiting, even when the round gave a reason", async () => {
    await withTask("impl-high-review", F9_PLAN, async (dir, pending) => {
      await postOpenPlanItemsCardV1({
        folderUri: vscode.Uri.file(dir),
        workspaceRootFsPath: ROOT,
        planChecklist: F9_PLAN,
        stage: "impl-high-review",
        displayName: "f9",
        planItemEvidence: undefined,
        planItemOwnerDecisions: settledTicks(F9_PLAN),
        roundSummary: `## Plan Item Checklist\n\n- ${F9_ITEM} — not reached — it needs Publish.\n`,
        editingRoundChangedNothing: true,
      });
      const [card] = pending();
      assert.ok(card);
      assert.match(card.whatHappened, /\*\*Waiting for Publish Checks \(1\):\*\*/);
      assert.doesNotMatch(card.whatHappened, /could not build|Not built/);
      assert.equal(recommended(card), "moveOn");
      assert.ok(!card.options.some((option) => option.optionId === "decideItemByItem"));
    });
  });

  void it("at Implementation the items are left open so the review is not skipped", async () => {
    await withTask("impl", F9_PLAN, async (dir, pending) => {
      await openItems(dir, F9_PLAN, "impl");
      const [card] = pending();
      assert.ok(card);
      assert.equal(card.gating?.holdsTaskPaused, false);
      assert.equal(recommended(card), "leaveOpen", card.recommendation.reasoning);
      assert.ok(!card.options.some((option) => option.optionId === "moveOn"));
    });
  });

  void it("control: an unbuilt item beside it, and moving on is not recommended", async () => {
    const plan = `${F9_PLAN}\n- [ ] ${UNBUILT}\n`;
    await withTask("impl-high-review", plan, async (dir, pending) => {
      await latched(dir, [F9_ITEM, UNBUILT]);
      assert.equal(recommended(pending()[0]!), "backToImplementation");
      await openItems(dir, plan, "impl-high-review");
      const open = pending().find((card) => card.decisionKey === "openPlanItemsNeedDecision")!;
      assert.notEqual(recommended(open), "moveOn");
      await breaker(dir, "impl-high-review");
      const escalation = pending().find((card) => card.decisionKey.startsWith("reviewEscalation:"))!;
      assert.notEqual(recommended(escalation), "advance");
      // Only the open-items card offers "Decide item by item", so it stays beside the breaker card.
      assert.ok(pending().some((card) => card.decisionKey === "openPlanItemsNeedDecision"));
    });
  });

  void it("f10 item 5: replaying runs 021 and 024 beside the answered card raises no new card", async () => {
    await withTask("impl-low-review", F9_PLAN, async (dir, pending) => {
      const [approved] = await raisePlanDeviationCardsV1(dir, "impl-low-review", fixture("021-claude-cli-impl.md"));
      assert.ok(approved?.decision);
      const store = new WorkflowDecisionStoreV1(memento!);
      await store.resolve(approved.decision.decisionId, "approve-deviation");
      for (const run of ["021-claude-cli-impl.md", "024-claude-cli-impl.md"]) {
        const results = await raisePlanDeviationCardsV1(dir, "impl-low-review", fixture(run));
        assert.deepEqual(results.map((result) => result.repeat), ["answered"], run);
      }
      assert.deepEqual(pending(), []);
    });
  });

  void it("setting the flag again withdraws the 'no longer flagged' card and keeps other offers", async () => {
    await withTask("impl-high-review", F9_PLAN, async (dir, pending) => {
      await offerCleared(dir);
      const latch = planChecklistLatchV1(vscode.Uri.file(dir));
      await latch.withdrawStaleOffer();
      assert.equal(pending().length, 1, "nothing is withdrawn when the flag was not set");
      latch.apply({}, "a reason");
      await latch.withdrawStaleOffer();
      assert.equal(pending().length, 0);
      await offerActionInChatV1({
        taskFolderPath: dir,
        actionLabel: "Resume",
        command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
        noticeText: "Another offer with the same key.",
        optional: true,
      });
      await latch.withdrawStaleOffer();
      assert.equal(pending().length, 1);
    });
  });

  void it("the automatic 'flagged unreliable' card waits while a stop card is open; the owner's command still posts", async () => {
    await withTask(
      "impl-high-review",
      F9_PLAN,
      async (dir, pending) => {
        await latched(dir, [F9_ITEM]);
        const progress = { currentStage: "impl-high-review" as const, checklistProgressUnreliable: true };
        const post = (ownerAsked: boolean) =>
          postReconcilePlanChecklistDecisionV1(
            vscode.Uri.file(dir),
            dir,
            dir,
            progress,
            undefined,
            undefined,
            undefined,
            { ownerAsked }
          );
        assert.equal((await post(false)).kind, "suppressed-by-stop-card");
        assert.ok(!pending().some((card) => card.decisionKey === "reconcilePlanChecklist"));
        assert.equal((await post(true)).kind, "posted");
        assert.equal(
          shouldBuildIdleReconcileCardV1({ progress, dismissals: {}, taskKey: dir, stopCardOpen: true }),
          false
        );
      },
      { checklistProgressUnreliable: true }
    );
  });
});
