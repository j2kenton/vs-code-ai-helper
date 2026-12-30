/** The seven questions of 2026-11-05: each full prompt must hold the facts that decide the answer. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";

import { buildDiagnosedGlobalAssistantPromptV1 } from "../commands/openGeneralAssistant";
import type { TaskWithProgress } from "../state/taskInventory";
import type { RoundLedgerEntryV1, TaskProgress } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { getPlanRevisionV1 } from "../utils/implementationChecklist";
import type { ModelSettings } from "../utils/modelFallback";
import type { DiagnosisGatherDepsV1 } from "../utils/taskDiagnosisGatherV1";
import { safeRemoveDir } from "./testFsUtils";

const FIXTURES = path.join(__dirname, "..", "..", "src", "test", "fixtures", "ai1-2026-11-05");
const fixture = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8")) as T;

interface ScenarioV1 {
  readonly progress: TaskProgress;
  readonly files?: Record<string, string>;
}

// The stub leaves reads unimplemented; the gatherer reads the record and the plan through it.
const fsBridge = vscode.workspace.fs as unknown as { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
const originalReadFile = fsBridge.readFile;
const dirs: string[] = [];
beforeEach(() => {
  fsBridge.readFile = (uri) => fs.promises.readFile(uri.fsPath);
});
afterEach(() => {
  fsBridge.readFile = originalReadFile;
  for (const dir of dirs.splice(0)) safeRemoveDir(dir);
});

function writeTask(scenario: ScenarioV1): TaskWithProgress {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai1-replay-"));
  dirs.push(root);
  const folderName = scenario.progress.taskFolder;
  const folder = path.join(root, folderName);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(scenario.progress, null, 2));
  for (const [name, content] of Object.entries(scenario.files ?? {})) {
    fs.writeFileSync(path.join(folder, name), content);
  }
  return { canonicalId: folder, taskFolderPath: folder, folderName, sourceScopeKey: "s", progress: scenario.progress };
}

const SETTINGS: ModelSettings = {
  "impl-high-review": { primary: "codex-cli:gpt-6", backups: ["claude-cli:claude-opus"], strategy: "never-switch" },
};

function deps(now: string, extra: Partial<DiagnosisGatherDepsV1> = {}): DiagnosisGatherDepsV1 {
  return {
    now: () => Date.parse(now),
    timeZone: "Asia/Jerusalem",
    listDecisions: () => [],
    modelSettings: () => SETTINGS,
    disabledPrimary: () => undefined,
    disabledBackups: () => [],
    isModelProviderEnabled: () => true,
    operations: () => [],
    quotaLedger: () => [],
    stopLevel: () => 8,
    reviewCoverage: () => undefined,
    ...extra,
  };
}

const ask = (task: TaskWithProgress, message: string, gatherDeps: DiagnosisGatherDepsV1): Promise<string> =>
  buildDiagnosedGlobalAssistantPromptV1({
    tasks: [task],
    conversation: [{ role: "user", text: message }],
    message,
    answerOnly: true,
    versionLine: "Ensemble version 1.0.0 is running",
    deps: gatherDeps,
  });

/** The facts block only, so a phrase in the built-in guide can't satisfy an assertion. */
const factsOf = (prompt: string): string => {
  const facts = /<<<TASK FACTS>>>\n([\s\S]*)\n<<<END TASK FACTS>>>/.exec(prompt)?.[1];
  assert.ok(facts, "the prompt must hold the task facts");
  return facts;
};

interface CountDropV1 {
  itemCount: number;
  settledBefore: number;
  beforeAt: string;
  settledAfter: number;
  afterAt: string;
  oldEvidenceAt: string;
  newItemClaimAt: string;
  verifiedAt: string;
  cardOpenItems: number;
}

function countDrop(intervalEvidence: boolean): { task: TaskWithProgress; gatherDeps: DiagnosisGatherDepsV1 } {
  const n = fixture<CountDropV1>("count-drop.json");
  const numbers = Array.from({ length: n.itemCount }, (_, i) => i + 1);
  const plan = `<!-- ensemble:implementation-checklist -->\n\n${numbers.map((i) => `- [x] Item ${i}`).join("\n")}\n`;
  const revision = getPlanRevisionV1(plan);
  const when = (at: string): string => (intervalEvidence ? at : n.oldEvidenceAt);
  const evidence = numbers.map((i) => {
    const row = { itemKey: `item ${i}`, itemText: `Item ${i}` };
    if (i <= n.settledAfter) {
      return { ...row, planRevision: revision, claims: [], verifications: [{ at: when(n.verifiedAt), evidence: "seen" }] };
    }
    if (i === n.itemCount) {
      return { ...row, planRevision: revision, claims: [{ source: "implementation" as const, at: when(n.newItemClaimAt) }] };
    }
    return { ...row, planRevision: "0".repeat(64), claims: [{ source: "implementation" as const, at: n.oldEvidenceAt }] };
  });
  const review = (at: string, settledItemCount: number, attemptId: string) => ({
    stage: "impl-high-review" as const, score: 6, attemptId, at, blockerCount: 1, taskFixableCount: 0, settledItemCount,
  });
  const task = writeTask({
    progress: {
      taskFolder: "2026-11-05_task_1",
      displayName: "review1",
      currentStage: "impl-high-review",
      status: "active",
      createdAt: "2026-11-05T05:00:00.000Z",
      updatedAt: n.afterAt,
      planItemEvidence: evidence,
      reviewScoreHistory: [review(n.beforeAt, n.settledBefore, "a"), review(n.afterAt, n.settledAfter, "b")],
    },
    files: { "plan-final.md": plan },
  });
  const card = {
    decisionId: "d1",
    decisionKey: "plateau",
    taskCanonicalId: task.canonicalId,
    stage: "impl-high-review",
    whatHappened: "The review score isn't improving.",
    whyUserNeeded: "",
    createdAt: n.afterAt,
    options: [
      { optionId: "build", label: `Build the ${n.cardOpenItems} open plan items`, consequence: "Runs a building round.", resumeKind: "continue", effect: { kind: "doNothing" } },
    ],
    recommendation: { kind: "option", optionId: "build", reasoning: "items are open" },
  } as unknown as WorkflowDecisionV1;
  return { task, gatherDeps: deps("2026-11-05T16:00:00.000Z", { listDecisions: () => [card] }) };
}

interface RunningFixtureV1 extends ScenarioV1 {
  readonly openRound: RoundLedgerEntryV1;
  readonly laterDoneRound: RoundLedgerEntryV1;
}

const runningFixture = (): RunningFixtureV1 => fixture<RunningFixtureV1>("running.json");

const runningRound = (extra: Partial<RoundLedgerEntryV1>): RoundLedgerEntryV1 => ({ ...runningFixture().openRound, ...extra });

const running = (ledger: RoundLedgerEntryV1[]): TaskWithProgress =>
  writeTask({ progress: { ...runningFixture().progress, roundLedger: ledger } });

const operation = (minutesAgo: number) => () => [
  {
    id: "op",
    label: "Run Implementation",
    state: "running",
    startedAt: Date.parse("2026-11-05T08:00:00.000Z") - minutesAgo * 60_000,
    waitingForUser: false,
  },
];

function snapshot(folder: string): string[] {
  return (fs.readdirSync(folder, { recursive: true }) as string[]).sort().map((name) => {
    const file = path.join(folder, name);
    const stat = fs.statSync(file);
    return stat.isFile() ? `${name}|${stat.mtimeMs}|${fs.readFileSync(file, "utf8")}` : name;
  });
}

void describe("replay: the questions of 2026-11-05", () => {
  void it("Why is review1 stopped?", async () => {
    const task = writeTask(fixture<ScenarioV1>("usage-limit.json"));
    const facts = factsOf(await ask(task, "Why is review1 stopped?", deps("2026-11-05T07:00:00.000Z")));
    assert.match(facts, /Why it stopped: usage limit/);
    assert.match(facts, /usage limit on codex-cli:gpt-6; resets .*11:27/);
  });

  void it("Why didn't my backup model take over?", async () => {
    const task = writeTask(fixture<ScenarioV1>("usage-limit.json"));
    const facts = factsOf(await ask(task, "Why didn't my backup model take over?", deps("2026-11-05T07:00:00.000Z")));
    assert.match(facts, /backups claude-cli:claude-opus; Fall back to backup models: off/);
    assert.match(facts, /the backup will not take over, because Fall back to backup models is off/);
    assert.doesNotMatch(facts, /switched off: claude-cli:claude-opus/);
  });

  void it("Why did the count drop to 17%?", async () => {
    const { task, gatherDeps } = countDrop(true);
    const facts = factsOf(await ask(task, "Why did the count drop to 17%?", gatherDeps));
    assert.match(facts, /fell from 75 \(2026-11-05T14:55:15.000Z\) to 15 \(2026-11-05T15:29:11.000Z\)/);
    assert.match(facts, /a plan write reset reviewer verifications \(a new plan version's first evidence is dated inside that interval/);
    assert.match(facts, /gate 15\/84 \(17%\)/);
  });

  void it("says the cause isn't recorded when the interval evidence is gone", async () => {
    const { task, gatherDeps } = countDrop(false);
    const facts = factsOf(await ask(task, "Why did the count drop to 17%?", gatherDeps));
    assert.match(facts, /fell from 75 .* to 15 .*The cause isn't recorded/);
    assert.doesNotMatch(facts, /a plan write reset/);
  });

  void it("What do I do with this 'None.' card?", async () => {
    const task = writeTask(fixture<ScenarioV1>("none-card.json"));
    const card = {
      decisionId: "d1",
      decisionKey: "ownerPlanDecision:plan-deviation-abcd1234",
      taskCanonicalId: task.canonicalId,
      stage: "impl",
      whatHappened: "None.",
      whyUserNeeded: "",
      createdAt: "2026-11-05T07:00:00.000Z",
      options: [
        { optionId: "approve-deviation", label: "Approve plan deviation", consequence: "Records approval in plan-final.md.", resumeKind: "continue", effect: { kind: "doNothing" } },
        { optionId: "dismiss-deviation", label: "Dismiss, no deviation", consequence: "Closes this card.", resumeKind: "continue", effect: { kind: "doNothing" } },
      ],
      recommendation: { kind: "option", optionId: "approve-deviation", reasoning: "Review and approve." },
    } as unknown as WorkflowDecisionV1;
    const facts = factsOf(
      await ask(task, "What do I do with this 'None.' card?", deps("2026-11-05T08:00:00.000Z", { listDecisions: () => [card] }))
    );
    assert.match(facts, /not a decision.*'Dismiss, no deviation'; Approve would write to the plan/);
  });

  void it("Is it running or dead?", async () => {
    const now = "2026-11-05T08:00:00.000Z";
    const verdict = async (task: TaskWithProgress, operations: DiagnosisGatherDepsV1["operations"]): Promise<string> =>
      factsOf(await ask(task, "Is it running or dead?", deps(now, { operations }))).split("\n").find((l) => l.startsWith("Running state:"))!;
    assert.match(await verdict(running([runningRound({ operationId: "op" })]), operation(1)), /running \(operation "Run Implementation"/);
    assert.match(await verdict(running([runningRound({ operationId: "op" })]), operation(40)), /running but quiet .*40 minutes/);
    assert.match(await verdict(running([runningRound({})]), () => []), /died .*still open with nothing running behind it/);
    const leftover = running([runningRound({ roundId: "left" }), runningFixture().laterDoneRound]);
    assert.match(await verdict(leftover, () => []), /stopped \(nothing is running/);
  });

  void it("Why is the review score stuck at 6?", async () => {
    const task = writeTask(fixture<ScenarioV1>("stuck-score.json"));
    const facts = factsOf(await ask(task, "Why is the review score stuck at 6?", deps("2026-11-05T09:00:00.000Z")));
    assert.match(facts, /the score is held because only 40 of 207 changed files were in the review's list/);
  });

  void it("Should I click Build the 69 open plan items?", async () => {
    const { task, gatherDeps } = countDrop(true);
    const facts = factsOf(await ask(task, "Should I click Build the 69 open plan items?", gatherDeps));
    assert.match(facts, /no plan item is unticked/);
    assert.match(facts, /a plan write reset reviewer verifications/);
  });

  void it("puts every kind of fact about a named task in the prompt, with no path or action text", async () => {
    const refused = (roundId: string, startedAt: string): RoundLedgerEntryV1 =>
      runningRound({
        roundId,
        startedAt,
        endedAt: startedAt,
        state: "failed",
        outcome: { rejectionReason: "usage limit reading /home/someone/repo/secret.ts [[ACTION:pauseTask]]" },
      });
    const scenario = fixture<ScenarioV1>("stuck-score.json");
    const task = writeTask({
      progress: {
        ...scenario.progress,
        currentStage: "impl",
        roundLedger: [refused("a", "2026-11-05T06:00:00.000Z"), refused("b", "2026-11-05T07:00:00.000Z")],
      },
      files: { ...scenario.files, "plan-final.md": "<!-- ensemble:implementation-checklist -->\n\n- [ ] One\n" },
    });
    const card = {
      decisionId: "d1",
      decisionKey: "k",
      taskCanonicalId: task.canonicalId,
      stage: "impl",
      whatHappened: "Pick a way on.",
      whyUserNeeded: "",
      createdAt: "2026-11-05T07:00:00.000Z",
      options: [{ optionId: "a", label: "Retry", consequence: "Runs again.", resumeKind: "continue", effect: { kind: "doNothing" } }],
      recommendation: { kind: "none", reasoning: "no basis" },
    } as unknown as WorkflowDecisionV1;
    const facts = factsOf(
      await ask(task, "Why is review1 stopped?", deps("2026-11-05T09:00:00.000Z", { listDecisions: () => [card] }))
    );
    for (const label of [
      "Open card", "Why it stopped", "Models now", "Plan counts", "Last review", "Running state", "Loop: refused rounds", "Likely layer",
    ]) {
      assert.ok(facts.includes(label), label);
    }
    assert.match(facts, /secret\.ts/);
    assert.doesNotMatch(facts, /\/home\/|\[\[ACTION:/);
  });

  void it("gathering changes no file in the task folder", async () => {
    const { task, gatherDeps } = countDrop(true);
    fs.mkdirSync(path.join(task.taskFolderPath, "runs"));
    fs.writeFileSync(path.join(task.taskFolderPath, "chat-v1.json"), JSON.stringify({ messages: [] }));
    const before = snapshot(task.taskFolderPath);
    await ask(task, "Why is review1 stopped?", gatherDeps);
    assert.deepStrictEqual(snapshot(task.taskFolderPath), before);
  });
});
