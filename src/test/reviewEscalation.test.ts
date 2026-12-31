/**
 * Coverage for escalateReviewToHuman's three write guards:
 *  - Terminal-status guard: a task the user already completed/archived must
 *    never be forced back to "paused" by an escalation decision computed
 *    against an earlier, now-stale snapshot.
 *  - Stage CAS: only pause when the task is still on the stage the
 *    escalation is about — if it already advanced (or was reverted)
 *    elsewhere, applying a stale escalation would pause it with a reason
 *    naming a stage it isn't on anymore.
 *  - Attempt CAS: only pause when `reviewAttemptId` still matches the round
 *    that decided to escalate. claimReviewAttempt overwrites this field at
 *    the START of every review round, same stage or not — so this catches
 *    the specific cross-window race the stage CAS alone cannot: window B
 *    claims a NEW attempt on the SAME stage while window A's escalation is
 *    still mid-flight (e.g. inside its own second-opinion AI call), and
 *    that new attempt publishes without advancing. `currentStage` never
 *    changes, so only the attempt id distinguishes "still window A's round"
 *    from "window B already superseded it".
 *
 * All three guards return the pre-existing `current` unchanged from inside
 * the patchTaskProgress callback, which patchTaskProgress's own
 * unchanged-value detection treats as "decline the write" (see
 * taskProgressUtils.ts) — so these tests assert the write never lands, not
 * just that no error is thrown.
 */
import { getPlanRevisionV1, normalizeChecklistItemTextV1 } from "../utils/implementationChecklist";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";
import {
  EscalationChatTarget,
  escalateReviewToHuman,
  initReviewEscalationChat,
  postEnvironmentalAdvanceNoticeV1,
  resolveDeferrableOwnerChecksV1,
  __reviewEscalationChatTestOnly,
} from "../utils/reviewEscalation";
import { handleReviewRoutingOutcome } from "../commands/reviewActions";
import { deactivateNotificationRouter, initNotificationRouter } from "../utils/notificationRouter";
import { TaskProgress } from "../types/taskProgress";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import {
  markFastForwardRunActiveV1,
  clearFastForwardRunActiveV1,
  getFastForwardSessionIdV1,
  getFastForwardRunEpochV1,
} from "../utils/activeFastForwardRunsV1";
import { withdrawWorkflowDecisionsByKeyV1 } from "../utils/workflowDecisionDispatchV1";
import { parseReviewBlockers, ReviewBlocker } from "../utils/reviewReadiness";
import { acceptPlanItemNarrowingV1, AcceptPlanItemNarrowingArgV1 } from "../commands/acceptPlanItemNarrowingV1";
import { normalizePath } from "../utils/taskRoot";
import { safeRemoveDir } from "./testFsUtils";

void describe("post-install owner-check move-on eligibility", () => {
  const ownerCheck = (title: string, required = "") =>
    `- [ ] **${title}** — What: inspect the installed UI. Why: confirm the behavior. How: install and compare. If it fails: report the mismatch. Priority: LOW. ${required} <!-- ensemble:excluded -->`;
  const plan = [
    "## Owner checks",
    ownerCheck("Compare the installed UI"),
    ownerCheck("Confirm prerequisite", "Required before Step 3."),
  ].join("\n");

  void it("accepts only an implementation or Publish review with matching excluded owner-evidence blockers", () => {
    const allowed = resolveDeferrableOwnerChecksV1("impl-high-review", [
      { resolver: "environmental", description: "Owner evidence needed: Compare the installed UI" },
    ], plan);
    assert.ok(allowed?.[0]?.includes("Compare the installed UI"));
    assert.equal(resolveDeferrableOwnerChecksV1("plan-high-review" as never, [
      { resolver: "environmental", description: "Owner evidence needed: Compare the installed UI" },
    ], plan), undefined);
    assert.equal(resolveDeferrableOwnerChecksV1("publish", [
      { resolver: "environmental", description: "Owner decision: Compare the installed UI" },
    ], plan), undefined);
    assert.equal(resolveDeferrableOwnerChecksV1("publish", [
      { resolver: "environmental", description: "Owner evidence needed: Confirm prerequisite" },
    ], plan), undefined);
  });

  void it("does not offer move-on for any mixed set containing unrelated round work", () => {
    assert.equal(resolveDeferrableOwnerChecksV1("impl-low-review", [
      { resolver: "environmental", description: "Owner evidence needed: Compare the installed UI" },
      { resolver: "task-fixable", description: "The build still has a missing implementation fix" },
    ], plan), undefined);
  });
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const settingsModule = require("../config/settings") as Record<string, unknown>;

class RecordingSurface {
  entries: { message: string; level: "info" | "warning" | "error" }[] = [];
  addEntry(message: string, level: "info" | "warning" | "error"): void {
    this.entries.push({ message, level });
  }
}

type MemStore = Map<string, string>;

function installMemStore(store: MemStore): void {
  (vscode.workspace.fs as unknown as Record<string, unknown>).readFile = (
    uri: vscode.Uri
  ): Promise<Uint8Array> => {
    // Review-fix regression (2026-08-25): production writes go through
    // `writeAtomic`, which always hits the real filesystem, bypassing this
    // stub entirely (see `readProgress`'s doc comment above, which already
    // reads real disk first for exactly this reason). A test that performs
    // TWO sequential `patchTaskProgressStrictV1` writes to the same folder
    // (e.g. `handleReviewRoutingOutcome`'s history-append followed by
    // `escalateReviewToHuman`'s own pause write) previously had its SECOND
    // read see only the stale, originally-seeded mem-store snapshot — never
    // the first write's real-disk result — so the second write silently
    // clobbered the first one's changes when it spread the stale `current`.
    // Reading real disk first here, exactly like `readProgress` already does,
    // keeps every read inside a test consistent with every write.
    if (fs.existsSync(uri.fsPath)) {
      return Promise.resolve(new Uint8Array(fs.readFileSync(uri.fsPath)));
    }
    const content = store.get(uri.toString());
    if (content === undefined) {
      throw new Error(`ENOENT: ${uri.toString()}`);
    }
    return Promise.resolve(new TextEncoder().encode(content));
  };
  (vscode.workspace.fs as unknown as Record<string, unknown>).writeFile = (
    uri: vscode.Uri,
    data: Uint8Array
  ): Promise<void> => {
    store.set(uri.toString(), new TextDecoder().decode(data));
    return Promise.resolve();
  };
}

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-escalation-test-"));
after(() => {
  safeRemoveDir(TEST_ROOT);
});

function makeTaskFolderUri(name: string): vscode.Uri {
  return vscode.Uri.file(path.join(TEST_ROOT, ".ensemble", name));
}

function seedProgress(store: MemStore, folderUri: vscode.Uri, progress: TaskProgress): void {
  const uri = vscode.Uri.joinPath(folderUri, "task-progress.json");
  // The strict patch (§3.12 cutover) validates taskFolder self-names the
  // folder — fixtures must agree with the directory they are seeded into,
  // or every write declines for the wrong reason.
  const named: TaskProgress = { ...progress, taskFolder: path.basename(folderUri.fsPath) };
  store.set(uri.toString(), JSON.stringify(named, null, 2));
}

function readProgress(store: MemStore, folderUri: vscode.Uri): TaskProgress {
  const uri = vscode.Uri.joinPath(folderUri, "task-progress.json");
  // writeTaskProgress persists via writeAtomic, which always hits the real
  // filesystem (bypassing the vscode.workspace.fs stub above) — so once
  // escalateReviewToHuman's patchTaskProgress call actually writes, the
  // real file on disk is the current state, not the seeded mem-store
  // snapshot. Mirrors taskProgressUtils.test.ts's readStoredProgress.
  if (fs.existsSync(uri.fsPath)) {
    return JSON.parse(fs.readFileSync(uri.fsPath, "utf8")) as TaskProgress;
  }
  return JSON.parse(store.get(uri.toString())!) as TaskProgress;
}

/**
 * Ticks only count as settled once a reviewer has verified them (Part 3):
 * give every ticked item in the seeded plan-final.md a reviewer verification,
 * so fixtures about open-versus-settled counts are not read as provisional.
 */
function verifyTickedPlanItems(store: MemStore, folderUri: vscode.Uri): void {
  const plan = store.get(vscode.Uri.joinPath(folderUri, "plan-final.md").toString()) ?? "";
  const progressUri = vscode.Uri.joinPath(folderUri, "task-progress.json").toString();
  const existing = store.get(progressUri);
  const progress = (existing
    ? JSON.parse(existing)
    : { ...baseProgress(), taskFolder: path.basename(folderUri.fsPath) }) as Record<string, unknown>;
  progress["planItemEvidence"] = [...plan.matchAll(/^- \[x\] (.+)$/gm)].map(([, itemText]) => ({
    planRevision: getPlanRevisionV1(plan),
    itemKey: normalizeChecklistItemTextV1(itemText!),
    itemText,
    claims: [{ source: "implementation", at: "2026-01-01T00:00:00.000Z" }],
    verifications: [{ at: "2026-01-01T00:00:00.000Z", evidence: "verified by review" }],
  }));
  store.set(progressUri, JSON.stringify(progress, null, 2));
}

function baseProgress(overrides: Partial<TaskProgress> = {}): TaskProgress {
  return {
    taskFolder: "task_1",
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

void describe("escalateReviewToHuman — terminal-status guard", () => {
  for (const terminalStatus of ["completed", "archived"] as const) {
    void it(`does not pause a ${terminalStatus} task`, async () => {
      const store = new Map<string, string>();
      installMemStore(store);
      const surface = new RecordingSurface();
      initNotificationRouter(surface);
      const folderUri = makeTaskFolderUri(`terminal-${terminalStatus}`);
      seedProgress(store, folderUri, baseProgress({ status: terminalStatus, reviewAttemptId: "attempt-1" }));

      try {
        const escalated = await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "attempt-1");
        // The return value IS the contract callers rely on: handleReviewRoutingOutcome
        // (reviewActions.ts) uses it to decide whether to suppress its own
        // auto-publish/auto-advance blocks. Before this fix, all three call
        // sites reported `{ escalated: true }` unconditionally regardless of
        // whether any of the three write guards below actually declined —
        // producing a round that published the review, recorded nothing,
        // said nothing, and advanced nothing.
        assert.strictEqual(escalated, false, "a declined write must be reported as not escalated");
        const after = readProgress(store, folderUri);
        assert.strictEqual(after.status, terminalStatus, "status must not be forced to paused");
        assert.strictEqual(after.escalation, undefined, "no escalation should be recorded either");
      } finally {
        deactivateNotificationRouter();
      }
    });
  }

  void it("still pauses an active task on the same stage with a matching attempt id (sanity check the guards aren't overbroad)", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("active-still-pauses");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    try {
      const escalated = await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "attempt-1");
      assert.strictEqual(escalated, true, "an applied write must be reported as escalated");
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "paused");
      assert.strictEqual(after.escalation?.kind, "plateau");
      assert.strictEqual(after.escalation?.stage, "impl-high-review");
    } finally {
      deactivateNotificationRouter();
    }
  });
});

void describe("escalateReviewToHuman — stage CAS", () => {
  void it("does not pause when the task has already advanced past the stage the escalation is about", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("already-advanced");
    // Escalation decided against "impl-high-review", but by write time the
    // task has already moved on to "impl-low-review" (e.g. a concurrent
    // manual advance while the second-opinion AI call was still running).
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-low-review", reviewAttemptId: "attempt-1" }));

    try {
      const escalated = await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "attempt-1");
      assert.strictEqual(escalated, false);
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "active", "must not pause a task that has moved to a different stage");
      assert.strictEqual(after.escalation, undefined);
      assert.strictEqual(after.currentStage, "impl-low-review", "stage itself must be untouched");
    } finally {
      deactivateNotificationRouter();
    }
  });
});

void describe("escalateReviewToHuman — attempt CAS (cross-window race)", () => {
  void it("does not pause when a newer attempt has already claimed the SAME stage", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("newer-attempt-same-stage");
    // Window A decided to escalate for "attempt-A" on impl-high-review.
    // By write time (e.g. after A's own second-opinion AI call finished),
    // window B has already claimed and published a NEWER attempt on the
    // SAME stage — currentStage never changed, so the stage CAS alone
    // would not catch this.
    seedProgress(store, folderUri, baseProgress({
      status: "active",
      currentStage: "impl-high-review",
      reviewAttemptId: "attempt-B",
    }));

    try {
      const escalated = await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck (window A)", "attempt-A");
      assert.strictEqual(escalated, false);
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "active", "must not pause a task a newer attempt already superseded");
      assert.strictEqual(after.escalation, undefined);
      assert.strictEqual(after.reviewAttemptId, "attempt-B", "window B's attempt id must survive untouched");
    } finally {
      deactivateNotificationRouter();
    }
  });

  void it("declines when the task has no recorded reviewAttemptId at all (ambiguous — treat as stale)", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("no-attempt-id");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review" }));

    try {
      await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "attempt-A");
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "active");
      assert.strictEqual(after.escalation, undefined);
    } finally {
      deactivateNotificationRouter();
    }
  });
});

void describe("escalateReviewToHuman — records secondOpinionAttempted", () => {
  void it("persists secondOpinionAttempted when passed true", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("second-opinion-attempted-true");
    seedProgress(store, folderUri, baseProgress({ reviewAttemptId: "attempt-1" }));

    try {
      await escalateReviewToHuman(folderUri, "impl-high-review", "reviewer-disagreement", "disagree", "attempt-1", undefined, true);
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.escalation?.secondOpinionAttempted, true);
    } finally {
      deactivateNotificationRouter();
    }
  });

  void it("defaults secondOpinionAttempted to false for a direct escalation", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("second-opinion-attempted-default");
    seedProgress(store, folderUri, baseProgress({ reviewAttemptId: "attempt-1" }));

    try {
      await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "attempt-1");
      const after = readProgress(store, folderUri);
      assert.strictEqual(after.escalation?.secondOpinionAttempted, false);
    } finally {
      deactivateNotificationRouter();
    }
  });
});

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
    extensionUri: vscode.Uri.file(TEST_ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext;
}

void describe("escalateReviewToHuman — no-evidence escalations post a bound decision", () => {
  void it("posts an environmental escalation as a durable card with selectable options", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("environmental-decision-no-evidence");
    seedProgress(store, folderUri, baseProgress({ reviewAttemptId: "attempt-1" }));

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "environmental",
        "The configured provider is unavailable",
        "attempt-1"
      );
      assert.equal(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "reviewEscalation:environmental");
      assert.ok(decision, "an escalation without review evidence must still post a durable decision");
      assert.ok(decision.gating?.holdsTaskPaused, "the card must state that it holds the task paused");
      assert.equal(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.equal(decision.recommendation.optionId, "switchStageModel");
      }
      const switchModel = decision.options.find((option) => option.optionId === "switchStageModel");
      assert.equal(switchModel?.label, "Switch this stage's model");
      assert.deepEqual(switchModel?.effect, { kind: "command", command: "vs-code-ai-helper.openAiModels" });
      // Review blocker (2026-08-30): every escalation pauses the task, and
      // plain `setTaskStage` resolves with `{ allowPaused: false }` — an
      // Advance option that dispatched it directly always failed with "The
      // task could not be found" on a still-paused task. Must dispatch the
      // resume-and-advance command instead.
      const advance = decision.options.find((option) => option.optionId === "advance");
      assert.deepEqual(advance?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "impl-low-review",
            resumeFastForward: false,
            expectedSourceStage: "impl-high-review",
          },
        ],
      });
      // Item 13d / review blocker: "Leave it paused — I'll fix it" must
      // actually open plan-final.md rather than silently doing nothing —
      // distinct from "Change the plan instead" below, which jumps to the
      // non-goals section specifically.
      const handleMyself = decision.options.find((option) => option.optionId === "handleMyself");
      assert.deepEqual(handleMyself?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanFinal",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      // Item 13d: "Change the plan instead" must actually take the
      // user to the plan's non-goals rather than silently doing nothing —
      // the option is otherwise indistinguishable from "Leave it paused —
      // I'll fix it" above.
      const reconsiderRequirement = decision.options.find((option) => option.optionId === "reconsiderRequirement");
      assert.deepEqual(reconsiderRequirement?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanNonGoals",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      assert.equal(
        surface.entries.some((entry) => entry.message.includes("Automated review iteration is stuck")),
        false,
        "a posted card must replace the legacy prose escalation"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("posts an implementation-side plateau escalation (no review evidence) as a durable card that resumes the task", async () => {
    // Covers implementationRecoveryV1.ts's continuation-budget-exhausted
    // caller and reviewActions.ts's no-progress breaker — both call
    // escalateReviewToHuman with kind "plateau" but no reviewPlateauEvidence
    // (that richer card is reserved for review-stage plateaus, see the
    // postReviewPlateauDecisionV1 tests below). Distinct from the
    // environmental case above: "impl" is not a review stage, so keepIterating
    // must resume the task itself rather than re-run a review.
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-no-evidence");
    seedProgress(store, folderUri, baseProgress({ currentStage: "impl", reviewAttemptId: undefined }));

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl",
        "plateau",
        "3 consecutive implementation round(s) ended without a usable report",
        undefined
      );
      assert.equal(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "reviewEscalation:plateau");
      assert.ok(decision, "an implementation-side plateau without review evidence must still post a durable decision");
      assert.ok(decision.gating?.holdsTaskPaused, "the card must state that it holds the task paused");
      assert.equal(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.equal(decision.recommendation.optionId, "keepIterating");
      }
      const keepIterating = decision.options.find((option) => option.optionId === "keepIterating");
      assert.equal(keepIterating?.label, "Keep iterating: run the next implementation round");
      // Not plain resumeTask: that only clears the pause and dispatches
      // nothing, silently stranding the task active-but-idle until some
      // other trigger picks it back up. resumeAndDispatchImplementation
      // resumes AND dispatches runImplementationWithAI, which itself
      // resolves continuation vs Apply Review vs fresh Implementation.
      assert.deepEqual(keepIterating?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndDispatchImplementation",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      // Review blocker (2026-08-30): see the environmental case above — the
      // Advance option must resume the still-paused task as part of
      // advancing, not dispatch plain `setTaskStage` against it.
      const advance = decision.options.find((option) => option.optionId === "advance");
      assert.deepEqual(advance?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "impl-high-review",
            resumeFastForward: false,
            expectedSourceStage: "impl",
          },
        ],
      });
      // Item 13d / review blocker: "Leave it paused — I'll fix it" must
      // actually open plan-final.md rather than silently doing nothing —
      // distinct from "Change the plan instead" below, which jumps to the
      // non-goals section specifically.
      const handleMyself = decision.options.find((option) => option.optionId === "handleMyself");
      assert.deepEqual(handleMyself?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanFinal",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      const reconsiderRequirement = decision.options.find((option) => option.optionId === "reconsiderRequirement");
      assert.deepEqual(reconsiderRequirement?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanNonGoals",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      assert.equal(
        surface.entries.some((entry) => entry.message.includes("Automated review iteration is stuck")),
        false,
        "a posted card must replace the legacy prose escalation"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // Pre-1.0.0 fixes register, item 14 / Part 3 Step 3, closing the
  // remaining gap in the boundary-test line for this part: every existing
  // "advance" assertion above builds its card with no Fast Forward run
  // marked active, so it only ever proves the `resumeFastForward: false`
  // ("ordinary consequence") branch of `buildAdvanceOptionV1`. Nothing
  // before this test proved the OTHER branch — that a genuinely interrupted
  // Fast Forward run (captured via `markFastForwardRunActiveV1`, the exact
  // mechanism `fastForwardReviewWithAI` itself uses around its own
  // `improveReviewScore` loop) is captured into the card at BUILD time, both
  // as `resumeFastForward: true` in the dispatched args AND as the
  // "Continues fast-forwarding" consequence text the plan's own boundary
  // test explicitly asks for ("its consequence text names what runs"). The
  // dispatch-side behavior (that `resumeAndSetTaskStageV1` actually
  // continues Fast Forward once it receives `resumeFastForward: true`) is
  // separately covered in commandArgNormalization.test.ts.
  void it(
    "captures a genuinely interrupted Fast Forward run into the Advance option at card-build time " +
      "(resumeFastForward: true, and a consequence naming that it continues fast-forwarding)",
    async () => {
      const store = new Map<string, string>();
      installMemStore(store);
      const surface = new RecordingSurface();
      initNotificationRouter(surface);
      const context = makeExtensionContext();
      __extensionContextV1TestOnly.set(context);
      const folderUri = makeTaskFolderUri("plateau-decision-ff-active");
      seedProgress(store, folderUri, baseProgress({ currentStage: "impl", reviewAttemptId: undefined }));

      // Mark this task's Fast Forward run active BEFORE escalating — mirrors
      // `fastForwardReviewWithAI`'s own try/finally, which marks the folder
      // active for the whole of its multi-round `improveReviewScore` loop
      // and would still hold it active at the moment a plateau escalation
      // pauses the task from deep inside that same call stack.
      markFastForwardRunActiveV1(folderUri.fsPath);
      try {
        const escalated = await escalateReviewToHuman(
          folderUri,
          "impl",
          "plateau",
          "3 consecutive implementation round(s) ended without a usable report",
          undefined
        );
        assert.equal(escalated, true);

        const decision = new WorkflowDecisionStoreV1(context.workspaceState)
          .listPending()
          .find((candidate) => candidate.decisionKey === "reviewEscalation:plateau");
        assert.ok(decision, "an escalation raised while Fast Forward is active must still post a durable decision");

        const advance = decision.options.find((option) => option.optionId === "advance");
        assert.ok(advance, "the Advance option must still be offered");
        assert.equal(advance?.resumeKind, "continue");
        assert.deepEqual(advance?.effect, {
          kind: "command",
          command: "vs-code-ai-helper.resumeAndSetTaskStage",
          args: [
            {
              taskFolderPath: folderUri.fsPath,
              stage: "impl-high-review",
              // The fact under test: captured at build time from the
              // genuinely-active Fast Forward run, not left at the
              // `false` default every other test in this suite observes.
              resumeFastForward: true,
              expectedSourceStage: "impl",
            },
          ],
        });
        assert.match(
          advance?.consequence ?? "",
          /Continues fast-forwarding at High-Level Code Review\.$/,
          "the consequence must name that choosing Advance continues fast-forwarding at the new stage, " +
            "not merely that the task moves there"
        );
      } finally {
        clearFastForwardRunActiveV1(folderUri.fsPath);
        deactivateNotificationRouter();
        __extensionContextV1TestOnly.reset();
      }
    }
  );

  void it("no-context fallback: posts a bound singleChoice interaction through askInteraction, never prose", async () => {
    // Part 10 items 13d/13e, review blocker (2026-08-30): reached only when
    // NO extension context is available at all — deliberately NOT calling
    // __extensionContextV1TestOnly.set here, so postWorkflowDecisionV1 is a
    // no-op for both the generic decision card AND (had this been a
    // review-stage plateau) the richer reviewPlateauEscalation card, forcing
    // escalateReviewToHuman all the way down to chatTarget.askInteraction() —
    // the one branch this test exists to cover. In production this path
    // cannot be reached once activate() has run (see reviewEscalation.ts's
    // comment on this branch); it exists only for a harness like this one.
    //
    // This also proves the fallback no longer uses a separate, app-only
    // `ask()`/`AnswerableQuestionOptionV1` mechanism (the prior blocker): the
    // mock below implements ONLY `askInteraction`, the same
    // `StructuredQuestionV1`/`askInteraction` channel every other question in
    // the product uses.
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const asked: {
      actionKey: string;
      questions: readonly {
        questionId: string;
        kind: string;
        prompt: string;
        required: boolean;
        options?: readonly { optionId: string; label: string; description?: string }[];
      }[];
      optionEffects?: Readonly<Record<string, { kind: string; command?: string; args?: readonly unknown[] }>>;
      binding?: unknown;
    }[] = [];
    const chatTarget: EscalationChatTarget = {
      askInteraction(question) {
        asked.push({
          actionKey: question.actionKey,
          questions: question.questions,
          optionEffects: question.optionEffects,
          binding: question.binding,
        });
        return Promise.resolve();
      },
    };
    initReviewEscalationChat(chatTarget);
    const folderUri = makeTaskFolderUri("environmental-no-context-fallback");
    seedProgress(store, folderUri, baseProgress({ reviewAttemptId: "attempt-1" }));

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "environmental",
        "The configured provider is unavailable",
        "attempt-1"
      );
      assert.equal(escalated, true);
      assert.equal(asked.length, 1, "exactly one interaction must be posted through the fallback");
      const posted = asked[0]!;
      assert.equal(
        posted.binding,
        undefined,
        "the no-coordinator fallback has no pre-derived binding to supply — askInteraction resolves it itself"
      );
      assert.equal(
        posted.actionKey,
        "chat.localOnlyQuestion.v1",
        "must post with the sentinel actionKey chatView.ts settles without a coordinator operation"
      );
      assert.equal(posted.questions.length, 1);
      const question = posted.questions[0]!;
      assert.equal(question.kind, "singleChoice");
      assert.equal(question.required, true);
      assert.doesNotMatch(
        question.prompt,
        /keep iterating \(resume the task/i,
        "the choices must not be re-enumerated as prose once a structured option set exists"
      );
      const options = question.options ?? [];
      const optionIds = options.map((o) => o.optionId).sort();
      assert.deepEqual(
        optionIds,
        ["advance", "handleMyself", "reconsiderRequirement", "switchStageModel"].sort(),
        "must reuse the exact same enumerated choices the decision card would have posted"
      );
      const switchStageModel = options.find((o) => o.optionId === "switchStageModel");
      assert.equal(switchStageModel?.label, "Switch this stage's model");
      assert.ok(
        switchStageModel?.description && switchStageModel.description.length > 0,
        "each option carries its consequence as a description, not folded into the question text"
      );
      // Review blocker (2026-08-30): the fallback used to drop the effect
      // entirely, so a button click only ever recorded its label as chat
      // text — every option here must carry the SAME effect the decision
      // card would have run, so the choice actually dispatches something.
      const optionEffects = posted.optionEffects ?? {};
      for (const optionId of optionIds) {
        assert.ok(optionEffects[optionId], `option "${optionId}" must carry a bound effect, not just a label`);
      }
      assert.deepEqual(
        optionEffects.switchStageModel,
        { kind: "command", command: "vs-code-ai-helper.openAiModels" },
        "the fallback's option effect must match the environmental decision card's own effect exactly"
      );
      assert.deepEqual(
        optionEffects.handleMyself,
        { kind: "command", command: "vs-code-ai-helper.openPlanFinal", args: [{ taskFolderPath: folderUri.fsPath }] },
        "a command-effect option must carry its args too, not just the command id"
      );
    } finally {
      deactivateNotificationRouter();
      __reviewEscalationChatTestOnly.reset();
    }
  });
});

// wf10 item 7b — the plateau escalation is rebuilt as a WorkflowDecisionV1
// (quoted blocker, taskFixableCount/progress evidence, one ranked
// recommendation) whenever the caller supplies `reviewPlateauEvidence`,
// instead of the old plain chat question naming only the reason taxonomy.
void describe("escalateReviewToHuman — reviewPlateauEvidence posts a WorkflowDecisionV1", () => {
  void it("quotes the blocker verbatim and recommends advancing when nothing is task-fixable and the next stage hasn't run", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-advance");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));
    // impl-low-review.md deliberately left unseeded — "hasn't run yet".

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "environmental", description: "The five live-AWS acceptance checks remain unexecuted" },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n\n<!-- progress: 6/6 -->\n", blockers, taskFixableCount: 0 }
      );
      assert.strictEqual(escalated, true);

      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision, "a reviewPlateauEscalation decision must be posted");
      // The taxonomy of resolver kinds must never stand in for the actual
      // blocker text (item 7b, rule 1).
      assert.match(decision.whatHappened, /The five live-AWS acceptance checks remain unexecuted/);
      assert.doesNotMatch(decision.whatHappened, /environmental, unverifiable, a spec defect/);
      assert.match(decision.whyUserNeeded, /6 of 6 plan steps verified/);
      assert.match(decision.whyUserNeeded, /0 of the 1 remaining blocker/);
      assert.strictEqual(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.strictEqual(decision.recommendation.optionId, "advance");
      }
      assert.ok(
        decision.options.some((o) => o.optionId === "advance" && o.label === "Advance to Low-Level Code Review"),
        "must offer advancing to the next stage in STAGE_ORDER, named by its display name"
      );
      // Review blocker (2026-08-30): the richer plateau card shares
      // `buildAdvanceOptionV1` with the generic card above — it must dispatch
      // the resume-and-advance command too, not plain `setTaskStage`, since
      // this decision also pauses the task as part of raising it.
      const advance = decision.options.find((o) => o.optionId === "advance");
      assert.deepEqual(advance?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "impl-low-review",
            resumeFastForward: false,
            expectedSourceStage: "impl-high-review",
          },
        ],
      });
      assert.ok(decision.gating?.holdsTaskPaused, "a plateau decision genuinely holds the task paused");

      // Review-narrowed blocker 57e9485f-…-1: "what clears this" must derive
      // the concrete action from the blocker's OWN resolver class, not
      // restate the whole non-task-fixable taxonomy every time.
      // RC3 item 3: a blocker this classifier cannot otherwise place is now
      // described as needing an owner decision, never the old blanket
      // "infrastructure, sandbox, or OS-level fix" guess.
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /an owner decision on the point described above/);
      assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
      assert.doesNotMatch(clearsThis.detail, /a human decision, an external system, or a toolchain step/);

      // The plain chat-question fallback must NOT also have fired.
      assert.strictEqual(
        surface.entries.some((e) => e.message.includes("Automated review iteration is stuck")),
        false,
        "the WorkflowDecisionV1 path replaces the plain chat question, it does not add to it"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("adds a bound chat text question for an owner-evidence blocker", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-owner-evidence-question");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-owner-evidence" }));
    let asked: { question: string; forceOpen: boolean } | undefined;
    initReviewEscalationChat({
      ask: (input, forceOpen) => {
        asked = { question: input.question, forceOpen: forceOpen ?? false };
        return Promise.resolve();
      },
      askInteraction: () => Promise.resolve(undefined),
    });
    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-owner-evidence",
        undefined,
        false,
        undefined,
        {
          content: "Readiness: 6/10\n\n<!-- progress: 4/4 -->\n",
          blockers: [{ category: "completion", resolver: "environmental", description: "Owner evidence needed: run `tool --version`" }],
          taskFixableCount: 0,
        }
      );
      assert.ok(asked);
      assert.equal(asked.forceOpen, true);
      assert.match(asked.question, /Paste the output, or type what you found/);
      assert.match(asked.question, /task\.md/);
      assert.match(asked.question, /Blocker: Owner evidence needed: run `tool --version`/);
    } finally {
      __reviewEscalationChatTestOnly.reset();
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("offers the post-install move-on option for an excluded owner check recorded by an older review", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-post-install-owner-check");
    const planUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    fs.mkdirSync(folderUri.fsPath, { recursive: true });
    fs.writeFileSync(planUri.fsPath,
      "## Owner checks\n" +
      "- [ ] **Compare the installed UI** — What: inspect the installed UI. Why: confirm the result. How: install and compare. If it fails: report the mismatch. Priority: LOW. <!-- ensemble:excluded -->\n",
      "utf8"
    );
    seedProgress(store, folderUri, baseProgress({
      status: "active",
      currentStage: "impl-high-review",
      reviewAttemptId: "attempt-1",
      reviewScoreHistory: [{
        stage: "impl-high-review", score: 6, attemptId: "older-attempt", at: "2026-01-01T00:00:00Z",
        blockerCount: 1, taskFixableCount: 0,
        blockers: [{ category: "review-confidence", resolver: "environmental", subject: "installed ui", description: "Owner evidence needed: Compare the installed UI" }],
      }],
    }));
    try {
      await escalateReviewToHuman(
        folderUri, "impl-high-review", "plateau", "owner check", "attempt-1", undefined, false, undefined,
        { content: "Readiness: 6/10\n", blockers: [], taskFixableCount: 0 }
      );
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .find((item) => item.decisionKey === "reviewPlateauEscalation");
      const option = decision?.options.find((item) => item.optionId === "checkAfterInstall");
      assert.ok(option, "the older recorded owner check must still offer move-on");
      assert.equal(option.label, "I'll check after install — move on");
      assert.match(option.consequence, /Compare the installed UI/);
      assert.match(option.consequence, /record its result under Owner evidence in task\.md/);
      assert.deepEqual(option.effect, {
        kind: "command", command: "vs-code-ai-helper.nextStage", args: [{ taskFolderPath: folderUri.fsPath }],
      });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("does not let a resolved task-fixable blocker from an older review veto a current owner check", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-current-owner-check-after-resolved-blocker");
    fs.mkdirSync(folderUri.fsPath, { recursive: true });
    fs.writeFileSync(vscode.Uri.joinPath(folderUri, "plan-final.md").fsPath,
      "## Owner checks\n" +
      "- [ ] **Compare the installed UI** — What: inspect the installed UI. Why: confirm the result. How: install and compare. If it fails: report the mismatch. Priority: LOW. <!-- ensemble:excluded -->\n",
      "utf8"
    );
    seedProgress(store, folderUri, baseProgress({
      status: "active",
      currentStage: "impl-high-review",
      reviewAttemptId: "attempt-current",
      reviewScoreHistory: [{
        stage: "impl-high-review", score: 5, attemptId: "older-attempt", at: "2026-01-01T00:00:00Z",
        blockerCount: 1, taskFixableCount: 1,
        blockers: [{ category: "review-confidence", resolver: "task-fixable", subject: "old defect", description: "The parser still drops valid records" }],
      }],
    }));
    try {
      await escalateReviewToHuman(
        folderUri, "impl-high-review", "plateau", "owner check remains", "attempt-current", undefined, false, undefined,
        {
          content: "Readiness: 7/10\n",
          blockers: [{ category: "completion", resolver: "environmental", description: "Owner evidence needed: Compare the installed UI" }],
          taskFixableCount: 0,
        }
      );
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .find((item) => item.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision?.options.some((item) => item.optionId === "checkAfterInstall"));
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("plateau card quotes EVERY blocker verbatim, not a summarized count of the rest", async () => {
    // 1.0.0 gate, Part 4 / Step 14 (B4), review finding 2026-09-06.
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-multi-blocker");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-multi" }));

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "environmental", description: "first plateau blocker verbatim text" },
      { category: "completion", resolver: "task-fixable", description: "second plateau blocker verbatim text" },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-multi",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n\n<!-- progress: 6/6 -->\n", blockers, taskFixableCount: 1 }
      );
      assert.strictEqual(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.ok(decision.whatHappened.includes("first plateau blocker verbatim text"));
      assert.ok(decision.whatHappened.includes("second plateau blocker verbatim text"));
      assert.ok(
        !decision.whatHappened.includes("more of the same kind"),
        "must not summarize additional blockers instead of quoting them"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // A3 (2026-09-06): the plateau card previously rendered the review's raw,
  // self-reported `<!-- progress: N/M -->` marker verbatim — a reviewer that
  // invents its own denominator can report "6 of 6" while plan-final.md's
  // real checklist still has most of its items unchecked, producing a frozen,
  // wrong count next to a live, correct one elsewhere on the same screen (the
  // observed "13 of 46" vs "49/127" mismatch). This asserts the card instead
  // renders the checklist-reconciled figure.
  void it("renders the checklist-reconciled progress, not the review's raw self-reported marker, when plan-final.md has unfinished items", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-reconciled-progress");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    const checklist = [
      "<!-- ensemble:implementation-checklist -->",
      "- [x] item 1",
      "- [x] item 2",
      "- [x] item 3",
      "- [x] item 4",
      "- [ ] item 5",
      "- [ ] item 6",
      "- [ ] item 7",
      "- [ ] item 8",
      "- [ ] item 9",
      "- [ ] item 10",
    ].join("\n");
    store.set(planFinalUri.toString(), checklist);
    verifyTickedPlanItems(store, folderUri);

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "environmental", description: "The five live-AWS acceptance checks remain unexecuted" },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        // The review's OWN marker claims a self-invented "6/6" — fully done.
        { content: "Readiness: 8/10\n\n<!-- progress: 6/6 -->\n", blockers, taskFixableCount: 0 }
      );
      assert.strictEqual(escalated, true);

      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision, "a reviewPlateauEscalation decision must be posted");
      // The checklist has 4 settled of 10 real items — that must win over the
      // review's self-reported "6/6", which does not match plan-final.md at
      // all.
      assert.match(decision.whyUserNeeded, /4 of 10 plan steps verified/);
      assert.doesNotMatch(decision.whyUserNeeded, /6 of 6 plan steps verified/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC2 item 3: a plateau whose only remaining blockers are non-task-fixable
  // must never recommend (or let the user casually pick) "Advance" while the
  // plan of record still has open checklist items — advancing would leave
  // them unbuilt behind a stage that treats implementation as done. It must
  // instead recommend building them, and Advance's own consequence text must
  // name how many items are open and that they will not be built there.
  void it("recommends building the open plan items instead of Advance when only non-task-fixable blockers remain and the plan is unfinished", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-open-items-no-advance");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    const checklist = [
      "<!-- ensemble:implementation-checklist -->",
      "- [x] item 1",
      "- [ ] item 2",
      "- [ ] item 3",
    ].join("\n");
    store.set(planFinalUri.toString(), checklist);
    verifyTickedPlanItems(store, folderUri);

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "unverifiable", description: "Evidence for the retry path could not be confirmed" },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n", blockers, taskFixableCount: 0 }
      );
      assert.strictEqual(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.equal(decision.recommendation.kind, "option");
      assert.strictEqual(
        decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined,
        "buildRemaining",
        "must recommend building the open items, not Advance or 'leave it paused'"
      );
      const buildRemaining = decision.options.find((o) => o.optionId === "buildRemaining");
      assert.ok(buildRemaining, "must offer a 'build the open items' option");
      assert.deepEqual(buildRemaining?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "impl",
            resumeFastForward: false,
            expectedSourceStage: "impl-high-review",
          },
        ],
      });
      const advance = decision.options.find((o) => o.optionId === "advance");
      assert.ok(advance, "Advance must stay on the card as an option");
      assert.match(
        advance.consequence,
        /2 plan items are still open and will not be built at Low-Level Code Review/,
        "Advance's consequence must name the open count and that they will not be built at the next stage"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC5 item 1: during a Fast Forward run the build-remaining option's
  // consequence must say what really happens — an Implementation round starts
  // (it no longer dispatches Fast Forward Review, which refuses at Implementation).
  void it("during a Fast Forward run, the build-remaining option says it starts an Implementation round", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-open-items-ff-active");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    store.set(
      planFinalUri.toString(),
      ["<!-- ensemble:implementation-checklist -->", "- [x] item 1", "- [ ] item 2", "- [ ] item 3"].join("\n")
    );
    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "unverifiable", description: "Evidence for the retry path could not be confirmed" },
    ];

    markFastForwardRunActiveV1(folderUri.fsPath);
    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n", blockers, taskFixableCount: 0 }
      );
      assert.strictEqual(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const buildRemaining = decision.options.find((o) => o.optionId === "buildRemaining");
      assert.ok(buildRemaining, "must offer a 'build the open items' option");
      assert.match(
        buildRemaining.consequence,
        /starts an Implementation round there; the review follows per your auto-review setting/
      );
      assert.doesNotMatch(buildRemaining.consequence, /continues fast-forwarding/);
      // RC8 item 5 guard: the option moves the task to Implementation and never
      // dispatches Fast Forward Review (which refuses at Implementation).
      assert.equal(buildRemaining.effect.kind, "command");
      if (buildRemaining.effect.kind === "command") {
        assert.equal(buildRemaining.effect.command, "vs-code-ai-helper.resumeAndSetTaskStage");
        assert.notEqual(buildRemaining.effect.command, "vs-code-ai-helper.fastForwardReviewWithAI");
        assert.equal((buildRemaining.effect.args?.[0] as { stage?: string }).stage, "impl");
        // bugs3 item 18: the live Fast Forward run is captured on the option, so the
        // Implementation dispatch continues that run (and its budget) instead of
        // starting a separate one.
        assert.equal((buildRemaining.effect.args?.[0] as { resumeFastForward?: boolean }).resumeFastForward, true);
      }
    } finally {
      clearFastForwardRunActiveV1(folderUri.fsPath);
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // bugs3 item 18: the verbatim "Unfinished Steps 1–3 and unbuilt Steps 4–10
  // remain" blocker beside an owner-evidence blocker, against a plan of numbered
  // section headings holding unnumbered items (114 items, 15 settled), must
  // recommend building the 99 open items, with "What clears this" and the
  // option's own dispatch agreeing — never Apply Review.
  void it("the verbatim grouped unbuilt-work blocker recommends Build the 99 open plan items and dispatches Implementation (bugs3 item 18)", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-grouped-unbuilt-steps");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-13" }));

    const sections: [number, number, number][] = [
      [1, 6, 2], [2, 5, 1], [3, 4, 1], [4, 0, 14], [5, 0, 14], [6, 0, 14], [7, 0, 14], [8, 0, 14], [9, 0, 14], [10, 0, 11],
    ];
    const lines = ["<!-- ensemble:implementation-checklist -->", "", "# Plan", ""];
    for (const [n, settled, open] of sections) {
      lines.push(`### ${n}. Section ${n}`, "");
      for (let i = 1; i <= settled; i++) lines.push(`- [x] S${n} settled item ${i}`);
      for (let i = 1; i <= open; i++) lines.push(`- [ ] S${n} open item ${i}`);
      lines.push("");
    }
    store.set(vscode.Uri.joinPath(folderUri, "plan-final.md").toString(), lines.join("\n"));
    verifyTickedPlanItems(store, folderUri);

    const blockers: ReviewBlocker[] = [
      {
        category: "completion",
        resolver: "task-fixable",
        description:
          "Unfinished Steps 1–3 and unbuilt Steps 4–10 remain: complete schema reconciliation/inventory, catalog drift " +
          "integration, dependency/bundling and multipart support, offline recovery and fixtures, portable " +
          "entrypoint/runbook, exporter/provenance, validator/combined alarm, digest, and owner-gated retention.",
        origin: "reviewer",
      },
      {
        category: "completion",
        resolver: "environmental",
        description:
          "Owner evidence needed: selected historical export source key/version ID, preserved compatibility destination " +
          "key/version ID, and source/destination HEAD byte lengths recorded in task.md before Step 10.",
        origin: "reviewer",
      },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-13",
        undefined,
        false,
        undefined,
        { content: "Readiness: 7/10\n", blockers, taskFixableCount: 1 }
      );
      assert.strictEqual(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.equal(decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined, "buildRemaining");
      const buildRemaining = decision.options.find((o) => o.optionId === "buildRemaining");
      assert.ok(buildRemaining);
      assert.match(buildRemaining.label, /Build the 99 open plan items/);
      const clears = decision.evidence?.find((item) => item.label === "What clears this")?.detail ?? "";
      assert.match(clears, /choose "Build the 99 open plan items"/, "What clears this names the same dispatch");
      assert.doesNotMatch(clears, /Keep iterating|Apply Review/);
      // Taking it dispatches Implementation: no Apply Review, no move to another review stage.
      assert.deepEqual(buildRemaining.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "impl",
            resumeFastForward: false,
            expectedSourceStage: "impl-high-review",
          },
        ],
      });
      const keepIterating = decision.options.find((o) => o.optionId === "keepIterating");
      assert.notEqual(
        decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined,
        keepIterating?.optionId,
        "Apply Review is not the recommendation for unbuilt work"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC2 item 3: with every plan item settled, the plateau card must still
  // recommend Advance exactly as before — this rule only changes behavior
  // while genuine work remains open.
  void it("still recommends Advance when every plan item is settled", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-all-settled-still-advance");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    const checklist = ["<!-- ensemble:implementation-checklist -->", "- [x] item 1", "- [x] item 2"].join("\n");
    store.set(planFinalUri.toString(), checklist);
    verifyTickedPlanItems(store, folderUri);

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "unverifiable", description: "Evidence for the retry path could not be confirmed" },
    ];

    try {
      const escalated = await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n", blockers, taskFixableCount: 0 }
      );
      assert.strictEqual(escalated, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.equal(decision.recommendation.kind, "option");
      assert.strictEqual(
        decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined,
        "advance"
      );
      assert.strictEqual(
        decision.options.some((o) => o.optionId === "buildRemaining"),
        false,
        "no open items — the build-remaining option must not appear"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // wf10 review fix (2026-08-25, new architectural blocker): the ORIGINAL
  // version of this test asserted the opposite — that a recorded
  // `blockerSupersessions` entry suppressed the plateau decision even when
  // `evidence.blockers` is a FRESH review round's own finding. The review
  // correctly flagged that as unsafe: a supersession records that one
  // now-stale review artifact was resolved via chat, not a permanent verdict
  // on the blocker's text. A later, independent review round re-finding the
  // identically-worded blocker is strictly newer evidence than the chat
  // resolution and must never be silently masked by it — that is exactly how
  // a genuinely still-live blocker could vanish from history and routing
  // forever. `postReviewPlateauDecisionV1`'s `evidence.blockers` is always a
  // just-published round's own output (see `ReviewPlateauEvidenceV1`'s doc
  // comment), so this now asserts the decision DOES post, quoting the
  // blocker, despite the (stale, inapplicable) supersession on record.
  void it("still posts the plateau decision for a fresh review's blocker even when an older supersession recorded identical text", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-superseded");
    seedProgress(
      store,
      folderUri,
      baseProgress({
        status: "active",
        currentStage: "impl-high-review",
        reviewAttemptId: "attempt-1",
        blockerSupersessions: [
          {
            stage: "impl-high-review",
            blockerDescription: "The five live-AWS acceptance checks remain unexecuted",
            supersededAt: "2026-08-24T00:00:00.000Z",
            planRelPath: "plan.md",
          },
        ],
      })
    );

    const blockers: ReviewBlocker[] = [
      { category: "review-confidence", resolver: "environmental", description: "The five live-AWS acceptance checks remain unexecuted" },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 8/10\n\n<!-- progress: 6/6 -->\n", blockers, taskFixableCount: 0 }
      );

      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(
        decision,
        "a fresh review's own blocker must post the plateau decision — a stale supersession must not mask it"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // wf10 review fix (2026-08-25, new architectural blocker): companion to the
  // test above, exercising the actual production entry point
  // (`handleReviewRoutingOutcome`, reviewActions.ts) end to end. Previously
  // this asserted the round's own blocker was filtered out of
  // `reviewScoreHistory` and the task never paused, purely because an OLDER
  // supersession happened to share its text. That let a genuinely-still-live
  // blocker disappear from the durable record permanently, since a filtered
  // blocker was never even persisted for a later round to notice had
  // reappeared. It now asserts the opposite: this round's blocker is
  // persisted to history untouched and the task DOES escalate — a stale
  // supersession never suppresses fresh review output.
  void it("handleReviewRoutingOutcome still escalates on a fresh review's blocker even when an older supersession recorded identical text", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("routing-outcome-superseded");
    seedProgress(
      store,
      folderUri,
      baseProgress({
        status: "active",
        currentStage: "impl-high-review",
        reviewAttemptId: "attempt-superseded",
        blockerSupersessions: [
          {
            stage: "impl-high-review",
            blockerDescription: "the owner must approve a complete tie policy",
            supersededAt: "2026-08-24T00:00:00.000Z",
            planRelPath: "plan.md",
          },
        ],
      })
    );

    const content = [
      "Readiness: 6/10",
      "",
      "<!-- blockers:start -->",
      "- [architectural] [environmental] the owner must approve a complete tie policy",
      "<!-- blockers:end -->",
    ].join("\n");

    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-superseded",
        content,
        score: 6,
        threshold: 8,
      });
      assert.strictEqual(
        escalated,
        true,
        "an environmental-only blocker set escalates immediately regardless of an older, inapplicable supersession"
      );

      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "paused", "the task must pause on this round's own live blocker");
      assert.strictEqual(
        after.reviewScoreHistory?.[0]?.blockers?.length ?? 0,
        1,
        "this round's own blocker must be carried into the persisted review-score history, not silently dropped"
      );
    } finally {
      deactivateNotificationRouter();
    }
  });

  void it("recommends keeping iteration going when a task-fixable blocker remains", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-keep-iterating");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "task-fixable", description: "The retry loop still swallows the second failure" },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 5/10\n", blockers, taskFixableCount: 1 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.strictEqual(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.strictEqual(decision.recommendation.optionId, "keepIterating");
      }

      // A1 (1.0.0 gate, Part C): "Keep iterating" must dispatch WORK, not a
      // review — the prior fix (resumeAndRerunReview) still re-ran the review
      // against an unchanged tree, reproducing the identical verdict by
      // construction. It must dispatch Apply Review instead.
      const keepIterating = decision.options.find((o) => o.optionId === "keepIterating");
      assert.ok(keepIterating);
      assert.deepEqual(keepIterating.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      // RC2 item 12, Step 24 completion blocker (2026-09-28 review): outside
      // Fast Forward (no live run active for this folder, as here) the option
      // must say explicitly that it runs exactly one Apply Review and one
      // re-review, per the requirement — not just dispatch the right command.
      assert.match(
        keepIterating.consequence,
        /runs one Apply Review and one re-review/,
        "outside Fast Forward, Keep Iterating's consequence must state it runs one Apply Review and one re-review"
      );

      // Regression: gating.detail previously said every option except "Leave
      // it paused — I'll fix it" resumes or advances immediately — false for
      // "Change the plan instead", which also leaves the task paused. The
      // detail must name BOTH paused options, not imply only one exists.
      assert.match(decision.gating!.detail, /Leave it paused — I'll fix it/);
      assert.match(decision.gating!.detail, /Change the plan instead/);
      assert.match(decision.gating!.detail, /leave|leaves/);
      // Part 10 mapped-effects fix: "Change the plan instead" opens
      // plan-final.md's Accepted Non-Goals section rather than doing
      // nothing, matching the same option's effect on the generic
      // no-evidence escalation card (buildEscalationDecisionV1).
      const reconsiderRequirement = decision.options.find((o) => o.optionId === "reconsiderRequirement");
      assert.ok(reconsiderRequirement);
      assert.deepEqual(reconsiderRequirement.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanNonGoals",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });

      // Item 7b rule 5: name what would clear the blocker.
      assert.ok(
        decision.evidence?.some((e) => e.label === "What clears this"),
        "must name what would clear the blocker"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC2 item 7, Step 29: when the ONLY blocker left was reclassified out of
  // task-fixable because a prior implementer round already declined it (rule
  // 7 — no owner approval recorded in Task Description), the plateau card
  // must recommend "Change the plan instead", never "Keep iterating" —
  // iterating again would just dispatch the same round that already
  // declined it, reproducing the identical stuck loop RC2 item 7 reported.
  void it("recommends 'Change the plan instead', not Keep iterating, when the only blocker was already declined as needing a human decision", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-declined-blocker");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    // By the time this evidence reaches escalateReviewToHuman, the blocker
    // has ALREADY been reclassified `environmental` by reclassifyDeclinedBlockersV1
    // — taskFixableCount reflects that (0), and declinedBlockerCount records
    // why.
    const blockers: ReviewBlocker[] = [
      {
        category: "completion",
        resolver: "environmental",
        description: "Hide or remove the deprecated `vs-code-ai-helper.hostRole` setting",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0, declinedBlockerCount: 1 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.strictEqual(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.strictEqual(decision.recommendation.optionId, "reconsiderRequirement");
      }
      assert.match(decision.whatHappened + " " + decision.whyUserNeeded, /declined/);
      assert.match(decision.whatHappened + " " + decision.whyUserNeeded, /human decision/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("keeps recommending Keep Iterating when a SEPARATE task-fixable blocker remains alongside a declined one", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-declined-plus-real");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "task-fixable", description: "The retry loop still swallows the second failure" },
      {
        category: "completion",
        resolver: "environmental",
        description: "Hide or remove the deprecated `vs-code-ai-helper.hostRole` setting",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 5/10\n", blockers, taskFixableCount: 1, declinedBlockerCount: 1 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.strictEqual(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.strictEqual(
          decision.recommendation.optionId,
          "keepIterating",
          "a genuinely separate task-fixable blocker means real work remains, regardless of the declined one"
        );
      }
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC2 item 12: a plateau raised while Fast Forward is genuinely mid-run
  // must offer a "Keep iterating" that RESUMES FAST FORWARD from Apply
  // Review — carrying the run's own live iteration counters — instead of the
  // single Apply-Review-then-re-review cycle every other plateau gets. Mirrors
  // the existing Advance/resumeFastForward boundary test above exactly:
  // `markFastForwardRunActiveV1` (now with live counters) is set BEFORE
  // escalating, simulating the plateau firing from deep inside
  // `fastForwardReviewWithAI`'s own call stack.
  void it(
    "resumes Fast Forward from Apply Review (carrying its live iteration counters) when 'Keep iterating' is " +
      "chosen on a plateau raised while Fast Forward is genuinely mid-run",
    async () => {
      const store = new Map<string, string>();
      installMemStore(store);
      const surface = new RecordingSurface();
      initNotificationRouter(surface);
      const context = makeExtensionContext();
      __extensionContextV1TestOnly.set(context);
      const folderUri = makeTaskFolderUri("plateau-decision-ff-keep-iterating");
      seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

      const blockers: ReviewBlocker[] = [
        { category: "completion", resolver: "task-fixable", description: "The retry loop still swallows the second failure" },
      ];

      markFastForwardRunActiveV1(folderUri.fsPath, { attemptNumber: 4, maxAttempts: 10 });
      try {
        await escalateReviewToHuman(
          folderUri,
          "impl-high-review",
          "plateau",
          "stuck",
          "attempt-1",
          undefined,
          false,
          undefined,
          { content: "Readiness: 5/10\n", blockers, taskFixableCount: 1 }
        );
        const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
        const decision = decisionStore
          .listPending()
          .find((d) => d.decisionKey === "reviewPlateauEscalation");
        assert.ok(decision);

        const keepIterating = decision.options.find((o) => o.optionId === "keepIterating");
        assert.ok(keepIterating);
        assert.match(
          keepIterating.label,
          /Keep iterating: resume Fast Forward \(iteration 4 of 10\) from Apply Review/
        );
        assert.deepEqual(keepIterating.effect, {
          kind: "command",
          command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
          args: [
            {
              taskFolderPath: folderUri.fsPath,
              resumeFastForwardV1: {
                attemptNumber: 4,
                maxAttempts: 10,
                // Review-flagged completion fix, round 2 (2026-09-30): the
                // plateau card now stamps the same provenance the reconcile
                // and reviewer-verified-ticks cards do, so it can never
                // regress to the untrusted "no provenance at all" shape.
                fastForwardSessionIdV1: getFastForwardSessionIdV1(),
                fastForwardRunEpochV1: getFastForwardRunEpochV1(folderUri.fsPath),
                // bugs5 Step 19: capture time and stage, so the answer can be checked against the task's own
                // records after a restart.
                fastForwardCapturedAtMsV1: (
                  keepIterating.effect as unknown as {
                    args: { resumeFastForwardV1: { fastForwardCapturedAtMsV1: number } }[];
                  }
                ).args[0]!.resumeFastForwardV1.fastForwardCapturedAtMsV1,
                fastForwardStageV1: "impl-high-review",
              },
            },
          ],
        });
      } finally {
        clearFastForwardRunActiveV1(folderUri.fsPath);
        deactivateNotificationRouter();
        __extensionContextV1TestOnly.reset();
      }
    }
  );

  void it("never contradicts itself on the task-fixable count when only a subset of blockers are fixable (2026-09-04 review follow-up)", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-partial-task-fixable");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    // 4 total blockers, only 3 task-fixable — the exact split observed on
    // 2026-08-27 that produced "3 of the 4 remaining blockers" in the
    // evidence but "4" in the recommendation.
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "task-fixable", description: "The retry loop still swallows the second failure" },
      { category: "completion", resolver: "task-fixable", description: "The cache key omits the tenant id" },
      { category: "completion", resolver: "task-fixable", description: "The migration lacks a down script" },
      { category: "completion", resolver: "environmental", description: "CI runner has no network access to the registry" },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 5/10\n", blockers, taskFixableCount: 3 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      assert.strictEqual(decision.recommendation.kind, "option");

      // The recommendation's own reasoning must name the TASK-FIXABLE count
      // (3), never the total blocker count (4) — the exact contradiction the
      // review caught: this line previously read "4 of the remaining
      // blockers are still task-fixable" while every other mention on the
      // same card correctly said 3.
      const reasoningText =
        decision.recommendation.kind === "option" ? decision.recommendation.reasoning : "";
      assert.match(reasoningText, /3 of the 4 remaining blockers are still task-fixable/);
      assert.doesNotMatch(reasoningText, /\b4 of the 4 remaining blockers\b/);

      // "What clears this" must describe the SAME dispatch sequence as the
      // "Keep iterating" option itself (Apply Review edits first, then
      // re-reviews) — not a bare "re-runs" that reads as a review-only
      // dispatch.
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /runs Apply Review against the 3 task-fixable blockers/);
      assert.match(clearsThis.detail, /editing the workspace/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("derives a distinct clearing action per blocker resolver class (needs-toolchain vs environmental)", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-needs-toolchain");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "needs-toolchain", description: "The generated client is stale — run the codegen step" },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      // Different resolver, different concrete action — not the generic
      // taxonomy, and not the environmental wording either.
      assert.match(clearsThis.detail, /build\/codegen\/toolchain step/);
      assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
      assert.doesNotMatch(clearsThis.detail, /a human decision, an external system, or a toolchain step/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("derives an owner-decision clearing action for an environmental blocker naming the owner, not the generic infra/sandbox wording", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-owner-decision");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "plan-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      {
        category: "architectural",
        resolver: "environmental",
        description: "the owner must approve a complete tie policy, including equal final-entry timestamps, that guarantees the promised outcome",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "plan-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 7/10\n", blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      // This is an owner-approval blocker, not an infrastructure/sandbox/OS
      // defect — the review flagged the old blanket wording as false here.
      assert.match(clearsThis.detail, /owner decision/);
      assert.match(clearsThis.detail, /stage chat/);
      assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("derives an external-status clearing action for a third-party-pending environmental blocker, naming a quoted command", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-external-status");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      {
        category: "review-confidence",
        resolver: "environmental",
        description:
          "Both submitted v3 templates remain PENDING at Meta — poll with `npm run check-competition-template-status`",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /external system/);
      assert.match(clearsThis.detail, /`npm run check-competition-template-status`/);
      assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC3 item 3: the exact RC2 blocker that gave the wrong advice — a
  // plan-ordering conflict inside the plan itself, not an infra/sandbox/OS
  // defect and not something any round can resolve. Must land as an owner
  // decision, with no command attached (the plan's unrelated "Round check:
  // lint, …" text must never be picked up).
  void it("derives owner-decision clearing action, with no command, for the RC2 plan-order blocker", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-plan-order");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));
    store.set(
      vscode.Uri.joinPath(folderUri, "plan.md").toString(),
      "# Plan\n\n## Verification\n\nRound check: lint, then `pnpm lint`.\n"
    );

    const blockers: ReviewBlocker[] = [
      {
        category: "completion",
        resolver: "environmental",
        description: "Round 3.2 Step 49 was started before the required Step 48/G2 predecessor completed",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /an owner decision on the point described above/);
      assert.match(clearsThis.detail, /stage chat/);
      assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
      assert.doesNotMatch(clearsThis.detail, /pnpm lint/);
      assert.doesNotMatch(clearsThis.detail, /`pnpm/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC3 item 3: an owner-decision blocker that itself DOES quote a command
  // keeps that command — the restriction to the blocker's own text must not
  // suppress a command the blocker genuinely names.
  void it("keeps a command the environmental blocker's own description names, even for an owner-decision blocker", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-plan-order-with-command");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      {
        category: "completion",
        resolver: "environmental",
        description: "Step 49 was started before its predecessor completed — run `pnpm build` to confirm the artifact is current",
      },
    ];

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /an owner decision on the point described above/);
      assert.match(clearsThis.detail, /`pnpm build`/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC4 item 4: "Owner evidence needed" blockers ask for the evidence in
  // task.md, whichever resolver the reviewer used; unprefixed toolchain
  // blockers keep today's wording.
  for (const scenario of [
    {
      name: "needs-toolchain with a quoted command",
      resolver: "needs-toolchain" as const,
      description: "Owner evidence needed: which flags `claude --model claude-sonnet-5-5 --effort high` accepts",
      owner: true,
      command: "claude --model claude-sonnet-5-5 --effort high",
    },
    {
      name: "environmental without a command",
      resolver: "environmental" as const,
      description: "Owner evidence needed: which GPT-6 models Codex offers",
      owner: true,
      command: undefined,
    },
    {
      name: "needs-toolchain without the prefix",
      resolver: "needs-toolchain" as const,
      description: "run `npm run build` to regenerate the client",
      owner: false,
      command: "npm run build",
    },
  ]) {
    void it(`RC4 item 4: clears-via wording for ${scenario.name}`, async () => {
      const store = new Map<string, string>();
      installMemStore(store);
      const surface = new RecordingSurface();
      initNotificationRouter(surface);
      const context = makeExtensionContext();
      __extensionContextV1TestOnly.set(context);
      const folderUri = makeTaskFolderUri(`rc4-owner-evidence-${scenario.resolver}-${scenario.owner}`);
      seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));
      const blockers: ReviewBlocker[] = [
        { category: "completion", resolver: scenario.resolver, description: scenario.description },
      ];
      try {
        await escalateReviewToHuman(
          folderUri,
          "impl-high-review",
          "plateau",
          "stuck",
          "attempt-1",
          undefined,
          false,
          undefined,
          { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
        );
        const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
        const decision = decisionStore.listPending().find((d) => d.decisionKey === "reviewPlateauEscalation");
        assert.ok(decision);
        const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
        assert.ok(clearsThis);
        if (scenario.owner) {
          assert.match(clearsThis.detail, /task\.md/);
          assert.doesNotMatch(clearsThis.detail, /infrastructure, sandbox, or OS-level fix/);
          assert.doesNotMatch(clearsThis.detail, /stage chat/);
          if (scenario.command) {
            assert.ok(clearsThis.detail.includes(`\`${scenario.command}\``));
          }
        } else {
          assert.doesNotMatch(clearsThis.detail, /task\.md/);
          assert.ok(clearsThis.detail.includes(`\`${scenario.command}\``));
        }
      } finally {
        deactivateNotificationRouter();
        __extensionContextV1TestOnly.reset();
      }
    });
  }

  // RC3 item 3 review fix (superseding the wf10/Step 27 behavior below): a
  // command named elsewhere in the SAME review round's markdown (a "How to
  // verify" / evidence section) — but not quoted on the blocker's own
  // description — must NOT be attached. The RC2 "Step 49 started before Step
  // 48/G2" blocker was wrongly given the plan's unrelated "Round check:
  // lint, …" command this way; a coarse vocabulary-overlap correlation is not
  // proof the command actually clears THIS blocker.
  void it("does not attach a command named elsewhere in the same review when the blocker itself names none", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-external-status-elsewhere");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));

    const blockers: ReviewBlocker[] = [
      {
        category: "review-confidence",
        resolver: "environmental",
        description: "Both submitted v3 templates remain PENDING at Meta.",
      },
    ];
    const content =
      "Readiness: 6/10\n\n" +
      "## How to verify\n\n" +
      "Poll the submitted v3 templates' current status at Meta with " +
      "`npm run check-competition-template-status`.\n";

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content, blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /external system/);
      assert.doesNotMatch(
        clearsThis.detail,
        /`npm run check-competition-template-status`/,
        "a command found only elsewhere in the review, not on the blocker's own description, must never be attached"
      );
      assert.match(clearsThis.detail, /check its current status yourself/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC3 item 3 review fix (superseding the wf10/Step 27 behavior below): a
  // command named only in the approved PLAN — never mentioned by the blocker
  // itself or by this round's review — must NOT be attached either, for the
  // same reason as the "elsewhere in the same review" case above.
  void it("does not attach a command named only in the approved plan when the blocker itself names none", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("plateau-decision-external-status-plan");
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-1" }));
    store.set(
      vscode.Uri.joinPath(folderUri, "plan.md").toString(),
      "# Plan\n\n## Verification\n\nPoll the submitted v3 templates' current status at Meta with " +
        "`npm run check-competition-template-status`.\n"
    );

    const blockers: ReviewBlocker[] = [
      {
        category: "review-confidence",
        resolver: "environmental",
        description: "Both submitted v3 templates remain PENDING at Meta.",
      },
    ];
    // This round's own review markdown names no command at all — only the
    // plan does, so this only passes if the plan is actually consulted.
    const content = "Readiness: 6/10\n";

    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content, blockers, taskFixableCount: 0 }
      );
      const decisionStore = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = decisionStore
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision);
      const clearsThis = decision.evidence?.find((e) => e.label === "What clears this");
      assert.ok(clearsThis);
      assert.match(clearsThis.detail, /external system/);
      assert.doesNotMatch(
        clearsThis.detail,
        /`npm run check-competition-template-status`/,
        "a command found only in the plan, not on the blocker's own description, must never be attached"
      );
      assert.match(clearsThis.detail, /check its current status yourself/);
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC4 item 3: a narrowing blocker on a first, non-plateau review reaches the
  // plateau card with the round's reason and evidence and both options.
  const NARROW_ITEM = "Update `a.test.ts` and `b.test.ts` for the new policy";
  const NARROW_PLAN = ["<!-- ensemble:implementation-checklist -->", `- [x] ${NARROW_ITEM}`, "- [ ] Another item"].join("\n");

  async function postNarrowingCard(
    name: string,
    description: string,
    seed: { summary?: string; proposals?: TaskProgress["checklistChangeProposals"] }
  ): Promise<{ decision: ReturnType<WorkflowDecisionStoreV1["listPending"]>[number] | undefined }> {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri(name);
    seedProgress(
      store,
      folderUri,
      baseProgress({
        status: "active",
        currentStage: "impl-high-review",
        reviewAttemptId: "attempt-1",
        ...(seed.proposals ? { checklistChangeProposals: seed.proposals } : {}),
      })
    );
    store.set(vscode.Uri.joinPath(folderUri, "plan-final.md").toString(), NARROW_PLAN);
    if (seed.summary !== undefined) {
      store.set(vscode.Uri.joinPath(folderUri, "impl-summary.md").toString(), seed.summary);
    }
    const blockers: ReviewBlocker[] = [{ category: "completion", resolver: "environmental", description }];
    try {
      await escalateReviewToHuman(
        folderUri,
        "impl-high-review",
        "plateau",
        "stuck",
        "attempt-1",
        undefined,
        false,
        undefined,
        { content: "Readiness: 6/10\n", blockers, taskFixableCount: 0 }
      );
      return {
        decision: new WorkflowDecisionStoreV1(context.workspaceState)
          .listPending()
          .find((d) => d.decisionKey === "reviewPlateauEscalation"),
      };
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  }

  void it("a prefix-form narrowing blocker carries the plan item, reason, evidence and both options", async () => {
    const { decision } = await postNarrowingCard(
      "narrowing-card-prefix",
      `Narrowing needs an owner decision: \`${NARROW_ITEM}\` — b.test.ts was not updated`,
      { summary: "`b.test.ts` never references the feature, so there was nothing to update.\n\nUnrelated paragraph." }
    );
    assert.ok(decision);
    const labels = decision.evidence?.map((e) => e.label) ?? [];
    assert.ok(labels.includes("Plan item"));
    assert.ok(labels.includes("The round's reason"));
    assert.ok(labels.includes("The round's evidence"));
    assert.match(decision.evidence?.find((e) => e.label === "The round's evidence")?.detail ?? "", /never references the feature/);
    assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing" && o.resumeKind === "continue"));
    assert.ok(decision.options.some((o) => o.optionId === "keepItemOpen" && o.resumeKind === "unpause"));
    const clears = decision.evidence?.find((e) => e.label === "What clears this");
    assert.doesNotMatch(clears?.detail ?? "", /stage chat/);
  });

  void it("the RC3 fallback wording finds the item and uses the refused rewording as the reason", async () => {
    const { decision } = await postNarrowingCard(
      "narrowing-card-fallback",
      "The item is ticked though `b.test.ts` was not updated and no owner decision approves narrowing it",
      {
        summary: "`b.test.ts` has no reference to the feature.",
        proposals: [
          {
            at: "2026-09-30T10:00:00.000Z",
            roundId: "round-narrowing",
            stage: "impl",
            kind: "removed",
            removedItems: [NARROW_ITEM],
            proposedItems: ["Update `a.test.ts` for the new policy"],
            status: "discarded",
          },
        ],
      }
    );
    assert.ok(decision);
    assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing"));
    const reason = decision.evidence?.find((e) => e.label === "The round's reason");
    assert.match(reason?.detail ?? "", /Update `a\.test\.ts` for the new policy/);
  });

  void it("a card with no narrowing carries neither the entries nor the options", async () => {
    const { decision } = await postNarrowingCard("narrowing-card-none", "The docs are stale", {});
    assert.ok(decision);
    assert.equal(decision.evidence?.some((e) => e.label === "Plan item"), false);
    assert.equal(decision.options.some((o) => o.optionId === "acceptNarrowing" || o.optionId === "keepItemOpen"), false);
  });

  void it("renders the no-reason and no-evidence texts when nothing is on file", async () => {
    const { decision } = await postNarrowingCard(
      "narrowing-card-nothing",
      `Narrowing needs an owner decision: \`${NARROW_ITEM}\` — b.test.ts was not updated`,
      {}
    );
    assert.ok(decision);
    assert.match(decision.evidence?.find((e) => e.label === "The round's reason")?.detail ?? "", /left no reason on file/);
    assert.match(decision.evidence?.find((e) => e.label === "The round's evidence")?.detail ?? "", /No evidence on file/);
  });

  // RC7 items 1 and 3: plan-review narrowing cards, owner-decision
  // recommendations, and unbuilt-work recommendations.
  const RC7_PLAN_MD = [
    "# Plan",
    "",
    "## Part D",
    "",
    "1. Step 11: Run the automatic Publish review after a successful fix",
    "2. Step 12: Something else",
    "",
  ].join("\n");

  async function postRc7Card(
    name: string,
    stage: "plan-high-review" | "impl-high-review",
    files: { planMd?: string; planFinal?: string },
    reviewContent: string,
    blockers: ReviewBlocker[],
    taskFixableCount: number
  ): Promise<ReturnType<WorkflowDecisionStoreV1["listPending"]>[number] | undefined> {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri(name);
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: stage, reviewAttemptId: "attempt-rc7" })
    );
    if (files.planMd !== undefined) {
      store.set(vscode.Uri.joinPath(folderUri, "plan.md").toString(), files.planMd);
    }
    if (files.planFinal !== undefined) {
      store.set(vscode.Uri.joinPath(folderUri, "plan-final.md").toString(), files.planFinal);
    }
    try {
      await escalateReviewToHuman(folderUri, stage, "plateau", "stuck", "attempt-rc7", undefined, false, undefined, {
        content: reviewContent,
        blockers,
        taskFixableCount,
      });
      return new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  }

  const recommended = (decision: { recommendation: { kind: string; optionId?: string } } | undefined): string | undefined =>
    decision?.recommendation.kind === "option" ? decision.recommendation.optionId : undefined;

  const PLAN_NARROWING =
    "Narrowing needs an owner decision: Part D Step 11 skips the required automatic Publish review after a successful fix";

  void it("a plan-review card whose only blocker is a narrowing offers both options, shows the item and recommends Accept (RC7 item 1)", async () => {
    const decision = await postRc7Card(
      "rc7-plan-narrowing",
      "plan-high-review",
      { planMd: RC7_PLAN_MD },
      "Readiness: 6/10\n\nStep 11 skips the publish review when admission is held.\n\nUnrelated paragraph.",
      [{ category: "completion", resolver: "environmental", description: PLAN_NARROWING }],
      0
    );
    assert.ok(decision);
    assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing"));
    assert.ok(decision.options.some((o) => o.optionId === "keepItemOpen"));
    assert.match(decision.evidence?.find((e) => e.label === "Plan item")?.detail ?? "", /Step 11/);
    assert.match(decision.evidence?.find((e) => e.label === "The round's evidence")?.detail ?? "", /admission is held/);
    assert.match(
      decision.evidence?.find((e) => e.label === "The round's reason")?.detail ?? "",
      /skips the required automatic Publish review/
    );
    assert.equal(recommended(decision), "acceptNarrowing");
    const accept = decision.options.find((o) => o.optionId === "acceptNarrowing");
    assert.match(accept?.consequence ?? "", /plan\.md/);
  });

  void it("a narrowing that cannot be located names neither option and is not an Advance recommendation", async () => {
    const decision = await postRc7Card(
      "rc7-plan-narrowing-unlocatable",
      "plan-high-review",
      { planMd: RC7_PLAN_MD },
      "Readiness: 6/10\n",
      [
        {
          category: "completion",
          resolver: "environmental",
          description: "Narrowing needs an owner decision: Step 99 of nothing in the plan",
        },
      ],
      0
    );
    assert.ok(decision);
    assert.equal(decision.options.some((o) => o.optionId === "acceptNarrowing" || o.optionId === "keepItemOpen"), false);
    const clears = decision.evidence?.find((e) => e.label === "What clears this")?.detail ?? "";
    assert.doesNotMatch(clears, /Accept this narrowing|Keep the item open/);
    assert.match(clears, /Accepted Non-Goals/);
    assert.equal(recommended(decision), "handleMyself");
  });

  void it("an unlocatable narrowing plus another environmental blocker never names the narrowing options", async () => {
    const decision = await postRc7Card(
      "rc7-unlocatable-plus-env",
      "plan-high-review",
      { planMd: RC7_PLAN_MD },
      "Readiness: 6/10\n",
      [
        { category: "completion", resolver: "environmental", description: "Narrowing needs an owner decision: Step 99 of nothing in the plan" },
        { category: "completion", resolver: "environmental", description: "The sandbox has no network access" },
      ],
      0
    );
    assert.ok(decision);
    assert.equal(decision.options.some((o) => o.optionId === "acceptNarrowing" || o.optionId === "keepItemOpen"), false);
    const text = JSON.stringify(decision.evidence ?? []);
    assert.doesNotMatch(text, /Accept this narrowing|Keep the item open/);
  });

  void it("the Box C shape (owner evidence plus an unlocatable narrowing) recommends leaving it paused, never Advance", async () => {
    const decision = await postRc7Card(
      "rc7-box-c",
      "plan-high-review",
      { planMd: RC7_PLAN_MD },
      "Readiness: 6/10\n",
      [
        { category: "completion", resolver: "environmental", description: "Owner evidence needed: run `claude --version`" },
        { category: "completion", resolver: "environmental", description: "Owner evidence needed: check the docs page" },
        { category: "completion", resolver: "environmental", description: "Owner evidence needed: confirm the install hint" },
        { category: "completion", resolver: "environmental", description: "Narrowing needs an owner decision: nothing locatable" },
      ],
      0
    );
    assert.ok(decision);
    assert.equal(recommended(decision), "handleMyself");
  });

  void it("a mixed plan-review plateau recommends Accept and still names the owner-evidence action", async () => {
    const decision = await postRc7Card(
      "rc7-mixed",
      "plan-high-review",
      { planMd: RC7_PLAN_MD },
      "Readiness: 6/10\n",
      [
        { category: "completion", resolver: "environmental", description: PLAN_NARROWING },
        { category: "completion", resolver: "environmental", description: "Owner evidence needed: check the docs page" },
      ],
      0
    );
    assert.ok(decision);
    assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing"));
    assert.equal(recommended(decision), "acceptNarrowing");
    assert.match(
      (decision.recommendation as { reasoning?: string }).reasoning ?? "",
      /Every remaining blocker clears only through an owner decision/
    );
    const clears = decision.evidence?.find((e) => e.label === "What clears this")?.detail ?? "";
    assert.match(clears, /Accept this narrowing/);
    assert.match(clears, /Owner evidence|evidence only you can gather/);
  });

  const RC7_IMPL_PLAN = [
    "<!-- ensemble:implementation-checklist -->",
    "## Part A: handlers",
    "- [ ] Step 1: add the A handler",
    "## Part B: reader",
    "- [x] Step 4: fix the stage reader",
    "- [ ] Step 13: investigate the previous HEAD cause-first",
    "",
  ].join("\n");
  const UNBUILT =
    "Step 13's previous-HEAD, cause-first investigation and specified targeted Parts A and B tests remain incomplete;";

  void it("open plan items with only an unbuilt-work completion blocker recommend building them (RC7 item 3)", async () => {
    const decision = await postRc7Card(
      "rc7-build",
      "impl-high-review",
      { planFinal: RC7_IMPL_PLAN },
      "Readiness: 5/10\n",
      [{ category: "completion", resolver: "task-fixable", description: UNBUILT, origin: "reviewer" }],
      1
    );
    assert.ok(decision);
    assert.equal(recommended(decision), "buildRemaining");
    const reasoning = decision.recommendation.kind === "option" ? decision.recommendation.reasoning : "";
    assert.match(reasoning, /plan items are still open and the remaining blocker is unbuilt work/);
    assert.match(decision.evidence?.find((e) => e.label === "What clears this")?.detail ?? "", /Build the \d+ open plan items/);
  });

  void it("a defect, an architectural blocker, or no open items keep recommending Keep iterating", async () => {
    for (const [name, blockers, planFinal] of [
      [
        "rc7-keep-defect",
        [{ category: "completion", resolver: "task-fixable", description: "Step 4's fix is wrong" }],
        RC7_IMPL_PLAN,
      ],
      [
        "rc7-keep-architectural",
        [{ category: "architectural", resolver: "task-fixable", description: UNBUILT }],
        RC7_IMPL_PLAN,
      ],
      [
        "rc7-keep-no-open",
        [{ category: "completion", resolver: "task-fixable", description: UNBUILT }],
        RC7_IMPL_PLAN.replace(/- \[ \]/g, "- [x]"),
      ],
    ] as const) {
      const decision = await postRc7Card(
        name,
        "impl-high-review",
        { planFinal },
        "Readiness: 5/10\n",
        blockers.map((b) => ({ ...b, origin: "reviewer" as const })) as ReviewBlocker[],
        1
      );
      assert.ok(decision, name);
      assert.equal(recommended(decision), "keepIterating", name);
    }
  });

  void it("an added mechanical blocker still recommends building; unbuilt-work fallbacks keep iterating (RC7 item 3)", async () => {
    const cases: Array<[string, Array<Record<string, string>>, string]> = [
      [
        "rc7-mech-added",
        [
          { category: "completion", resolver: "task-fixable", description: UNBUILT, origin: "reviewer" },
          { category: "completion", resolver: "task-fixable", description: "Lint fails on src/a.ts", origin: "mechanical" },
        ],
        "buildRemaining",
      ],
      [
        "rc7-missing-word",
        [
          {
            category: "completion",
            resolver: "task-fixable",
            description: "Part A's handler is missing empty-list handling",
            origin: "reviewer",
          },
        ],
        "keepIterating",
      ],
      [
        "rc7-no-plan-item",
        [{ category: "completion", resolver: "task-fixable", description: "The docs remain incomplete", origin: "reviewer" }],
        "keepIterating",
      ],
      [
        "rc7-mechanical-only",
        [{ category: "completion", resolver: "task-fixable", description: "Lint fails on src/a.ts", origin: "mechanical" }],
        "keepIterating",
      ],
    ];
    for (const [name, blockers, expected] of cases) {
      const decision = await postRc7Card(
        name,
        "impl-high-review",
        { planFinal: RC7_IMPL_PLAN },
        "Readiness: 5/10\n",
        blockers as unknown as ReviewBlocker[],
        1
      );
      assert.ok(decision, name);
      assert.equal(recommended(decision), expected, name);
    }
  });

  void it("a first, non-plateau review with only the narrowing blocker is routed to escalate and posts the card", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("narrowing-first-review");
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-first" })
    );
    store.set(vscode.Uri.joinPath(folderUri, "plan-final.md").toString(), NARROW_PLAN);
    store.set(
      vscode.Uri.joinPath(folderUri, "impl-summary.md").toString(),
      "`b.test.ts` never references the feature, so there was nothing to update."
    );
    const content = [
      "Readiness: 6/10",
      "",
      "<!-- blockers:start -->",
      `- [completion] [environmental] Narrowing needs an owner decision: \`${NARROW_ITEM}\` — b.test.ts was not updated`,
      "<!-- blockers:end -->",
    ].join("\n");
    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-first",
        content,
        score: 6,
        threshold: 9,
      });
      assert.strictEqual(escalated, true, "the first review escalates; no plateau is required");
      assert.strictEqual(readProgress(store, folderUri).status, "paused");
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision, "the plateau card must be posted");
      assert.ok(decision.evidence?.some((e) => e.label === "The round's reason"));
      assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing"));
      assert.ok(decision.options.some((o) => o.optionId === "keepItemOpen"));
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("a first-review card resolves the intended item when another item shares its opening backticked span", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("narrowing-first-review-two-items");
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-two" })
    );
    store.set(
      vscode.Uri.joinPath(folderUri, "plan-final.md").toString(),
      [
        "<!-- ensemble:implementation-checklist -->",
        `- [x] ${NARROW_ITEM}`,
        "- [x] Update `a.test.ts` for the other policy",
      ].join("\n")
    );
    store.set(
      vscode.Uri.joinPath(folderUri, "impl-summary.md").toString(),
      "`b.test.ts` never references the feature, so there was nothing to update."
    );
    const content = [
      "Readiness: 6/10",
      "",
      "<!-- blockers:start -->",
      `- [completion] [environmental] Narrowing needs an owner decision: \`${NARROW_ITEM}\` — b.test.ts was not updated`,
      "<!-- blockers:end -->",
    ].join("\n");
    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-two",
        content,
        score: 6,
        threshold: 9,
      });
      assert.strictEqual(escalated, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision, "the plateau card must be posted");
      assert.equal(decision.evidence?.find((e) => e.label === "Plan item")?.detail, NARROW_ITEM);
      assert.match(decision.evidence?.find((e) => e.label === "The round's evidence")?.detail ?? "", /b\.test\.ts/);
      const reason = decision.evidence?.find((e) => e.label === "The round's reason")?.detail ?? "";
      assert.match(reason, /nothing to update/);
      assert.match(reason, /\(impl-summary\.md\)$/);
      assert.ok(decision.options.some((o) => o.optionId === "acceptNarrowing"));
      assert.ok(decision.options.some((o) => o.optionId === "keepItemOpen"));
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("bugs5 Step 22 item 1: stops and escalates on the first review when every blocker holding the score needs the owner", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("owner-decision-first-review");
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-owner-dec" })
    );
    const content = [
      "Readiness: 6/10",
      "",
      "<!-- blockers:start -->",
      "- [completion] [environmental] Owner decision needed: Step 6 admission token hand-off vs marker substitute",
      "<!-- blockers:end -->",
      "",
      "## Owner decisions needed",
      "",
      "### Step 6 admission-token owner decision",
      "- id: step-6-admission",
      "- what this part of the plan is for: Token hand-off during form submission.",
      "- what is undecided or went wrong: The round built a marker instead of a token hand-off.",
      "- options:",
      "  - approve: Approve the simpler design (Recommended) — trade-off: simpler code.",
      "  - buildToken: Require the token hand-off — trade-off: strictly matches original plan.",
      "- recommendation: approve — simpler design.",
      "- technical details: Detailed internal explanation.",
    ].join("\n");
    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-owner-dec",
        content,
        score: 6,
        threshold: 7,
      });
      assert.strictEqual(escalated, true, "escalates on the first review when all blockers holding score need owner");
      assert.strictEqual(readProgress(store, folderUri).status, "paused");
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(decision, "plateau escalation card is posted");
      assert.ok(
        decision.options.some((o) => o.optionId === "handleMyself" || o.optionId === "changePlan"),
        "card options include owner resolution"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });
});

// 1.0.0 gate, Part 4 / Step 14 (B4): decideReviewRoute's "advance-with-note"
// route used to be a plain informational toast naming only the blocker
// category ("only known-environmental blockers remain") — never the concrete
// failure, the fact it will gate Publish later, or that an audited override
// already exists. postEnvironmentalAdvanceNoticeV1 replaces that toast with a
// non-blocking chat decision; these tests cover both the direct function and
// its wiring into handleReviewRoutingOutcome.
void describe("postEnvironmentalAdvanceNoticeV1 — B4's advance-with-note notice", () => {
  void it("returns false and posts nothing when every blocker is task-fixable", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(
        vscode.Uri.file("/tmp/task1"),
        "impl-high-review",
        [{ category: "completion", resolver: "task-fixable", description: "still needs a null check" }],
        { canonicalId: "c1", taskFolderPath: "/tmp/task1" }
      );
      assert.strictEqual(posted, false);
      assert.equal(
        new WorkflowDecisionStoreV1(context.workspaceState).listPending().length,
        0,
        "no decision should be posted when there is nothing non-task-fixable to name"
      );
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("adds the owner-evidence answer question beside the environmental advance decision", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("advance-notice-owner-evidence-question");
    let asked: { question: string; forceOpen: boolean } | undefined;
    initReviewEscalationChat({
      ask: (input, forceOpen) => {
        asked = { question: input.question, forceOpen: forceOpen ?? false };
        return Promise.resolve();
      },
      askInteraction: () => Promise.resolve(undefined),
    });
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(
        folderUri,
        "impl-high-review",
        [{ category: "completion", resolver: "environmental", description: "Owner evidence needed: inspect the installed UI" }],
        { canonicalId: "c1", taskFolderPath: folderUri.fsPath, taskName: "sample task" }
      );
      assert.equal(posted, true);
      assert.ok(asked, "the advance notice must also expose the owner-evidence response control");
      assert.equal(asked.forceOpen, true);
      assert.match(asked.question, /Paste the output, or type what you found/);
      assert.match(asked.question, /Blocker: Owner evidence needed: inspect the installed UI/);
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("names the blocker concretely, states the Publish consequence, and offers all three exits without pausing", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const blockers: ReviewBlocker[] = [
      {
        category: "completion",
        resolver: "environmental",
        description:
          "Root `npm run test` remains red in unrelated referral-race cron default-environment assertions because workspace-local configuration is loaded",
      },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(vscode.Uri.file("/tmp/task1"), "impl-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: "/tmp/task1",
        taskName: "jester",
      });
      assert.strictEqual(posted, true);

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision, "must post a durable decision, not a plain toast");
      assert.ok(
        decision.whatHappened.includes(
          "Root `npm run test` remains red in unrelated referral-race cron default-environment assertions"
        ),
        "must quote the blocker's own concrete description, not just its category"
      );
      assert.match(
        decision.whyUserNeeded,
        /block Publish/i,
        "must state the consequence: this will gate Publish later"
      );
      assert.strictEqual(decision.gating?.holdsTaskPaused, false, "must not present as holding the task paused");
      assert.strictEqual(decision.gating?.unblocksProgress, false);

      const optionIds = decision.options.map((option) => option.optionId);
      assert.deepEqual(
        optionIds,
        ["acknowledgeAdvance", "handleMyself", "publishAnyway"],
        "must offer all three exits named in Part 4: advance anyway, fix it yourself, Publish Anyway"
      );
      assert.deepEqual(decision.options.find((o) => o.optionId === "acknowledgeAdvance")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: "/tmp/task1",
            stage: "impl-low-review",
            resumeFastForward: false,
            expectedSourceStage: "impl-high-review",
          },
        ],
      });
      assert.deepEqual(decision.options.find((o) => o.optionId === "handleMyself")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openPlanFinal",
        args: [{ taskFolderPath: "/tmp/task1" }],
      });
      assert.deepEqual(decision.options.find((o) => o.optionId === "publishAnyway")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.commitAndPushTask",
        args: [{ taskFolderPath: "/tmp/task1" }],
      });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // RC2 item 3: same rule as the plateau card — this route only fires when
  // the score already met threshold, so it is exactly the shape that would
  // otherwise recommend advancing over an unfinished plan. With open
  // checklist items it must offer a "build the rest" exit and recommend it
  // instead of "Continue — advance anyway", and the advance option's own
  // consequence must name the open count.
  void it("recommends building the open plan items instead of advancing anyway when the plan is unfinished", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("advance-notice-open-items");
    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    store.set(
      planFinalUri.toString(),
      ["<!-- ensemble:implementation-checklist -->", "- [x] item 1", "- [ ] item 2", "- [ ] item 3"].join("\n")
    );
    verifyTickedPlanItems(store, folderUri);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "some environmental failure" },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(folderUri, "impl-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: folderUri.fsPath,
      });
      assert.strictEqual(posted, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision);
      assert.equal(decision.recommendation.kind, "option");
      assert.strictEqual(
        decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined,
        "buildRemaining"
      );
      const buildRemaining = decision.options.find((o) => o.optionId === "buildRemaining");
      assert.ok(buildRemaining, "must offer a 'build the open items' option");
      const acknowledgeAdvance = decision.options.find((o) => o.optionId === "acknowledgeAdvance");
      assert.ok(acknowledgeAdvance);
      assert.match(
        acknowledgeAdvance.consequence,
        /2 plan items are still open and will not be built at Low-Level Code Review/
      );
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // Review fix (2026-09-28, completion blocker): a task rolled back from
  // Implementation to a plan review stage keeps its half-finished
  // plan-final.md on disk. Before this fix, `postEnvironmentalAdvanceNoticeV1`
  // read that stale checklist unconditionally (unlike the plateau card's own
  // `!isPlanReviewStage(stage)` guard) and could recommend "Build the N open
  // plan items", whose effect jumps straight to `impl` — skipping the
  // ordered Plan Low-Level Review stage between Plan High-Level Review and
  // Implementation.
  void it("ignores a stale plan-final.md checklist at a plan-review stage and never offers buildRemaining", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("advance-notice-plan-review-stale-checklist");
    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    store.set(
      planFinalUri.toString(),
      ["<!-- ensemble:implementation-checklist -->", "- [x] item 1", "- [ ] item 2", "- [ ] item 3"].join("\n")
    );
    verifyTickedPlanItems(store, folderUri);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "some environmental failure" },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(folderUri, "plan-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: folderUri.fsPath,
      });
      assert.strictEqual(posted, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision);
      const optionIds = decision.options.map((option) => option.optionId);
      assert.ok(
        !optionIds.includes("buildRemaining"),
        "a plan-review stage's stale implementation checklist must never produce a 'build the rest' option"
      );
      assert.strictEqual(
        decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined,
        "acknowledgeAdvance",
        "with no genuinely open plan items at this stage, the recommendation must stay Advance"
      );
      const acknowledgeAdvance = decision.options.find((o) => o.optionId === "acknowledgeAdvance");
      assert.ok(acknowledgeAdvance);
      assert.doesNotMatch(
        acknowledgeAdvance.consequence,
        /plan items are still open/,
        "must not claim open plan items exist based on a checklist this stage does not own"
      );
      assert.deepEqual(acknowledgeAdvance.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndSetTaskStage",
        args: [
          {
            taskFolderPath: folderUri.fsPath,
            stage: "plan-low-review",
            resumeFastForward: false,
            expectedSourceStage: "plan-high-review",
          },
        ],
      });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // Review fix (2026-09-28, completion blocker): at an implementation-side
  // stage, `effectiveReviewProgressV1` reconciles the score against the
  // checklist (reviewActions.ts's own `progress`/`meetsThreshold`
  // derivation), so with open plan items the real auto-advance gate cannot
  // fire regardless of the auto-advance setting. Claiming "auto-advance may
  // move the task on its own" here directly contradicted the card's own
  // `buildRemaining` recommendation just above it.
  void it("never claims auto-advance may preempt the card while plan items are open, even with auto-advance on", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("advance-notice-open-items-no-preempt");
    const planFinalUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
    store.set(
      planFinalUri.toString(),
      ["<!-- ensemble:implementation-checklist -->", "- [x] item 1", "- [ ] item 2"].join("\n")
    );
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "some environmental failure" },
    ];
    const original = settingsModule.isAutoAdvanceEnabled;
    try {
      settingsModule.isAutoAdvanceEnabled = (): boolean => true;
      const posted = await postEnvironmentalAdvanceNoticeV1(folderUri, "impl-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: folderUri.fsPath,
      });
      assert.strictEqual(posted, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision);
      assert.match(
        decision.whyUserNeeded,
        /stays on .* until you choose/,
        "with plan items open, the real gate cannot advance regardless of the auto-advance setting"
      );
      assert.doesNotMatch(decision.gating?.detail ?? "", /auto-advance may move/i);
    } finally {
      settingsModule.isAutoAdvanceEnabled = original;
      __extensionContextV1TestOnly.reset();
    }
  });

  // Review fix, 2026-09-2x: `acknowledgeAdvance` used to dispatch
  // `resumeAndApplyCurrentStageAction` unconditionally — reproducing the
  // CURRENT stage's action, not a genuine advance — because its doc comment
  // wrongly assumed the transition had already happened synchronously
  // before the card could be answered. It now performs the transition
  // itself through the Step-3 advance path (`resumeAndSetTaskStage`), which
  // requires a real next stage; at the last stage in `STAGE_ORDER` (publish)
  // there is none, so the option correctly falls back to re-running the
  // current stage's action instead of dispatching a stage move to nowhere.
  void it("acknowledgeAdvance falls back to re-running the current stage's action when there is no next stage", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "publish-stage environmental failure" },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(vscode.Uri.file("/tmp/task1"), "publish", blockers, {
        canonicalId: "c1",
        taskFolderPath: "/tmp/task1",
      });
      assert.strictEqual(posted, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision);
      assert.deepEqual(decision.options.find((o) => o.optionId === "acknowledgeAdvance")?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
        args: [{ taskFolderPath: "/tmp/task1" }],
      });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // Review fix, 2026-09-23 (narrowed blocker c2453680-fe42-461b-9652-1f87445cb9d3-0):
  // `routeReviewOutcomeV1`'s own score/threshold check can — and, whenever
  // auto-advance is on and this route was chosen, routinely does — actually
  // perform the exact advance this card's "Continue — advance anyway" option
  // offers, in the SAME round that posted the card (see the withdrawal added
  // beside that auto-advance transition in reviewActions.ts). A stale card
  // left behind after that real advance would let `resumeAndSetTaskStageV1`
  // read the target stage already being current as "the move just
  // succeeded" and dispatch that stage's action a second time — so once the
  // real advance lands, this card must be gone before it can ever be
  // clicked. This pins the withdrawal primitive reviewActions.ts now calls
  // with the exact decisionKey/target shape used there.
  void it("withdrawing by the same decisionKey/reason reviewActions.ts uses removes the card once the real advance lands", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "some environmental failure" },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(vscode.Uri.file("/tmp/task1"), "impl-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: "/tmp/task1",
      });
      assert.strictEqual(posted, true);
      const store = new WorkflowDecisionStoreV1(context.workspaceState);
      assert.ok(
        store.listPending().some((d) => d.decisionKey === "environmentalAdvanceNotice"),
        "the card must exist before the withdrawal this test is about to perform"
      );

      // The exact call reviewActions.ts now makes once `transition?.persisted`
      // is true in the auto-advance block, with the same target shape and
      // decisionKey string.
      await withdrawWorkflowDecisionsByKeyV1(
        { taskFolderPath: "/tmp/task1", canonicalId: "c1" },
        "environmentalAdvanceNotice",
        "the task already advanced to Low-Level Code Review automatically, so this notice's own advance option would only repeat that stage's action"
      );

      assert.strictEqual(
        store.listPending().some((d) => d.decisionKey === "environmentalAdvanceNotice"),
        false,
        "the stale card must be gone once the real advance has landed"
      );
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // Review fix, 2026-09-23 (same blocker as above): the card's own text used
  // to unconditionally claim the task "stays on <stage> until you choose",
  // which is false whenever auto-advance is on — the task can move out from
  // under the user before, or instead of, an answer ever being given. The
  // text now only makes that claim when auto-advance genuinely cannot
  // preempt it (auto-advance off, or no next stage to preempt into).
  const DEVIATION_BLOCKERS: ReviewBlocker[] = ["plan-deviation-72dbbfad", "plan-deviation-152185bb"].map((id) => ({
    category: "completion",
    resolver: "environmental",
    description: `Unapproved plan deviation ${id} needs an owner decision: extra row`,
  }));

  async function plateauCardWithOpenDeviationCards(name: string, blockers: ReviewBlocker[], plan: string) {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri(name);
    seedProgress(store, folderUri, baseProgress({ status: "active", currentStage: "impl-low-review", reviewAttemptId: "a" }));
    store.set(vscode.Uri.joinPath(folderUri, "plan-final.md").toString(), plan);
    verifyTickedPlanItems(store, folderUri);
    const decisions = new WorkflowDecisionStoreV1(context.workspaceState);
    const canonicalId = normalizePath(folderUri.fsPath);
    for (const id of ["plan-deviation-72dbbfad", "plan-deviation-152185bb"]) {
      await decisions.post({
        decisionId: `${name}-${id}`,
        decisionKey: `ownerPlanDecision:${id}`,
        taskCanonicalId: canonicalId,
        stage: "impl-low-review",
        whatHappened: "A deviation.",
        whyUserNeeded: "Yours to approve.",
        options: [{ optionId: "keep", label: "Keep the plan", consequence: "Keeps it.", resumeKind: "unpause", effect: { kind: "doNothing" } }],
        recommendation: { kind: "none", reasoning: "Your call." },
        createdAt: new Date().toISOString(),
      });
    }
    try {
      await escalateReviewToHuman(folderUri, "impl-low-review", "plateau", "stuck", "a", undefined, false, undefined, {
        content: "Readiness: 7/10\n",
        blockers,
        taskFixableCount: 0,
      });
      return decisions.listPending().find((d) => d.decisionKey === "reviewPlateauEscalation")!;
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  }

  const BUILT_PLAN = "<!-- ensemble:implementation-checklist -->\n- [x] item 1\n- [x] item 2";

  void it("says to answer the open deviation cards first when they are all that holds the stage", async () => {
    const card = await plateauCardWithOpenDeviationCards("cards-first", DEVIATION_BLOCKERS, BUILT_PLAN);
    assert.match(
      card.whatHappened,
      /Answer the 2 open decision cards \("A deviation\."; "A deviation\."\) first; they settle these blockers, then choose Keep iterating on this card\./
    );
    assert.equal(card.recommendation.kind, "none");
  });

  void it("keeps today's stop card with one extra blocker or one open plan item", async () => {
    const extra: ReviewBlocker[] = [
      ...DEVIATION_BLOCKERS,
      { category: "completion", resolver: "environmental", description: "The staging run was never checked" },
    ];
    for (const card of [
      await plateauCardWithOpenDeviationCards("cards-extra", extra, BUILT_PLAN),
      await plateauCardWithOpenDeviationCards("cards-open-item", DEVIATION_BLOCKERS, `${BUILT_PLAN}\n- [ ] item 3`),
    ]) {
      assert.doesNotMatch(card.whatHappened, /open decision cards first/);
      assert.doesNotMatch(card.recommendation.reasoning, /open decision cards first/);
      // Card names can sit inside the sentence, so also match its ending.
      assert.doesNotMatch(card.whatHappened, /settles? these blockers/);
      assert.doesNotMatch(card.recommendation.reasoning, /settles? these blockers/);
    }
  });

  void it("only claims the task stays on its stage until you choose when auto-advance cannot preempt it", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "some environmental failure" },
    ];
    const original = settingsModule.isAutoAdvanceEnabled;
    try {
      settingsModule.isAutoAdvanceEnabled = (): boolean => true;
      const postedWithAutoAdvance = await postEnvironmentalAdvanceNoticeV1(
        vscode.Uri.file("/tmp/task-auto"),
        "impl-high-review",
        blockers,
        {
          canonicalId: "c-auto",
          taskFolderPath: "/tmp/task-auto",
        }
      );
      assert.strictEqual(postedWithAutoAdvance, true);
      const autoAdvanceDecision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "environmentalAdvanceNotice" && d.taskCanonicalId === "c-auto");
      assert.ok(autoAdvanceDecision);
      assert.doesNotMatch(
        autoAdvanceDecision.whyUserNeeded,
        /stays on .* until you choose/,
        "with auto-advance on and a next stage available, the task may move on its own before an answer"
      );
      assert.match(autoAdvanceDecision.gating?.detail ?? "", /auto-advance may move/i);

      settingsModule.isAutoAdvanceEnabled = (): boolean => false;
      const postedWithoutAutoAdvance = await postEnvironmentalAdvanceNoticeV1(
        vscode.Uri.file("/tmp/task-manual"),
        "impl-high-review",
        blockers,
        {
          canonicalId: "c-manual",
          taskFolderPath: "/tmp/task-manual",
        }
      );
      assert.strictEqual(postedWithoutAutoAdvance, true);
      const manualDecision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((d) => d.decisionKey === "environmentalAdvanceNotice" && d.taskCanonicalId === "c-manual");
      assert.ok(manualDecision);
      assert.match(
        manualDecision.whyUserNeeded,
        /stays on .* until you choose/,
        "with auto-advance off, nothing can move the task out from under the user"
      );
    } finally {
      settingsModule.isAutoAdvanceEnabled = original;
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("quotes EVERY non-fixable blocker verbatim, not a summarized count of the rest", async () => {
    // 1.0.0 gate, Part 4 / Step 14 (B4), review finding 2026-09-06: a
    // summarized "(and N more of the same kind)" is not the concrete
    // command/file/assertion/provider-output evidence the requirement calls
    // for — every non-fixable blocker must be quoted in full.
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const blockers: ReviewBlocker[] = [
      { category: "completion", resolver: "environmental", description: "first blocker: env failure detail A" },
      { category: "completion", resolver: "unverifiable", description: "second blocker: unverifiable detail B" },
    ];
    try {
      const posted = await postEnvironmentalAdvanceNoticeV1(vscode.Uri.file("/tmp/task1"), "impl-high-review", blockers, {
        canonicalId: "c1",
        taskFolderPath: "/tmp/task1",
      });
      assert.strictEqual(posted, true);
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision);
      assert.ok(decision.whatHappened.includes("first blocker: env failure detail A"));
      assert.ok(decision.whatHappened.includes("second blocker: unverifiable detail B"));
      assert.ok(
        !decision.whatHappened.includes("more of the same kind"),
        "must not summarize additional blockers instead of quoting them"
      );
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("handleReviewRoutingOutcome posts the notice (never pausing) when threshold is met with only environmental blockers remaining", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri("advance-with-note-environmental");
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-note" })
    );

    const content = [
      "Readiness: 9/10",
      "",
      "<!-- blockers:start -->",
      "- [completion] [environmental] Root `npm run test` remains red in unrelated referral-race cron default-environment assertions",
      "<!-- blockers:end -->",
    ].join("\n");

    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-note",
        content,
        score: 9,
        threshold: 8,
      });
      assert.strictEqual(escalated, false, "meeting the threshold must not pause the task");

      const after = readProgress(store, folderUri);
      assert.strictEqual(after.status, "active", "the task keeps advancing — this notice never pauses it");

      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending()
        .find((candidate) => candidate.decisionKey === "environmentalAdvanceNotice");
      assert.ok(decision, "an advance-with-note route must post a chat decision, not only a plain toast");
      assert.ok(decision.whatHappened.includes("Root `npm run test` remains red"));
      assert.strictEqual(
        surface.entries.some((entry) => entry.message.includes("only known-environmental blockers remain")),
        false,
        "the old category-only toast must not fire once the decision posts successfully"
      );
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("handleReviewRoutingOutcome falls back to the plain toast when no extension context is available", async () => {
    const store = new Map<string, string>();
    installMemStore(store);
    const surface = new RecordingSurface();
    initNotificationRouter(surface);
    const folderUri = makeTaskFolderUri("advance-with-note-no-context");
    seedProgress(
      store,
      folderUri,
      baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "attempt-note-2" })
    );

    const content = [
      "Readiness: 9/10",
      "",
      "<!-- blockers:start -->",
      "- [completion] [environmental] some environmental failure",
      "<!-- blockers:end -->",
    ].join("\n");

    try {
      const { escalated } = await handleReviewRoutingOutcome({
        folderUri,
        targetStage: "impl-high-review",
        reviewAttemptId: "attempt-note-2",
        content,
        score: 9,
        threshold: 8,
      });
      assert.strictEqual(escalated, false);
      assert.ok(
        surface.entries.some((entry) => entry.message.includes("only known-environmental blockers remain")),
        "without an activating extension context, the notice must fall back to the plain toast rather than going silent"
      );
    } finally {
      deactivateNotificationRouter();
    }
  });
});

void describe("the stop card and an item built differently from the plan (f8, 2026-12-30)", () => {
  const FIXTURE_DIR = path.join(__dirname, "..", "..", "src", "test", "fixtures", "f9-2026-12-30");
  const fixture = (name: string): string =>
    fs.readFileSync(path.join(FIXTURE_DIR, name), "utf8").replace(/\r\n/g, "\n");
  const SUBJECT_ONLY = "A subject-only message is accepted from the runner.";
  const UNTICKED = "Check the returned message before use:";

  async function postCard(options: {
    name: string;
    plan: string;
    content: string;
    blockers: ReviewBlocker[];
    deviations?: ReadonlyArray<readonly [string, string]>;
    verifiedTicks: number;
  }): Promise<{ card: ReturnType<WorkflowDecisionStoreV1["listPending"]>[number]; folderUri: vscode.Uri }> {
    const store = new Map<string, string>();
    installMemStore(store);
    initNotificationRouter(new RecordingSurface());
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folderUri = makeTaskFolderUri(options.name);
    const planItemEvidence = [...options.plan.matchAll(/^- \[x\] (.+)$/gm)]
      .slice(0, options.verifiedTicks)
      .map(([, itemText]) => ({
        planRevision: getPlanRevisionV1(options.plan),
        itemKey: normalizeChecklistItemTextV1(itemText!),
        itemText: itemText!,
        claims: [],
        verifications: [{ at: "2026-01-01T00:00:00.000Z", evidence: "verified by review" }],
      }));
    const progress = {
      ...baseProgress({ status: "active", currentStage: "impl-high-review", reviewAttemptId: "a" }),
      taskFolder: path.basename(folderUri.fsPath),
      planItemEvidence,
    };
    // Real files: the accept command writes the plan and reads the progress from disk.
    fs.mkdirSync(folderUri.fsPath, { recursive: true });
    fs.writeFileSync(path.join(folderUri.fsPath, "plan-final.md"), options.plan);
    fs.writeFileSync(path.join(folderUri.fsPath, "task-progress.json"), JSON.stringify(progress, null, 2));
    const decisions = new WorkflowDecisionStoreV1(context.workspaceState);
    for (const [id, description] of options.deviations ?? []) {
      await decisions.post({
        decisionId: `${options.name}-${id}`,
        decisionKey: `ownerPlanDecision:${id}`,
        taskCanonicalId: normalizePath(folderUri.fsPath),
        stage: "impl-high-review",
        whatHappened: "The plan and the build differ.",
        whyUserNeeded: "Yours to approve.",
        options: [{
          optionId: "approve-deviation",
          label: "Approve plan deviation",
          consequence: "Records it.",
          resumeKind: "unpause",
          effect: { kind: "command", command: "vs-code-ai-helper.recordOwnerPlanDecisionV1", args: [{ description }] },
        }],
        recommendation: { kind: "none", reasoning: "Your call." },
        createdAt: new Date().toISOString(),
      });
    }
    try {
      await escalateReviewToHuman(folderUri, "impl-high-review", "plateau", "stuck", "a", undefined, false, undefined, {
        content: options.content,
        blockers: options.blockers,
        taskFixableCount: 0,
      });
      const card = decisions.listPending().find((d) => d.decisionKey === "reviewPlateauEscalation");
      assert.ok(card, "the stop card must be posted");
      return { card, folderUri };
    } finally {
      deactivateNotificationRouter();
      __extensionContextV1TestOnly.reset();
    }
  }

  void it("points to the subject-only deviation card and recommends nothing", async () => {
    const content = fixture("impl-high-review_prev.md");
    const plan = fixture("plan-final_prev.md");
    assert.match(content, /^Readiness: 7\/10$/m);
    assert.match(plan, /^- \[ \] Check the returned message before use:/m);
    const { card } = await postCard({
      name: "f9-replay",
      plan,
      content,
      blockers: parseReviewBlockers(content),
      deviations: [
        ["plan-deviation-d5182581", SUBJECT_ONLY],
        ["plan-deviation-64a4a279", "`..` is refused only as a whole path segment."],
        ["plan-deviation-23fa9e7b", "Stricter evidence in the marked block."],
      ],
      verifiedTicks: 59,
    });
    const sentence =
      `Answer the open decision card ("${SUBJECT_ONLY}") first; it settles these blockers, ` +
      "then choose Keep iterating on this card.";
    assert.ok(card.whatHappened.includes(sentence), card.whatHappened);
    assert.deepEqual(card.recommendation, { kind: "none", reasoning: sentence });
    assert.equal(card.evidence?.find((e) => e.label === "What clears this")?.detail, sentence);
    assert.equal(card.options.some((o) => o.optionId === "acceptNarrowing" || o.optionId === "keepItemOpen"), false);
    assert.doesNotMatch(card.whatHappened, /- Not built \(/);
    assert.ok(
      card.whatHappened.includes(`- Built differently from the plan, waiting for your answer (1): "${UNTICKED}`),
      card.whatHappened
    );
    assert.match(card.whatHappened, /you: answer the open plan-deviation card/);
  });

  const ITEM = "Update `a.test.ts` and `b.test.ts` for the new policy";
  const narrowingBlocker: ReviewBlocker = {
    category: "completion",
    resolver: "environmental",
    description: `Narrowing needs an owner decision: \`${ITEM}\` — b.test.ts was not updated`,
  };
  const narrowingPlan = (tick: " " | "x"): string =>
    ["<!-- ensemble:implementation-checklist -->", `- [${tick}] ${ITEM}`, "- [ ] Another item", ""].join("\n");

  void it("offers no Accept button for an unticked item, and says why", async () => {
    const { card } = await postCard({
      name: "f9-unticked",
      plan: narrowingPlan(" "),
      content: "Readiness: 6/10\n",
      blockers: [narrowingBlocker],
      verifiedTicks: 0,
    });
    assert.equal(card.options.some((o) => o.optionId === "acceptNarrowing" || o.optionId === "keepItemOpen"), false);
    assert.equal(card.recommendation.kind === "option" && card.recommendation.optionId, "handleMyself");
    assert.equal(card.evidence?.find((e) => e.label === "Plan item")?.detail, ITEM);
    assert.match(
      card.evidence?.find((e) => e.label === "Why there is no Accept button")?.detail ?? "",
      /isn't ticked in `plan-final\.md`/
    );
    assert.doesNotMatch(
      card.evidence?.find((e) => e.label === "What clears this")?.detail ?? "",
      /Accept this narrowing|Keep the item open/
    );
  });

  void it("still offers and recommends Accept for a ticked item, and pressing it works", async () => {
    const { card, folderUri } = await postCard({
      name: "f9-ticked",
      plan: narrowingPlan("x"),
      content: "Readiness: 6/10\n",
      blockers: [narrowingBlocker],
      verifiedTicks: 1,
    });
    assert.equal(card.recommendation.kind === "option" && card.recommendation.optionId, "acceptNarrowing");
    const effect = card.options.find((o) => o.optionId === "acceptNarrowing")?.effect;
    assert.ok(effect?.kind === "command");
    const result = await acceptPlanItemNarrowingV1(effect.args?.[0] as AcceptPlanItemNarrowingArgV1, {
      readCurrentStage: () => Promise.resolve("impl-high-review"),
      rerunReview: () => Promise.resolve(true),
    });
    assert.equal(result.outcome, "done");
    assert.match(fs.readFileSync(path.join(folderUri.fsPath, "plan-final.md"), "utf8"), /## Accepted Non-Goals/);
  });
});
