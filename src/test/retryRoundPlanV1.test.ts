import * as assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { RoundLedgerEntryV1, TaskProgress, TaskStage } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { loadRetryRoundPlanV1, type RunPlanV1 } from "../utils/retryRoundPlanV1";
import { card, installFixHarnessV1, REVIEW_INPUTS_V1, type FixHarnessV1 } from "./fixActionHarnessV1";

const at = (minute: number): string => `2026-11-05T06:${String(minute).padStart(2, "0")}:00.000Z`;

const round = (
  stage: TaskStage,
  mode: RoundLedgerEntryV1["mode"],
  state: RoundLedgerEntryV1["state"] = "failed",
  startMinute = 10
): RoundLedgerEntryV1 => ({
  roundId: `${stage}-${mode}-${startMinute}`,
  stage,
  mode,
  startedAt: at(startMinute),
  endedAt: at(startMinute + 1),
  state,
  attemptIds: [],
});

const quota = (observedAt: string): TaskProgress["quotaParkRecord"] => ({
  modelId: "codex-cli:gpt-6",
  providerId: "codex-cli",
  failureKind: "quota",
  observedAt,
});

const usageCard = (createdAt: string, stage: TaskStage = "impl-high-review"): WorkflowDecisionV1 =>
  card("providerChainExhausted", createdAt, { stage });

let h: FixHarnessV1;
let count = 0;

beforeEach(() => {
  h = installFixHarnessV1();
  h.settings = { desc: { primary: "claude-cli:claude-opus", strategy: "never-switch" } };
});
afterEach(() => h.restore());

interface ScenarioV1 {
  readonly progress: Partial<TaskProgress>;
  readonly files?: Record<string, string>;
  readonly decisions?: readonly WorkflowDecisionV1[];
  readonly running?: string;
}

const plan = (scenario: ScenarioV1): Promise<RunPlanV1> => {
  const task = h.makeTask(
    { taskFolder: `task-${++count}`, ...scenario.progress },
    scenario.files ?? REVIEW_INPUTS_V1
  );
  return loadRetryRoundPlanV1(task, {
    listDecisions: () => scenario.decisions ?? [],
    runningOperation: () => scenario.running,
  });
};

const ready = async (scenario: ScenarioV1) => {
  const result = await plan(scenario);
  if (result.kind !== "ready") assert.fail(result.reason);
  return result;
};

const refusal = async (scenario: ScenarioV1): Promise<string> => {
  const result = await plan(scenario);
  if (result.kind !== "refused") assert.fail("expected a refusal");
  return result.reason;
};

const command = async (scenario: ScenarioV1): Promise<string> =>
  (await ready(scenario)).command.replace("vs-code-ai-helper.", "");

const PLAN_REVIEW_FILES = { "plan.md": "# Plan\n\nDo it.\n" };
const PLAN_REVIEWED_FILES = {
  ...PLAN_REVIEW_FILES,
  "plan-high-review.md": "# Review\n\nReadiness: 6/10\n\n## Blockers\n\n- Fix the thing.\n",
};

void describe("what a retry runs", () => {
  const rows: readonly [string, ScenarioV1, string, string][] = [
    [
      "a failed review",
      { progress: { currentStage: "impl-high-review", roundLedger: [round("impl-high-review", "review")] } },
      "resumeAndRerunReview",
      "runReviewWithAI",
    ],
    [
      "a failed implementation round",
      { progress: { currentStage: "impl", roundLedger: [round("impl", "implementation")] } },
      "resumeAndDispatchImplementation",
      "runImplementationWithAI",
    ],
    [
      "a failed continuation round",
      { progress: { currentStage: "impl", roundLedger: [round("impl", "continuation")] } },
      "resumeAndDispatchImplementation",
      "runImplementationWithAI",
    ],
    [
      "a quota record alone at Implementation",
      { progress: { currentStage: "impl", quotaParkRecord: quota(at(5)) } },
      "resumeAndDispatchImplementation",
      "runImplementationWithAI",
    ],
    [
      "a failed Apply Review",
      {
        progress: { currentStage: "plan-high-review", roundLedger: [round("plan-high-review", "apply-review")] },
        files: PLAN_REVIEWED_FILES,
      },
      "resumeAndApplyCurrentStageAction",
      "applyCurrentStageAction",
    ],
  ];
  for (const [name, scenario, pausedCommand, activeCommand] of rows) {
    void it(`retries ${name}, paused and active`, async () => {
      for (const [status, expected] of [["paused", pausedCommand], ["active", activeCommand]] as const) {
        const result = await ready({ ...scenario, progress: { ...scenario.progress, status } });
        assert.strictEqual(result.command, `vs-code-ai-helper.${expected}`, status);
        assert.strictEqual(result.card.includes("resumed first"), status === "paused");
        assert.match(result.card, /provider quota/);
      }
    });
  }

  void it("runs the review on an active task when the plan says it must run first, and names the Apply Review models", async () => {
    const failedApply = {
      currentStage: "plan-high-review" as const,
      roundLedger: [round("plan-high-review", "apply-review")],
    };
    assert.strictEqual(await command({ progress: failedApply, files: PLAN_REVIEW_FILES }), "runReviewWithAI");
    const applied = await ready({ progress: failedApply, files: PLAN_REVIEWED_FILES });
    assert.strictEqual(applied.modelsStage, "plan");
    assert.match(applied.card, /uses the Plan models/);
  });

  void it("says a scheduled run stays scheduled", async () => {
    const result = await ready({
      progress: {
        currentStage: "impl-high-review",
        roundLedger: [round("impl-high-review", "review")],
        scheduledRun: { runAt: at(59), stage: "impl-high-review" },
      },
    });
    assert.match(result.card, /already scheduled.*stays scheduled/);
  });
});

void describe("when a retry is refused", () => {
  const failed = { currentStage: "impl-high-review" as const, roundLedger: [round("impl-high-review", "review")] };

  void it("refuses a completed or archived task, then a running one, then one held by a card", async () => {
    for (const status of ["completed", "archived"] as const) {
      assert.match(await refusal({ progress: { ...failed, status }, running: "Review" }), new RegExp(status));
    }
    assert.match(
      await refusal({ progress: failed, running: "Review", decisions: [card("plateau", at(20))] }),
      /already has "Review" running/
    );
    for (const key of ["plateau", "ownerPlanDecision:x", "watchdogStalledEscalation"]) {
      const reason = await refusal({ progress: failed, decisions: [card(key, at(20))] });
      assert.ok(reason.includes(`The ${key} card.`) && reason.includes("open the card for"), reason);
    }
  });

  void it("lets a stalled-task card through on a paused task", async () => {
    const result = await plan({
      progress: { ...failed, status: "paused" },
      decisions: [card("watchdogStalledEscalation", at(20))],
    });
    assert.strictEqual(result.kind, "ready");
  });

  void it("refuses when no failed round is recorded, even with a leftover usage-limit card", async () => {
    const done = { currentStage: "impl-high-review" as const, roundLedger: [round("impl-high-review", "review", "completed")] };
    assert.match(await refusal({ progress: done }), /No failed round is recorded/);
    assert.match(await refusal({ progress: done, decisions: [usageCard(at(5))] }), /No failed round is recorded/);
  });

  void it("ignores a leftover card after a failed Apply Review, and runs Apply Review", async () => {
    assert.strictEqual(
      await command({
        progress: { currentStage: "plan-high-review", roundLedger: [round("plan-high-review", "apply-review")] },
        files: PLAN_REVIEWED_FILES,
        decisions: [usageCard(at(5), "plan-high-review")],
      }),
      "applyCurrentStageAction"
    );
  });

  void it("runs the review for a current card", async () => {
    assert.strictEqual(
      await command({
        progress: { currentStage: "plan-high-review", roundLedger: [round("plan-high-review", "apply-review")] },
        files: PLAN_REVIEWED_FILES,
        decisions: [usageCard(at(12), "plan-high-review")],
      }),
      "runReviewWithAI"
    );
  });

  void it("retries a failed review started from Implementation as a review, with and without a card", async () => {
    const started = { currentStage: "impl" as const, roundLedger: [round("impl-high-review", "review")] };
    for (const decisions of [[], [usageCard(at(12))]]) {
      const result = await ready({ progress: started, decisions });
      assert.strictEqual(result.command, "vs-code-ai-helper.runReviewWithAI");
      assert.strictEqual(result.stage, "impl-high-review");
      assert.match(result.card, /High-Level Code Review/);
      // The target stage's own prerequisites are what get checked.
      assert.match(await refusal({ progress: started, decisions, files: {} }), /No plan found|No implementation notes/);
    }
  });

  void it("refuses a failed round or a current card left behind at another stage", async () => {
    assert.match(
      await refusal({ progress: { currentStage: "publish", roundLedger: [round("impl", "implementation")] } }),
      /failed at Implementation.*now at Publish/
    );
    assert.match(
      await refusal({
        progress: { currentStage: "publish", roundLedger: [round("impl-high-review", "review", "completed")] },
        decisions: [usageCard(at(12))],
      }),
      /failed at High-Level Code Review.*now at Publish/
    );
  });

  void it("counts a quota record alone only when the last round is at this stage or none is recorded", async () => {
    assert.strictEqual(
      await command({ progress: { currentStage: "impl", quotaParkRecord: quota(at(5)) } }),
      "runImplementationWithAI"
    );
    assert.match(
      await refusal({
        progress: {
          currentStage: "impl",
          roundLedger: [round("plan", "review", "completed")],
          quotaParkRecord: quota(at(20)),
        },
      }),
      /last round was at Plan.*now at Implementation/
    );
  });

  void it("turns a blocked or resume-only action into a refusal that gives the reason", async () => {
    assert.match(
      await refusal({
        progress: { currentStage: "plan-high-review", roundLedger: [round("plan-high-review", "apply-review")] },
        files: { "plan-high-review.md": PLAN_REVIEWED_FILES["plan-high-review.md"] },
      }),
      /No plan found/
    );
    assert.match(
      await refusal({
        progress: { currentStage: "desc", nextActor: "human", roundLedger: [round("desc", "implementation")] },
      }),
      /Describe the task/
    );
  });

  void it("changes its comparison key when the task moves on", async () => {
    const first = await ready({ progress: failed });
    const paused = await ready({ progress: { ...failed, status: "paused" } });
    const later = await ready({
      progress: { currentStage: "impl-high-review", roundLedger: [round("impl-high-review", "review", "failed", 30)] },
    });
    assert.strictEqual(new Set([first.key, paused.key, later.key]).size, 3);
    assert.strictEqual((await ready({ progress: { ...failed, updatedAt: at(50) } })).key, first.key);
  });
});
