/**
 * Unit tests for the `applyReviewerVerifiedTicks` command (workflow 3
 * continuation plan, Part 5) — the one-click path that ticks plan-final.md
 * from a reviewer's `## Verified Complete` list, so an operator is no longer
 * asked to retype a verification the reviewer already performed.
 *
 * Structured the same way as reconcilePlanChecklistCommand.test.ts: a real
 * temp task folder, `vscode.workspace.fs` backed by real disk, and
 * `vscode.window.showWarningMessage` stubbed to drive the confirmation modal.
 *
 * Covered here:
 *   1. The happy path — a review naming unticked items ticks exactly those,
 *      through the monotonic merge (never unticking anything already done).
 *   2. Refusals that must write nothing: no review artifact, no
 *      `## Verified Complete` block, every named item already ticked, no
 *      plan checklist at all, task not on a review stage.
 *   3. Items the review names that do not resolve to any unchecked plan item
 *      (paraphrased/foreign text) are silently skipped, not errors.
 *   4. Cancelling the confirmation writes nothing.
 *   5. The plan changing between the read and the confirmation is resolved by
 *      re-deriving against the fresh content rather than aborting (ticking is
 *      monotonic and text-matched, so recomputation is always safe).
 */
import * as assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { createHash } from "node:crypto";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { acquireWorkAdmissionV1 } from "../state/workAdmissionV1";
import { cancelDeferredOptionRunV1 } from "../utils/deferredOptionRunV1";
import { normalizePath } from "../utils/taskRoot";
import {
  applyAcceptedTicksNowV1,
  applyReviewerVerifiedTicks,
  applyReviewerVerifiedTicksConfirmedV1,
  applyReviewerVerifiedTicksNowV1,
  recordReviewerVerificationOfTickedItemsV1,
} from "../commands/applyReviewerVerifiedTicks";
import { TaskInventory } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { TaskProgress } from "../types/taskProgress";
import {
  diagnoseApplicablePassingTestReportForItemV1,
  getApplicablePassingTestReportForItemV1,
  getPlanRevisionV1,
  normalizeChecklistItemTextV1,
} from "../utils/implementationChecklist";
import {
  StatusSurface,
  deactivateNotificationRouter,
  initNotificationRouter,
} from "../utils/notificationRouter";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { WorkflowDecisionCommandResultV1, WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { clearFormPlanWriteMarkerV1, markFormPlanWriteV1 } from "../utils/formPlanWriteMarkerV1";
import { safeRemoveDir } from "./testFsUtils";
import { readChatHistory } from "../utils/chatHistoryStore";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import {
  markFastForwardRunActiveV1,
  clearFastForwardRunActiveV1,
  getFastForwardSessionIdV1,
  getFastForwardRunEpochV1,
  __resetFastForwardRunsForTestV1,
  clearFastForwardRunPausedProvenanceV1,
} from "../utils/activeFastForwardRunsV1";

const ROOT = nodeFs.mkdtempSync(
  nodePath.join(nodeOs.tmpdir(), "ensemble-apply-verified-ticks-test-")
);
after(() => {
  safeRemoveDir(ROOT);
});

// Part 3, Step 5: `applyReviewerVerifiedTicksConfirmedV1` now dispatches
// "resumeAndApplyCurrentStageAction" ("and try again") once it succeeds. A
// module-scoped no-op registration (each test file is its own node:test
// child process, so this cannot leak into other files) keeps every existing
// happy-path test from hitting the stub's "not registered" throw; tests that
// care which task it was dispatched for read `resumeAndApplyCurrentStageActionCalls`.
const resumeAndApplyCurrentStageActionCalls: unknown[] = [];
vscode.commands.registerCommand("vs-code-ai-helper.resumeAndApplyCurrentStageAction", (arg?: unknown) => {
  resumeAndApplyCurrentStageActionCalls.push(arg);
});

const CHECKLIST_PLAN = [
  "<!-- ensemble:implementation-checklist -->",
  "",
  "- [x] Split the artifacts",
  "- [ ] Wire the completeness gate",
  "- [ ] Add the retry button",
  "",
].join("\n");

const PLAN_WITHOUT_CHECKLIST = ["# Final Plan", "", "Prose only, no checklist.", ""].join("\n");

const REVIEW_WITH_VERIFIED_ITEMS = [
  "Readiness: 9/10",
  "",
  "<!-- verified-complete:start -->",
  "- Wire the completeness gate",
  "<!-- verified-complete:end -->",
  "",
  "<!-- blockers:start -->",
  "<!-- blockers:end -->",
].join("\n");

const REVIEW_WITH_NO_VERIFIED_BLOCK = [
  "Readiness: 9/10",
  "",
  "<!-- blockers:start -->",
  "<!-- blockers:end -->",
].join("\n");

const BASE_UPDATED_AT = "2026-08-16T00:00:00.000Z";

function writeProgress(folder: string, progress: TaskProgress): void {
  nodeFs.writeFileSync(
    nodePath.join(folder, "task-progress.json"),
    JSON.stringify(progress, undefined, 2),
    "utf8"
  );
}

function readPlan(folder: string): string {
  return nodeFs.readFileSync(nodePath.join(folder, "plan-final.md"), "utf8");
}

function makeTask(
  name: string,
  options: {
    plan?: string;
    review?: string;
    currentStage?: TaskProgress["currentStage"];
    planItemEvidence?: TaskProgress["planItemEvidence"];
  }
): { folder: string; progress: TaskProgress } {
  const folder = nodePath.join(ROOT, ".ensemble", name);
  nodeFs.mkdirSync(folder, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(folder, "plan-final.md"), options.plan ?? CHECKLIST_PLAN, "utf8");
  if (options.review !== undefined) {
    nodeFs.writeFileSync(nodePath.join(folder, "impl-high-review.md"), options.review, "utf8");
  }
  const progress: TaskProgress = {
    taskFolder: name,
    currentStage: options.currentStage ?? "impl-high-review",
    status: "active",
    createdAt: BASE_UPDATED_AT,
    updatedAt: BASE_UPDATED_AT,
    planItemEvidence: options.planItemEvidence,
  } as TaskProgress;
  writeProgress(folder, progress);
  return { folder, progress };
}

function makeInventory(
  canonicalId: string,
  folder: string,
  progress: TaskProgress
): { inventory: TaskInventory; refreshCount: () => number } {
  let refreshes = 0;
  const inv = Object.create(TaskInventory.prototype) as TaskInventory;
  const task = {
    canonicalId,
    taskFolderPath: folder,
    folderName: nodePath.basename(folder),
    sourceScopeKey: canonicalId,
    progress,
  };
  // @ts-expect-error — direct field init on stub
  inv.visibleTasks = [task];
  // @ts-expect-error — direct field init on stub
  inv.taskByCanonicalId = new Map([[canonicalId, task]]);
  // @ts-expect-error — direct field init on stub
  inv.suppressionAliasMap = new Map();
  inv.refresh = (): Promise<void> => {
    refreshes++;
    return Promise.resolve();
  };
  inv.getTasks = (): Array<typeof task> => [task];
  inv.getTaskById = (id: string): typeof task | undefined =>
    id === canonicalId ? task : undefined;
  inv.getTaskByPath = (p: string): typeof task | undefined => (p === folder ? task : undefined);
  inv.getVisibleTaskForSuppressedId = (): undefined => undefined;
  inv.getVisibleTaskForSuppressedPath = (): undefined => undefined;
  return { inventory: inv, refreshCount: (): number => refreshes };
}

function makeStore(persistedId?: string): CurrentTaskStore {
  const store = Object.create(CurrentTaskStore.prototype) as CurrentTaskStore;
  store.get = (): string | undefined => persistedId;
  store.set = async (): Promise<void> => { /* no-op */ };
  store.clear = async (): Promise<void> => { /* no-op */ };
  return store;
}

type Captured = { method: string; message: string };

function installWindowStub(options: {
  answer?: string;
  onModal?: () => void;
}): { captured: Captured[]; restore: () => void } {
  const captured: Captured[] = [];
  const surface: StatusSurface = {
    addEntry: (message: string, level: "info" | "warning" | "error"): void => {
      captured.push({ method: level === "info" ? "info" : level, message });
    },
  };
  initNotificationRouter(surface);

  const win = vscode.window as unknown as Record<string, unknown>;
  const origWarn = win.showWarningMessage;

  win.showWarningMessage = (
    msg: string,
    ...rest: unknown[]
  ): Promise<string | undefined> => {
    const isModal =
      typeof rest[0] === "object" &&
      rest[0] !== null &&
      (rest[0] as { modal?: boolean }).modal === true;
    if (!isModal) {
      captured.push({ method: "warning", message: msg });
      return Promise.resolve(undefined);
    }
    captured.push({ method: "modal", message: msg });
    options.onModal?.();
    return Promise.resolve(options.answer);
  };

  return {
    captured,
    restore: (): void => {
      win.showWarningMessage = origWarn;
      deactivateNotificationRouter();
    },
  };
}

function installWorkspaceFolders(): { restore: () => void } {
  const orig = (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders;
  (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = [
    { uri: vscode.Uri.file(ROOT), name: "apply-verified-ticks-root", index: 0 },
  ];
  return {
    restore: (): void => {
      (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = orig;
    },
  };
}

function installRealFs(): { restore: () => void } {
  const fs = vscode.workspace.fs as unknown as Record<string, unknown>;
  const orig = {
    readFile: fs.readFile,
    writeFile: fs.writeFile,
    createDirectory: fs.createDirectory,
  };
  fs.readFile = async (uri: vscode.Uri): Promise<Uint8Array> =>
    new TextEncoder().encode(await nodeFs.promises.readFile(uri.fsPath, "utf8"));
  fs.writeFile = async (uri: vscode.Uri, data: Uint8Array): Promise<void> => {
    await nodeFs.promises.writeFile(uri.fsPath, Buffer.from(data));
  };
  fs.createDirectory = async (uri: vscode.Uri): Promise<void> => {
    await nodeFs.promises.mkdir(uri.fsPath, { recursive: true });
  };
  return {
    restore: (): void => {
      fs.readFile = orig.readFile;
      fs.writeFile = orig.writeFile;
      fs.createDirectory = orig.createDirectory;
    },
  };
}

function makeExtensionContext(): vscode.ExtensionContext {
  const backing = new Map<string, unknown>();
  const memento = {
    keys: (): readonly string[] => [...backing.keys()],
    get: <T>(key: string, defaultValue?: T): T | undefined =>
      backing.has(key) ? (backing.get(key) as T) : defaultValue,
    update: (key: string, value: unknown): Thenable<void> => {
      if (value === undefined) { backing.delete(key); } else { backing.set(key, value); }
      return Promise.resolve();
    },
  };
  return {
    subscriptions: [] as vscode.Disposable[],
    extensionUri: vscode.Uri.file(ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext;
}

/**
 * `applyReviewerVerifiedTicks` no longer confirms via a modal — it posts a
 * `WorkflowDecisionV1` (case 2, applyReviewerVerifiedTicks.ts's doc comment)
 * and returns. This driver wires the process-wide extension context so the
 * decision store persists, captures whatever decision was posted, optionally
 * injects `interference` between posting and confirming, and when `confirm`
 * is true resolves the "apply" option and runs
 * `applyReviewerVerifiedTicksConfirmedV1` — exactly what choosing "Apply" in
 * Chat With AI would dispatch.
 */
async function run(
  name: string,
  taskOptions: {
    plan?: string;
    review?: string;
    currentStage?: TaskProgress["currentStage"];
    planItemEvidence?: TaskProgress["planItemEvidence"];
  },
  confirmOptions: {
    confirm?: boolean;
    interference?: (folder: string) => void;
    /**
     * RC2 item 8, Step 37 follow-up (narrowed blocker `bbd42447-…-1`): when
     * true, confirm by re-dispatching through the "apply" option's OWN
     * `effect.args` — the same args `chatView.ts`'s real dispatch passes to
     * `vscode.commands.executeCommand` — instead of a hand-built
     * `{ canonicalId, taskFolderPath }`. Needed to exercise `offeredItems`,
     * which only exists on the real card's effect, not this shortcut.
     */
    useRealEffectArgs?: boolean;
  },
  arg?: unknown
): Promise<{
  captured: Captured[];
  folder: string;
  refreshes: number;
  decision?: WorkflowDecisionV1;
  confirmedResult?: WorkflowDecisionCommandResultV1 | void;
}> {
  const { folder, progress } = makeTask(name, taskOptions);
  const canonicalId = `canonical-${name}`;
  const { inventory, refreshCount } = makeInventory(canonicalId, folder, progress);
  const workspace = installWorkspaceFolders();
  const fs = installRealFs();
  const win = installWindowStub({});
  const context = makeExtensionContext();
  __extensionContextV1TestOnly.set(context);
  try {
    await applyReviewerVerifiedTicks(
      inventory,
      makeStore(canonicalId),
      (arg ?? { canonicalId, taskFolderPath: folder }) as never
    );
    const store = new WorkflowDecisionStoreV1(context.workspaceState);
    const decision = store
      .listPending(canonicalId)
      .find((d) => d.decisionKey === "applyReviewerVerifiedTicks");
    if (decision) {
      const applyOption = decision.options.find((o) => o.optionId === "apply");
      win.captured.push({
        method: "modal",
        message: `${decision.whatHappened}\n${applyOption?.label ?? ""}\n${applyOption?.consequence ?? ""}`,
      });
    }
    confirmOptions.interference?.(folder);
    let confirmedResult: WorkflowDecisionCommandResultV1 | void = undefined;
    if (confirmOptions.confirm && decision) {
      const resolved = await store.resolve(decision.decisionId, "apply");
      if (resolved.kind === "resolved") {
        const applyOption = decision.options.find((o) => o.optionId === "apply");
        const confirmArg =
          confirmOptions.useRealEffectArgs && applyOption?.effect.kind === "command"
            ? (applyOption.effect.args?.[0] as never)
            : ({ canonicalId, taskFolderPath: folder } as never);
        confirmedResult = await applyReviewerVerifiedTicksConfirmedV1(inventory, makeStore(canonicalId), confirmArg);
      }
    }
    // bugs4 item 32: the withheld-for-test-evidence outcome is a chat card now, not a pop-up.
    for (const offer of [...store.listPending(folder), ...store.listPending(canonicalId)].filter(
      (d) => d.decisionKey === "chatActionOffer:resumeAndApplyCurrentStageAction"
    )) {
      win.captured.push({ method: "chat", message: offer.whatHappened });
    }
    return { captured: win.captured, folder, refreshes: refreshCount(), decision, confirmedResult };
  } finally {
    win.restore();
    fs.restore();
    workspace.restore();
    __extensionContextV1TestOnly.reset();
  }
}

void describe("applyReviewerVerifiedTicks — happy path", () => {
  void it("ticks exactly the review's verified-and-unchecked items, never unticking anything", async () => {
    const result = await run(
      "happy",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      { confirm: true }
    );
    const plan = readPlan(result.folder);
    assert.match(plan, /- \[x\] Split the artifacts/, "already-ticked item stays ticked");
    assert.match(plan, /- \[x\] Wire the completeness gate/, "the verified item is now ticked");
    assert.match(plan, /- \[ \] Add the retry button/, "an item never named by the review stays unticked");
    assert.equal(result.refreshes, 1);
    // The last "info" entry, not the first: posting the decision itself now
    // also notifies at "info" level when its gating is non-blocking (item 13
    // — the headline/severity must reflect `gating`, not always be a
    // warning), so the first "info" entry can be that announcement rather
    // than this command's own completion message.
    assert.match(
      result.captured.filter((m) => m.method === "info").pop()?.message ?? "",
      /Applied 1 reviewer-verified tick/
    );
    const modal = result.captured.find((m) => m.method === "modal")?.message ?? "";
    assert.match(modal, /Apply 1 Reviewer-Verified Tick/);
    assert.match(modal, /Wire the completeness gate/);
    // Part 3, Step 5: applying succeeds, so it also tries the stage's next
    // action again.
    assert.deepEqual(resumeAndApplyCurrentStageActionCalls.at(-1), {
      taskFolderPath: result.folder,
      resumeFastForwardV1: undefined,
    });
  });

  // RC3 item 4, Step 3: when a Fast Forward run was genuinely active at the
  // moment this card was posted, "Apply" resumes Fast Forward (via the same
  // `resumeFastForwardV1` path RC2 item 12 wired up for the plateau card)
  // instead of running a single cycle — captured then, forwarded verbatim
  // through the option's own effect args to the confirm command.
  void it("resumes Fast Forward on Apply when a Fast Forward run is active at post time", async () => {
    const folder = nodePath.join(ROOT, ".ensemble", "ff-active");
    markFastForwardRunActiveV1(folder, { attemptNumber: 1, maxAttempts: 3 });
    // Production ordering (review-flagged completion fix, round 3,
    // 2026-09-30): no manual `recordFastForwardRunPausedV1` call here —
    // production never calls it before the card is built either.
    // `stampFastForwardResumeProvenanceV1` (activeFastForwardRunsV1.ts) now
    // records the pause itself, synchronously, at the exact moment
    // `postApplyReviewerVerifiedTicksDecisionV1`'s "apply" option is built
    // below — the SAME call this test exercises — so the card is trusted
    // the instant it is posted, with no separate setup step required.
    try {
      const result = await run(
        "ff-active",
        { review: REVIEW_WITH_VERIFIED_ITEMS },
        {
          confirm: true,
          useRealEffectArgs: true,
          // The run that paused to raise this card has ended by the time the
          // owner answers it. While it still runs, the store refuses the
          // dispatching option (bugs3 Step 2: "is running for this task, so …
          // would start another action beside it").
          interference: (taskFolder) => clearFastForwardRunActiveV1(taskFolder),
        }
      );
      const applyOption = result.decision?.options.find((o) => o.optionId === "apply");
      assert.ok(applyOption, "the apply option must be offered");
      assert.equal(applyOption.label, "Apply 1 Reviewer-Verified Tick and resume Fast Forward (iteration 1 of 3)");
      assert.match(applyOption.consequence, /Resumes Fast Forward at iteration 1 of 3/);
      const lastCall = resumeAndApplyCurrentStageActionCalls.at(-1) as
        | { resumeFastForwardV1?: { fastForwardCapturedAtMsV1?: unknown } }
        | undefined;
      // bugs5 Step 19: the card also records when it captured the run (a clock value), so check it
      // is present and compare the rest.
      assert.equal(typeof lastCall?.resumeFastForwardV1?.fastForwardCapturedAtMsV1, "number");
      const { fastForwardCapturedAtMsV1: _capturedAt, ...resumeRest } = lastCall?.resumeFastForwardV1 ?? {};
      assert.deepEqual(
        { ...lastCall, resumeFastForwardV1: resumeRest },
        {
          taskFolderPath: result.folder,
          resumeFastForwardV1: {
            attemptNumber: 1,
            maxAttempts: 3,
            fastForwardSessionIdV1: getFastForwardSessionIdV1(),
            fastForwardRunEpochV1: getFastForwardRunEpochV1(folder),
          },
        }
      );
    } finally {
      clearFastForwardRunActiveV1(folder);
      clearFastForwardRunPausedProvenanceV1(folder);
    }
  });

  // bugs4 item 6: the open-items form owns the follow-up dispatch for its own plan-final.md
  // write. This second dispatcher still ticks, but stands down and says so.
  void it("applies its ticks but stands down from its own dispatch while the open-items form's follow-up is pending", async () => {
    const folder = nodePath.join(ROOT, ".ensemble", "form-pending");
    markFormPlanWriteV1(folder, nodePath.join(folder, "plan-final.md"), "form wrote this");
    const callsBefore = resumeAndApplyCurrentStageActionCalls.length;
    try {
      const result = await run("form-pending", { review: REVIEW_WITH_VERIFIED_ITEMS }, { confirm: true });
      assert.match(readPlan(result.folder), /- \[x\] Wire the completeness gate/, "the ticks are still applied");
      assert.equal(resumeAndApplyCurrentStageActionCalls.length, callsBefore, "no second dispatch contends for the admission");
      assert.match(
        result.captured.filter((m) => m.method === "info").pop()?.message ?? "",
        /no second dispatch was started/
      );
    } finally {
      clearFormPlanWriteMarkerV1(folder);
    }
  });

  void it("keeps the single-cycle Apply option when no Fast Forward run is active at post time", async () => {
    const result = await run(
      "ff-inactive",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      { confirm: true, useRealEffectArgs: true }
    );
    const applyOption = result.decision?.options.find((o) => o.optionId === "apply");
    assert.ok(applyOption, "the apply option must be offered");
    assert.equal(applyOption.label, "Apply 1 Reviewer-Verified Tick and try again (one cycle, then stops)");
    assert.match(applyOption.consequence, /does not start or resume Fast Forward/);
    assert.deepEqual(resumeAndApplyCurrentStageActionCalls.at(-1), {
      taskFolderPath: result.folder,
      resumeFastForwardV1: undefined,
    });
  });

  // RC3 item 1, Step 2c: the card shows the reviewer's own evidence sentence
  // under each item when the review carries one.
  void it("shows the reviewer's own evidence sentence under an item that has one", async () => {
    const review = [
      "Readiness: 9/10",
      "",
      "<!-- verified-complete:start -->",
      "- Wire the completeness gate",
      "  evidence: src/utils/foo.ts:42 wires the gate to the new flag.",
      "<!-- verified-complete:end -->",
      "",
      "<!-- blockers:start -->",
      "<!-- blockers:end -->",
    ].join("\n");
    const result = await run("evidence-present", { review }, { confirm: false });
    const modal = result.captured.find((m) => m.method === "modal")?.message ?? "";
    assert.match(modal, /Wire the completeness gate/);
    assert.match(modal, /evidence: src\/utils\/foo\.ts:42 wires the gate to the new flag\./);
    assert.doesNotMatch(modal, /older review format/);
  });

  // Same case, but the review predates the evidence-line grammar entirely —
  // the card must show the fixed fallback, never a sentence pulled from
  // elsewhere in the review.
  void it("shows the 'older review format' fallback when the review has no evidence line", async () => {
    const result = await run(
      "evidence-absent",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      { confirm: false }
    );
    const modal = result.captured.find((m) => m.method === "modal")?.message ?? "";
    assert.match(modal, /Wire the completeness gate/);
    assert.match(modal, /evidence: No evidence line in this review \(older review format\)/);
  });

  // Task "Actionable Hand-offs" PART 5: every decision this task's plan asks
  // us to populate must state whether resolving it unblocks task progress.
  // Part 3, Step 5: applying now dispatches the stage's next action, so this
  // decision's `gating` must say so rather than claim it never unblocks.
  void it("states its gating metadata: applying ticks dispatches the stage's next action", async () => {
    const result = await run("gating", { review: REVIEW_WITH_VERIFIED_ITEMS }, { confirm: false });
    assert.ok(result.decision, "expected a decision to be posted");
    assert.equal(result.decision.gating?.holdsTaskPaused, false);
    assert.equal(result.decision.gating?.unblocksProgress, true);
    assert.match(result.decision.gating?.detail ?? "", /dispatches this stage's next action/i);
  });
});

void describe("Apply the N ticks now on a card posted during a run (v1f4 item 1)", () => {
  async function answerTicksNow(
    name: string,
    beforeAnswer: (folder: string) => void
  ): Promise<{ consequence: string; chat: string[]; dispatched: number; folder: string }> {
    const { folder, progress } = makeTask(name, { review: REVIEW_WITH_VERIFIED_ITEMS });
    // The chat transcript is only readable for a task folder with a persisted ownership binding.
    writeProgress(folder, { ...progress, ownership: fixtureOwnershipFor(folder) });
    const canonicalId = `canonical-${name}`;
    const { inventory } = makeInventory(canonicalId, folder, progress);
    const workspace = installWorkspaceFolders();
    const realFs = installRealFs();
    const win = installWindowStub({});
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const callsBefore = resumeAndApplyCurrentStageActionCalls.length;
    try {
      markFastForwardRunActiveV1(folder, { attemptNumber: 1, maxAttempts: 3 });
      await applyReviewerVerifiedTicks(inventory, makeStore(canonicalId), { canonicalId, taskFolderPath: folder } as never);
      clearFastForwardRunActiveV1(folder);
      beforeAnswer(folder);
      const store = new WorkflowDecisionStoreV1(context.workspaceState);
      const card = store.listPending(canonicalId).find((d) => d.decisionKey === "applyReviewerVerifiedTicks")!;
      const resolved = await store.resolve(card.decisionId, "applyTicksNow");
      assert.ok(resolved.kind === "resolved" && resolved.option.effect.kind === "command");
      await applyReviewerVerifiedTicksNowV1(
        inventory,
        makeStore(canonicalId),
        resolved.option.effect.args?.[0] as never
      );
      return {
        consequence: resolved.option.consequence,
        chat: (await readChatHistory(folder, folder)).map((m) => m.text),
        dispatched: resumeAndApplyCurrentStageActionCalls.length - callsBefore,
        folder,
      };
    } finally {
      clearFastForwardRunActiveV1(folder);
      clearFastForwardRunPausedProvenanceV1(folder);
      win.restore();
      realFs.restore();
      workspace.restore();
      __extensionContextV1TestOnly.reset();
    }
  }

  void it("answered after the run ended: names the next click, never says it keeps running, dispatches nothing", async () => {
    const result = await answerTicksNow("ticks-now-ended", () => undefined);
    assert.match(readPlan(result.folder), /- \[x\] Wire the completeness gate/);
    assert.equal(result.chat.at(-1), "Ticked 1 item. Fast Forward has ended; click Fast Forward to continue.");
    assert.doesNotMatch([result.consequence, ...result.chat].join("\n"), /keeps running|next round counts/);
    assert.equal(result.dispatched, 0);
  });

  void it("answered while Fast Forward still runs: today's text stays", async () => {
    const result = await answerTicksNow("ticks-now-running", (folder) =>
      markFastForwardRunActiveV1(folder, { attemptNumber: 2, maxAttempts: 3 })
    );
    assert.match(result.consequence, /so Fast Forward keeps running and its next round counts them/);
    assert.equal(result.chat.at(-1), "Ticked 1 item in plan-final.md; Fast Forward's next round counts them.");
    assert.equal(result.dispatched, 0);
  });
});

void describe("ticks kept until a round ends name Fast Forward only while it runs (v1f4 item 1)", () => {
  async function keepTicksThroughRound(name: string, fastForwardRunning: boolean): Promise<string[]> {
    const { folder, progress } = makeTask(name, { review: REVIEW_WITH_VERIFIED_ITEMS });
    writeProgress(folder, { ...progress, ownership: fixtureOwnershipFor(folder) });
    // The kept answer is looked up by task folder, so the folder is the canonical id here.
    const { inventory } = makeInventory(folder, folder, progress);
    const workspace = installWorkspaceFolders();
    const realFs = installRealFs();
    const win = installWindowStub({});
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      markFastForwardRunActiveV1(folder, { attemptNumber: 1, maxAttempts: 3 });
      await applyReviewerVerifiedTicks(inventory, makeStore(folder), { canonicalId: folder, taskFolderPath: folder } as never);
      if (!fastForwardRunning) clearFastForwardRunActiveV1(folder);
      const store = new WorkflowDecisionStoreV1(context.workspaceState);
      const card = store.listPending(folder).find((d) => d.decisionKey === "applyReviewerVerifiedTicks")!;
      const resolved = await store.resolve(card.decisionId, "applyTicksNow");
      assert.ok(resolved.kind === "resolved" && resolved.option.effect.kind === "command");
      const round = await acquireWorkAdmissionV1({ taskFolderPath: folder, purpose: "admission", commandId: "test" });
      assert.ok(round.outcome === "acquired");
      try {
        await applyReviewerVerifiedTicksNowV1(inventory, makeStore(folder), resolved.option.effect.args?.[0] as never);
      } finally {
        cancelDeferredOptionRunV1(`ticks-now:${normalizePath(folder)}`);
        await round.handle.release();
      }
      assert.equal(await applyAcceptedTicksNowV1(folder), 1);
      return (await readChatHistory(folder, folder)).map((m) => m.text);
    } finally {
      clearFastForwardRunActiveV1(folder);
      clearFastForwardRunPausedProvenanceV1(folder);
      win.restore();
      realFs.restore();
      workspace.restore();
      __extensionContextV1TestOnly.reset();
    }
  }

  void it("after the run ended, the last line says it isn't running and names the click", async () => {
    const chat = await keepTicksThroughRound("ticks-kept-ended", false);
    assert.deepEqual(chat.slice(-2), [
      "These 1 ticks are applied as soon as the current Apply Review ends.",
      "The round has ended: ticked 1 of the 1 items you accepted in plan-final.md. " +
        "Fast Forward isn't running; click Fast Forward to continue.",
    ]);
  });

  void it("while the run is live, both lines mention its next decision", async () => {
    const chat = await keepTicksThroughRound("ticks-kept-running", true);
    assert.deepEqual(chat.slice(-2), [
      "These 1 ticks are applied as soon as the current Apply Review ends, before Fast Forward's next decision.",
      "The round has ended: ticked 1 of the 1 items you accepted in plan-final.md. " +
        "Fast Forward's next decision counts them.",
    ]);
  });
});

void describe("applyReviewerVerifiedTicks — refusals that write nothing", () => {
  void it("reports no items when the review has no Verified Complete block", async () => {
    const callsBefore = resumeAndApplyCurrentStageActionCalls.length;
    const result = await run(
      "no-block",
      { review: REVIEW_WITH_NO_VERIFIED_BLOCK },
      { confirm: true }
    );
    assert.equal(result.captured.some((m) => m.method === "modal"), false);
    assert.match(
      result.captured.find((m) => m.method === "info")?.message ?? "",
      /named no items as verified complete/
    );
    assert.equal(readPlan(result.folder), CHECKLIST_PLAN);
    // Never applied anything, so no stage action is retried.
    assert.equal(resumeAndApplyCurrentStageActionCalls.length, callsBefore);
  });

  void it("reports nothing to apply when every named item is already ticked", async () => {
    const review = [
      "<!-- verified-complete:start -->",
      "- Split the artifacts",
      "<!-- verified-complete:end -->",
    ].join("\n");
    const result = await run("already-ticked", { review }, { confirm: true });
    assert.equal(result.captured.some((m) => m.method === "modal"), false);
    assert.match(
      result.captured.find((m) => m.method === "info")?.message ?? "",
      /already ticked/
    );
    assert.equal(readPlan(result.folder), CHECKLIST_PLAN);
  });

  void it("warns when plan-final.md has no checklist at all", async () => {
    const result = await run(
      "no-checklist",
      { review: REVIEW_WITH_VERIFIED_ITEMS, plan: PLAN_WITHOUT_CHECKLIST },
      { confirm: true }
    );
    assert.equal(result.captured.some((m) => m.method === "modal"), false);
    assert.match(
      result.captured.find((m) => m.method === "warning")?.message ?? "",
      /no implementation checklist/
    );
  });

  void it("reports no review artifact when the task has none yet", async () => {
    const result = await run("no-review-file", {}, { confirm: true });
    assert.equal(result.captured.some((m) => m.method === "modal"), false);
    assert.match(
      result.captured.find((m) => m.method === "info")?.message ?? "",
      /No impl-high-review\.md was found/
    );
  });

  void it("declines when the task is not on a review stage", async () => {
    const result = await run(
      "not-review-stage",
      { review: REVIEW_WITH_VERIFIED_ITEMS, currentStage: "impl" },
      { confirm: true }
    );
    assert.equal(result.captured.some((m) => m.method === "modal"), false);
    assert.match(
      result.captured.find((m) => m.method === "info")?.message ?? "",
      /not on a review stage/
    );
  });
});

void describe("applyReviewerVerifiedTicks — items that do not resolve", () => {
  void it("silently skips a verified item that matches nothing in the plan (paraphrase/foreign text)", async () => {
    const review = [
      "<!-- verified-complete:start -->",
      "- Wire the completeness gate",
      "- Something the plan never actually said",
      "<!-- verified-complete:end -->",
    ].join("\n");
    const result = await run("partial-resolve", { review }, { confirm: true });
    const plan = readPlan(result.folder);
    assert.match(plan, /- \[x\] Wire the completeness gate/);
    // Last "info" entry — see the comment on the identical pattern in the
    // "happy path" test above.
    assert.match(
      result.captured.filter((m) => m.method === "info").pop()?.message ?? "",
      /Applied 1 reviewer-verified tick/,
      "only the one resolvable item should be counted/applied"
    );
  });
});

void describe("applyReviewerVerifiedTicks — decision lists every applicable item without truncation", () => {
  void it("lists all 12 applicable items in the option's consequence text, with no '…and N more' truncation", async () => {
    const items = Array.from({ length: 12 }, (_, i) => `Step ${i + 1}`);
    const plan = [
      "<!-- ensemble:implementation-checklist -->",
      "",
      ...items.map((item) => `- [ ] ${item}`),
      "",
    ].join("\n");
    const review = [
      "<!-- verified-complete:start -->",
      ...items.map((item) => `- ${item}`),
      "<!-- verified-complete:end -->",
    ].join("\n");
    const result = await run("many-items", { plan, review }, { confirm: false });
    assert.ok(result.decision, "the apply-ticks decision should have been posted");
    const applyOption = result.decision.options.find((o) => o.optionId === "apply");
    assert.ok(applyOption, "the decision must offer an 'apply' option");
    for (const item of items) {
      assert.match(
        applyOption.consequence,
        new RegExp(item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
        `"${item}" must be named in the option's consequence text`
      );
    }
    assert.doesNotMatch(
      applyOption.consequence,
      /…and \d+ more\.?/,
      "the full list must be shown — no truncation to a preview"
    );
    assert.match(applyOption.label, /Apply 12 Reviewer-Verified Ticks/);
  });
});

void describe("applyReviewerVerifiedTicks — cancellation and races", () => {
  void it("writes nothing when the decision is left unresolved", async () => {
    const result = await run(
      "cancelled",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      { confirm: false }
    );
    assert.ok(result.decision, "the apply-ticks decision should have been posted");
    assert.equal(readPlan(result.folder), CHECKLIST_PLAN);
    assert.equal(result.refreshes, 0);
  });

  void it("re-derives against fresh content when the plan changes between posting and confirming, rather than aborting", async () => {
    // Ticking is monotonic and text-matched, so recomputing against whatever
    // is on disk at write time is safe — unlike reconcilePlanChecklist's
    // latch clear, which approves a byte-exact human judgement and must
    // abort on any drift.
    const result = await run(
      "race-plan-edited",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      {
        confirm: true,
        interference: (folder): void => {
          nodeFs.writeFileSync(
            nodePath.join(folder, "plan-final.md"),
            CHECKLIST_PLAN.replace("- [ ] Add the retry button", "- [x] Add the retry button"),
            "utf8"
          );
        },
      }
    );
    const plan = readPlan(result.folder);
    assert.match(plan, /- \[x\] Wire the completeness gate/, "the reviewer's tick still applies");
    assert.match(plan, /- \[x\] Add the retry button/, "the concurrent edit is preserved, not clobbered");
    // Last "info" entry — see the comment on the identical pattern in the
    // "happy path" test above.
    assert.match(
      result.captured.filter((m) => m.method === "info").pop()?.message ?? "",
      /Applied 1 reviewer-verified tick/
    );
  });

  // RC2 item 8, Step 37: idempotent re-press. Something else (the
  // duplicate option on a `reconcilePlanChecklist` card, or a second click)
  // ticks the same item between the decision's posting and its confirm —
  // the confirmed command must report `alreadyDone` structurally
  // (`WorkflowDecisionCommandResultV1`) instead of silently doing nothing,
  // so the card's own thread can say "Already done" rather than looking
  // broken (RC1, 2026-09-26: the reconcile card's duplicate option "did
  // nothing" when pressed after the other card had already applied it).
  void it("reports 'alreadyDone' when the review's named item is ticked by something else before the confirm runs", async () => {
    const result = await run(
      "race-already-ticked",
      { review: REVIEW_WITH_VERIFIED_ITEMS },
      {
        confirm: true,
        interference: (folder): void => {
          nodeFs.writeFileSync(
            nodePath.join(folder, "plan-final.md"),
            CHECKLIST_PLAN.replace("- [ ] Wire the completeness gate", "- [x] Wire the completeness gate"),
            "utf8"
          );
        },
      }
    );
    assert.equal(result.confirmedResult?.outcome, "alreadyDone");
    assert.match(result.confirmedResult?.message ?? "", /Already done: the 1 reviewer-verified tick is applied/);
    assert.equal(readPlan(result.folder), CHECKLIST_PLAN.replace("- [ ] Wire the completeness gate", "- [x] Wire the completeness gate"));
  });

  // RC2 item 8, Step 37 follow-up (implementation review, narrowed blocker
  // `bbd42447-…-1`): the confirm-time "already applied" count must be scoped
  // to what THIS card actually offered, not the review's raw named-item
  // count — which can include an item this card never offered at all (one
  // that was already ticked before the card was ever posted, named by the
  // same review alongside the one this card DID offer).
  void it(
    "counts only what the card offered as 'already applied' — not an unrelated item the same review also names that was checked before this card ever existed",
    async () => {
      const plan = [
        "<!-- ensemble:implementation-checklist -->",
        "",
        "- [x] Split the artifacts",
        "- [ ] Wire the completeness gate",
        "- [ ] Add the retry button",
        "",
      ].join("\n");
      // Names TWO items verified complete: one already ticked before this
      // card is ever posted ("Split the artifacts" — unrelated pre-existing
      // evidence), and one still unticked ("Wire the completeness gate" —
      // this is the only thing the card will actually offer).
      const review = [
        "Readiness: 9/10",
        "",
        "<!-- verified-complete:start -->",
        "- Wire the completeness gate",
        "- Split the artifacts",
        "<!-- verified-complete:end -->",
        "",
        "<!-- blockers:start -->",
        "<!-- blockers:end -->",
      ].join("\n");
      const result = await run(
        "offered-scope",
        { plan, review },
        {
          confirm: true,
          useRealEffectArgs: true,
          interference: (folder): void => {
            // Something else ticks the ONE item the card offered, between
            // posting and confirming — the genuine race `alreadyDone` exists
            // to report.
            nodeFs.writeFileSync(
              nodePath.join(folder, "plan-final.md"),
              plan.replace("- [ ] Wire the completeness gate", "- [x] Wire the completeness gate"),
              "utf8"
            );
          },
        }
      );
      const applyOption = result.decision?.options.find((o) => o.optionId === "apply");
      assert.match(applyOption?.label ?? "", /Apply 1 Reviewer-Verified Tick/, "the card only ever offered 1 item");
      assert.equal(result.confirmedResult?.outcome, "alreadyDone");
      // Must be 1 (only what the card offered), never 2 (the raw review
      // count, which also swept in the unrelated pre-existing tick).
      assert.match(result.confirmedResult?.message ?? "", /Already done: the 1 reviewer-verified tick is applied/);
    }
  );

  // Same narrowed blocker, second half: an item a review names that matches
  // NO real plan item at all (paraphrase/foreign text) must never be counted
  // as "already applied" evidence.
  void it("never counts a review-named item that matches nothing real in the plan as 'already applied'", async () => {
    const review = [
      "Readiness: 9/10",
      "",
      "<!-- verified-complete:start -->",
      "- Wire the completeness gate",
      "- Some paraphrased text that matches no real plan item",
      "<!-- verified-complete:end -->",
      "",
      "<!-- blockers:start -->",
      "<!-- blockers:end -->",
    ].join("\n");
    const result = await run(
      "unmatched-not-counted",
      { review },
      {
        confirm: true,
        useRealEffectArgs: true,
        interference: (folder): void => {
          nodeFs.writeFileSync(
            nodePath.join(folder, "plan-final.md"),
            CHECKLIST_PLAN.replace("- [ ] Wire the completeness gate", "- [x] Wire the completeness gate"),
            "utf8"
          );
        },
      }
    );
    assert.equal(result.confirmedResult?.outcome, "alreadyDone");
    assert.match(result.confirmedResult?.message ?? "", /Already done: the 1 reviewer-verified tick is applied/);
  });

  // RC2 item 8, Step 37, second narrowing (implementation review,
  // 2026-09-28): the first fix scoped only the "already applied" COUNT,
  // leaving the actual apply operation unscoped — a card offering item A
  // could still be confirmed into ticking a DIFFERENT item B, if the review
  // file was rewritten between post and confirm to newly verify B while A
  // stayed unticked (so the "nothing left to apply" branch never triggers
  // and the confirm falls through to applying the review's CURRENT full set
  // instead of what the card actually promised).
  void it(
    "applies only the item the card offered, never a different item the review newly verifies before confirm",
    async () => {
      const plan = [
        "<!-- ensemble:implementation-checklist -->",
        "",
        "- [ ] Wire the completeness gate",
        "- [ ] Add the retry button",
        "",
      ].join("\n");
      const reviewAtPostTime = [
        "Readiness: 9/10",
        "",
        "<!-- verified-complete:start -->",
        "- Wire the completeness gate",
        "<!-- verified-complete:end -->",
        "",
        "<!-- blockers:start -->",
        "<!-- blockers:end -->",
      ].join("\n");
      const result = await run(
        "offered-scope-race",
        { plan, review: reviewAtPostTime },
        {
          confirm: true,
          useRealEffectArgs: true,
          interference: (folder): void => {
            // A fresher review lands between posting and confirming, naming
            // a DIFFERENT, still-unticked item verified complete. The card
            // in hand never offered this item and must not apply it.
            nodeFs.writeFileSync(
              nodePath.join(folder, "impl-high-review.md"),
              [
                "Readiness: 9/10",
                "",
                "<!-- verified-complete:start -->",
                "- Wire the completeness gate",
                "- Add the retry button",
                "<!-- verified-complete:end -->",
                "",
                "<!-- blockers:start -->",
                "<!-- blockers:end -->",
              ].join("\n"),
              "utf8"
            );
          },
        }
      );
      const applyOption = result.decision?.options.find((o) => o.optionId === "apply");
      assert.match(applyOption?.label ?? "", /Apply 1 Reviewer-Verified Tick/, "the card only ever offered 1 item");
      assert.equal(result.confirmedResult, undefined, "a normal apply, not an alreadyDone re-press");
      const finalPlan = readPlan(result.folder);
      assert.match(finalPlan, /- \[x\] Wire the completeness gate/);
      // The newly-surfaced item must stay unticked: it was never offered by
      // this card.
      assert.match(finalPlan, /- \[ \] Add the retry button/);
    }
  );
});

void describe("applyReviewerVerifiedTicks — editing-round test evidence", () => {
  const item = "Add regression cases in dispatch.test.ts";
  const plan = [
    "<!-- ensemble:implementation-checklist -->",
    "",
    `- [ ] ${item}`,
    "- [ ] Wire the completeness gate",
    "",
  ].join("\n");
  const review = [
    "Readiness: 9/10",
    "",
    "<!-- verified-complete:start -->",
    `- ${item}`,
    "  evidence: Accepted editing round edit-1 and inspected dispatch.ts.",
    "<!-- verified-complete:end -->",
    "",
  ].join("\n");
  const revision = getPlanRevisionV1(plan);

  function evidenceWithReport(report?: Partial<{
    passed: number;
    failed: number;
    command: string;
  }>): TaskProgress["planItemEvidence"] {
    const sourceRel = "src/commands/dispatch.ts";
    const sourceAbs = nodePath.join(ROOT, sourceRel);
    nodeFs.mkdirSync(nodePath.dirname(sourceAbs), { recursive: true });
    nodeFs.writeFileSync(sourceAbs, "export function dispatch(): void {}\n", "utf8");
    const sourceSha = createHash("sha256").update(nodeFs.readFileSync(sourceAbs)).digest("hex");
    return [{
      planRevision: revision,
      itemKey: normalizeChecklistItemTextV1(item),
      itemText: item,
      claims: [{
        source: "retroactive",
        at: "2026-10-26T00:00:00.000Z",
        roundId: "edit-1",
      }],
      testReports: [{
        at: "2026-10-26T00:01:00.000Z",
        roundId: "edit-1",
        testIdentity: "src/test/dispatch.test.ts",
        command: report?.command ?? "node src/test/dispatch.test.ts",
        workingDirectory: "/workspace",
        passed: report?.passed ?? 3,
        failed: report?.failed ?? 0,
        sourceState: "post-edit source state",
        sourceFiles: [sourceRel],
        sourceFileStates: [{ path: sourceRel, sha256: sourceSha }],
      }],
    }];
  }

  void it("keeps a test-dependent reviewer claim provisional without a passing editing-round report", async () => {
    const result = await run("test-evidence-missing", { plan, review }, { confirm: true });
    assert.equal(result.decision, undefined);
    const chat = result.captured.find((entry) => entry.method === "chat")?.message ?? "";
    assert.match(chat, /waits? for a passing test report/);
    assert.match(chat, /\n {2}- Add regression cases in dispatch\.test\.ts/, "the item is listed as a bullet, not joined into one paragraph");
    assert.match(chat, /<exact command naming the test files>/, "the card shows the line that would satisfy the rule");
    assert.match(chat, /Add regression cases in dispatch\.test\.ts — no test report is recorded for this item/, "bugs4 Step 20: each withheld item carries its own reason");
    assert.equal(
      result.captured.some((entry) => entry.method === "warning" && /without an applicable passing/.test(entry.message)),
      false,
      "no pop-up-only warning"
    );
    assert.match(readPlan(result.folder), /- \[ \] Add regression cases/);
  });

  void it("accepts an applicable passing editing-round report without review-time test execution", async () => {
    const result = await run(
      "test-evidence-pass",
      { plan, review, planItemEvidence: evidenceWithReport() },
      { confirm: true }
    );
    assert.ok(result.decision, result.captured.map((entry) => entry.message).join("\n"));
    assert.match(readPlan(result.folder), /- \[x\] Add regression cases/, result.captured.map((entry) => entry.message).join("\n"));
    const persisted = JSON.parse(nodeFs.readFileSync(nodePath.join(result.folder, "task-progress.json"), "utf8")) as TaskProgress;
    assert.deepEqual(persisted.planItemEvidence?.[0]?.verifications?.[0]?.testReportRoundIds, ["edit-1"]);
  });

  void it("rejects failing results and commands unrelated to the acceptance test", async () => {
    for (const [name, report] of [
      ["failed", { passed: 2, failed: 1, command: "node out/test/dispatch.test.js" }],
      ["unrelated", { passed: 2, failed: 0, command: "node out/test/other.test.js" }],
    ] as const) {
      const result = await run(
        `test-evidence-${name}`,
        { plan, review, planItemEvidence: evidenceWithReport(report) },
        { confirm: true }
      );
      assert.equal(result.decision, undefined);
      assert.match(readPlan(result.folder), /- \[ \] Add regression cases/);
    }
  });

  /** Records parsed reports for `items` as a round would, then has the review verify the ticked items. */
  async function verifyFromRoundLine(name: string, items: readonly string[], verificationLine: string): Promise<number> {
    const sourceRel = "src/commands/dispatch.ts";
    const sourceAbs = nodePath.join(ROOT, sourceRel);
    nodeFs.mkdirSync(nodePath.dirname(sourceAbs), { recursive: true });
    nodeFs.writeFileSync(sourceAbs, "export function dispatch(): void {}\n", "utf8");
    const sha256 = createHash("sha256").update(nodeFs.readFileSync(sourceAbs)).digest("hex");
    const ticked = ["<!-- ensemble:implementation-checklist -->", "", ...items.map((text) => `- [x] ${text}`), ""].join("\n");
    const summary = [
      "## Files Changed",
      "- src/commands/dispatch.ts",
      "## Plan Item Checklist",
      ...items.map((text) => `- ${text} — done — test: dispatch.test.ts`),
      "## Verification",
      verificationLine,
    ].join("\n");
    const planItemEvidence: TaskProgress["planItemEvidence"] = items.map((text) => {
      const parsed = getApplicablePassingTestReportForItemV1(ticked, text, summary);
      assert.ok(parsed, JSON.stringify(diagnoseApplicablePassingTestReportForItemV1(ticked, text, summary)).slice(0, 180));
      return {
        planRevision: getPlanRevisionV1(ticked),
        itemKey: normalizeChecklistItemTextV1(text),
        itemText: text,
        claims: [{ source: "retroactive" as const, at: "2026-10-26T00:00:00.000Z", roundId: "edit-1" }],
        testReports: [{
          ...parsed,
          at: "2026-10-26T00:01:00.000Z",
          roundId: "edit-1",
          sourceFiles: [sourceRel],
          sourceFileStates: [{ path: sourceRel, sha256 }],
        }],
      };
    });
    const verified = [
      "Readiness: 9/10",
      "",
      "<!-- verified-complete:start -->",
      ...items.map((text) => `- ${text}`),
      "<!-- verified-complete:end -->",
      "",
    ].join("\n");
    const { folder } = makeTask(name, { plan: ticked, review: verified, planItemEvidence });
    const realFs = installRealFs();
    const workspace = installWorkspaceFolders();
    try {
      return await recordReviewerVerificationOfTickedItemsV1(vscode.Uri.file(folder), "impl-high-review");
    } finally {
      workspace.restore();
      realFs.restore();
    }
  }

  const twelve = Array.from({ length: 12 }, (_, i) => `Add regression case ${i + 1} in dispatch.test.ts`);

  void it("accepts the line from runs/017, 'on the source after this edit'", async () => {
    const line =
      "- `pnpm run test:unit -- src/test/dispatch.test.ts` — 32 passed, 0 failed, on the source after this edit.";
    assert.equal(await verifyFromRoundLine("after-edit-017", [item], line), 1);
  });

  void it("records all 12 items from the long runs/014 line, whose statement comes after 1,000 characters", async () => {
    const files = ["dispatch", ...Array.from({ length: 36 }, (_, i) => `groupedFilesChangedReport${i}`)];
    const line = `- \`pnpm run test:unit -- ${files.map((f) => `src/test/${f}.test.ts`).join(" ")}\` — 1248 passed, 0 failed, post-edit source state`;
    assert.ok(line.indexOf("post-edit") > 1000);
    assert.equal(await verifyFromRoundLine("after-edit-014", twelve, line), 12);
  });

  void it("accepts a long line with the statement at the start, middle or end", async () => {
    const filler = "the suite covers the dispatch paths ".repeat(40);
    const result = "`pnpm run test:unit -- src/test/dispatch.test.ts` — 3 passed, 0 failed";
    const lines = [
      `- After the last change: ${result}; ${filler}`,
      `- ${result}; ${filler}; run after the last change; ${filler}`,
      `- ${result}; ${filler}; run after the last change.`,
    ];
    for (const [index, line] of lines.entries()) {
      assert.equal(await verifyFromRoundLine(`after-edit-long-${index}`, [item], line), 1, line.slice(0, 80));
    }
  });

  function evidenceWithHashedReport(): { sourceRel: string; planItemEvidence: TaskProgress["planItemEvidence"] } {
    const sourceRel = "src/commands/dispatch.ts";
    const sourceAbs = nodePath.join(ROOT, sourceRel);
    nodeFs.mkdirSync(nodePath.dirname(sourceAbs), { recursive: true });
    nodeFs.writeFileSync(sourceAbs, "export function dispatch(): void {}\n", "utf8");
    const initialSha = createHash("sha256").update(nodeFs.readFileSync(sourceAbs)).digest("hex");
    const planItemEvidence: TaskProgress["planItemEvidence"] = [{
      planRevision: revision,
      itemKey: normalizeChecklistItemTextV1(item),
      itemText: item,
      claims: [{ source: "retroactive", at: "2026-10-26T00:00:00.000Z", roundId: "edit-1" }],
      testReports: [{
        at: "2026-10-26T00:01:00.000Z",
        roundId: "edit-1",
        testIdentity: "src/test/dispatch.test.ts",
        command: "node src/test/dispatch.test.ts",
        workingDirectory: ROOT,
        passed: 3,
        failed: 0,
        sourceState: "post-edit source state",
        sourceFiles: [sourceRel],
        sourceFileStates: [{ path: sourceRel, sha256: initialSha }],
      }],
    }];
    return { sourceRel, planItemEvidence };
  }

  void it("accepts a hashed editing-round report whose captured source is still current", async () => {
    const { planItemEvidence } = evidenceWithHashedReport();
    const result = await run(
      "test-evidence-hashed-current",
      { plan, review, planItemEvidence },
      { confirm: true }
    );
    assert.ok(result.decision, result.captured.map((entry) => entry.message).join("\n"));
    assert.match(readPlan(result.folder), /- \[x\] Add regression cases/, result.captured.map((entry) => entry.message).join("\n"));
    const persisted = JSON.parse(nodeFs.readFileSync(nodePath.join(result.folder, "task-progress.json"), "utf8")) as TaskProgress;
    assert.deepEqual(persisted.planItemEvidence?.[0]?.verifications?.[0]?.testReportRoundIds, ["edit-1"]);
  });

  void it("refuses a stale hashed report whose captured source changed after the report", async () => {
    const { sourceRel, planItemEvidence } = evidenceWithHashedReport();
    // A relevant out-of-round edit lands after the report was captured, with
    // no Implementation/Apply Review completion in between.
    nodeFs.writeFileSync(nodePath.join(ROOT, sourceRel), "export function dispatch(): void { /* changed */ }\n", "utf8");
    const result = await run(
      "test-evidence-stale-source",
      { plan, review, planItemEvidence },
      { confirm: true }
    );
    assert.equal(result.decision, undefined);
    const staleChat = result.captured.find((entry) => entry.method === "chat")?.message ?? "";
    assert.match(staleChat, /waits? for a passing test report/);
    assert.match(staleChat, /its test report predates later edits to the tested files/, "bugs4 Step 20: a stale report is named as stale, not as missing");
    assert.match(readPlan(result.folder), /- \[ \] Add regression cases/);
  });

  void it("refuses a truncated report that cannot be confirmed current", async () => {
    const { planItemEvidence } = evidenceWithHashedReport();
    const truncated = planItemEvidence?.map((record) => ({
      ...record,
      testReports: (record.testReports ?? []).map((report) => ({ ...report, sourceFilesTruncated: true })),
    }));
    const result = await run(
      "test-evidence-truncated",
      { plan, review, planItemEvidence: truncated },
      { confirm: true }
    );
    assert.equal(result.decision, undefined);
    assert.match(readPlan(result.folder), /- \[ \] Add regression cases/);
  });

  void it("refuses legacy, empty and incomplete source snapshots", async () => {
    const complete = evidenceWithReport();
    const variants = [
      complete?.map((record) => ({ ...record, testReports: record.testReports?.map(({ sourceFileStates: _states, ...report }) => report) })),
      complete?.map((record) => ({ ...record, testReports: record.testReports?.map((report) => ({ ...report, sourceFiles: [], sourceFileStates: [] })) })),
      complete?.map((record) => ({ ...record, testReports: record.testReports?.map((report) => ({ ...report, sourceFiles: [...(report.sourceFiles ?? []), "src/commands/other.ts"] })) })),
    ];
    for (const [index, planItemEvidence] of variants.entries()) {
      const result = await run(`test-evidence-incomplete-${index}`, { plan, review, planItemEvidence }, { confirm: true });
      assert.equal(result.decision, undefined);
      assert.match(readPlan(result.folder), /- \[ \] Add regression cases/);
    }
  });

  void it("applies code-observable verification while withholding only unsupported test claims", async () => {
    const combinedReview = review.replace(
      "<!-- verified-complete:end -->",
      "- Wire the completeness gate\n<!-- verified-complete:end -->"
    );
    const result = await run(
      "test-evidence-mixed",
      { plan, review: combinedReview },
      { confirm: true }
    );
    assert.match(
      result.decision?.options.find((option) => option.optionId === "apply")?.consequence ?? "",
      /Withheld and still provisional.*Add regression cases/s
    );
    const finalPlan = readPlan(result.folder);
    assert.match(finalPlan, /- \[ \] Add regression cases/);
    assert.match(finalPlan, /- \[x\] Wire the completeness gate/);
  });
});

void describe("recordReviewerVerificationOfTickedItemsV1 — verifying items an editing round already ticked", () => {
  const testItem = "Add regression cases in dispatch.test.ts";
  const plan = [
    "<!-- ensemble:implementation-checklist -->",
    "",
    "- [x] Wire the completeness gate",
    `- [x] ${testItem}`,
    "- [ ] Add the retry button",
    "",
  ].join("\n");
  const review = [
    "Readiness: 10/10",
    "",
    "<!-- verified-complete:start -->",
    "- Wire the completeness gate",
    `- ${testItem}`,
    "- Add the retry button",
    "<!-- verified-complete:end -->",
    "",
  ].join("\n");

  void it("records verification for ticked items only, withholds test-dependent ones without a test report, and never edits the plan", async () => {
    const { folder } = makeTask("verify-ticked-items", { plan, review });
    const folderUri = vscode.Uri.file(folder);
    const realFs = installRealFs();
    try {
      assert.equal(await recordReviewerVerificationOfTickedItemsV1(folderUri, "impl-high-review"), 1);
      const evidence = (JSON.parse(nodeFs.readFileSync(nodePath.join(folder, "task-progress.json"), "utf8")) as TaskProgress)
        .planItemEvidence ?? [];
      assert.deepEqual(
        evidence.filter((record) => (record.verifications?.length ?? 0) > 0).map((record) => record.itemText),
        ["Wire the completeness gate"],
        "only the ticked, code-observable item is verified; the unticked one is left to Apply Ticks"
      );
      assert.equal(readPlan(folder), plan, "recording verification never changes plan-final.md");
      // 1.19.8 report item 2: the review's marker and coverage note show the count AFTER its own verifications.
      const annotatedReview = nodeFs.readFileSync(nodePath.join(folder, "impl-high-review.md"), "utf8");
      assert.match(annotatedReview, /<!-- progress: 1\/3 -->\s*$/);
      assert.match(annotatedReview, /Coverage after this review: 1\/3\.\*\* It was 0\/3 before this review; this review verified 1 item\. Ticked items still provisional: 1\./);
      assert.match(annotatedReview, /^Readiness: 10\/10$/m, "the review's own text is kept");

      assert.equal(
        await recordReviewerVerificationOfTickedItemsV1(folderUri, "impl-high-review"),
        0,
        "an item already verified for this plan revision is not verified again"
      );
    } finally {
      realFs.restore();
    }
  });

  // bugs4 item 21 / plan item 25: a populated block must not produce zero verifications because an
  // item merely names a test file or searches "including tests". Those are not test-dependent, so the
  // reviewer's naming of them is recorded; only the item that really requires a passing test run is held.
  void it("records ticked items that only mention a test file or search location, and holds only the item that needs a test run", async () => {
    const filenameItem = "Keep the string style and the first 20 characters of the message in processor.close-account.test.ts";
    const searchItem = "Search apps/server and apps/web including tests for the old phrases";
    const needsRunItem = "Add regression tests for the close-account flow and make them pass";
    const mixedPlan = [
      "<!-- ensemble:implementation-checklist -->",
      "",
      `- [x] ${filenameItem}`,
      `- [x] ${searchItem}`,
      `- [x] ${needsRunItem}`,
      "",
    ].join("\n");
    const mixedReview = [
      "Readiness: 9/10",
      "",
      "<!-- verified-complete:start -->",
      `- ${filenameItem}`,
      "  evidence: opened the file and compared the prefix with HEAD",
      `- ${searchItem}`,
      "  evidence: grep found no remaining old phrase",
      `- ${needsRunItem}`,
      "  evidence: tests exist in the tree",
      "<!-- verified-complete:end -->",
      "",
    ].join("\n");
    const { folder } = makeTask("verify-ticked-items-mentions-only", { plan: mixedPlan, review: mixedReview });
    const realFs = installRealFs();
    try {
      assert.equal(await recordReviewerVerificationOfTickedItemsV1(vscode.Uri.file(folder), "impl-high-review"), 2);
      const verified = ((JSON.parse(nodeFs.readFileSync(nodePath.join(folder, "task-progress.json"), "utf8")) as TaskProgress)
        .planItemEvidence ?? [])
        .filter((record) => (record.verifications?.length ?? 0) > 0)
        .map((record) => record.itemText)
        .sort();
      assert.deepEqual(verified, [filenameItem, searchItem].sort());
    } finally {
      realFs.restore();
    }
  });
});
