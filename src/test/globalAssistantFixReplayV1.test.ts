/**
 * The 2026-11-05 quota stop from start to finish: the cause is named, the fix offered, and after the
 * yes the High-Level Code Review runs on Claude Opus.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { buildDiagnosedGlobalAssistantPromptV1 } from "../commands/openGeneralAssistant";
import { getModelSettings } from "../config/settings";
import { backupModelsForStage } from "../runners/runnerRegistry";
import type { TaskWithProgress } from "../state/taskInventory";
import type { TaskProgress } from "../types/taskProgress";
import { __chainModelReadinessProbeTestOnly } from "../utils/chainModelReadinessV1";
import { executeProposedAction, parseProposedAction } from "../utils/globalAssistantActions";
import { __globalAssistantFixDepsTestOnly } from "../utils/globalAssistantFixActionsV1";
import type { ModelSettings } from "../utils/modelFallback";
import type { DiagnosisGatherDepsV1 } from "../utils/taskDiagnosisGatherV1";
import { card, installFixHarnessV1, REVIEW_INPUTS_V1, runsOnModelV1, type FixHarnessV1 } from "./fixActionHarnessV1";

const GPT = "codex-cli:gpt-6";
const OPUS = "claude-cli:claude-opus";
const FIXTURE = path.join(__dirname, "..", "..", "src", "test", "fixtures", "ai1-2026-11-05", "usage-limit.json");

const SETTINGS: ModelSettings = {
  desc: { primary: "claude-cli:claude-sonnet", strategy: "never-switch" },
  impl: { primary: GPT, strategy: "never-switch" },
  "impl-high-review": { primary: GPT, backups: [OPUS], strategy: "never-switch" },
};

const PROPOSAL =
  'I can do that. [[ACTION:changeStageModels {"stage": "impl-high-review", "fallback": true, "thenRetry": "review1"}]]';

let h: FixHarnessV1;
let task: TaskWithProgress;

beforeEach(() => {
  h = installFixHarnessV1();
  h.settings = structuredClone(SETTINGS);
  const { progress } = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { progress: TaskProgress };
  task = h.makeTask(progress, REVIEW_INPUTS_V1);
  __chainModelReadinessProbeTestOnly.set(() => Promise.resolve({ ready: true }));
  const usageCard = card("providerChainExhausted", "2026-11-05T06:31:00.000Z");
  __globalAssistantFixDepsTestOnly.set({ listDecisions: () => [usageCard], waitMs: 40 });
  h.stubCommand("vs-code-ai-helper.resumeAndRerunReview", (arg) =>
    runsOnModelV1((arg as { taskFolderPath: string }).taskFolderPath, OPUS)
  );
});

afterEach(() => {
  __chainModelReadinessProbeTestOnly.reset();
  __globalAssistantFixDepsTestOnly.reset();
  h.restore();
});

const deps = (): DiagnosisGatherDepsV1 => ({
  now: () => Date.parse("2026-11-05T07:00:00.000Z"),
  timeZone: "Asia/Jerusalem",
  listDecisions: () => [],
  modelSettings: () => h.settings,
  disabledPrimary: () => undefined,
  disabledBackups: () => [],
  isModelProviderEnabled: () => true,
  operations: () => [],
  quotaLedger: () => [],
  stopLevel: () => 8,
  reviewCoverage: () => undefined,
});

const confirm = (): Promise<string> => executeProposedAction(h.context([task]), parseProposedAction(PROPOSAL)!);

const taskFiles = (): Record<string, string> =>
  Object.fromEntries(
    (fs.readdirSync(task.taskFolderPath, { recursive: true }) as string[])
      .filter((name) => fs.statSync(path.join(task.taskFolderPath, name)).isFile())
      .map((name) => [name, fs.readFileSync(path.join(task.taskFolderPath, name), "utf8")])
  );

void describe("the 2026-11-05 quota stop, replayed", () => {
  void it("names the usage limit and the switched-off fallback, and offers the fix", async () => {
    const message = "Why is review1 stopped?";
    const prompt = await buildDiagnosedGlobalAssistantPromptV1({
      tasks: [task],
      conversation: [{ role: "user", text: message }],
      message,
      answerOnly: true,
      versionLine: "Ensemble version 1.0.0 is running",
      deps: deps(),
    });
    // The built-in guide also says "usage limit", so match the task's own cause with the model's id.
    assert.ok(prompt.includes(`usage limit on ${GPT}`), "the task's own cause is missing");
    assert.match(prompt, /High-Level Code Review: primary codex-cli:gpt-6[^\n]*Fall back to backup models: off/);
    assert.match(prompt, /Reply 'turn on fallback for High-Level Code Review and retry review1'/);
  });

  void it("has no such cause in the prompt when the task recorded no limit", async () => {
    const { progress } = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { progress: TaskProgress };
    const { quotaParkRecord: _park, roundLedger: _ledger, pausedReason: _reason, ...unlimited } = progress;
    const message = "Why is review1 stopped?";
    const prompt = await buildDiagnosedGlobalAssistantPromptV1({
      tasks: [h.makeTask(unlimited as TaskProgress, REVIEW_INPUTS_V1)],
      conversation: [{ role: "user", text: message }],
      message,
      answerOnly: true,
      versionLine: "Ensemble version 1.0.0 is running",
      deps: deps(),
    });
    assert.ok(!prompt.includes(`usage limit on ${GPT}`));
  });

  void it("names the limited first model only as tried first", async () => {
    h.stubCommand("vs-code-ai-helper.resumeAndRerunReview", (arg) =>
      runsOnModelV1((arg as { taskFolderPath: string }).taskFolderPath, GPT)
    );
    const reply = await confirm();
    assert.match(reply, /Retry of "review1": Started: .*gpt-6.* is tried first, and a backup takes over/i);
    assert.doesNotMatch(reply, /Started on/);
  });

  void it("shows fallback off before and on after", async () => {
    h.answer.choice = "cancel";
    await confirm();
    const [shown] = h.cards;
    assert.match(shown!.text, /Before: High-Level Code Review[^\n]*Fall back to backup models: off/);
    assert.match(shown!.text, /After: High-Level Code Review[^\n]*Fall back to backup models: on/);
    assert.match(shown!.text, /run the High-Level Code Review on "review1"/);
  });

  void it("writes fallback on for that stage only, reruns the review on Opus and says it started", async () => {
    const before = getModelSettings();
    const reply = await confirm();

    const after = getModelSettings();
    assert.strictEqual(after["impl-high-review"]!.strategy, "switch-to-backup");
    for (const stage of ["desc", "impl"] as const) assert.deepStrictEqual(after[stage], before[stage]);
    assert.deepStrictEqual(h.commands, [
      { id: "vs-code-ai-helper.resumeAndRerunReview", arg: { taskFolderPath: task.taskFolderPath } },
    ]);
    assert.deepStrictEqual(backupModelsForStage("impl-high-review", GPT), [OPUS]);
    assert.match(reply, /Retry of "review1": Started on .*opus/i);
    assert.match(reply, /usage-limit card stays open/);
  });

  void it("writes and starts nothing when cancelled", async () => {
    h.answer.choice = "cancel";
    await confirm();
    assert.strictEqual(h.writes.length, 0);
    assert.strictEqual(h.commands.length, 0);
  });

  void it("has all four actions write nothing in the task's folder", async () => {
    for (const name of ["resumeAndFastForward", "openWorkflowDecision"]) {
      h.stubCommand(`vs-code-ai-helper.${name}`);
    }
    const before = taskFiles();
    await confirm();
    for (const operationId of ["retryRound", "resumeFastForward", "openWaitingCard"]) {
      await executeProposedAction(h.context([task]), { operationId, payload: { taskFolder: "review1" } });
    }
    assert.strictEqual(h.cards.length, 4);
    assert.ok(h.commands.length >= 4);
    assert.deepStrictEqual(taskFiles(), before);
  });
});
