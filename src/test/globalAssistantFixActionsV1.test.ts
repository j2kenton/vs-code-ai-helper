import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { configureEnsembleHostRoleForTestV1 } from "../state/hostRoleV1";
import type { TaskWithProgress } from "../state/taskInventory";
import type { RoundLedgerEntryV1 } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { __chainModelReadinessProbeTestOnly } from "../utils/chainModelReadinessV1";
import { executeProposedAction, getGlobalAssistantOperation } from "../utils/globalAssistantActions";
import { __globalAssistantFixDepsTestOnly } from "../utils/globalAssistantFixActionsV1";
import { taskOperations } from "../utils/taskOperations";
import { card, installFixHarnessV1, REVIEW_INPUTS_V1, runsOnModelV1, type FixHarnessV1 } from "./fixActionHarnessV1";

const GPT = "codex-cli:gpt-6";
const OPUS = "claude-cli:claude-opus";

const failedReview: RoundLedgerEntryV1 = {
  roundId: "r1",
  stage: "impl-high-review",
  mode: "review",
  startedAt: "2026-11-05T06:30:00.000Z",
  endedAt: "2026-11-05T06:31:00.000Z",
  state: "quota-blocked",
  attemptIds: [],
};

let h: FixHarnessV1;
let decisions: WorkflowDecisionV1[];

beforeEach(() => {
  h = installFixHarnessV1();
  h.settings = {
    desc: { primary: OPUS, strategy: "never-switch" },
    "impl-high-review": { primary: GPT, backups: [OPUS], strategy: "never-switch" },
  };
  decisions = [];
  __chainModelReadinessProbeTestOnly.set(() => Promise.resolve({ ready: true }));
  __globalAssistantFixDepsTestOnly.set({ listDecisions: () => decisions, waitMs: 40 });
  for (const name of ["resumeAndRerunReview", "runReviewWithAI", "resumeAndFastForward", "fastForwardReviewWithAI"]) {
    h.stubCommand(`vs-code-ai-helper.${name}`, (arg) => runsOnModelV1((arg as { taskFolderPath: string }).taskFolderPath));
  }
  h.stubCommand("vs-code-ai-helper.openWorkflowDecision");
});

afterEach(() => {
  __chainModelReadinessProbeTestOnly.reset();
  __globalAssistantFixDepsTestOnly.reset();
  configureEnsembleHostRoleForTestV1(undefined);
  h.restore();
});

const stopped = (status: "paused" | "active" = "paused"): TaskWithProgress =>
  h.makeTask(
    { taskFolder: "2026-11-05_task_1", displayName: "review1", status, roundLedger: [failedReview] },
    REVIEW_INPUTS_V1
  );

const run = (task: TaskWithProgress, operationId: string, payload: unknown): Promise<string> =>
  executeProposedAction(h.context([task]), { operationId, payload });

const change = { stage: "impl-high-review", fallback: true };

void describe("fix action payloads", () => {
  void it("rejects missing changes, unknown fields and unknown stages", () => {
    const models = getGlobalAssistantOperation("changeStageModels")!;
    assert.strictEqual(models.validatePayload(change), undefined);
    assert.ok(models.validatePayload({ stage: "impl" }));
    assert.ok(models.validatePayload({ stage: "nope", fallback: true }));
    assert.ok(models.validatePayload({ ...change, extra: 1 }));
    assert.ok(models.validatePayload({ stage: "impl", fallback: "yes" }));
    assert.ok(models.validatePayload({ ...change, thenRetry: "" }));
    for (const id of ["retryRound", "resumeFastForward", "openWaitingCard"]) {
      const op = getGlobalAssistantOperation(id)!;
      assert.strictEqual(op.validatePayload({ taskFolder: "t" }), undefined, id);
      assert.ok(op.validatePayload({}), id);
      assert.ok(op.validatePayload({ taskFolder: "t", stage: "impl" }), id);
    }
  });
});

void describe("changeStageModels", () => {
  void it("shows before and after, then writes only that stage", async () => {
    const reply = await run(stopped(), "changeStageModels", change);
    const [shown] = h.cards;
    assert.match(shown!.text, /Before: High-Level Code Review.*backup models: off/);
    assert.match(shown!.text, /After: High-Level Code Review.*backup models: on/);
    assert.match(shown!.text, /applies to every task/);
    assert.match(shown!.text, /this machine's settings/);
    assert.deepStrictEqual(shown!.labels, ["Change it", "Cancel"]);
    assert.match(reply, /Changed the High-Level Code Review models/);
    assert.strictEqual(h.settings["impl-high-review"]!.strategy, "switch-to-backup");
    assert.strictEqual(h.settings.desc!.strategy, "never-switch");
    assert.strictEqual(h.commands.length, 0);
  });

  void it("says which machine's settings change on a runner", async () => {
    configureEnsembleHostRoleForTestV1("runner");
    h.answer.choice = "cancel";
    await run(stopped(), "changeStageModels", change);
    assert.match(h.cards[0]!.text, /settings of the runner \(the machine that runs the workflow\).*Settings Sync/);
  });

  void it("changes nothing when cancelled", async () => {
    h.answer.choice = "cancel";
    await run(stopped(), "changeStageModels", { ...change, thenRetry: "review1" });
    assert.strictEqual(h.writes.length, 0);
    assert.strictEqual(h.commands.length, 0);
  });

  void it("is refused when that stage changed while the card waited", async () => {
    h.answer.before = () => {
      h.settings = { ...h.settings, "impl-high-review": { primary: OPUS, backups: [GPT], strategy: "never-switch" } };
    };
    assert.match(await run(stopped(), "changeStageModels", change), /changed after the card was shown/);
    assert.strictEqual(h.writes.length, 0);
  });

  void it("says so, without retrying, when another setting overrides the change", async () => {
    h.overridden = true;
    const reply = await run(stopped(), "changeStageModels", { ...change, thenRetry: "review1" });
    assert.match(reply, /didn't take effect.*Nothing was retried/);
    assert.strictEqual(h.commands.length, 0);
  });

  void it("refuses with no card when no backup can run, and names a backup that can't", async () => {
    __chainModelReadinessProbeTestOnly.set(() => Promise.resolve({ ready: false, reason: "not signed in" }));
    assert.match(await run(stopped(), "changeStageModels", change), /No backup.*can run.*not signed in/);
    assert.strictEqual(h.cards.length, 0);

    h.settings["impl-high-review"]!.backups = [OPUS, "claude-cli:claude-sonnet"];
    __chainModelReadinessProbeTestOnly.set((id) => Promise.resolve({ ready: id === OPUS, reason: "not signed in" }));
    h.answer.choice = "cancel";
    await run(stopped(), "changeStageModels", change);
    assert.match(h.cards[0]!.text, /can't run right now: claude-cli:claude-sonnet \(not signed in\)/);
  });

  void it("refuses a switched-on model that can't run", async () => {
    h.settings["impl-high-review"]!.backupsEnabled = [false];
    __chainModelReadinessProbeTestOnly.set(() => Promise.resolve({ ready: false, reason: "not installed" }));
    const reply = await run(stopped(), "changeStageModels", { stage: "impl-high-review", switchOn: OPUS });
    assert.match(reply, /can't run right now: not installed/);
    assert.strictEqual(h.cards.length, 0);
  });

  void it("offers a plain retry when the settings are already as asked", async () => {
    const reply = await run(stopped(), "changeStageModels", {
      stage: "impl-high-review",
      fallback: false,
      thenRetry: "review1",
    });
    assert.match(reply, /Reply 'retry review1'/);
    assert.strictEqual(h.cards.length, 0);
  });

  void it("refuses the whole proposal when the retry can't run", async () => {
    const task = h.makeTask({ taskFolder: "idle", roundLedger: [] }, REVIEW_INPUTS_V1);
    const reply = await run(task, "changeStageModels", { ...change, thenRetry: "idle" });
    assert.match(reply, /Nothing would be changed.*No failed round/);
    assert.strictEqual(h.cards.length, 0);
  });

  void it("changes, retries, and notes when the retry uses another stage's models", async () => {
    const task = stopped();
    const reply = await run(task, "changeStageModels", { stage: "desc", switchOff: OPUS, thenRetry: "review1" });
    assert.match(reply, /no usable model/);

    h.answer.choice = "cancel";
    h.settings.impl = { primary: GPT, backups: [OPUS], strategy: "never-switch" };
    await run(task, "changeStageModels", { stage: "impl", fallback: true, thenRetry: "review1" });
    assert.match(h.cards[0]!.text, /retry uses the High-Level Code Review models, not the Implementation models/);
    assert.deepStrictEqual(h.cards[0]!.labels, ["Change it and retry", "Cancel"]);
  });

  for (const [when, leaveRunning] of [["while that run is going", true], ["after it ended", false]] as const) {
    void it(`writes and runs nothing when the task was retried another way, confirmed ${when}`, async () => {
      const task = stopped();
      let other: ReturnType<typeof taskOperations.begin> = null;
      h.answer.before = () => {
        if (leaveRunning) {
          other = taskOperations.begin(task.taskFolderPath, { label: "Review", taskName: "stub" });
        } else {
          h.writeProgress(task, {
            status: "active",
            roundLedger: [failedReview, { ...failedReview, roundId: "r2", startedAt: "2026-11-05T07:00:00.000Z", state: "completed" }],
          });
        }
      };
      const reply = await run(task, "changeStageModels", { ...change, thenRetry: "review1" });
      taskOperations.end(other);
      assert.match(reply, /Neither happened.*model change on its own/);
      assert.strictEqual(h.writes.length, 0);
      assert.strictEqual(h.commands.length, 0);
    });
  }

  void it("reports both when the setting changed but the retry didn't start", async () => {
    h.stubCommand("vs-code-ai-helper.resumeAndRerunReview", () => undefined);
    const reply = await run(stopped(), "changeStageModels", { ...change, thenRetry: "review1" });
    assert.match(reply, /The setting changed, but the retry of "review1" didn't start\. Not started/);
    assert.strictEqual(h.writes.length, 1);
  });
});

void describe("retryRound and resumeFastForward", () => {
  for (const [id, status, command] of [
    ["retryRound", "paused", "resumeAndRerunReview"],
    ["retryRound", "active", "runReviewWithAI"],
    ["resumeFastForward", "paused", "resumeAndFastForward"],
    ["resumeFastForward", "active", "fastForwardReviewWithAI"],
  ] as const) {
    void it(`${id} on a ${status} task runs ${command}`, async () => {
      const task = stopped(status);
      const reply = await run(task, id, { taskFolder: "review1" });
      assert.deepStrictEqual(h.commands, [
        { id: `vs-code-ai-helper.${command}`, arg: { taskFolderPath: task.taskFolderPath } },
      ]);
      assert.match(reply, /Started on/);
      assert.strictEqual(h.writes.length, 0);
    });
  }

  for (const id of ["retryRound", "resumeFastForward"]) {
    void it(`${id} starts nothing when the task changed while the card waited`, async () => {
      const task = stopped();
      h.answer.before = () => h.writeProgress(task, { status: "active" });
      assert.match(await run(task, id, { taskFolder: "review1" }), /Nothing was started.*changed since the card/);
      assert.strictEqual(h.commands.length, 0);
    });
  }

  void it("runs nothing when any of the three cards is cancelled", async () => {
    h.answer.choice = "cancel";
    const task = stopped();
    for (const id of ["retryRound", "resumeFastForward"]) {
      assert.match(await run(task, id, { taskFolder: "review1" }), /not confirmed; nothing was executed/);
    }
    decisions = [card("plateau", "2026-11-05T06:31:00.000Z")];
    assert.match(await run(task, "openWaitingCard", { taskFolder: "review1" }), /not confirmed; nothing was executed/);
    assert.deepStrictEqual(
      h.cards.map((shown) => shown.labels[0]),
      ["Retry now", "Resume Fast Forward", "Open the card"]
    );
    assert.strictEqual(h.commands.length, 0);
    assert.strictEqual(h.writes.length, 0);
  });

  void it("is not blocked by a leftover usage-limit card, and says it stays open", async () => {
    decisions = [card("providerChainExhausted", "2026-11-05T06:31:00.000Z")];
    const reply = await run(stopped(), "resumeFastForward", { taskFolder: "review1" });
    assert.match(h.cards[0]!.text, /a new run of up to \d+ rounds/);
    assert.match(reply, /usage-limit card stays open/);
  });

  void it("is refused while another card holds the task, naming it", async () => {
    decisions = [card("plateau", "2026-11-05T06:31:00.000Z")];
    for (const id of ["retryRound", "resumeFastForward"]) {
      assert.match(await run(stopped(), id, { taskFolder: "review1" }), /The plateau card\..*open the card for review1/);
    }
    assert.strictEqual(h.cards.length, 0);
  });

  void it("shows no card when Fast Forward's start check fails", async () => {
    const task = h.makeTask({ taskFolder: "bare", status: "paused" });
    assert.match(await run(task, "resumeFastForward", { taskFolder: "bare" }), /can't run/);
    assert.strictEqual(h.cards.length, 0);
    assert.strictEqual(h.commands.length, 0);
  });
});

void describe("openWaitingCard", () => {
  void it("opens the newest card that holds the task, at its own stage", async () => {
    decisions = [
      card("plateau", "2026-11-05T06:00:00.000Z", { stage: "impl" }),
      card("notice", "2026-11-05T07:00:00.000Z", { options: [] }),
    ];
    const task = stopped();
    await run(task, "openWaitingCard", { taskFolder: "review1" });
    assert.deepStrictEqual(h.commands, [
      {
        id: "vs-code-ai-helper.openWorkflowDecision",
        arg: { canonicalId: task.canonicalId, taskFolderPath: task.taskFolderPath, stage: "impl", taskName: "review1" },
      },
    ]);
  });

  void it("falls back to an unanswered question, and says when nothing waits", async () => {
    const task = stopped();
    assert.match(await run(task, "openWaitingCard", { taskFolder: "review1" }), /Nothing is waiting/);
    assert.strictEqual(h.cards.length, 0);
    fs.writeFileSync(
      path.join(task.taskFolderPath, "chat-v1.json"),
      JSON.stringify({ interactions: [{ stage: "plan", state: "unresolved", postedAt: "2026-11-05T06:00:00.000Z" }] })
    );
    assert.match(await run(task, "openWaitingCard", { taskFolder: "review1" }), /Opened an unanswered question/);
    assert.strictEqual((h.commands[0]!.arg as { stage: string }).stage, "plan");
  });
});
