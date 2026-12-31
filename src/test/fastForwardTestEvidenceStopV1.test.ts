/** v1 fixes 3, item 3: Fast Forward's stop when everything is built and only test evidence is missing. */
import * as assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import {
  fastForwardReviewWithAI,
  isPausedByThisRunsEscalationV1,
  offerTestEvidenceStopCardV1,
  recordFastForwardStopV1,
} from "../commands/reviewActions";
import { DISCLAIMER_VERSION } from "../legal/disclaimerVersion";
import { readChatHistory } from "../utils/chatHistoryStore";
import { parsePlanDeviationsV1 } from "../utils/reviewReadiness";
import { createChatInteractionTransactionStoreV1 } from "../services/chatInteractionTransactionStoreV1";
import {
  configureWorkflowPrivateStorageRootV1,
  getWorkflowFileStoreV1,
  getWorkflowPathRegistryV1,
  setChatInteractionTransactionStoreV1,
} from "../services/workflowRuntimeServicesV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import type { AgentTransportV1 } from "../types/agentExecutionV1";
import type { TaskProgress } from "../types/taskProgress";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { computeWorkingTreeFingerprintV1 } from "../utils/gitRepoInfo";
import {
  deactivateNotificationRouter,
  initNotificationRouter,
  type StatusSurface,
} from "../utils/notificationRouter";
import {
  describeFastForwardStalledStopV1,
  describeTestEvidenceOnlyStateV1,
  splitTestEvidenceOnlyStateV1,
  unconfirmedTestEvidenceHoldV1,
  type TestEvidenceOnlyStateV1,
} from "../utils/fastForwardHoldV1";
import {
  getApplicablePassingTestReportForItemV1,
  getPlanRevisionV1,
  normalizeChecklistItemTextV1,
} from "../utils/implementationChecklist";
import { readOperationTerminalOutcomeV1, recordOperationTerminalOutcomeV1 } from "../utils/operationEndedLineV1";
import { improveReviewScore } from "../utils/reviewScoreLoop";
import {
  countedRunAwaitsReviewV1,
  formatTestRunOnlyInstructionV1,
  listNewlyCountedReportItemsV1,
  readTestEvidenceSnapshotV1,
} from "../utils/testEvidenceStateV1";
import { copyPromptResources } from "./helpers/copyPromptResources";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";
import { postOwnerPlanDecisionCardV1, recordOwnerPlanDecisionV1 } from "../commands/ownerPlanDecisionCommandV1";
import { resumeAndApplyCurrentStageActionV1 } from "../commands/resumeTask";
import {
  isFastForwardResumeStateTrustedV1,
  UNRESUMABLE_KEEP_ITERATING_LABEL_V1,
} from "../commands/fastForwardResumeSuffixV1";
import { TaskInventory } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { clearFastForwardRunActiveV1, markFastForwardRunActiveV1 } from "../utils/activeFastForwardRunsV1";
import { taskOperations } from "../utils/taskOperations";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-ff-evidence-stop-"));
after(() => safeRemoveDir(ROOT));

const ITEMS = Array.from({ length: 12 }, (_, i) => `Add regression case ${i + 1} in dispatch.test.ts`);
const PLAN = ["<!-- ensemble:implementation-checklist -->", "", ...ITEMS.map((item) => `- [x] ${item}`), ""].join("\n");
const split = (counted: (text: string) => boolean, uncheckedCount = 0) =>
  splitTestEvidenceOnlyStateV1({
    uncheckedCount,
    provisional: ITEMS.map((text) => ({ text, testDependent: true })),
    hasCountedRun: counted,
  });
const stall = (evidenceOnly: TestEvidenceOnlyStateV1 | undefined) =>
  describeFastForwardStalledStopV1({
    attempts: 2,
    stalledDetail: "2 consecutive build round(s) ran without landing a new plan-checklist tick",
    evidenceOnly,
    publishSuffix: "",
  });
const NO_BUILD_ADVICE = /run Implementation|to build them|build the rest/;

void describe("the stop text", () => {
  void it("the 10:28 state says everything is built and never advises building", () => {
    const text = stall(split(() => false));
    assert.match(text, /Everything is built; 12 items still need a counted test run\./);
    assert.doesNotMatch(text, NO_BUILD_ADVICE);
  });

  void it("tells counted-but-unconfirmed items apart, alone or mixed", () => {
    const all = stall(split(() => true));
    assert.match(all, /Everything is built and tested; 12 items still need a review to confirm them\./);
    assert.doesNotMatch(all, NO_BUILD_ADVICE);
    const mix = describeTestEvidenceOnlyStateV1(split((text) => ITEMS.indexOf(text) < 9)!);
    assert.match(mix, /3 items still need a counted test run, and 9 more need a review to confirm them\./);
  });

  void it("an unticked item or a failed round keeps today's advice", () => {
    assert.equal(split(() => false, 1), undefined);
    assert.match(stall(undefined), /run Implementation to build them; otherwise check the run log/);
  });
});

function reportFor(at: string, sha256: string): TaskProgress["planItemEvidence"] {
  return ITEMS.map((item) => ({
    planRevision: getPlanRevisionV1(PLAN),
    itemKey: normalizeChecklistItemTextV1(item),
    itemText: item,
    claims: [],
    testReports: [{
      at,
      roundId: "e1",
      testIdentity: "dispatch.test.ts",
      command: "node --test dispatch.test.ts",
      passed: 3,
      failed: 0,
      sourceState: "post-edit source state",
      sourceFiles: ["a.ts"],
      sourceFileStates: [{ path: "a.ts", sha256 }],
    }],
  }));
}

function makeTask(name: string): { folder: string; sha256: string } {
  const folder = path.join(ROOT, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "a.ts"), "export {};\n");
  fs.writeFileSync(path.join(folder, "plan-final.md"), PLAN);
  return { folder, sha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(folder, "a.ts"))).digest("hex") };
}

const REVIEWED_AT = "2026-12-24T08:28:00.000Z";
const reviewed = (extra: Record<string, unknown>): TaskProgress =>
  ({
    reviewScoreHistory: [
      { stage: "impl-high-review", score: 9, attemptId: "r1", at: REVIEWED_AT, blockerCount: 0, taskFixableCount: 0 },
    ],
    ...extra,
  }) as unknown as TaskProgress;

void describe("the holds", () => {
  void it("a review that saw the reports holds the run, with no Apply Review dispatched", async () => {
    const task = makeTask("hold-saw");
    const progress = reviewed({ planItemEvidence: reportFor("2026-12-24T08:15:00.000Z", task.sha256) });
    const snapshot = await readTestEvidenceSnapshotV1(PLAN, progress, task.folder);
    const detail = unconfirmedTestEvidenceHoldV1({
      state: snapshot.state,
      reviewStartedAtMs: Date.parse(REVIEWED_AT),
      newestCountedAtMs: snapshot.newestCountedAtMs,
    });
    assert.match(detail ?? "", /need a review to confirm them$/);
    assert.equal(await countedRunAwaitsReviewV1(task.folder, "impl-high-review", PLAN, progress, task.folder), false);
    let applies = 0;
    const result = await improveReviewScore({
      context: { workspaceState: { get: () => undefined, update: () => Promise.resolve() } } as unknown as vscode.ExtensionContext,
      stage: "impl-high-review",
      baselineScore: 9,
      apply: () => {
        applies += 1;
        return Promise.resolve();
      },
      review: () => Promise.resolve(null),
      preLoopEvidence: { zeroFixableEvidence: true, planIncomplete: true },
      cleanReviewNeverApplies: true,
      buildMandateCannotProgress: () => ({ kind: "test-evidence-unconfirmed", detail: detail! }),
      maxAttempts: 3,
    });
    assert.equal(applies, 0);
    assert.equal(result.held?.kind, "test-evidence-unconfirmed");
  });

  void it("a report newer than the last accepted review gets a review first, not a hold", async () => {
    const task = makeTask("hold-newer");
    const progress = reviewed({ planItemEvidence: reportFor("2026-12-24T08:40:00.000Z", task.sha256) });
    assert.equal(await countedRunAwaitsReviewV1(task.folder, "impl-high-review", PLAN, progress, task.folder), true);
    const snapshot = await readTestEvidenceSnapshotV1(PLAN, progress, task.folder);
    assert.equal(
      unconfirmedTestEvidenceHoldV1({
        state: snapshot.state,
        reviewStartedAtMs: Date.parse(REVIEWED_AT),
        newestCountedAtMs: snapshot.newestCountedAtMs,
      }),
      undefined
    );
  });
});

async function card(state: TestEvidenceOnlyStateV1, reviewMeetsBar: boolean) {
  const folder = path.join(ROOT, `card-${Math.floor(Math.random() * 1e9)}`);
  fs.mkdirSync(folder, { recursive: true });
  const progress = {
    taskFolder: path.basename(folder),
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    ownership: fixtureOwnershipFor(folder),
  };
  fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(progress));
  const store = new Map<string, unknown>();
  const memento = {
    get: (key: string, fallback?: unknown) => (store.has(key) ? store.get(key) : fallback),
    update: (key: string, value: unknown) => Promise.resolve(void store.set(key, value)),
    keys: () => [...store.keys()],
  } as unknown as vscode.Memento;
  __extensionContextV1TestOnly.set({
    subscriptions: [],
    extensionUri: vscode.Uri.file(ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext);
  const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
  const originalRead = workspaceFs.readFile;
  workspaceFs.readFile = async (uri: vscode.Uri) => new Uint8Array(await fs.promises.readFile(uri.fsPath));
  try {
    await offerTestEvidenceStopCardV1({ folderUri: vscode.Uri.file(folder), stage: "impl-high-review", state, reviewMeetsBar });
    const cards = new WorkflowDecisionStoreV1(memento).listPending();
    assert.equal(cards.length, 1, "exactly one card");
    return cards[0]!;
  } finally {
    workspaceFs.readFile = originalRead;
    __extensionContextV1TestOnly.reset();
  }
}

const recommendedLabel = (decision: Awaited<ReturnType<typeof card>>): string | undefined => {
  const recommendation = decision.recommendation;
  return recommendation.kind === "option"
    ? decision.options.find((option) => option.optionId === recommendation.optionId)?.label
    : undefined;
};

void describe("the card and the ended operation", () => {
  void it("the 10:28 state: one card, no mention of building, moving on recommended", async () => {
    const decision = await card(split(() => false)!, true);
    assert.equal(recommendedLabel(decision), "Complete Stage & Move On");
    assert.ok(decision.options.some((option) => option.label === "Run the tests again"));
    const text = [decision.whatHappened, decision.whyUserNeeded, ...decision.options.map((o) => o.consequence)].join("\n");
    assert.match(text, /12 items still need a counted test run/);
    assert.match(text, /12 items stay unverified; Publish Checks run the project's checks later/);
    assert.doesNotMatch(text, NO_BUILD_ADVICE);
  });

  void it("below the threshold it recommends the test run, or the review when every run is counted", async () => {
    assert.equal(recommendedLabel(await card(split(() => false)!, false)), "Run the tests again");
    assert.equal(recommendedLabel(await card(split(() => true)!, false)), "Run the review again");
  });

  void it("ends as 'stopped' when stalled, paused or out of attempts, and keeps an earlier refusal", () => {
    const base = { improved: false, stalled: false, paused: false, score: 6, attempts: 2 };
    for (const [id, outcome] of [
      ["ff-stalled", { ...base, stalled: true }],
      ["ff-paused", { ...base, paused: true }],
      ["ff-exhausted", base],
    ] as const) {
      recordFastForwardStopV1(id, outcome, 5);
      assert.equal(readOperationTerminalOutcomeV1(id)?.state, "stopped", id);
      assert.ok(readOperationTerminalOutcomeV1(id)?.reason, id);
    }
    recordFastForwardStopV1("ff-improved", { ...base, improved: true }, 5);
    assert.equal(readOperationTerminalOutcomeV1("ff-improved"), undefined);
    recordFastForwardStopV1("ff-clean", { ...base, zeroFixableSuccess: true }, 5);
    assert.equal(readOperationTerminalOutcomeV1("ff-clean"), undefined);
    recordOperationTerminalOutcomeV1("ff-refused", { state: "refused", reason: "no model" });
    recordFastForwardStopV1("ff-refused", { ...base, stalled: true }, 5);
    assert.equal(readOperationTerminalOutcomeV1("ff-refused")?.state, "refused");
  });

  void it("ends as 'stopped' when the attempts run out with the score at or above the target", () => {
    for (const score of [9, 10]) {
      const id = `ff-exhausted-at-${score}`;
      recordFastForwardStopV1(id, { improved: false, stalled: false, paused: false, score, attempts: 5 } as never, 5);
      assert.equal(readOperationTerminalOutcomeV1(id)?.state, "stopped", id);
      assert.match(readOperationTerminalOutcomeV1(id)?.reason ?? "", /not reached after 5 attempts/);
    }
  });
});

void describe("the test-run-only instruction", () => {
  const conditions = {
    state: split(() => false),
    hasTaskFixableBlocker: false,
    hasFailingCheck: false,
    ownerChoseSuggestions: false,
  };

  void it("appears only when all conditions hold", () => {
    assert.ok(formatTestRunOnlyInstructionV1(conditions));
    for (const off of [
      { state: undefined },
      { state: split(() => true) },
      { hasTaskFixableBlocker: true },
      { hasFailingCheck: true },
      { ownerChoseSuggestions: true },
    ]) {
      assert.equal(formatTestRunOnlyInstructionV1({ ...conditions, ...off }), "", JSON.stringify(Object.keys(off)));
    }
    const template = fs.readFileSync(path.join(process.cwd(), "resources", "prompts", "apply-impl-review-code.md"), "utf8");
    assert.ok(template.includes("{{testRunOnlyInstruction}}"));
  });

  void it("asks for the Verification line and the item claims, and a sample answer counts for every item", () => {
    const text = formatTestRunOnlyInstructionV1(conditions);
    assert.match(text, /— <N> passed, 0 failed; post-edit source state/);
    assert.match(text, /## Plan Item Checklist/);
    assert.match(text, /Change no files/);
    assert.match(text, /If a test fails, report it and stop/);
    const answer = [
      "## Files Changed",
      "None.",
      "## Plan Item Checklist",
      ...ITEMS.map((item) => `- ${item} — done — dispatch.test.ts`),
      "## Verification",
      "- `node --test dispatch.test.ts` — 3 passed, 0 failed; post-edit source state",
    ].join("\n");
    for (const item of ITEMS) {
      assert.ok(text.includes(`- ${item}`));
      assert.ok(getApplicablePassingTestReportForItemV1(PLAN, item, answer), item);
    }
  });

  void it("a first counted report is progress, and a repeat of one already counted is not", async () => {
    const task = makeTask("newly-counted");
    const answer = [
      "## Files Changed",
      "None.",
      "## Plan Item Checklist",
      `- ${ITEMS[0]} — done — dispatch.test.ts`,
      "## Verification",
      "- `node --test dispatch.test.ts` — 3 passed, 0 failed; post-edit source state",
    ].join("\n");
    const built = reviewed({ implReviewFiles: ["a.ts"] });
    assert.deepEqual(await listNewlyCountedReportItemsV1(PLAN, answer, built, task.folder), [ITEMS[0]]);
    const counted = reviewed({ implReviewFiles: ["a.ts"], planItemEvidence: reportFor("2026-12-24T08:40:00.000Z", task.sha256) });
    assert.deepEqual(await listNewlyCountedReportItemsV1(PLAN, answer, counted, task.folder), []);
    for (const implReviewFiles of [[], ["deleted.ts"], Array.from({ length: 101 }, (_, i) => `f${i}.ts`)]) {
      assert.deepEqual(
        await listNewlyCountedReportItemsV1(PLAN, answer, reviewed({ implReviewFiles }), task.folder),
        [],
        "a report that could never be accepted is not progress"
      );
    }
  });
});

/* eslint-disable @typescript-eslint/no-var-requires */
const modelSelectionModule = require("../utils/modelSelection") as Record<string, unknown>;
const runnerRegistryModule = require("../runners/runnerRegistry") as Record<string, unknown>;
const promptTemplatesModule = require("../utils/promptTemplates") as Record<string, unknown>;
const contextPackModule = require("../utils/contextPack") as Record<string, unknown>;
const promptSizeGuardModule = require("../utils/promptSizeGuard") as Record<string, unknown>;
const runEditActionModule = require("../commands/runEditActionV1") as Record<string, unknown>;
const settingsModule = require("../config/settings") as Record<string, unknown>;
/* eslint-enable @typescript-eslint/no-var-requires */

const PRIVATE_ROOT_ID = configureWorkflowPrivateStorageRootV1(fs.mkdtempSync(path.join(ROOT, "private-")));
setChatInteractionTransactionStoreV1(
  createChatInteractionTransactionStoreV1({
    registry: getWorkflowPathRegistryV1(),
    fileStore: getWorkflowFileStoreV1(),
    privateRootId: PRIVATE_ROOT_ID,
  })
);

interface FakeReview {
  readonly score: number;
  readonly blockers: readonly string[];
  readonly extra?: string;
}

/** What a test can do after the run, while the fake providers are still installed. */
interface RunSession {
  readonly folder: string;
  readonly repo: string;
  readonly context: vscode.ExtensionContext;
  readonly decisions: WorkflowDecisionStoreV1;
  readonly dispatches: string[];
}

/** Drives the real Fast Forward command, faking only the providers and the editor's file system. */
async function runFastForward(input: {
  /** No review on disk, so the run's own initial review comes first. */
  readonly noReview?: boolean;
  /** The score and blockers of the first review: the one on disk, or with `noReview` the first dispatched. */
  readonly initialReview?: FakeReview;
  readonly beforeRun?: (folder: string) => Promise<void>;
  readonly afterRun?: (session: RunSession) => Promise<void>;
  readonly onDecisionsSaved?: (folder: string, decisionKeys: readonly string[]) => void;
  readonly name: string;
  readonly plan: string;
  readonly progress: (sha256: string) => Partial<TaskProgress>;
  /** The `## Plan deviations` body the Apply Review reports. */
  readonly applyDeviations?: string;
  readonly maxAttempts?: number;
  /** Leaves the project without a test script, so no editing round can run a test. */
  readonly noTestScript?: boolean;
  /** The re-review's score and blockers; the review on disk before the run stays clean. */
  readonly reReview?: { readonly score: number; readonly blockers: readonly string[]; readonly extra?: string };
}): Promise<{
  dispatches: string[];
  warnings: string[];
  cards: ReturnType<WorkflowDecisionStoreV1["listPending"]>;
  /** The chat lines the transcript renders, oldest first. */
  visibleLines: string[];
}> {
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(ROOT, `${input.name}-`)));
  const git = (args: string): string =>
    cp.execSync(`git -c user.email=test@example.invalid -c user.name=test ${args}`, { cwd: repo }).toString().trim();
  git("init -q");
  fs.writeFileSync(path.join(repo, "a.ts"), "export {};\n");
  // The review runs the project's checks, and a project with no test script holds for that instead.
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({
      scripts: {
        "check-types": "node --version",
        lint: "node --version",
        ...(input.noTestScript ? {} : { "test:unit": "node --version" }),
      },
    })
  );
  git("add a.ts package.json");
  git("commit -q -m init");
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "plans/\nresources/\n");
  copyPromptResources(repo);

  const folder = path.join(repo, "plans", "task");
  fs.mkdirSync(folder, { recursive: true });
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(repo, "a.ts"))).digest("hex");
  const progress = {
    taskFolder: "task",
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    stageReviewPasses: { "impl-high-review": 1 },
    implReviewFiles: ["a.ts"],
    ownership: {
      metaRoot: path.dirname(folder),
      projectRoot: repo,
      workspaceRoot: repo,
      boundAt: "2026-01-01T00:00:00.000Z",
      state: "resolved",
    },
    ...input.progress(sha256),
  };
  fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(progress, null, 2));
  fs.writeFileSync(path.join(folder, "task.md"), "# Task\n\nDo the thing.\n");
  fs.writeFileSync(path.join(folder, "plan.md"), "# Plan\n\n1. Do the thing.\n");
  fs.writeFileSync(path.join(folder, "plan-final.md"), input.plan);
  const summary = [
    "Changed one file.",
    "## Files Changed",
    "- `a.ts` — changed",
    "## Plan deviations",
    "None.",
    "## Verification",
    "- checked",
  ].join("\n\n");
  fs.writeFileSync(path.join(folder, "impl-summary.md"), summary);
  const applied =
    input.applyDeviations === undefined
      ? summary
      : [
          "<!-- ensemble:no-checklist-change -->",
          summary.replace("None.", () => input.applyDeviations!),
          "## Plan Item Checklist",
          "- Build the last step in dispatch.ts — not reached — later",
        ].join("\n\n");
  const review = (round: number): string => {
    const found: FakeReview = (round > 0 ? input.reReview : input.initialReview) ?? { score: 9, blockers: [] };
    return (
      `Readiness: ${found.score}/10\n\nRound ${round}. ${found.blockers.length === 0 ? "No blockers." : "Blocked."}\n\n` +
      `<!-- blockers:start -->\n${found.blockers.map((b) => `- ${b}\n`).join("")}<!-- blockers:end -->\n\n` +
      "<!-- progress: 1/13 -->\n" +
      (found.extra ?? "")
    );
  };
  const reviewPath = path.join(folder, "impl-high-review.md");
  const fingerprint = await computeWorkingTreeFingerprintV1(repo, { excludeAbsolutePaths: [reviewPath] });
  if (!input.noReview) {
    fs.writeFileSync(
      reviewPath,
      `${review(0)}\n<!-- reviewed-commit: ${git("rev-parse HEAD")} -->\n` +
        `<!-- reviewed-tree-fingerprint: ${fingerprint} -->\n<!-- review-pass: 1 -->\n`
    );
  }

  const dispatches: string[] = [];
  let reviews = 0;
  const transport: AgentTransportV1 = {
    runnerId: "stub-review-runner",
    invoke: (request, output) => {
      dispatches.push("review");
      reviews += 1;
      // A real reviewer echoes the pass it was given; without it a resumed run treats the review as a leftover.
      const pass = input.noReview
        ? `\n<!-- review-pass: ${progressOf(folder).stageReviewPasses?.["impl-high-review"]} -->\n`
        : "";
      output.write(
        `<<<ENSEMBLE_AI_RESULT_V1>>>\n${JSON.stringify({
          version: 1,
          correlation: request.correlation,
          kind: "completed",
          content: {
            contentType: "markdown-artifact.v1",
            schemaVersion: 1,
            markdown: review(input.noReview ? reviews - 1 : reviews) + pass,
          },
        })}\n<<<END_ENSEMBLE_AI_RESULT_V1>>>\n`
      );
      return Promise.resolve({ kind: "completed" as const });
    },
  };
  const opener = () => (request: {
    session: { reserve: (input: Record<string, unknown>) => unknown };
    mode: unknown;
  }) => ({
    reserveNext: (attemptId: string): unknown => ({
      kind: "reserved",
      reserved: {
        handle: request.session.reserve({
          attemptId,
          mode: request.mode,
          runnerId: transport.runnerId,
          providerId: "copilot",
          modelId: "claude-cli:sonnet@high",
        }),
        providerLabel: "Test Provider",
        storedModelId: "claude-cli:sonnet@high",
        createTransport: () => transport,
      },
    }),
  });

  const restores: (() => void)[] = [];
  const set = (target: Record<string, unknown>, name: string, value: unknown): void => {
    const original = target[name];
    target[name] = value;
    restores.push(() => void (target[name] = original));
  };
  const model = () => Promise.resolve({ source: "settings", modelId: "claude-cli:sonnet@high" });
  set(modelSelectionModule, "resolveModelForStage", model);
  set(modelSelectionModule, "resolveFreshModelForStage", model);
  set(runnerRegistryModule, "createV1RunnerSelectionOpener", opener);
  set(runnerRegistryModule, "preflightStageChainAvailabilityV1", () => Promise.resolve({ kind: "dispatchable" }));
  set(runnerRegistryModule, "checkImplementationAvailabilityForModel", () =>
    Promise.resolve({ availability: { available: true }, providerLabel: "Test CLI" }));
  set(runEditActionModule, "checkEditActionProviderPathGateV1", () => Promise.resolve({ ok: true }));
  set(runEditActionModule, "checkEditActionAvailabilityV1", () => Promise.resolve({ ok: true }));
  set(runEditActionModule, "runImplementationOrSealedV1", () => {
    dispatches.push("apply");
    fs.writeFileSync(path.join(repo, "a.ts"), `export const round = ${dispatches.length};\n`);
    return Promise.resolve({
      status: "completed",
      filesChanged: ["a.ts"],
      filesChangedUnknown: false,
      summary: applied,
      runnerId: "test-cli",
      providerLabel: "Test CLI",
      storedModelId: "cli:test-model",
    });
  });
  set(contextPackModule, "generateContextPack", () => Promise.resolve("ctx"));
  set(contextPackModule, "writeContextPack", () => Promise.resolve(vscode.Uri.file(path.join(folder, "task.md"))));
  set(promptTemplatesModule, "renderPromptTemplate", () => Promise.resolve("stub prompt"));
  set(promptSizeGuardModule, "checkAndConfirmPromptSize", () => Promise.resolve("ok"));
  set(settingsModule, "isAutoAdvanceEnabled", () => false);
  if (input.maxAttempts !== undefined) set(settingsModule, "getFastForwardMaxIterations", () => input.maxAttempts);
  set(settingsModule, "allowsDirtyWorktreeChanges", () => true);

  const files = vscode.workspace.fs as unknown as Record<string, unknown>;
  set(files, "readFile", async (uri: vscode.Uri) => new Uint8Array(await fs.promises.readFile(uri.fsPath)));
  set(files, "writeFile", async (uri: vscode.Uri, content: Uint8Array) => {
    await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
    await fs.promises.writeFile(uri.fsPath, content);
  });
  set(files, "rename", async (from: vscode.Uri, to: vscode.Uri) => {
    await fs.promises.rm(to.fsPath, { force: true });
    await fs.promises.rename(from.fsPath, to.fsPath);
  });
  set(files, "delete", (uri: vscode.Uri) => fs.promises.rm(uri.fsPath, { force: true, recursive: true }));
  set(files, "createDirectory", async (uri: vscode.Uri) => void (await fs.promises.mkdir(uri.fsPath, { recursive: true })));
  set(files, "readDirectory", async (uri: vscode.Uri) =>
    (await fs.promises.readdir(uri.fsPath, { withFileTypes: true })).map((e) => [e.name, e.isDirectory() ? 2 : 1]));
  set(files, "stat", async (uri: vscode.Uri) => {
    const stat = await fs.promises.stat(uri.fsPath);
    return { type: stat.isDirectory() ? 2 : 1, size: stat.size, ctime: stat.ctimeMs, mtime: stat.mtimeMs };
  });
  set(vscode.workspace as unknown as Record<string, unknown>, "workspaceFolders", [
    { uri: vscode.Uri.file(repo), name: "root", index: 0 },
  ]);

  const warnings: string[] = [];
  const surface: StatusSurface = { addEntry: (message): void => void warnings.push(message) };
  initNotificationRouter(surface);
  const store = new Map<string, unknown>([
    [`aiHelper.consent.v${DISCLAIMER_VERSION}`, { acceptedAt: "2026-01-01T00:00:00.000Z", version: DISCLAIMER_VERSION }],
  ]);
  const memento = {
    keys: () => [...store.keys()],
    get: (key: string, fallback?: unknown) => (store.has(key) ? store.get(key) : fallback),
    update: (key: string, value: unknown) => {
      store.set(key, value);
      if (key === "workflowDecisions") {
        input.onDecisionsSaved?.(folder, (value as { decisionKey: string }[]).map((decision) => decision.decisionKey));
      }
      return Promise.resolve();
    },
  } as unknown as vscode.Memento;
  const context = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(repo),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext;
  __extensionContextV1TestOnly.set(context);
  let visibleLines: string[] = [];
  try {
    await input.beforeRun?.(folder);
    await fastForwardReviewWithAI(vscode.Uri.file(repo), context, { taskFolderPath: folder }, undefined);
    visibleLines = (await readChatHistory(folder, folder)).filter((m) => m.kind === undefined).map((m) => m.text);
    await input.afterRun?.({ folder, repo, context, decisions: new WorkflowDecisionStoreV1(memento), dispatches });
  } finally {
    __extensionContextV1TestOnly.reset();
    deactivateNotificationRouter();
    for (const restore of restores.reverse()) restore();
  }
  return { dispatches, warnings, cards: new WorkflowDecisionStoreV1(memento).listPending(), visibleLines };
}

const labelsOf = (cards: Awaited<ReturnType<typeof runFastForward>>["cards"]): string[] =>
  cards.flatMap((decision) => decision.options.map((option) => option.label));

void describe("Fast Forward itself", () => {
  void it("reviews a newer counted report first, with no Apply Review, then holds with one card", async () => {
    const run = await runFastForward({
      name: "ff-review-first",
      plan: PLAN,
      progress: (sha256) => ({
        reviewScoreHistory: [
          {
            stage: "impl-high-review",
            score: 9,
            attemptId: "r1",
            at: new Date(Date.now() - 60_000).toISOString(),
            blockerCount: 0,
            taskFixableCount: 0,
          },
        ],
        planItemEvidence: reportFor(new Date(Date.now() - 30_000).toISOString(), sha256),
      }),
    });
    assert.deepEqual(run.dispatches, ["review"], JSON.stringify(run.warnings));
    assert.equal(run.cards.length, 1, JSON.stringify(run.cards.map((c) => c.whatHappened)));
    assert.ok(labelsOf(run.cards).includes("Run the review again"), JSON.stringify([run.cards, run.warnings]));
  });

  void it("a stop with unbuilt steps posts no such card and keeps today's advice", async () => {
    const run = await runFastForward({
      name: "ff-unbuilt",
      plan: `${PLAN}- [ ] Build the last step in dispatch.ts\n`,
      progress: () => ({}),
    });
    assert.ok(run.dispatches.includes("apply"), JSON.stringify(run));
    assert.ok(
      run.warnings.some((message) => /run Implementation to build them/.test(message)),
      JSON.stringify(run.warnings)
    );
    const labels = labelsOf(run.cards);
    assert.ok(
      !labels.includes("Run the review again") && !labels.includes("Run the tests again"),
      JSON.stringify(labels)
    );
  });

  const evidenceCardsOf = (run: Awaited<ReturnType<typeof runFastForward>>) =>
    run.cards.filter((decision) => decision.options.some((option) => /Run the (tests|review) again/.test(option.label)));
  const exhausted = (name: string, plan: string, reReview?: { score: number; blockers: readonly string[] }) =>
    runFastForward({ name, plan, progress: () => ({}), maxAttempts: 1, reReview, applyDeviations: "None." });

  void it("posts one card when one attempt runs out and only test evidence is missing (v1f4 item 3)", async () => {
    const run = await exhausted("ff-limit-evidence", PLAN);
    assert.equal(run.dispatches.filter((d) => d === "review").length, 1, JSON.stringify(run));
    assert.equal(evidenceCardsOf(run).length, 1, JSON.stringify(run));
    assert.ok(run.warnings.some((m) => /The ways on are on the card in this task's chat/.test(m)), JSON.stringify(run.warnings));
    assert.ok(!run.warnings.some((m) => /target not reached/.test(m)), JSON.stringify(run.warnings));
  });

  void it("posts none at the limit with an unbuilt step, or with a low score and blockers", async () => {
    for (const run of [
      await exhausted("ff-limit-unbuilt", `${PLAN}- [ ] Build the last step in dispatch.ts\n`),
      await exhausted("ff-limit-blocked", PLAN, { score: 6, blockers: ["[completion] [task-fixable] A defect"] }),
    ]) {
      assert.equal(evidenceCardsOf(run).length, 0, JSON.stringify(run));
      assert.ok(!run.warnings.some((m) => /The ways on are on the card/.test(m)), JSON.stringify(run.warnings));
    }
  });

  void it("with no test script, the open-items card after a review claims no round that changed no files", async () => {
    const run = await runFastForward({ name: "ff-no-test-script", plan: PLAN, progress: () => ({}), noTestScript: true });
    assert.ok(!run.dispatches.includes("apply"), JSON.stringify(run));
    const openItems = run.cards.filter((decision) => decision.decisionKey === "openPlanItemsNeedDecision");
    assert.equal(openItems.length, 1, JSON.stringify(run));
    assert.match(openItems[0]!.whatHappened, /^No plan item is unticked, but 12 ticked items are not verified yet/);
    assert.doesNotMatch(`${openItems[0]!.whatHappened}\n${openItems[0]!.whyUserNeeded}`, /changed no files|empty round/);
  });

  void it("a directly started run that stops for a card ends with the reason as its last chat line", async () => {
    const deviationId = parsePlanDeviationsV1("## Plan deviations\n\n- Used a helper instead of the named file.\n")[0]!.id;
    const run = await runFastForward({
      name: "ff-card-stop",
      plan: `${PLAN}- [ ] Build the last step in dispatch.ts\n`,
      progress: () => ({}),
      applyDeviations: "- Used a helper instead of the named file.",
      reReview: {
        score: 6,
        blockers: ["[completion] [task-fixable] The last step is not built"],
        extra: `\n## Plan deviation advice\n\n- ${deviationId}: advise against - the plan names the file\n`,
      },
    });
    assert.deepEqual(run.dispatches, ["apply", "review"], JSON.stringify(run));
    const deviationCard = run.cards.find((card) => card.decisionKey === `ownerPlanDecision:${deviationId}`);
    assert.equal(deviationCard?.recommendation.kind, "none", JSON.stringify(run.cards));
    assert.match(deviationCard.recommendation.reasoning, /advises against approving this: the plan names the file/);
    const last = run.visibleLines.at(-1) ?? "";
    assert.match(last, /^Fast Forward \(.+\) stopped and is waiting for your answer:/, JSON.stringify(run));
    assert.match(last, /click Fast Forward to continue if nothing starts by itself\.$/);
  });
});

const PRESSED_PLAN = `${PLAN}- [x] Check the returned message before use\n`;
const DEVIATION = parsePlanDeviationsV1("## Plan deviations\n\n- A subject-only message is accepted.\n")[0]!;
const OWNER_BLOCKER =
  "[completion] [environmental] Narrowing needs an owner decision: `Check the returned message before use` — " +
  `an empty body is accepted (open card ${DEVIATION.id})`;
const TOOLCHAIN_BLOCKER = "[completion] [needs-toolchain] Run the generator and commit its output";
const STILL_BROKEN: FakeReview = { score: 6, blockers: ["[completion] [task-fixable] The last step is still wrong"] };

const postDeviationCard = async (folder: string): Promise<void> => {
  await postOwnerPlanDecisionCardV1({ taskFolderPath: folder, stage: "impl-high-review", block: DEVIATION, route: "round" });
};

const stopCardOf = (session: RunSession) => {
  const card = session.decisions.listPending().find((d) => d.decisionKey === "reviewPlateauEscalation");
  assert.ok(card, JSON.stringify(session.decisions.listPending().map((d) => d.decisionKey)));
  const keepIterating = card.options.find((option) => option.optionId === "keepIterating")!;
  assert.ok(keepIterating.effect.kind === "command");
  return { card, keepIterating, arg: keepIterating.effect.args![0] as Record<string, unknown> };
};

const progressOf = (folder: string): TaskProgress =>
  JSON.parse(fs.readFileSync(path.join(folder, "task-progress.json"), "utf8")) as TaskProgress;

/** Presses the stop card's "Keep iterating"; only a Fast Forward dispatch is carried out for real. */
async function pressKeepIterating(session: RunSession) {
  const { card, keepIterating, arg } = stopCardOf(session);
  await session.decisions.resolve(card.decisionId, "keepIterating");
  const task = {
    canonicalId: session.folder,
    taskFolderPath: session.folder,
    folderName: "task",
    sourceScopeKey: session.folder,
    progress: progressOf(session.folder),
  };
  const inventory = Object.assign(Object.create(TaskInventory.prototype) as object, {
    visibleTasks: [task],
    taskByCanonicalId: new Map([[session.folder, task]]),
    suppressionAliasMap: new Map(),
    refresh: () => Promise.resolve(),
    getTasks: () => [task],
    getTaskById: () => task,
    getTaskByPath: () => task,
    getVisibleTaskForSuppressedId: () => undefined,
    getVisibleTaskForSuppressedPath: () => undefined,
  }) as unknown as TaskInventory;
  const currentTask = Object.assign(Object.create(CurrentTaskStore.prototype) as object, {
    get: () => undefined,
    set: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  }) as unknown as CurrentTaskStore;
  const api = vscode as unknown as { commands?: Record<string, unknown> };
  api.commands ??= {};
  const original = api.commands.executeCommand;
  const commands: string[] = [];
  api.commands.executeCommand = async (command: string, commandArg: unknown): Promise<boolean> => {
    commands.push(command);
    if (command === "vs-code-ai-helper.fastForwardReviewWithAI") {
      await fastForwardReviewWithAI(vscode.Uri.file(session.repo), session.context, commandArg as never, undefined);
    }
    return true;
  };
  const before = session.dispatches.length;
  try {
    await resumeAndApplyCurrentStageActionV1(inventory, currentTask, arg as never);
  } finally {
    api.commands.executeCommand = original;
  }
  return { label: keepIterating.label, commands, dispatched: session.dispatches.slice(before) };
}

type Pressed = Awaited<ReturnType<typeof pressKeepIterating>>;

/** Every ticked item verified by a review, so the gate reads the plan as complete. */
const completePlanEvidence = (): Partial<TaskProgress> => ({
  planItemEvidence: [...PRESSED_PLAN.matchAll(/^- \[x\] (.+)$/gm)].map(([, itemText]) => ({
    planRevision: getPlanRevisionV1(PRESSED_PLAN),
    itemKey: normalizeChecklistItemTextV1(itemText!),
    itemText: itemText!,
    claims: [],
    verifications: [{ at: "2026-01-01T00:00:00.000Z", evidence: "verified by review" }],
  })),
});

/** A run whose initial review stops it for the owner, with a deviation card already open. */
const pausedRun = (
  name: string,
  blockers: readonly string[],
  afterRun: (session: RunSession) => Promise<void>,
  progress: () => Partial<TaskProgress> = () => ({})
) =>
  runFastForward({
    name,
    plan: PRESSED_PLAN,
    progress,
    noReview: true,
    initialReview: { score: 6, blockers },
    reReview: STILL_BROKEN,
    applyDeviations: "None.",
    maxAttempts: 3,
    beforeRun: postDeviationCard,
    afterRun,
  });

void describe("Keep iterating after a Fast Forward that stopped for the owner (f8, 2026-12-30)", () => {
  void it("continues Fast Forward past its first cycle once the deviation card is approved", async () => {
    let pressed: Pressed | undefined;
    const run = await pausedRun("ff-incident", [OWNER_BLOCKER], async (session) => {
      assert.equal(progressOf(session.folder).status, "paused");
      const deviation = session.decisions.listPending().find((d) => d.decisionKey === `ownerPlanDecision:${DEVIATION.id}`)!;
      const approve = deviation.options.find((option) => option.optionId === "approve-deviation")!;
      assert.ok(approve.effect.kind === "command");
      await recordOwnerPlanDecisionV1(approve.effect.args![0] as never);
      await session.decisions.resolve(deviation.decisionId, approve.optionId);
      assert.match(stopCardOf(session).keepIterating.label, /resume Fast Forward \(iteration 0 of 3\)/);
      pressed = await pressKeepIterating(session);
    });
    assert.ok(pressed, JSON.stringify(run.warnings));
    assert.deepEqual(pressed.commands, ["vs-code-ai-helper.fastForwardReviewWithAI"], JSON.stringify(run.warnings));
    assert.ok(pressed.dispatched.filter((d) => d === "apply").length >= 2, JSON.stringify([pressed, run.warnings]));
  });

  void it("keeps a mixed stop's pause on record, and the resumed run applies before it stops", async () => {
    let pressed: Pressed | undefined;
    const run = await pausedRun("ff-mixed", [OWNER_BLOCKER, TOOLCHAIN_BLOCKER], async (session) => {
      assert.deepEqual(session.dispatches, ["review"]);
      const { keepIterating, arg } = stopCardOf(session);
      assert.notEqual(keepIterating.label, UNRESUMABLE_KEEP_ITERATING_LABEL_V1);
      assert.equal(isFastForwardResumeStateTrustedV1(arg.resumeFastForwardV1 as never, session.folder), true);
      pressed = await pressKeepIterating(session);
    }, completePlanEvidence);
    assert.ok(pressed, JSON.stringify(run.warnings));
    assert.equal(pressed.dispatched[0], "apply", JSON.stringify([pressed, run.warnings]));
  });

  void it("runs an Apply Review when nothing was answered and only owner blockers remain", async () => {
    let pressed: Pressed | undefined;
    const run = await pausedRun("ff-unanswered", [OWNER_BLOCKER], async (session) => {
      pressed = await pressKeepIterating(session);
    }, completePlanEvidence);
    assert.ok(pressed, JSON.stringify(run.warnings));
    assert.equal(pressed.dispatched[0], "apply", JSON.stringify([pressed, run.warnings]));
    assert.ok(pressed.dispatched.includes("review"), JSON.stringify(pressed));
  });

  void it("does not resume once a different Fast Forward run has started", async () => {
    let pressed: Pressed | undefined;
    await pausedRun("ff-replaced", [OWNER_BLOCKER], async (session) => {
      markFastForwardRunActiveV1(session.folder, { attemptNumber: 0, maxAttempts: 3 });
      clearFastForwardRunActiveV1(session.folder);
      pressed = await pressKeepIterating(session);
    });
    assert.equal(pressed?.label, UNRESUMABLE_KEEP_ITERATING_LABEL_V1);
    assert.ok(!pressed.commands.includes("vs-code-ai-helper.fastForwardReviewWithAI"), JSON.stringify(pressed));
  });

  void it("does not resume a run that was cancelled after it raised the card", async () => {
    let pressed: Pressed | undefined;
    let cancelled = false;
    const run = await runFastForward({
      name: "ff-cancelled",
      plan: PRESSED_PLAN,
      progress: () => ({}),
      noReview: true,
      initialReview: { score: 6, blockers: [OWNER_BLOCKER] },
      onDecisionsSaved: (folder, keys) => {
        if (!cancelled && keys.includes("reviewPlateauEscalation")) {
          cancelled = true;
          for (const operation of taskOperations.getLocalTaskOperations(folder)) {
            if (operation.parentId === undefined) taskOperations.cancelOperation(operation.id);
          }
        }
      },
      afterRun: async (session) => {
        pressed = await pressKeepIterating(session);
      },
    });
    assert.ok(cancelled, JSON.stringify(run.warnings));
    assert.equal(pressed?.label, UNRESUMABLE_KEEP_ITERATING_LABEL_V1);
    assert.ok(!pressed.commands.includes("vs-code-ai-helper.fastForwardReviewWithAI"), JSON.stringify(pressed));
  });
});

void describe("whether this run's own escalation still has the task paused", () => {
  const startedAt = Date.parse("2026-12-30T14:00:00.000Z");
  const escalation = { kind: "plateau", stage: "impl-high-review", at: "2026-12-30T14:42:00.000Z", reason: "stuck" };
  const paused = (overrides: Record<string, unknown> = {}) =>
    ({ status: "paused", currentStage: "impl-high-review", escalation, ...overrides }) as unknown as TaskProgress;
  const check = (progress: TaskProgress, lastRidden?: string) =>
    isPausedByThisRunsEscalationV1({
      progress,
      targetStage: "impl-high-review",
      runStartedAtMs: startedAt,
      lastRiddenThroughEscalationAt: lastRidden,
    });

  void it("is true for the run's own pause only", () => {
    assert.equal(check(paused()), true);
    assert.equal(check(paused({ escalation: { ...escalation, at: "2026-12-30T13:00:00.000Z" } })), false);
    assert.equal(check(paused({ escalation: { ...escalation, stage: "impl-low-review" } })), false);
    assert.equal(check(paused({ currentStage: "impl-low-review" })), false);
    assert.equal(check(paused(), escalation.at), false);
    assert.equal(check(paused({ status: "active" })), false);
    assert.equal(check(paused({ escalation: undefined })), false);
  });
});
