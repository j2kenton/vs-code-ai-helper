import * as assert from "node:assert/strict";
import { getPlanRevisionV1, normalizeChecklistItemTextV1 } from "../utils/implementationChecklist";
import { setPendingUserInputReaderForTestV1 } from "../utils/pendingUserInputV1";
import { classifyPendingUserInputV1 } from "../utils/taskWatchdogV1";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vscode from "vscode";
import { buildImplementationTypeCheckFailedDecisionInputV1 } from "../utils/implementationTypeCheckHandOffV1";
import { NEXT_REVIEW_FROM_IMPLEMENTATION_V1 } from "../utils/reviewReadiness";
import { describeOwedContinuationRowIndicatorV1, describeReviewStageScoreV1, firstActiveInDisplayOrder, getStageNodeContextValue, orderTasksForDisplay, StageNode, TaskNode, TaskTreeProvider, tryReadReadiness } from "../views/taskTreeProvider";
import type { IncompleteTask } from "../types/incompleteTask";
import { buildTaskContextValue, buildStageContextValue, CREATION_RECOVERY_CONTEXT_V1 } from "../utils/contextTokens";
import {
  AI_MODEL_STAGES,
  MAX_INCOMPLETE_ROUND_CONTINUATIONS_V1,
  STAGE_ARTIFACT_FILENAMES,
  STAGE_ORDER,
  migrateStage,
  type ImplRecoveryV1,
  type TaskStage,
} from "../types/taskProgress";
import { parseReadiness } from "../utils/reviewReadiness";
import { parseTaskDocument, buildTaskDocument } from "../utils/taskDescriptionDocument";
import { shortcutHint } from "../utils/shortcutHints";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { taskOperations } from "../utils/taskOperations";
import type { CreateWorkflowDecisionInputV1, WorkflowDecisionOptionV1 } from "../types/workflowDecisionV1";

// Mock dependencies before importing the module under test
import * as stageContextModule from "../utils/stageContext";
import * as taskProgressModule from "../types/taskProgress";
import * as chatHistoryStoreModule from "../utils/chatHistoryStore";


const mockComputeStageContext = (stage: TaskStage): string => `stage-${stage}`;
const mockIsReviewStage = (stage: string): boolean => stage.includes("review");

(stageContextModule as Record<string, unknown>).computeStageContext = mockComputeStageContext;
(taskProgressModule as Record<string, unknown>).isReviewStage = mockIsReviewStage as (
  stage: TaskStage
) => boolean;

// No buildStageContextValue mock here, use the real one.


/** Minimal IncompleteTask stub for StageNode construction */
function makeTask(currentStage: TaskStage = "impl"): {
  folderUri: vscode.Uri;
  folderName: string;
  progress: {
    currentStage: TaskStage;
    status: "active";
    taskFolder: string;
    createdAt: string;
    updatedAt: string;
  };
} {
  return {
    folderUri: vscode.Uri.file("/workspace/tasks/my-task"),
    folderName: "my-task",
    progress: {
      currentStage,
      status: "active" as const,
      taskFolder: "my-task",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };
}

void describe("orderTasksForDisplay", () => {
  function taskEntry(
    name: string,
    overrides: { pinnedAt?: string; updatedAt?: string; displayName?: string; status?: string } = {}
  ): IncompleteTask {
    return {
      folderUri: vscode.Uri.file(`/workspace/tasks/${name}`),
      folderName: name,
      progress: {
        currentStage: "impl",
        status: overrides.status ?? "active",
        taskFolder: name,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
        pinnedAt: overrides.pinnedAt,
        displayName: overrides.displayName,
      },
    } as unknown as IncompleteTask;
  }

  void it("puts pinned tasks first, most recently pinned first", () => {
    const ordered = orderTasksForDisplay([
      taskEntry("plain", { updatedAt: "2026-06-01T00:00:00.000Z" }),
      taskEntry("pinned-old", { pinnedAt: "2026-02-01T00:00:00.000Z" }),
      taskEntry("pinned-new", { pinnedAt: "2026-03-01T00:00:00.000Z" }),
    ]);
    assert.deepEqual(
      ordered.map((t) => t.folderName),
      ["pinned-new", "pinned-old", "plain"]
    );
  });

  void it("orders unpinned tasks by task ID, newest first, regardless of updatedAt", () => {
    const ordered = orderTasksForDisplay([
      taskEntry("2026-01-01_task_1", { updatedAt: "2026-06-01T00:00:00.000Z" }),
      taskEntry("2026-01-02_task_1", { updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    assert.deepEqual(
      ordered.map((t) => t.folderName),
      ["2026-01-02_task_1", "2026-01-01_task_1"]
    );
  });

  void it("keeps the same order for any mix of statuses", () => {
    const names = ["2026-01-03_task_1", "2026-01-02_task_1", "2026-01-01_task_1"];
    const statuses = ["active", "paused", "completed"];
    for (const rotation of [0, 1, 2]) {
      const ordered = orderTasksForDisplay(
        names.map((n, i) => taskEntry(n, { status: statuses[(i + rotation) % 3] }))
      );
      assert.deepEqual(ordered.map((t) => t.folderName), names);
    }
  });

  void it("keeps the same order after a displayName change", () => {
    const newer = "2026-01-02_task_1";
    const older = "2026-01-01_task_1";
    const before = orderTasksForDisplay([newer, older].map((n) => taskEntry(n, { displayName: "aa" })));
    const after = orderTasksForDisplay([
      taskEntry(newer, { displayName: "zz rename" }),
      taskEntry(older, { displayName: "aa" }),
    ]);
    assert.deepEqual(after.map((t) => t.folderName), before.map((t) => t.folderName));
  });
});

void describe("firstActiveInDisplayOrder", () => {
  function statusEntry(name: string, status?: string): IncompleteTask {
    return {
      folderUri: vscode.Uri.file(`/workspace/tasks/${name}`),
      folderName: name,
      progress: {
        currentStage: "impl",
        completedStages: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        status,
      },
    } as unknown as IncompleteTask;
  }

  void it("skips leading completed/archived rows and picks the first active task", () => {
    const first = firstActiveInDisplayOrder([
      statusEntry("pinned-done", "completed"),
      statusEntry("archived-old", "archived"),
      statusEntry("working", "active"),
      statusEntry("working-later", "active"),
    ]);
    assert.strictEqual(first?.folderName, "working");
  });

  void it("treats a task without a status as active", () => {
    const first = firstActiveInDisplayOrder([
      statusEntry("done", "completed"),
      statusEntry("legacy-no-status", undefined),
    ]);
    assert.strictEqual(first?.folderName, "legacy-no-status");
  });

  void it("returns undefined when every task is completed or archived", () => {
    const first = firstActiveInDisplayOrder([
      statusEntry("done", "completed"),
      statusEntry("gone", "archived"),
    ]);
    assert.strictEqual(first, undefined);
  });
});

void describe("getStageNodeContextValue", () => {
  const modelableStages: readonly TaskStage[] = AI_MODEL_STAGES;
  const nonModelableStages = STAGE_ORDER.filter(
    (s) => !AI_MODEL_STAGES.includes(s)
  );

  // Test cases for "current" status
  void describe('when status is "current"', () => {
    // task-description IS in AI_MODEL_STAGES, so the context value has
    // the -modelable suffix appended.
    void it('should return "stage-desc-current-modelable" for the "desc" stage', () => {
      assert.strictEqual(
        getStageNodeContextValue("desc", "current"),
        "stage-desc-current-modelable"
      );
    });

    void it('should return "stage-plan-current-modelable" for the "plan" stage (modelable)', () => {
      const result = getStageNodeContextValue("plan", "current");
      // plan is modelable so should have -modelable suffix
      assert.ok(
        result.includes("stage-plan-current"),
        `Expected ${result} to contain stage-plan-current`
      );
    });

    void it('should return "stage-impl-current" (modelable) for the "impl" stage', () => {
      const result = getStageNodeContextValue("impl", "current");
      assert.ok(
        result.includes("stage-impl-current"),
        `Expected ${result} to contain stage-impl-current`
      );
    });

    void it('should return "stage-review-current" for review stages', () => {
      const reviewStage: TaskStage = "plan-high-review";
      const result = getStageNodeContextValue(reviewStage, "current");
      assert.ok(
        result.includes("stage-review-current"),
        `Expected ${result} to contain stage-review-current`
      );
    });

    void it('should return "stage-publish-current-modelable" for publish stage', () => {
      // publish is in AI_MODEL_STAGES (Set Model + chat-with-AI on Publish),
      // so it gets the -modelable suffix like desc/plan/impl.
      const otherStage = "publish" as TaskStage;
      const result = getStageNodeContextValue(otherStage, "current");
      assert.strictEqual(result, "stage-publish-current-modelable");
    });

    void it('should return paused suffix if isPaused is true', () => {
      assert.strictEqual(
        getStageNodeContextValue("desc", "current", true),
        "stage-desc-current-paused-modelable"
      );
    });

    void it('should return lint-known suffix if hasLintPayload is true on final review stage', () => {
      assert.strictEqual(
        getStageNodeContextValue("impl-low-review", "current", false, true),
        "stage-impl-low-review-current-lint-known-modelable"
      );
    });

    void it('should combine paused and lint-known suffixes', () => {
      assert.strictEqual(
        getStageNodeContextValue("impl-low-review", "current", true, true),
        "stage-impl-low-review-current-paused-lint-known-modelable"
      );
    });
  });

  // Test cases for "done" and "outstanding" statuses
  void describe('when status is not "current"', () => {
    for (const status of ["done", "outstanding"] as const) {
      for (const stage of STAGE_ORDER) {
        void it(`should return computed context for stage "${stage}" with status "${status}"`, () => {
          let expectedBase: string;
          if (stage === "desc") {
            expectedBase = "stage-desc";
          } else if (stage === "plan") {
            expectedBase = "stage-plan";
          } else {
            expectedBase = "stage";
          }
          const expected = modelableStages.includes(stage)
            ? `${expectedBase}-modelable`
            : expectedBase;
          assert.strictEqual(
            getStageNodeContextValue(stage, status),
            expected
          );
        });
      }
    }
  });

  // Test cases for modelable suffix
  void describe("modelable suffix handling", () => {
    for (const stage of modelableStages) {
      void it(`should append "-modelable" for modelable stage "${stage}"`, () => {
        const context = getStageNodeContextValue(stage, "current");
        assert.ok(
          context.endsWith("-modelable"),
          `Expected ${context} to end with -modelable`
        );
      });
    }

    for (const stage of nonModelableStages) {
      void it(`should NOT append "-modelable" for non-modelable stage "${stage}"`, () => {
        const context = getStageNodeContextValue(stage, "current");
        assert.ok(
          !context.endsWith("-modelable"),
          `Expected ${context} not to end with -modelable`
        );
      });
    }
  });
});

// ---------------------------------------------------------------------------
// StageNode rendering — done review stage with readiness data
// ---------------------------------------------------------------------------
// Regression coverage for the blocking review finding:
//   A completed ("done") review stage with readiness data MUST render with the
//   green "check" tick icon, not with the readiness thumbsup/question/thumbsdown
//   icon. Overwriting the tick with a readiness icon made completed stages
//   visually ambiguous after a refresh.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Owner-reported 2026-09-07: a decision was raised, recorded, stage-routed and
// rendered in chat with its options — and was missed, because nothing on the
// row the user was looking at changed. The stage row's own icon/description are
// the only parts of a tree row visible with NO hover, so that is where "the AI
// is waiting on you" has to appear.
// ---------------------------------------------------------------------------

/** `makeTask` with the paused status the decision indicator is gated on. */
function makePausedTask(currentStage: TaskStage = "impl"): ReturnType<typeof makeTask> {
  const task = makeTask(currentStage);
  return { ...task, progress: { ...task.progress, status: "paused" as unknown as "active" } };
}

void describe("StageNode — pending decision indicator", () => {
  void it("shows the unresolved-comment icon and a count when a decision is scoped to this stage", () => {
    const task = makePausedTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined, undefined, 1
    );

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "comment-unresolved");
    assert.strictEqual((icon.color as unknown as { id: string }).id, "charts.yellow");
    assert.strictEqual(node.description, "needs your decision");
  });

  void it("keeps the row's own number and appends the count rather than replacing it", () => {
    const task = makePausedTask("impl");
    const node = new StageNode(
      task, "plan-high-review", "done", undefined, { label: "9/10" }, false, false, false, false, undefined, undefined, 2
    );

    // The done tick is replaced (the decision is the actionable fact), but the
    // score the row owns must survive alongside the count.
    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "comment-unresolved");
    assert.strictEqual(node.description, "9/10 · needs your decision");
  });

  void it("still marks the stage on an ACTIVE task — resuming a task is not answering its decision", () => {
    // Unlike the TASK row (whose icon is the only "is this alive?" channel and
    // is therefore pause-gated), a stage row's icon says where the workflow
    // stands. A user who resumes and ignores the chat must still find the mark
    // when they drill into the stage that owes an answer.
    const task = makeTask("plan-high-review");
    const node = new StageNode(
      task, "plan-high-review", "current", undefined, { label: "9/10" }, false, false, false, false, undefined, undefined, 3
    );

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "comment-unresolved");
    assert.strictEqual(node.description, "9/10 · needs your decision");
  });

  void it("stays quiet on a COMPLETED task, whose decisions are no longer answerable", () => {
    // jester carried 7 pending decisions on finished tasks (oldest 23 Aug);
    // marking those rows would train the user to ignore the indicator. The
    // inline button is still offered, so nothing actionable is lost.
    const base = makeTask("plan-high-review");
    const task = { ...base, progress: { ...base.progress, status: "completed" as unknown as "active" } };
    const node = new StageNode(
      task, "plan-high-review", "done", undefined, { label: "9/10" }, false, false, false, false, undefined, undefined, 2
    );

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "check");
    assert.strictEqual(node.description, "9/10");
  });

  void it("leaves the row untouched when no decision is scoped to this stage", () => {
    const task = makePausedTask("plan-high-review");
    const node = new StageNode(
      task, "plan-high-review", "current", undefined, { label: "9/10" }, false, false, false, false, undefined, undefined, 0
    );

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "arrow-right");
    assert.strictEqual(node.description, "9/10");
  });

  void it("v1 fixes item 14: the Implementation row's tooltip and the cards name the High-Level Code Review", () => {
    const node = new StageNode(makeTask("impl"), "impl", "current", undefined);
    const tooltip = (node.tooltip as import("vscode").MarkdownString).value;
    assert.match(tooltip, /Review or Fast Forward starts the High-Level Code Review, not another Implementation round/);
    const card = buildImplementationTypeCheckFailedDecisionInputV1({
      taskCanonicalId: "/ws/t",
      taskFolderPath: "/ws/t",
      stage: "impl",
      errors: "error",
      logFilePath: "/ws/t/runs/a.md",
    });
    assert.match(card.options[0]?.consequence ?? "", /High-Level Code Review/);
    assert.match(NEXT_REVIEW_FROM_IMPLEMENTATION_V1, /High-Level Code Review/);
  });

  void it("defaults to no indicator when the count argument is omitted entirely", () => {
    const task = makePausedTask("impl");
    const node = new StageNode(task, "impl", "current", undefined);

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.notStrictEqual(icon.id, "comment-unresolved");
  });

  void it("offers the button on a COMPLETED task even though the icon stays quiet", () => {
    // The two surfaces are gated differently on purpose: the icon competes
    // with a status signal, the button does not. A decision stranded on
    // finished work must still be reachable and answerable.
    const base = makeTask("impl");
    const task = { ...base, progress: { ...base.progress, status: "completed" as unknown as "active" } };
    const node = new StageNode(
      task, "impl", "done", undefined, undefined, false, false, false, false, undefined, undefined, 1
    );

    assert.ok(node.contextValue?.includes("decisionPending"));
    assert.strictEqual((node.iconPath as import("vscode").ThemeIcon).id, "check");
  });


  void it("carries the decisionPending context token so the row's chat button can be swapped", () => {
    const task = makeTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined, undefined, 1
    );

    assert.ok(
      node.contextValue?.includes("decisionPending"),
      `expected a decisionPending token, got "${node.contextValue}"`
    );
  });

  void it("keeps decisionPending BEFORE the trailing modelable token", () => {
    // package.json's chat-button clauses match /-modelable$/, anchored at the
    // end. A token appended after `modelable` would silently unbind the
    // button this feature exists to swap — the same rule has-backup follows.
    const task = makeTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined, undefined, 2
    );

    assert.ok(
      node.contextValue?.endsWith("modelable"),
      `contextValue must still end with "modelable", got "${node.contextValue}"`
    );
  });

  void it("omits the decisionPending token when nothing is pending for the stage", () => {
    const task = makeTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined, undefined, 0
    );

    assert.ok(!node.contextValue?.includes("decisionPending"));
    assert.ok(node.contextValue?.endsWith("modelable"));
  });
});

void describe("StageNode — done review stage icon", () => {
  void it('renders green "check" tick when status is "done" and readiness data is present', () => {
    const task = makeTask("impl"); // current stage is after plan-high-review
    const readiness = { label: "9/10" };
    const node = new StageNode(task, "plan-high-review", "done", undefined, readiness);

    // The icon must be "check" regardless of readiness data
    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(
      icon.id,
      "check",
      `Expected icon "check" for done review stage, got "${icon.id}"`
    );
    // The color must be the green theme color. The pinned 1.93 ThemeColor
    // declaration is opaque (no `id` member), so read the stub's id through a
    // structural cast.
    const color = icon.color as unknown as { id: string };
    assert.strictEqual(
      color.id,
      "charts.green",
      `Expected color "charts.green" for done tick, got "${color.id}"`
    );
  });

  void it('renders green "check" tick when status is "done" and readiness data is absent', () => {
    const task = makeTask("impl");
    const node = new StageNode(task, "plan-high-review", "done", undefined, undefined);

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "check");
  });

  void it('renders plain arrow-right icon when status is "current", even with readiness data present', () => {
    const task = makeTask("plan-high-review");
    const readiness = { label: "9/10" };
    const node = new StageNode(task, "plan-high-review", "current", undefined, readiness);

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(
      icon.id,
      "arrow-right",
      `Expected plain "arrow-right" for current stage regardless of readiness, got "${icon.id}"`
    );
    const color = icon.color as unknown as { id: string };
    assert.strictEqual(color.id, "charts.blue");
  });

  void it('renders plain arrow-right icon when status is "current" and readiness score is low', () => {
    const task = makeTask("plan-low-review");
    const readiness = { label: "4/10" };
    const node = new StageNode(task, "plan-low-review", "current", undefined, readiness);

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(
      icon.id,
      "arrow-right",
      `A low review score must not turn the current-stage icon into a down arrow, got "${icon.id}"`
    );
  });

  void it('renders blue arrow when status is "current" and readiness data is absent', () => {
    const task = makeTask("plan-high-review");
    const node = new StageNode(task, "plan-high-review", "current", undefined, undefined);

    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "arrow-right");
  });

  void it("shows the score as the description for a done review stage — the tick icon alone lost the number after advance (A3 Part 3 / Step 12)", () => {
    const task = makeTask("impl");
    const readiness = { label: "7/10" };
    const node = new StageNode(task, "plan-low-review", "done", undefined, readiness);

    assert.strictEqual(
      node.description,
      "7/10",
      `Expected the score as the description for a done review stage, got "${node.description}"`
    );
  });

  void it('shows "no score" (never reviewed), not a blank description, for a done review stage when readiness data is absent', () => {
    const task = makeTask("impl");
    const node = new StageNode(task, "plan-low-review", "done", undefined, undefined);

    assert.strictEqual(
      node.description,
      "no score",
      `Expected "no score" for a done review stage with no readiness, got "${node.description}"`
    );
  });

  void it('renders the readiness label without the "current" status word for a current review stage', () => {
    const task = makeTask("plan-low-review");
    const readiness = { label: "4/10" };
    const node = new StageNode(task, "plan-low-review", "current", undefined, readiness);

    assert.strictEqual(node.description, "4/10");
  });
});

void describe("Stage migration (migrateStage)", () => {
  void it('should migrate "created" to "desc"', () => {
    assert.strictEqual(migrateStage("created"), "desc");
  });

  void it('should migrate "plan-final" to "impl"', () => {
    assert.strictEqual(migrateStage("plan-final"), "impl");
  });

  void it('should keep "desc" as-is', () => {
    assert.strictEqual(migrateStage("desc"), "desc");
  });

  void it('should migrate "implementation" to "impl"', () => {
    assert.strictEqual(migrateStage("implementation"), "impl");
  });

  void it('should keep "plan" as-is', () => {
    assert.strictEqual(migrateStage("plan"), "plan");
  });

  void it('should migrate "plan-review" to "plan-high-review"', () => {
    assert.strictEqual(migrateStage("plan-review"), "plan-high-review");
  });

  void it('should fallback unknown to "desc"', () => {
    assert.strictEqual(migrateStage("unknown-stage"), "desc");
  });
});

void describe("reviewReadiness.parseReadiness", () => {
  void it('should parse "Readiness: 9/10"', () => {
    const result = parseReadiness("Readiness: 9/10\nSome content");
    assert.strictEqual(result.score, 9);
    assert.strictEqual(result.label, "9/10");
  });

  void it('should parse "Readiness: 10/10"', () => {
    const result = parseReadiness("Readiness: 10/10");
    assert.strictEqual(result.score, 10);
    assert.strictEqual(result.label, "10/10");
  });

  void it('should parse "Readiness: 8/10"', () => {
    const result = parseReadiness("Readiness: 8/10");
    assert.strictEqual(result.score, 8);
    assert.strictEqual(result.label, "8/10");
  });

  void it('should parse "Readiness: 7/10"', () => {
    const result = parseReadiness("Readiness: 7/10");
    assert.strictEqual(result.score, 7);
    assert.strictEqual(result.label, "7/10");
  });

  void it('should parse "Readiness: 5/10"', () => {
    const result = parseReadiness("Readiness: 5/10");
    assert.strictEqual(result.score, 5);
    assert.strictEqual(result.label, "5/10");
  });

  void it('should parse "Readiness: 4/10"', () => {
    const result = parseReadiness("Readiness: 4/10");
    assert.strictEqual(result.score, 4);
    assert.strictEqual(result.label, "4/10");
  });

  void it('should parse "Readiness: 0/10"', () => {
    const result = parseReadiness("Readiness: 0/10");
    assert.strictEqual(result.score, 0);
    assert.strictEqual(result.label, "0/10");
  });

  void it('should use legacy fallback for case-insensitive readiness wording', () => {
    const result = parseReadiness("Overall readiness 7/10 based on analysis");
    assert.strictEqual(result.score, 7);
    assert.strictEqual(result.label, "7/10");
  });

  void it('should return null score and neutral label for missing readiness', () => {
    const result = parseReadiness("No readiness score here");
    assert.strictEqual(result.score, null);
    assert.strictEqual(result.label, "no score");
  });

  void it('should return neutral label for empty content', () => {
    const result = parseReadiness("");
    assert.strictEqual(result.score, null);
    assert.strictEqual(result.label, "no score");
  });
});

void describe("draftTaskWithAI.parseTaskDocument", () => {
  void it('should parse a new-style task.md with all three sections', () => {
    const shortcutNote = `Shortcut: Apply Current Stage Action${shortcutHint("vs-code-ai-helper.applyCurrentStageAction")}.`;
    const content = [
      "Describe the work you want to do here in as much detail as is useful. When",
      "you're ready, use **Draft with AI** to turn these notes into a structured task",
      "description. Questions from the stage AI appear in the **Chat With AI** panel.",
      "",
      shortcutNote,
      "",
      "## Task Description",
      "",
      "Add dark mode support.",
      "",
      "## Draft with AI",
      "",
      "This task involves...",
      "",
      "## Open Questions",
      "",
      "- Which components need theming?",
      "",
    ].join("\n");

    const parsed = parseTaskDocument(content);
    assert.ok(parsed.introText.includes("Describe the work you want to do here"));
    assert.ok(parsed.introText.includes("Shortcut:"));
    assert.strictEqual(parsed.taskDescription, "Add dark mode support.");
    assert.strictEqual(parsed.draftWithAI, "This task involves...");
    assert.strictEqual(parsed.openQuestions, "- Which components need theming?");
  });

  void it('should move non-canonical top-level headers into Task Description', () => {
    const content = [
      "## Task Description",
      "",
      "Main description.",
      "",
      "## Background",
      "",
      "Some context.",
      "",
    ].join("\n");

    const parsed = parseTaskDocument(content);
    assert.ok(parsed.taskDescription.includes("Main description."));
    assert.ok(parsed.taskDescription.includes("## Background"));
    assert.ok(parsed.taskDescription.includes("Some context."));
  });

  void it('should move stray pre-header content into Task Description', () => {
    const content = "Some stray content\n\n## Task Description\n\nReal description.\n";
    const parsed = parseTaskDocument(content);
    assert.ok(parsed.taskDescription.includes("Some stray content"));
    assert.ok(parsed.taskDescription.includes("Real description."));
  });

  void it('should not treat content inside fenced code blocks as headers', () => {
    const content = [
      "## Task Description",
      "",
      "Description.",
      "",
      "```",
      "## not a header",
      "```",
      "",
    ].join("\n");

    const parsed = parseTaskDocument(content);
    assert.ok(parsed.taskDescription.includes("Description."));
    assert.ok(parsed.taskDescription.includes("## not a header"));
  });

  void it('should create empty sections when managed headers are missing', () => {
    const content = "## Task Description\n\nSome task.\n";
    const parsed = parseTaskDocument(content);
    assert.strictEqual(parsed.taskDescription, "Some task.");
    assert.strictEqual(parsed.draftWithAI, "");
    assert.strictEqual(parsed.openQuestions, "");
  });

  void it('should merge duplicate Task Description sections', () => {
    const content = [
      "## Task Description",
      "",
      "First part.",
      "",
      "## Draft with AI",
      "",
      "Draft content.",
      "",
      "## Task Description",
      "",
      "Second part.",
      "",
    ].join("\n");

    const parsed = parseTaskDocument(content);
    assert.ok(parsed.taskDescription.includes("First part."));
    assert.ok(parsed.taskDescription.includes("Second part."));
  });
});

void describe("draftTaskWithAI.buildTaskDocument", () => {
  void it('should produce canonical section order', () => {
    const doc = buildTaskDocument({
      introText: "Intro text.\n\nShortcut: note.",
      taskDescription: "My task.",
      draftWithAI: "Draft here.",
      openQuestions: "- Q1",
    });
    const headerIdx = doc.indexOf("# Task");
    const taskIdx = doc.indexOf("## Task Description");
    const draftIdx = doc.indexOf("## Draft with AI");
    const questionsIdx = doc.indexOf("## Open Questions");

    assert.ok(headerIdx < taskIdx);
    assert.ok(taskIdx < draftIdx);
    assert.strictEqual(questionsIdx, -1);
  });
});

void describe("Stage order and STAGE_ORDER", () => {
  void it('should contain "desc" as the first stage', () => {
    assert.strictEqual(STAGE_ORDER[0], "desc");
  });

  void it('should NOT contain "created" stage', () => {
    assert.strictEqual(STAGE_ORDER.some((s) => String(s) === "created"), false);
  });

  void it('should NOT contain "plan-final" stage', () => {
    assert.strictEqual(STAGE_ORDER.some((s) => String(s) === "plan-final"), false);
  });

  void it('should contain exactly one "impl" entry', () => {
    const count = STAGE_ORDER.filter(
      (s) => s === "impl"
    ).length;
    assert.strictEqual(count, 1);
  });

  void it('should contain "publish" as the last stage', () => {
    assert.strictEqual(STAGE_ORDER[STAGE_ORDER.length - 1], "publish");
  });
});

void describe("Context Tokens Emission", () => {
  void it("buildTaskContextValue returns expected lifecycle and feature flags", () => {
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "plan" }),
      "task-active"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "paused", currentStage: "plan" }),
      "task-paused"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "plan-high-review" }),
      "task-active-review"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "completed", currentStage: "publish" }),
      "task-completed"
    );

    assert.strictEqual(
      buildTaskContextValue({ status: "completed", currentStage: "publish", isScheduled: true }),
      "task-completed-scheduled",
      "Legacy schedule metadata must not prevent completed tasks from rendering"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "completed", currentStage: "publish", hasLintPayload: true }),
      "task-completed-lint-known"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "paused", currentStage: "plan", isScheduled: true, isMetaManaged: true }),
      "task-paused-scheduled-meta-managed"
    );
  });

  void it("buildTaskContextValue emits exactly one plan §4.7 recovery context for a creating row, never a suffix blend", () => {
    // AC-CREATE-UI-01: a live deletion journal wins outright, regardless of
    // the underlying footprintClass — Open/Retry/Adopt-and-Retry/Safe Delete
    // must all be hidden while a deletion is in flight.
    assert.strictEqual(
      buildTaskContextValue({
        status: "creating",
        currentStage: "desc",
        creationFootprint: { footprintClass: "reconstructible", retryWithoutAdoptionEligible: true, deletionPending: true },
      }),
      CREATION_RECOVERY_CONTEXT_V1.deletionPending
    );
    // A verified §4.2 journal (retryWithoutAdoptionEligible) overrides the
    // conservative footprintClass, even though the classifier only ever
    // produces "reconstructible" for it today.
    assert.strictEqual(
      buildTaskContextValue({
        status: "creating",
        currentStage: "desc",
        creationFootprint: { footprintClass: "reconstructible", retryWithoutAdoptionEligible: true, deletionPending: false },
      }),
      CREATION_RECOVERY_CONTEXT_V1.v1Recoverable
    );
    // Without a verified journal, each footprintClass gets its own distinct
    // context — critically, "preservable" and "inspectionOnly" must NEVER
    // resolve to "v1Recoverable" (the only context Retry's menu matches).
    for (const footprintClass of ["reconstructible", "pristine", "preservable", "inspectionOnly"] as const) {
      assert.strictEqual(
        buildTaskContextValue({
          status: "creating",
          currentStage: "desc",
          creationFootprint: { footprintClass, retryWithoutAdoptionEligible: false, deletionPending: false },
        }),
        CREATION_RECOVERY_CONTEXT_V1[footprintClass],
        `footprintClass "${footprintClass}" must map to its own context, not v1Recoverable`
      );
    }
    // No classification published yet falls back to the most restrictive
    // context (Open only), never to something more permissive.
    assert.strictEqual(
      buildTaskContextValue({ status: "creating", currentStage: "desc" }),
      CREATION_RECOVERY_CONTEXT_V1.inspectionOnly
    );
    // A creating row must never carry any of the normal suffix tokens
    // (scheduled/meta-managed/pinned) blended into its recovery context.
    assert.strictEqual(
      buildTaskContextValue({
        status: "creating",
        currentStage: "desc",
        isScheduled: true,
        isMetaManaged: true,
        isPinned: true,
        creationFootprint: { footprintClass: "preservable", retryWithoutAdoptionEligible: false, deletionPending: false },
      }),
      CREATION_RECOVERY_CONTEXT_V1.preservable
    );
  });

  void it("buildTaskContextValue emits the checklistUnreliable token only for latched tasks, keeping pinned trailing", () => {
    // The token gates the reconcilePlanChecklist menu entry (package.json
    // matches /-checklistUnreliable/): it must appear exactly when the task's
    // checklistProgressUnreliable latch is set, and never move the pinned
    // token off the end (menus match /-pinned$/).
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl", checklistProgressUnreliable: true }),
      "task-active-checklistUnreliable"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl" }),
      "task-active",
      "a healthy task must not carry the token — its menu entry stays hidden"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl", checklistProgressUnreliable: false }),
      "task-active",
      "an explicitly-cleared latch must not carry the token either"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl", checklistProgressUnreliable: true, isPinned: true }),
      "task-active-checklistUnreliable-pinned",
      "pinned stays in the trailing position so /-pinned$/ menu clauses keep matching"
    );
    assert.strictEqual(
      buildTaskContextValue({
        status: "paused",
        currentStage: "publish",
        isScheduled: true,
        isMetaManaged: true,
        checklistProgressUnreliable: true,
        isPinned: true,
      }),
      "task-paused-scheduled-meta-managed-checklistUnreliable-pinned"
    );
    // A creating row returns its single recovery context before any suffix is
    // applied — the latch token must never blend into it.
    assert.strictEqual(
      buildTaskContextValue({
        status: "creating",
        currentStage: "desc",
        checklistProgressUnreliable: true,
        creationFootprint: { footprintClass: "inspectionOnly", retryWithoutAdoptionEligible: false, deletionPending: false },
      }),
      CREATION_RECOVERY_CONTEXT_V1.inspectionOnly
    );
  });

  void it("buildTaskContextValue emits the restorableRound token only when a rejected round is actually restorable", () => {
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl", hasRestorableImplRound: true }),
      "task-active-restorableRound"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl", hasRestorableImplRound: false }),
      "task-active"
    );
    assert.strictEqual(
      buildTaskContextValue({ status: "active", currentStage: "impl" }),
      "task-active",
      "absent hasRestorableImplRound must not emit the token"
    );
    assert.strictEqual(
      buildTaskContextValue({
        status: "paused",
        currentStage: "impl",
        hasRestorableImplRound: true,
        isPinned: true,
      }),
      "task-paused-restorableRound-pinned",
      "restorableRound must sit before the trailing pinned token"
    );
  });

  void it("gates the Discard Last Round menu entry on the restorableRound token", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
    ) as {
      contributes?: {
        menus?: Record<string, Array<{ command: string; when?: string }>>;
      };
    };
    const contextMenus = packageJson.contributes?.menus?.["view/item/context"] ?? [];
    const entries = contextMenus.filter(
      (entry) => entry.command === "vs-code-ai-helper.restoreRejectedImplementationRound"
    );
    assert.ok(entries.length > 0, "Expected menu entries for restoreRejectedImplementationRound");
    for (const entry of entries) {
      assert.ok(
        (entry.when ?? "").includes("viewItem =~ /-restorableRound/"),
        `Discard Last Round menu entry must be gated on the restorableRound token: ${entry.when}`
      );
    }
  });

  void it(
    "buildTaskContextValue emits the runImplementationOfferable token only when Run Implementation is offerable",
    () => {
      assert.strictEqual(
        buildTaskContextValue({ status: "active", currentStage: "impl", offerRunImplementationForUnusableSummary: true }),
        "task-active-runImplementationOfferable"
      );
      assert.strictEqual(
        buildTaskContextValue({ status: "active", currentStage: "impl", offerRunImplementationForUnusableSummary: false }),
        "task-active"
      );
      assert.strictEqual(
        buildTaskContextValue({ status: "active", currentStage: "impl" }),
        "task-active",
        "absent offerRunImplementationForUnusableSummary must not emit the token"
      );
      assert.strictEqual(
        buildTaskContextValue({
          status: "paused",
          currentStage: "impl",
          offerRunImplementationForUnusableSummary: true,
          isPinned: true,
        }),
        "task-paused-runImplementationOfferable-pinned",
        "runImplementationOfferable must sit before the trailing pinned token"
      );
    }
  );

  // Part 4 Step 12 (item 16), 2026-09-24 review completion blocker: "Run
  // Implementation" must be offerable straight from the task row's context
  // menu, not only from a refusal toast — pinned the same way the Discard
  // Last Round menu entry is pinned above.
  void it("gates the Run Implementation menu entry on the runImplementationOfferable token", () => {
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
    ) as {
      contributes?: {
        commands?: Array<{ command: string; title?: string }>;
        menus?: Record<string, Array<{ command: string; when?: string }>>;
      };
    };
    const commandDecl = (packageJson.contributes?.commands ?? []).find(
      (entry) => entry.command === "vs-code-ai-helper.resumeAndDispatchImplementation"
    );
    assert.ok(commandDecl, "Expected vs-code-ai-helper.resumeAndDispatchImplementation to be declared");
    const contextMenus = packageJson.contributes?.menus?.["view/item/context"] ?? [];
    const entries = contextMenus.filter(
      (entry) => entry.command === "vs-code-ai-helper.resumeAndDispatchImplementation"
    );
    assert.ok(entries.length > 0, "Expected menu entries for resumeAndDispatchImplementation");
    for (const entry of entries) {
      assert.ok(
        (entry.when ?? "").includes("viewItem =~ /-runImplementationOfferable/"),
        `Run Implementation menu entry must be gated on the runImplementationOfferable token: ${entry.when}`
      );
    }
    // 2026-09-24 review completion blocker: the plan requires the action on
    // the REVIEW STAGE'S OWN row, not only the task row — pin both surfaces
    // exist so this cannot silently regress back to task-row-only.
    assert.ok(
      entries.some((entry) => (entry.when ?? "").includes("^task-active")),
      "Expected a task-row menu entry for resumeAndDispatchImplementation"
    );
    assert.ok(
      entries.some(
        (entry) =>
          (entry.when ?? "").includes("stage-impl-high-review-current") &&
          (entry.when ?? "").includes("stage-impl-low-review-current")
      ),
      "Expected a review-stage-row menu entry for resumeAndDispatchImplementation"
    );
  });

  void it(
    "buildStageContextValue emits the runImplementationOfferable token only when set, on the review stage row",
    () => {
      assert.strictEqual(
        buildStageContextValue({
          stage: "impl-high-review",
          status: "current",
          offerRunImplementationForUnusableSummary: true,
        }),
        "stage-impl-high-review-current-runImplementationOfferable-modelable"
      );
      assert.strictEqual(
        buildStageContextValue({
          stage: "impl-high-review",
          status: "current",
          offerRunImplementationForUnusableSummary: false,
        }),
        "stage-impl-high-review-current-modelable"
      );
      assert.strictEqual(
        buildStageContextValue({ stage: "impl-high-review", status: "current" }),
        "stage-impl-high-review-current-modelable",
        "absent offerRunImplementationForUnusableSummary must not emit the token"
      );
    }
  );

  void it("gates the reconcilePlanChecklist menu entry on the checklistUnreliable token", () => {
    // Same package.json-reading contract pattern as stage3ActionMatrix /
    // stageRevertContract: the menu contribution is the whole point of the
    // token, so the entry's when-clause is pinned here against accidental
    // broadening back to every /^task/ row.
    const packageJson = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")
    ) as {
      contributes?: {
        menus?: Record<string, Array<{ command: string; when?: string }>>;
      };
    };
    const contextMenus = packageJson.contributes?.menus?.["view/item/context"] ?? [];
    const entries = contextMenus.filter(
      (entry) => entry.command === "vs-code-ai-helper.reconcilePlanChecklist"
    );
    assert.ok(entries.length > 0, "Expected menu entries for reconcilePlanChecklist");
    for (const entry of entries) {
      assert.ok(
        (entry.when ?? "").includes("viewItem =~ /-checklistUnreliable/"),
        `reconcilePlanChecklist menu entry must be gated on the checklistUnreliable token: ${entry.when}`
      );
      assert.ok(
        (entry.when ?? "").includes("viewItem =~ /^task/"),
        `reconcilePlanChecklist menu entry must remain scoped to task rows: ${entry.when}`
      );
    }
  });

  void it("buildStageContextValue returns expected lifecycle and feature flags", () => {
    assert.strictEqual(
      buildStageContextValue({ stage: "plan", status: "current", isPaused: false }),
      "stage-plan-current-modelable"
    );
    assert.strictEqual(
      buildStageContextValue({ stage: "plan", status: "current", isPaused: true }),
      "stage-plan-current-paused-modelable"
    );
    assert.strictEqual(
      buildStageContextValue({ stage: "impl-low-review", status: "current", isPaused: true, hasLintPayload: true }),
      "stage-impl-low-review-current-paused-lint-known-modelable"
    );
    assert.strictEqual(
      buildStageContextValue({ stage: "impl", status: "done", isPaused: false }),
      "stage-modelable"
    );
    assert.strictEqual(
      buildStageContextValue({ stage: "publish", status: "outstanding" }),
      "stage-modelable"
    );
    assert.strictEqual(
      buildStageContextValue({ stage: "plan", status: "current", isScheduled: true, isMetaManaged: true }),
      "stage-plan-current-scheduled-meta-managed-modelable"
    );
  });
});

void describe("Icon selection in StageNode", () => {
  const mockTask = {
    folderUri: vscode.Uri.file("/workspace/tasks/t1"),
    folderName: "t1",
    progress: {
      currentStage: "impl" as const,
      status: "active" as const,
      taskFolder: "t1",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  };

  void it("uses check icon for done status", () => {
    const node = new StageNode(mockTask, "plan", "done", undefined);
    assert.strictEqual((node.iconPath as vscode.ThemeIcon).id, "check");
  });

  void it("uses arrow-right icon for current status when no readiness is set", () => {
    const node = new StageNode(mockTask, "plan", "current", undefined);
    assert.strictEqual((node.iconPath as vscode.ThemeIcon).id, "arrow-right");
  });

  void it("still uses the plain arrow-right icon for current status when readiness is set", () => {
    const readiness = { label: "Perfect" };
    const node = new StageNode(mockTask, "plan-high-review", "current", undefined, readiness);
    assert.strictEqual((node.iconPath as vscode.ThemeIcon).id, "arrow-right");
  });

  void it("uses circle-large-outline for outstanding status", () => {
    const node = new StageNode(mockTask, "impl-low-review", "outstanding", undefined);
    assert.strictEqual((node.iconPath as vscode.ThemeIcon).id, "circle-large-outline");
  });
});

// ---------------------------------------------------------------------------
// Review score + step progress visibility (tryReadReadiness / StageNode)
//
// The at-a-glance score (9/10) now sits next to the checklist-reconciled step
// progress (1 of 5 steps) so a loop back into implementation no longer reads
// as a bug. The counts come from effectiveReviewProgressV1 under the lenient
// policy — the same value the advance gates act on.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// A3 Part 3 / Step 12: the review row and implementation row used to compete
// for one line ("20% · 9/10") — a percentage over a self-invented denominator
// next to a score measuring something else entirely. They now own one number
// each: review carries the score only (this describe block); implementation
// carries the live checklist percentage (see "StageNode — implementation row
// percentage" below). The tests below were rewritten from the pre-split
// assertions (`"20% · 9/10"` etc.) to the score-only equivalents; the
// underlying `tryReadReadiness`/`effectiveReviewProgressV1` reconciliation
// they exercise is otherwise unchanged.
// ---------------------------------------------------------------------------

void describe("StageNode — review score and step progress", () => {
  const folderUri = vscode.Uri.file("/workspace/tasks/progress-task");
  const reviewUri = vscode.Uri.joinPath(folderUri, "review-impl-high.md");
  const planUri = vscode.Uri.joinPath(folderUri, "plan-final.md");
  const progressUri = vscode.Uri.joinPath(folderUri, "task-progress.json");

  const PLAN_TWO_OF_FIVE = [
    "# Final Plan",
    "",
    "<!-- ensemble:implementation-checklist -->",
    "",
    "- [x] One",
    "- [x] Two",
    "- [ ] Three",
    "- [ ] Four",
    "- [ ] Five",
    "",
  ].join("\n");

  const PROGRESS_JSON = JSON.stringify({
    taskFolder: "progress-task",
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-08-11T00:00:00.000Z",
    updatedAt: "2026-08-11T00:00:00.000Z",
  });

  // The two ticked items reviewer-verified: only verified ticks count as
  // complete (Part 3), so this is the progress that reads as "2 of 5".
  const PROGRESS_JSON_TWO_VERIFIED = JSON.stringify({
    ...(JSON.parse(PROGRESS_JSON) as Record<string, unknown>),
    planItemEvidence: ["One", "Two"].map((itemText) => ({
      planRevision: getPlanRevisionV1(PLAN_TWO_OF_FIVE),
      itemKey: normalizeChecklistItemTextV1(itemText),
      itemText,
      claims: [{ source: "implementation", at: "2026-08-11T00:00:00.000Z" }],
      verifications: [{ at: "2026-08-11T00:00:00.000Z", evidence: "verified by review" }],
    })),
  });

  function reviewContent(score: string, marker?: string): string {
    return [
      "# Implementation Review",
      "",
      `Readiness: ${score}/10`,
      "",
      ...(marker ? [`<!-- progress: ${marker} -->`, ""] : []),
    ].join("\n");
  }

  /** In-memory workspace.fs.readFile, keyed by fsPath (the stub is notImplemented). */
  function installReadFileStub(files: Map<string, string>): () => void {
    const fsRecord = vscode.workspace.fs as unknown as Record<string, unknown>;
    const original = fsRecord.readFile;
    fsRecord.readFile = (uri: vscode.Uri): Promise<Uint8Array> => {
      const text = files.get(uri.fsPath);
      if (text === undefined) {
        return Promise.reject(new Error(`ENOENT: no such file: ${uri.fsPath}`));
      }
      return Promise.resolve(new TextEncoder().encode(text));
    };
    return (): void => {
      fsRecord.readFile = original;
    };
  }

  void it("renders the score in the description, with no step-progress figure in the tooltip", async () => {
    const restore = installReadFileStub(new Map([[reviewUri.fsPath, reviewContent("9", "1/5")]]));
    try {
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri);
      assert.ok(readiness, "a readable review artifact must yield readiness");
      assert.equal(readiness.label, "9/10");
      assert.deepEqual(readiness.progress, { complete: 1, total: 5 });

      const node = new StageNode(makeTask("impl-high-review"), "impl-high-review", "current", reviewUri, readiness);
      assert.strictEqual(node.description, "9/10", "the row shows the score only");
      const tooltip = (node.tooltip as vscode.MarkdownString).value;
      // Neither row shows the other's number (A3 Part 3 / Step 12): the
      // review's self-reported step-progress marker no longer appears
      // anywhere on this row's surface, including its tooltip.
      assert.ok(!tooltip.includes("Review score:"), "the score is not repeated in the tooltip");
      assert.ok(!tooltip.includes("1 of 5 steps"), "the reviewer's own step tally does not leak into the tooltip");
    } finally {
      restore();
    }
  });

  void it("renders score-only when the review carries no marker", async () => {
    const restore = installReadFileStub(new Map([[reviewUri.fsPath, reviewContent("9")]]));
    try {
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri);
      assert.ok(readiness);
      assert.equal(readiness.progress, undefined);

      const node = new StageNode(makeTask("impl-high-review"), "impl-high-review", "current", reviewUri, readiness);
      assert.strictEqual(node.description, "9/10");
      const tooltip = (node.tooltip as vscode.MarkdownString).value;
      assert.ok(!tooltip.includes("steps completed"), "no progress block without a marker");
    } finally {
      restore();
    }
  });

  void it("renders score-only when the marker is malformed (progress: 7/5)", async () => {
    const restore = installReadFileStub(new Map([[reviewUri.fsPath, reviewContent("9", "7/5")]]));
    try {
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri);
      assert.ok(readiness);
      assert.equal(readiness.progress, undefined, "a nonsensical marker parses to no progress");

      const node = new StageNode(makeTask("impl-high-review"), "impl-high-review", "current", reviewUri, readiness);
      assert.strictEqual(node.description, "9/10");
    } finally {
      restore();
    }
  });

  void it("displays the checklist-reconciled counts, never the marker's false completion", async () => {
    // The review claims 5/5 done, but the plan of record's checklist still
    // lists three unchecked items — the tree must show the checklist's 2 of
    // 5, exactly what the advance gate reconciles to.
    const restore = installReadFileStub(
      new Map([
        [reviewUri.fsPath, reviewContent("9", "5/5")],
        [planUri.fsPath, PLAN_TWO_OF_FIVE],
        [progressUri.fsPath, PROGRESS_JSON_TWO_VERIFIED],
      ])
    );
    try {
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri);
      assert.ok(readiness);
      assert.deepEqual(
        readiness.progress,
        { complete: 2, total: 5 },
        "the reconciled checklist counts win over the false 5/5 completion"
      );

      const node = new StageNode(makeTask("impl-high-review"), "impl-high-review", "current", reviewUri, readiness);
      assert.strictEqual(node.description, "9/10", "the row shows the score only");
      assert.ok(!String(node.description).includes("5 of 5"));
      assert.ok(
        !(node.tooltip as vscode.MarkdownString).value.includes("2 of 5 steps"),
        "the reconciled step count does not leak into the tooltip either"
      );
    } finally {
      restore();
    }
  });

  void it("renders a plan-review stage's raw marker unreconciled", async () => {
    // The checklist (2 of 5) belongs to the implementation; a plan review's
    // own marker (3/5) passes through untouched.
    const planReviewUri = vscode.Uri.joinPath(folderUri, "review-plan-high.md");
    const restore = installReadFileStub(
      new Map([
        [planReviewUri.fsPath, reviewContent("8", "3/5")],
        [planUri.fsPath, PLAN_TWO_OF_FIVE],
        [progressUri.fsPath, PROGRESS_JSON],
      ])
    );
    try {
      const readiness = await tryReadReadiness(planReviewUri, "plan-high-review", folderUri);
      assert.ok(readiness);
      assert.deepEqual(readiness.progress, { complete: 3, total: 5 });

      const node = new StageNode(makeTask("plan-high-review"), "plan-high-review", "current", planReviewUri, readiness);
      assert.strictEqual(node.description, "8/10", "the row shows the score only");
    } finally {
      restore();
    }
  });

  void it("returns undefined readiness when the artifact cannot be read", async () => {
    const restore = installReadFileStub(new Map());
    try {
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri);
      assert.equal(readiness, undefined);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// A3 Part 3 / Step 26: the implementation row's live checklist percentage —
// the counterpart the review row's score was split away from above. `impl`
// is never a review stage, so this is a distinct code path
// (`implementationProgress`, not `readiness`).
// ---------------------------------------------------------------------------
void describe("StageNode — implementation row percentage", () => {
  void it("renders the live checklist percentage for the current impl stage", () => {
    const task = makeTask("impl");
    const node = new StageNode(
      task,
      "impl",
      "current",
      undefined,
      undefined,
      false,
      false,
      false,
      false,
      undefined,
      { complete: 4, total: 10 }
    );
    assert.strictEqual(node.description, "40%");
  });

  // RC8 item 6: the row shows the percentage over the baseline-adjusted counts
  // and the tooltip says how many items were closed before Implementation.
  void it("tooltip names the items closed before Implementation started", () => {
    const task = makeTask("impl");
    const tooltipOf = (progress: { complete: number; total: number; closedBeforeImplementation?: number }): string => {
      const node = new StageNode(task, "impl", "current", undefined, undefined, false, false, false, false, undefined, progress);
      return (node.tooltip as vscode.MarkdownString).value;
    };
    assert.match(
      tooltipOf({ complete: 0, total: 16, closedBeforeImplementation: 2 }),
      /2 items closed before Implementation started — not counted in the percentage\./
    );
    assert.match(
      tooltipOf({ complete: 0, total: 16, closedBeforeImplementation: 1 }),
      /1 item closed before Implementation started/
    );
    assert.doesNotMatch(tooltipOf({ complete: 0, total: 16 }), /closed before Implementation/);
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined,
      { complete: 0, total: 16, closedBeforeImplementation: 2 }
    );
    assert.strictEqual(node.description, "0%");
  });

  void it("distinguishes reviewer-verified from provisional checklist ticks", () => {
    const task = makeTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined,
      { complete: 6, total: 10, verified: 4, provisional: 2 }
    );
    assert.match((node.tooltip as vscode.MarkdownString).value, /4 reviewer-verified, 2 provisional checklist items/);
  });

  void it("bugs4 item 7: names the items the owner settled through the form apart from reviewer verification", () => {
    const task = makeTask("impl");
    const node = new StageNode(
      task, "impl", "current", undefined, undefined, false, false, false, false, undefined,
      { complete: 10, total: 10, verified: 0, ownerSettled: 10, provisional: 0 }
    );
    assert.match((node.tooltip as vscode.MarkdownString).value, /0 reviewer-verified, 10 settled by you, 0 provisional checklist items/);
  });

  void it("renders nothing when the impl stage has no checklist yet", () => {
    const task = makeTask("impl");
    const node = new StageNode(task, "impl", "current", undefined, undefined, false, false, false, false, undefined, undefined);
    assert.strictEqual(node.description, undefined);
  });

  void it("never shows a percentage for a non-impl current stage, even if implementationProgress is somehow supplied", () => {
    const task = makeTask("plan");
    const node = new StageNode(
      task,
      "plan",
      "current",
      undefined,
      undefined,
      false,
      false,
      false,
      false,
      undefined,
      { complete: 4, total: 10 }
    );
    assert.strictEqual(node.description, undefined, "implementationProgress is scoped to the impl stage only");
  });

  void it("shows the review score, never the implementation percentage, on a review row even if both are supplied", () => {
    const task = makeTask("impl-high-review");
    const readiness = { label: "7/10" };
    const node = new StageNode(
      task,
      "impl-high-review",
      "current",
      undefined,
      readiness,
      false,
      false,
      false,
      false,
      undefined,
      { complete: 4, total: 10 }
    );
    assert.strictEqual(node.description, "7/10", "neither row shows the other's number");
  });

  // 2026-09-06 review, completion blocker: once the impl stage advances to
  // "done" it previously fell back to the bare tick with no percentage at
  // all — exactly the "reads as verdict on the instant, not history" gap A3
  // exists to close. The percentage must survive the advance.
  void it("keeps showing the live checklist percentage after the impl stage advances to done", () => {
    const task = makeTask("impl-high-review");
    const node = new StageNode(
      task,
      "impl",
      "done",
      undefined,
      undefined,
      false,
      false,
      false,
      false,
      undefined,
      { complete: 8, total: 10 }
    );
    assert.strictEqual(node.description, "80%", "a done impl row still shows its percentage");
  });

  void it("shows no description for a done impl row when there is no checklist to report", () => {
    const task = makeTask("impl-high-review");
    const node = new StageNode(task, "impl", "done", undefined, undefined, false, false, false, false, undefined, undefined);
    assert.strictEqual(node.description, undefined);
  });
});

// ---------------------------------------------------------------------------
// A3 Part 3 / Step 12: "running... (previous: N/10)" — a review rerun in
// flight must name the last known score rather than going blank. Every other
// case — a review stage on its very first run (no prior score to name) and
// every non-review stage — keeps the plain "running" text that predates this
// change (see reviewInProgressStatus.test.ts's pre-existing pre-review-stage
// coverage, which pins that text for exactly this no-readiness case).
// ---------------------------------------------------------------------------
void describe("StageNode — running review row shows the previous score", () => {
  function beginStageOp(task: { folderUri: vscode.Uri }, stage: TaskStage): ReturnType<typeof taskOperations.begin> {
    return taskOperations.begin(task.folderUri.fsPath, {
      label: "Reviewing",
      stage,
      exclusive: true,
    });
  }

  void it('shows "running... (previous: N/10)" for a review stage with a prior score', () => {
    const task = makeTask("impl-high-review");
    const handle = beginStageOp(task, "impl-high-review");
    assert.ok(handle);
    try {
      const readiness = { label: "6/10" };
      const node = new StageNode(task, "impl-high-review", "current", undefined, readiness);
      assert.strictEqual(node.description, "running... (previous: 6/10)");
    } finally {
      taskOperations.end(handle);
    }
  });

  void it('leaves a review stage with no prior score as plain "running" — only a real previous verdict gets its own shape', () => {
    const task = makeTask("impl-high-review");
    const handle = beginStageOp(task, "impl-high-review");
    assert.ok(handle);
    try {
      const node = new StageNode(task, "impl-high-review", "current", undefined, undefined);
      assert.strictEqual(node.description, "running");
    } finally {
      taskOperations.end(handle);
    }
  });

  void it('does not name a previous review that gave no score', () => {
    const task = makeTask("impl-high-review");
    const handle = beginStageOp(task, "impl-high-review");
    assert.ok(handle);
    try {
      const node = new StageNode(task, "impl-high-review", "current", undefined, parseReadiness("no score in here"));
      assert.strictEqual(node.description, "running");
    } finally {
      taskOperations.end(handle);
    }
  });

  void it('says the same in the status bar and the chat header', async () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "running-review-"));
    const task = { folderUri: vscode.Uri.file(folder) };
    const describeScore = () =>
      describeReviewStageScoreV1(folder, "impl-high-review", task.folderUri, () => Promise.resolve(undefined));
    fs.writeFileSync(path.join(folder, "impl-high-review.md"), "no score in here");
    assert.strictEqual(await describeScore(), "no score");
    const handle = beginStageOp(task, "impl-high-review");
    assert.ok(handle);
    try {
      assert.strictEqual(await describeScore(), "running...");
    } finally {
      taskOperations.end(handle);
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  void it('leaves a running non-review stage as plain "running", unaffected by the review-row format', () => {
    const task = makeTask("impl");
    const handle = beginStageOp(task, "impl");
    assert.ok(handle);
    try {
      const node = new StageNode(task, "impl", "current", undefined, undefined);
      assert.strictEqual(node.description, "running");
    } finally {
      taskOperations.end(handle);
    }
  });

  void it("shows the previous score while a rerun is running against an already-DONE review stage", () => {
    // getStageNodes now computes readiness for a "done" review stage too
    // (not only "current"), precisely so a rerun that still targets this row
    // after the stage has advanced has a previous score to show instead of
    // going blank. This proves the StageNode side of that: readiness passed
    // alongside status "done" is used identically to status "current" while
    // `isRunning` is true, since the isRunning branch is checked before the
    // status switch.
    const task = makeTask("impl");
    const handle = beginStageOp(task, "impl-high-review");
    assert.ok(handle);
    try {
      const readiness = { label: "5/10" };
      const node = new StageNode(task, "impl-high-review", "done", undefined, readiness);
      assert.strictEqual(node.description, "running... (previous: 5/10)");
    } finally {
      taskOperations.end(handle);
    }
  });
});

// ---------------------------------------------------------------------------
// TaskTreeProvider — refresh-scoped HEAD cache (review freshness)
//
// The plan's task-tree freshness contract is one resolveHeadCommitSha call
// per refresh cycle, no matter how many expanded tasks sit on a current
// review stage. The provider keys an in-flight-promise cache by workspace
// folder — falling back to the task folder's parent directory for tasks
// outside every workspace folder (an absolute configured task root), so
// sibling tasks under one such root still share a resolution — and clears
// it at every root render, so a refresh shares one git call across tasks
// while the next refresh still observes external HEAD moves (pull/rebase
// in a terminal).
// ---------------------------------------------------------------------------

/* eslint-disable @typescript-eslint/no-var-requires */
const gitRepoInfoModule = require("../utils/gitRepoInfo") as Record<string, unknown>;
/* eslint-enable @typescript-eslint/no-var-requires */

void describe("TaskTreeProvider — refresh-scoped HEAD cache", () => {
  const REVIEWED_SHA = "a".repeat(40);
  const HEAD_SHA = "b".repeat(40);

  const STALE_REVIEW = [
    "# Implementation Review",
    "",
    "Readiness: 6/10",
    "",
    "Body prose.",
    "",
    `<!-- reviewed-commit: ${REVIEWED_SHA} -->`,
    "",
  ].join("\n");

  /** readFile + stat backed by an in-memory map, keyed by fsPath. */
  function installFsStubs(files: Map<string, string>): () => void {
    const fsRecord = vscode.workspace.fs as unknown as Record<string, unknown>;
    const originalRead = fsRecord.readFile;
    const originalStat = fsRecord.stat;
    fsRecord.readFile = (uri: vscode.Uri): Promise<Uint8Array> => {
      const text = files.get(uri.fsPath);
      if (text === undefined) {
        return Promise.reject(new Error(`ENOENT: no such file: ${uri.fsPath}`));
      }
      return Promise.resolve(new TextEncoder().encode(text));
    };
    fsRecord.stat = (uri: vscode.Uri): Promise<vscode.FileStat> =>
      files.has(uri.fsPath)
        ? Promise.resolve({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: 1 })
        : Promise.reject(new Error(`ENOENT: no such file: ${uri.fsPath}`));
    return (): void => {
      fsRecord.readFile = originalRead;
      fsRecord.stat = originalStat;
    };
  }

  /** getChildren() fires setContext via executeCommand; the stub throws on unregistered commands. */
  async function withStubbedCommands<T>(callback: () => Promise<T>): Promise<T> {
    const commandsStub = vscode.commands as typeof vscode.commands & {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const previous = commandsStub._executeCommandOverride;
    commandsStub._executeCommandOverride = (): Promise<unknown> => Promise.resolve(undefined);
    try {
      return await callback();
    } finally {
      commandsStub._executeCommandOverride = previous;
    }
  }

  function makeInventoryWithReviewTasks(
    fsPaths: string[]
  ): import("../state/taskInventory").TaskInventory {
    return {
      getTasks: () =>
        fsPaths.map((fsPath) => ({
          taskFolderPath: fsPath,
          folderName: path.basename(fsPath),
          progress: {
            currentStage: "impl-high-review" as TaskStage,
            status: "active",
            taskFolder: path.basename(fsPath),
            createdAt: "2026-08-14T00:00:00.000Z",
            updatedAt: "2026-08-14T00:00:00.000Z",
          },
          canonicalId: fsPath,
        })),
      refresh: async (): Promise<void> => {},
      onDidChange: (_handler: () => void): { dispose: () => void } => ({ dispose(): void {} }),
    } as unknown as import("../state/taskInventory").TaskInventory;
  }

  void it("resolves HEAD once per refresh across multiple expanded review tasks, and again on the next refresh", async () => {
    const folderA = vscode.Uri.file("/workspace/tasks/head-cache-a");
    const folderB = vscode.Uri.file("/workspace/tasks/head-cache-b");
    const reviewName = STAGE_ARTIFACT_FILENAMES["impl-high-review"]!;
    const restoreFs = installFsStubs(
      new Map([
        [vscode.Uri.joinPath(folderA, reviewName).fsPath, STALE_REVIEW],
        [vscode.Uri.joinPath(folderB, reviewName).fsPath, STALE_REVIEW],
      ])
    );

    const workspaceRecord = vscode.workspace as unknown as Record<string, unknown>;
    const originalFolders = workspaceRecord.workspaceFolders;
    workspaceRecord.workspaceFolders = [
      { uri: vscode.Uri.file("/workspace"), name: "workspace", index: 0 },
    ];

    const originalResolve = gitRepoInfoModule.resolveHeadCommitSha;
    let resolutions = 0;
    gitRepoInfoModule.resolveHeadCommitSha = (): Promise<string | undefined> => {
      resolutions += 1;
      return Promise.resolve(HEAD_SHA);
    };

    const provider = new TaskTreeProvider(
      makeInventoryWithReviewTasks([folderA.fsPath, folderB.fsPath])
    );
    try {
      const roots = await withStubbedCommands(() => provider.getChildren());
      const taskNodes = roots.filter((n): n is TaskNode => n instanceof TaskNode);
      assert.equal(taskNodes.length, 2);

      const stagesA = await provider.getChildren(taskNodes[0]);
      await provider.getChildren(taskNodes[1]);
      assert.equal(
        resolutions,
        1,
        "both expanded review tasks must share one HEAD resolution within a refresh"
      );

      const reviewNode = stagesA.find(
        (n): n is StageNode => n instanceof StageNode && n.stage === "impl-high-review"
      );
      assert.ok(reviewNode, "the current review stage renders a StageNode");
      // The row no longer prints "· stale" (display trim, 2026-09-07) — the
      // freshness fact this test exists for now lives in the tooltip, which
      // has room to name the commit and say what to do about it.
      assert.ok(
        String((reviewNode.tooltip as vscode.MarkdownString).value).includes("no longer HEAD"),
        "the cached path still flags a behind-HEAD review"
      );

      await withStubbedCommands(() => provider.getChildren());
      await provider.getChildren(taskNodes[0]);
      assert.equal(
        resolutions,
        2,
        "a root render starts a new refresh cycle, so HEAD is re-resolved and external moves stay visible"
      );
    } finally {
      provider.dispose();
      gitRepoInfoModule.resolveHeadCommitSha = originalResolve;
      workspaceRecord.workspaceFolders = originalFolders;
      restoreFs();
    }
  });

  // 2026-09-06 review, completion blocker: a done review stage previously
  // only read readiness while an operation targeting it was in flight, so an
  // idle done row showed no score at all — the tick alone lost the number
  // the instant the workflow advanced past the stage. getStageNodes must now
  // read readiness for a done review stage unconditionally.
  void it("shows a done review stage's score with no in-flight operation anywhere (A3 Part 3 / Step 12)", async () => {
    const folder = vscode.Uri.file("/workspace/tasks/done-review-idle");
    const reviewName = STAGE_ARTIFACT_FILENAMES["impl-high-review"]!;
    const DONE_REVIEW = ["# Implementation Review", "", "Readiness: 8/10", ""].join("\n");
    const restoreFs = installFsStubs(new Map([[vscode.Uri.joinPath(folder, reviewName).fsPath, DONE_REVIEW]]));

    const workspaceRecord = vscode.workspace as unknown as Record<string, unknown>;
    const originalFolders = workspaceRecord.workspaceFolders;
    workspaceRecord.workspaceFolders = [
      { uri: vscode.Uri.file("/workspace"), name: "workspace", index: 0 },
    ];

    const inventory = {
      getTasks: () => [
        {
          taskFolderPath: folder.fsPath,
          folderName: path.basename(folder.fsPath),
          progress: {
            // Current stage is past impl-high-review in STAGE_ORDER, so
            // impl-high-review renders with status "done" — and no
            // taskOperations entry exists for this task at all.
            currentStage: "impl-low-review" as TaskStage,
            status: "active",
            taskFolder: path.basename(folder.fsPath),
            createdAt: "2026-08-14T00:00:00.000Z",
            updatedAt: "2026-08-14T00:00:00.000Z",
          },
          canonicalId: folder.fsPath,
        },
      ],
      refresh: async (): Promise<void> => {},
      onDidChange: (_handler: () => void): { dispose: () => void } => ({ dispose(): void {} }),
    } as unknown as import("../state/taskInventory").TaskInventory;

    const provider = new TaskTreeProvider(inventory);
    try {
      const roots = await withStubbedCommands(() => provider.getChildren());
      const taskNodes = roots.filter((n): n is TaskNode => n instanceof TaskNode);
      assert.equal(taskNodes.length, 1);

      const stages = await provider.getChildren(taskNodes[0]);
      const reviewNode = stages.find(
        (n): n is StageNode => n instanceof StageNode && n.stage === "impl-high-review"
      );
      assert.ok(reviewNode, "the done review stage still renders a StageNode");
      assert.strictEqual(
        reviewNode.description,
        "8/10",
        "a done review stage shows its score with no operation running for the task"
      );
    } finally {
      provider.dispose();
      workspaceRecord.workspaceFolders = originalFolders;
      restoreFs();
    }
  });

  void it("marks the current stage row for an unresolved interaction and clears it once settled (RC12 item 2)", async () => {
    const folder = vscode.Uri.file("/workspace/tasks/unresolved-question");
    const restoreFs = installFsStubs(new Map());
    const workspaceRecord = vscode.workspace as unknown as Record<string, unknown>;
    const originalFolders = workspaceRecord.workspaceFolders;
    workspaceRecord.workspaceFolders = [{ uri: vscode.Uri.file("/workspace"), name: "workspace", index: 0 }];
    const chatStore = chatHistoryStoreModule as Record<string, unknown>;
    const originalRead = chatStore.readChatInteractions;
    let interactionState = "unresolved";
    const askedFor: Array<{ canonicalId: string; stage: unknown }> = [];
    chatStore.readChatInteractions = (_folder: string, canonicalId: string, stage: unknown): Promise<unknown[]> => {
      askedFor.push({ canonicalId, stage });
      return Promise.resolve([{ state: interactionState }]);
    };

    const makeInventory = (status: string): import("../state/taskInventory").TaskInventory =>
      ({
        getTasks: () => [
          {
            taskFolderPath: folder.fsPath,
            folderName: path.basename(folder.fsPath),
            progress: {
              currentStage: "plan" as TaskStage,
              status,
              taskFolder: path.basename(folder.fsPath),
              createdAt: "2026-08-14T00:00:00.000Z",
              updatedAt: "2026-08-14T00:00:00.000Z",
            },
            canonicalId: folder.fsPath,
          },
        ],
        refresh: async (): Promise<void> => {},
        onDidChange: (_handler: () => void): { dispose: () => void } => ({ dispose(): void {} }),
      }) as unknown as import("../state/taskInventory").TaskInventory;

    const planRow = async (status: string): Promise<StageNode | undefined> => {
      const provider = new TaskTreeProvider(makeInventory(status));
      try {
        const roots = await withStubbedCommands(() => provider.getChildren());
        const taskNode = roots.find((n): n is TaskNode => n instanceof TaskNode);
        assert.ok(taskNode);
        const stages = await provider.getChildren(taskNode);
        return stages.find((n): n is StageNode => n instanceof StageNode && n.stage === "plan");
      } finally {
        provider.dispose();
      }
    };

    try {
      const pending = await planRow("active");
      assert.ok(pending);
      assert.strictEqual((pending.iconPath as import("vscode").ThemeIcon).id, "comment-unresolved");
      assert.strictEqual(pending.description, "needs your decision");
      assert.ok(pending.contextValue?.includes("decisionPending"));
      assert.deepEqual(askedFor[0], { canonicalId: folder.fsPath, stage: "plan" });

      interactionState = "resumed";
      const settled = await planRow("active");
      assert.ok(settled);
      assert.notStrictEqual((settled.iconPath as import("vscode").ThemeIcon | undefined)?.id, "comment-unresolved");
      assert.ok(!settled.contextValue?.includes("decisionPending"));
    } finally {
      chatStore.readChatInteractions = originalRead;
      workspaceRecord.workspaceFolders = originalFolders;
      restoreFs();
    }
  });

  void it("shares one HEAD resolution across sibling tasks under an out-of-workspace absolute task root", async () => {
    // Absolute configured task roots outside every workspace folder are a
    // supported configuration (taskRoot.ts resolveTaskRootCandidates). The
    // cache must not fall back to per-task keys there: siblings under one
    // root share the root as their parent directory, while a task under an
    // unrelated root still resolves on its own.
    const siblingA = vscode.Uri.file("/external-root/head-cache-a");
    const siblingB = vscode.Uri.file("/external-root/head-cache-b");
    const unrelated = vscode.Uri.file("/other-root/head-cache-c");
    const reviewName = STAGE_ARTIFACT_FILENAMES["impl-high-review"]!;
    const restoreFs = installFsStubs(
      new Map([
        [vscode.Uri.joinPath(siblingA, reviewName).fsPath, STALE_REVIEW],
        [vscode.Uri.joinPath(siblingB, reviewName).fsPath, STALE_REVIEW],
        [vscode.Uri.joinPath(unrelated, reviewName).fsPath, STALE_REVIEW],
      ])
    );

    const workspaceRecord = vscode.workspace as unknown as Record<string, unknown>;
    const originalFolders = workspaceRecord.workspaceFolders;
    workspaceRecord.workspaceFolders = [
      { uri: vscode.Uri.file("/workspace"), name: "workspace", index: 0 },
    ];

    const originalResolve = gitRepoInfoModule.resolveHeadCommitSha;
    let resolutions = 0;
    gitRepoInfoModule.resolveHeadCommitSha = (): Promise<string | undefined> => {
      resolutions += 1;
      return Promise.resolve(HEAD_SHA);
    };

    const provider = new TaskTreeProvider(
      makeInventoryWithReviewTasks([siblingA.fsPath, siblingB.fsPath, unrelated.fsPath])
    );
    try {
      const roots = await withStubbedCommands(() => provider.getChildren());
      const taskNodes = roots.filter((n): n is TaskNode => n instanceof TaskNode);
      assert.equal(taskNodes.length, 3);

      const stageLists = [];
      for (const node of taskNodes) {
        stageLists.push(await provider.getChildren(node));
      }
      assert.equal(
        resolutions,
        2,
        "sibling tasks under one out-of-workspace root share a resolution; the unrelated root gets its own"
      );

      for (const stages of stageLists) {
        const reviewNode = stages.find(
          (n): n is StageNode => n instanceof StageNode && n.stage === "impl-high-review"
        );
        assert.ok(reviewNode, "each task's current review stage renders a StageNode");
        assert.ok(
          String((reviewNode.tooltip as vscode.MarkdownString).value).includes("no longer HEAD"),
          "the shared-cache path still flags every behind-HEAD review"
        );
      }
    } finally {
      provider.dispose();
      gitRepoInfoModule.resolveHeadCommitSha = originalResolve;
      workspaceRecord.workspaceFolders = originalFolders;
      restoreFs();
    }
  });

  void it("consults the injected resolver lazily — only when the artifact carries a reviewed-commit marker", async () => {
    const folderUri = vscode.Uri.file("/workspace/tasks/lazy-head");
    const reviewUri = vscode.Uri.joinPath(folderUri, "impl-high-review.md");

    let restore = installFsStubs(new Map([[reviewUri.fsPath, STALE_REVIEW]]));
    try {
      let calls = 0;
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri, () => {
        calls += 1;
        return Promise.resolve(HEAD_SHA);
      });
      assert.equal(calls, 1, "a marker-bearing artifact resolves HEAD through the resolver");
      assert.equal(readiness?.staleReviewedSha, REVIEWED_SHA);
    } finally {
      restore();
    }

    const noMarker = ["# Implementation Review", "", "Readiness: 9/10", ""].join("\n");
    restore = installFsStubs(new Map([[reviewUri.fsPath, noMarker]]));
    try {
      let calls = 0;
      const readiness = await tryReadReadiness(reviewUri, "impl-high-review", folderUri, () => {
        calls += 1;
        return Promise.resolve(HEAD_SHA);
      });
      assert.equal(calls, 0, "no reviewed-commit marker means no git resolution at all");
      assert.ok(readiness, "the artifact still yields readiness");
      assert.equal(readiness.staleReviewedSha, undefined);
    } finally {
      restore();
    }
  });
});

void describe("TaskTreeProvider — pending workflow decisions (task: hidden-button decisions)", () => {
  /** Minimal in-memory stand-in for `vscode.Memento`, mirroring workflowDecisionStoreV1.test.ts. */
  class FakeMemento {
    private readonly values = new Map<string, unknown>();
    get<T>(key: string, defaultValue: T): T {
      return (this.values.has(key) ? this.values.get(key) : defaultValue) as T;
    }
    update(key: string, value: unknown): Promise<void> {
      this.values.set(key, value);
      return Promise.resolve();
    }
  }

  const TASK_FS_PATH = "/workspace/tasks/decision-task";

  function makeSingleTaskInventory(): import("../state/taskInventory").TaskInventory {
    return {
      getTasks: () => [
        {
          taskFolderPath: TASK_FS_PATH,
          folderName: "decision-task",
          progress: {
            currentStage: "impl" as TaskStage,
            status: "active",
            taskFolder: "decision-task",
            createdAt: "2026-08-19T00:00:00.000Z",
            updatedAt: "2026-08-19T00:00:00.000Z",
          },
          canonicalId: TASK_FS_PATH,
        },
      ],
      refresh: async (): Promise<void> => {},
      onDidChange: (_handler: () => void): { dispose: () => void } => ({ dispose(): void {} }),
    } as unknown as import("../state/taskInventory").TaskInventory;
  }

  /** getChildren() fires setContext via executeCommand; the stub throws on unregistered commands. */
  async function withStubbedCommands<T>(callback: () => Promise<T>): Promise<T> {
    const commandsStub = vscode.commands as typeof vscode.commands & {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const previous = commandsStub._executeCommandOverride;
    commandsStub._executeCommandOverride = (): Promise<unknown> => Promise.resolve(undefined);
    try {
      return await callback();
    } finally {
      commandsStub._executeCommandOverride = previous;
    }
  }

  function option(overrides: Partial<WorkflowDecisionOptionV1> = {}): WorkflowDecisionOptionV1 {
    return {
      optionId: "restore",
      label: "Restore Prior Round",
      consequence: "Overwrites the current summary/review with the previous round's backup, discarding the completed round.",
      destructive: true,
      resumeKind: "unpause",
      effect: { kind: "command", command: "vs-code-ai-helper.restoreRejectedImplementationRound" },
      ...overrides,
    };
  }

  let counter = 0;
  function decisionInput(overrides: Partial<CreateWorkflowDecisionInputV1> = {}): CreateWorkflowDecisionInputV1 {
    counter += 1;
    return {
      decisionId: `decision-${counter}`,
      decisionKey: "restoreRejectedRound",
      taskCanonicalId: TASK_FS_PATH,
      stage: "impl",
      whatHappened: "The scheduled round's summary was rejected.",
      whyUserNeeded: "The system cannot tell whether to retry or restore the prior round.",
      options: [option()],
      recommendation: { kind: "option", optionId: "restore", reasoning: "Nothing else is scheduled." },
      createdAt: new Date().toISOString(),
      ...overrides,
    };
  }

  async function firstTaskNode(provider: TaskTreeProvider): Promise<TaskNode> {
    const roots = await withStubbedCommands(() => provider.getChildren());
    const node = roots.find((n): n is TaskNode => n instanceof TaskNode);
    assert.ok(node, "the single task renders a TaskNode");
    return node;
  }

  void it("surfaces a pending decision as a persistent tooltip line, context token, and pendingDecision field", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const store = new WorkflowDecisionStoreV1(memento);
    const posted = await store.post(decisionInput());
    assert.equal(posted.ok, true);

    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      const node = await firstTaskNode(provider);
      assert.ok(node.contextValue?.includes("decisionPending"), "contextValue carries the decisionPending token");
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.ok(tooltipValue.includes("Decision waiting"), "tooltip includes the decision-waiting line");
      assert.ok(
        tooltipValue.includes("The scheduled round's summary was rejected."),
        "tooltip surfaces the decision's whatHappened text"
      );
      assert.ok(posted.ok && node.pendingDecision?.decisionId === posted.decision.decisionId);
    } finally {
      provider.dispose();
    }
  });

  // Task "Actionable Hand-offs" PART 5: the tooltip's gating line must match
  // Chat With AI's — real content when the decision supplies `gating`, an
  // explicit "not recorded" statement when it does not.
  void it("tooltip renders a decision's own gating claim, or an explicit not-recorded fallback", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const store = new WorkflowDecisionStoreV1(memento);
    await store.post(
      decisionInput({
        gating: { holdsTaskPaused: true, unblocksProgress: true, detail: "Resuming answers the paused escalation." },
      })
    );

    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      const node = await firstTaskNode(provider);
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.match(tooltipValue, /Resuming answers the paused escalation\./);
      assert.doesNotMatch(tooltipValue, /not recorded/i);
    } finally {
      provider.dispose();
    }
  });

  void it("tooltip renders an explicit not-recorded gating line for a decision that omits it", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const store = new WorkflowDecisionStoreV1(memento);
    await store.post(decisionInput());

    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      const node = await firstTaskNode(provider);
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.match(tooltipValue, /not recorded — unknown/i);
    } finally {
      provider.dispose();
    }
  });

  void it("shows no decision state for a task with nothing pending", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      const node = await firstTaskNode(provider);
      assert.ok(!node.contextValue?.includes("decisionPending"));
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.ok(!tooltipValue.includes("Decision waiting"));
      assert.equal(node.pendingDecision, undefined);
    } finally {
      provider.dispose();
    }
  });

  void it("stays visible across repeated renders until the decision is resolved, then disappears", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const store = new WorkflowDecisionStoreV1(memento);
    const posted = await store.post(decisionInput());
    assert.equal(posted.ok, true);

    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      // Two unrelated renders in a row — the decision must not be a one-shot
      // toast that vanishes after the first read.
      const first = await firstTaskNode(provider);
      assert.ok(first.contextValue?.includes("decisionPending"));
      const second = await firstTaskNode(provider);
      assert.ok(second.contextValue?.includes("decisionPending"));

      assert.ok(posted.ok);
      if (posted.ok) {
        const resolved = await store.resolve(posted.decision.decisionId, "restore");
        assert.equal(resolved.kind, "resolved");
      }

      const afterResolve = await firstTaskNode(provider);
      assert.ok(!afterResolve.contextValue?.includes("decisionPending"), "a resolved decision no longer renders");
      assert.equal(afterResolve.pendingDecision, undefined);
    } finally {
      provider.dispose();
    }
  });

  void it("fires onDidChangeTreeData when a decision is posted or resolved on a store sharing the same Memento", async (t) => {
    // The tree's refresh is debounced (RC2 item 11, Step 46): the leading
    // fire still happens immediately, but a second request arriving inside
    // the same ~500ms window (resolve() right after post()) is deferred to
    // one trailing fire instead of firing again immediately.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const store = new WorkflowDecisionStoreV1(memento);
    const provider = new TaskTreeProvider(makeSingleTaskInventory(), undefined, memento);
    try {
      let fires = 0;
      const sub = provider.onDidChangeTreeData(() => { fires += 1; });
      try {
        const posted = await store.post(decisionInput());
        assert.equal(posted.ok, true);
        assert.ok(fires > 0, "posting through an independently-constructed store over the same Memento refreshes the tree");

        const firedAfterPost = fires;
        assert.ok(posted.ok);
        if (posted.ok) {
          await store.resolve(posted.decision.decisionId, "restore");
        }
        t.mock.timers.tick(500);
        assert.ok(fires > firedAfterPost, "resolving also refreshes the tree");
      } finally {
        sub.dispose();
      }
    } finally {
      provider.dispose();
    }
  });

  void it("debounces onDidChangeTreeData to one trailing fire per ~500ms burst, without dropping the change", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const provider = new TaskTreeProvider(makeSingleTaskInventory());
    try {
      let fires = 0;
      const sub = provider.onDidChangeTreeData(() => { fires += 1; });
      try {
        // The first request in a quiet period fires immediately (leading
        // edge) so a single isolated action is never delayed.
        provider.setSearchQuery("alpha");
        assert.equal(fires, 1, "the first refresh in a quiet period fires immediately");

        // A burst of further requests inside the same debounce window
        // collapses into exactly one trailing fire, not one per request.
        provider.setSearchQuery("alph");
        provider.setSearchQuery("al");
        provider.setSearchQuery("a");
        assert.equal(fires, 1, "requests inside the debounce window must not fire again immediately");

        t.mock.timers.tick(500);
        assert.equal(fires, 2, "exactly one trailing fire covers the whole burst");

        // The trailing fire itself arms a fresh cooldown window (the same
        // "no timer pending" leading-edge path it always takes), so a
        // request landing immediately after it is deferred rather than
        // firing a third time right away — the debounce enforces a hard cap
        // of one fire per ~500ms, not just "collapse concurrent bursts".
        provider.setSearchQuery("");
        assert.equal(fires, 2, "a request right after the trailing fire lands in its own fresh cooldown window");
        t.mock.timers.tick(500);
        assert.equal(fires, 3, "it still fires once that fresh window elapses");
      } finally {
        sub.dispose();
      }
    } finally {
      provider.dispose();
    }
  });
});

// Review-flagged 2026-08-23 (twice): the task-tree tooltip's scheduling
// posture used to derive the owed-continuation fact directly from the live
// `TaskProgress` read rather than the scheduling-intent ledger, an
// unapproved substitute for the plan's "rendered only from the ledger"
// contract. `getChildren` is `async`, so the fix awaits the same
// push-then-read-back sequence `chatView.ts`'s chat-header already uses.
void describe("TaskTreeProvider — scheduling posture reads back from the ledger (task: actionable hand-offs)", () => {
  class FakeMemento {
    private readonly values = new Map<string, unknown>();
    get<T>(key: string, defaultValue: T): T {
      return (this.values.has(key) ? this.values.get(key) : defaultValue) as T;
    }
    update(key: string, value: unknown): Promise<void> {
      this.values.set(key, value);
      return Promise.resolve();
    }
  }

  const TASK_FS_PATH = "/workspace/tasks/owed-continuation-task";

  // This folder is not on disk, so its chat history would read as
  // "unreadable" and override every posture with "unknown"; these tests are
  // about the owed-continuation posture, so the chat holds no questions.
  before(() => setPendingUserInputReaderForTestV1(() => Promise.resolve(classifyPendingUserInputV1([]))));
  after(() => setPendingUserInputReaderForTestV1(undefined));

  function makeOwedTaskInventory(): import("../state/taskInventory").TaskInventory {
    return {
      getTasks: () => [
        {
          taskFolderPath: TASK_FS_PATH,
          folderUri: vscode.Uri.file(TASK_FS_PATH),
          folderName: "owed-continuation-task",
          progress: {
            currentStage: "impl" as TaskStage,
            status: "active",
            taskFolder: "owed-continuation-task",
            createdAt: "2026-08-19T00:00:00.000Z",
            updatedAt: "2026-08-19T00:00:00.000Z",
            implRecovery: {
              sourceAttemptId: "attempt-1",
              reason: "the round's report was unusable",
              trigger: "roundIncomplete",
              mode: "unconstrained",
              dispatch: "pending",
              at: "2026-08-21T08:33:00.000Z",
            },
            pendingImplReviewFiles: ["src/a.ts", "src/b.ts"],
          },
          canonicalId: TASK_FS_PATH,
        },
      ],
      refresh: async (): Promise<void> => {},
      onDidChange: (_handler: () => void): { dispose: () => void } => ({ dispose(): void {} }),
    } as unknown as import("../state/taskInventory").TaskInventory;
  }

  /** getChildren() fires setContext via executeCommand; the stub throws on unregistered commands. */
  async function withStubbedCommands<T>(callback: () => Promise<T>): Promise<T> {
    const commandsStub = vscode.commands as typeof vscode.commands & {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const previous = commandsStub._executeCommandOverride;
    commandsStub._executeCommandOverride = (): Promise<unknown> => Promise.resolve(undefined);
    try {
      return await callback();
    } finally {
      commandsStub._executeCommandOverride = previous;
    }
  }

  async function firstTaskNode(provider: TaskTreeProvider): Promise<TaskNode> {
    const roots = await withStubbedCommands(() => provider.getChildren());
    const node = roots.find((n): n is TaskNode => n instanceof TaskNode);
    assert.ok(node, "the single task renders a TaskNode");
    return node;
  }

  void it("renders the owed-continuation posture derived from the task's live implRecovery record", async () => {
    // dispatch: "pending" -> `deriveSchedulingPostureV1` routes this to the
    // "scheduled" posture (a pending record is retried automatically by the
    // periodic sweep), not "owedWillNotRetry" — see that function's own
    // review-flagged 2026-08-23 comment on why a retryable record must not
    // be described as needing manual intervention.
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const provider = new TaskTreeProvider(makeOwedTaskInventory(), undefined, memento);
    try {
      const node = await firstTaskNode(provider);
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.match(tooltipValue, /owed implementation continuation is queued and will be retried automatically/i);
    } finally {
      provider.dispose();
    }
  });

  void it("reads the posture BACK from the scheduling-intent ledger rather than the raw live read (proves the render is ledger-authoritative)", async () => {
    const memento = new FakeMemento() as unknown as vscode.Memento;
    const provider = new TaskTreeProvider(makeOwedTaskInventory(), undefined, memento);
    try {
      // Force the ledger read-back to disagree with the task's own live
      // `implRecovery.dispatch` ("pending" -> would-retry). If the render
      // still derives directly from the live read (the defect this test
      // guards against), the spy below is never consulted and the tooltip
      // shows the "pending" text regardless. If the render genuinely reads
      // the ledger back after pushing, this override — which fires on every
      // `getOwedContinuation` call, including the one this render performs
      // right after its own push — is what the posture is built from.
      const store = (provider as unknown as {
        schedulingIntentStore?: { getOwedContinuation: (id: string) => unknown };
      }).schedulingIntentStore;
      assert.ok(store, "provider built a schedulingIntentStore from the supplied Memento");
      store.getOwedContinuation = (): unknown => ({
        reason: "a different, ledger-only reason",
        at: "2026-08-21T09:00:00.000Z",
        leaseUntil: "2026-08-21T09:45:00.000Z",
        quarantinedFiles: ["ledger-only-file.ts"],
        dispatch: "dispatched",
      });

      const node = await firstTaskNode(provider);
      const tooltipValue = (node.tooltip as vscode.MarkdownString).value;
      assert.match(
        tooltipValue,
        /a different, ledger-only reason/i,
        "posture text reflects the ledger read-back, not the raw task.progress.implRecovery record"
      );
      assert.match(
        tooltipValue,
        /will not re-fire automatically/i,
        "dispatch state comes from the ledger's read-back value (\"dispatched\"), not the live record's (\"pending\")"
      );
    } finally {
      provider.dispose();
    }
  });
});

// ---------------------------------------------------------------------------
// wf10 item 11's passive complement: a task carrying an owed implementation
// continuation with nothing currently running against it must show a
// standing indicator (tree row + status bar, both sourced from this one
// helper) instead of looking identical to a task with nothing owed for the
// full length of the lease.
// ---------------------------------------------------------------------------
void describe("describeOwedContinuationRowIndicatorV1", () => {
  function makeRecord(overrides: Partial<ImplRecoveryV1> = {}): ImplRecoveryV1 {
    return {
      sourceAttemptId: "impl-recovery-row-1",
      reason: "the provider's final response was cut short",
      trigger: "roundIncomplete",
      mode: "unconstrained",
      dispatch: "pending",
      at: "2026-08-25T00:00:00.000Z",
      ...overrides,
    };
  }

  void it("is undefined when there is no implRecovery record", () => {
    assert.equal(describeOwedContinuationRowIndicatorV1(undefined, 0), undefined);
  });

  void it("is undefined once the continuation has been claimed (dispatch !== \"pending\")", () => {
    assert.equal(
      describeOwedContinuationRowIndicatorV1(makeRecord({ dispatch: "dispatched" }), 0),
      undefined
    );
  });

  void it("names the next-attempt wall-clock time derived from leaseUntil, under budget", () => {
    const indicator = describeOwedContinuationRowIndicatorV1(
      makeRecord({ leaseUntil: "2026-08-25T00:10:00.000Z" }),
      0
    );
    assert.ok(indicator);
    assert.match(indicator.description, /Continuation owed — will retry after \d{1,2}:\d{2}/);
  });

  void it("reports budget-exhausted distinctly, with no fabricated next-attempt time", () => {
    const indicator = describeOwedContinuationRowIndicatorV1(
      makeRecord({ leaseUntil: undefined }),
      MAX_INCOMPLETE_ROUND_CONTINUATIONS_V1
    );
    assert.ok(indicator);
    assert.match(indicator.description, /budget exhausted, needs your input/);
    assert.doesNotMatch(indicator.description, /will retry after/);
  });
});

// ---------------------------------------------------------------------------
// Review-flagged (2026-08-25): TaskNode's row only checked the task-level
// operation (`taskLevelOp`, commit/push/Complete-and-move-on/Release) before
// rendering the owed-continuation indicator, so a STAGE-scoped operation
// (e.g. an implementation round already running) could coexist with
// "Continuation owed — next attempt…", contrary to the indicator's own
// "nothing currently running against it" contract. Mirrors
// `taskStatusBar.ts`'s `thisTaskHasLiveOperation`, which already checked all
// operations correctly.
// ---------------------------------------------------------------------------
void describe("TaskNode — owed-continuation indicator suppression under a live operation", () => {
  function owedTask(): IncompleteTask {
    return {
      folderUri: vscode.Uri.file("/workspace/tasks/owed-row-task"),
      folderName: "owed-row-task",
      canonicalId: "/workspace/tasks/owed-row-task",
      progress: {
        currentStage: "impl-high-review",
        status: "active",
        taskFolder: "owed-row-task",
        createdAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:00.000Z",
        implRecovery: {
          sourceAttemptId: "impl-recovery-row-2",
          reason: "the provider's final response was cut short",
          trigger: "roundIncomplete",
          mode: "unconstrained",
          dispatch: "pending",
          at: "2026-08-25T00:00:00.000Z",
          leaseUntil: "2026-08-25T00:10:00.000Z",
        },
      },
    } as unknown as IncompleteTask;
  }

  void it("shows the owed indicator when nothing is running for the task", () => {
    const node = new TaskNode(owedTask(), false);
    assert.match(node.description as string, /Continuation owed/);
  });

  void it("suppresses the owed indicator while a STAGE-scoped operation is running for the same task", () => {
    const task = owedTask();
    const handle = taskOperations.begin(task.folderUri.fsPath, {
      label: "Running Implementation",
      stage: "impl-high-review",
      exclusive: true,
    });
    assert.ok(handle);
    try {
      // A stage-scoped operation spins its own StageNode, not this task row
      // (see the comment above `taskLevelOp`), so the row itself carries no
      // description once the owed indicator is correctly suppressed — the
      // defect under test is specifically that it kept the *wrong*
      // description ("Continuation owed…") rather than none.
      const node = new TaskNode(task, false);
      assert.doesNotMatch(
        String(node.description ?? ""),
        /Continuation owed/,
        "must not show 'Continuation owed' while a stage-scoped round is actively running"
      );
    } finally {
      taskOperations.end(handle);
    }
  });
});

// ---------------------------------------------------------------------------
// Item 11 (Part 17 step 45, second bullet — "make the stage chat a record of
// work"): the owed-continuation indicator was only ever rendered on the TASK
// row. The current STAGE row — where the continuation would actually
// resume — showed only its ordinary readiness label, indistinguishable from
// any other in-progress stage, so a user looking at the expanded stage list
// (rather than the collapsed task row) still saw no sign anything was owed.
// ---------------------------------------------------------------------------
void describe("StageNode — owed-continuation indicator on the current stage row", () => {
  function owedTaskAtStage(stage: TaskStage): IncompleteTask {
    return {
      folderUri: vscode.Uri.file("/workspace/tasks/owed-stage-task"),
      folderName: "owed-stage-task",
      canonicalId: "/workspace/tasks/owed-stage-task",
      progress: {
        currentStage: stage,
        status: "active",
        taskFolder: "owed-stage-task",
        createdAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:00.000Z",
        implRecovery: {
          sourceAttemptId: "impl-recovery-stage-1",
          reason: "the provider's final response was cut short",
          trigger: "roundIncomplete",
          mode: "unconstrained",
          dispatch: "pending",
          at: "2026-08-25T00:00:00.000Z",
          leaseUntil: "2026-08-25T00:25:00.000Z",
        },
      },
    } as unknown as IncompleteTask;
  }

  void it("shows the owed indicator on the CURRENT stage row when nothing is running", () => {
    const task = owedTaskAtStage("impl-high-review");
    const node = new StageNode(task, "impl-high-review", "current", undefined);
    assert.match(String(node.description ?? ""), /Continuation owed/);
    const icon = node.iconPath as import("vscode").ThemeIcon;
    assert.strictEqual(icon.id, "history");
  });

  void it("appends the readiness label after the owed indicator rather than replacing it", () => {
    const task = owedTaskAtStage("impl-high-review");
    const readiness = { label: "6/10" };
    const node = new StageNode(task, "impl-high-review", "current", undefined, readiness);
    const description = String(node.description ?? "");
    assert.match(description, /Continuation owed/);
    assert.match(description, /6\/10/);
  });

  void it("does not show the owed indicator on a stage that is not current", () => {
    const task = owedTaskAtStage("impl-high-review");
    const node = new StageNode(task, "impl", "done", undefined);
    assert.doesNotMatch(String(node.description ?? ""), /Continuation owed/);
  });

  void it("suppresses the owed indicator on the current stage row while any operation for the task is running", () => {
    const task = owedTaskAtStage("impl-high-review");
    // A TASK-LEVEL op (stage: undefined, e.g. commit/push) deliberately, not
    // one scoped to "impl-high-review" itself — a same-stage op would already
    // take the pre-existing `isRunning` branch above the "current" switch
    // case, never reaching the code this test exists to cover. This proves
    // the broader "any operation anywhere for the task" gate
    // (describeOwedContinuationRowIndicatorV1's own contract, mirrored from
    // the task row) also applies here.
    const handle = taskOperations.begin(task.folderUri.fsPath, {
      label: "Committing and pushing",
      exclusive: true,
    });
    assert.ok(handle);
    try {
      const node = new StageNode(task, "impl-high-review", "current", undefined);
      assert.doesNotMatch(
        String(node.description ?? ""),
        /Continuation owed/,
        "must not show 'Continuation owed' while any operation is running for this task"
      );
    } finally {
      taskOperations.end(handle);
    }
  });
});

void describe("StageNode — waiting for you on the current stage row (v1 fixes 2, item 8)", () => {
  function taskAt(stage: TaskStage, overrides: Record<string, unknown> = {}): IncompleteTask {
    return {
      folderUri: vscode.Uri.file("/workspace/tasks/waiting-stage-task"),
      folderName: "waiting-stage-task",
      canonicalId: "/workspace/tasks/waiting-stage-task",
      progress: {
        currentStage: stage,
        status: "active",
        taskFolder: "waiting-stage-task",
        createdAt: "2026-08-25T00:00:00.000Z",
        updatedAt: "2026-08-25T00:00:00.000Z",
        ...overrides,
      },
    } as unknown as IncompleteTask;
  }

  void it("reads 'waiting for you' on a new task's current stage when the human acts next", () => {
    const node = new StageNode(taskAt("desc", { nextActor: "human" }), "desc", "current", undefined);
    assert.strictEqual(node.description, "waiting for you");
  });

  void it("keeps the row's own number and appends the posture (a review awaiting the user)", () => {
    const node = new StageNode(
      taskAt("impl-high-review", { nextActor: "human" }),
      "impl-high-review",
      "current",
      undefined,
      { label: "9/10" }
    );
    assert.strictEqual(node.description, "9/10 · waiting for you");
  });

  void it("says nothing extra for an unknown or automation next actor — absence is not a claim", () => {
    for (const nextActor of [undefined, "automation"]) {
      const node = new StageNode(taskAt("desc", { nextActor }), "desc", "current", undefined);
      assert.doesNotMatch(String(node.description ?? ""), /waiting for you/);
    }
  });

  void it("does not claim waiting while an operation is running for the task", () => {
    const task = taskAt("desc", { nextActor: "human" });
    const handle = taskOperations.begin(task.folderUri.fsPath, { label: "Committing and pushing", exclusive: true });
    assert.ok(handle);
    try {
      const node = new StageNode(task, "desc", "current", undefined);
      assert.doesNotMatch(String(node.description ?? ""), /waiting for you/);
    } finally {
      taskOperations.end(handle);
    }
  });
});

// bugs3 Step 12: a task whose saved status reads paused while a dispatched action holds it
// (Move on → Publish Checks) is shown as running everywhere the row speaks: the icon, the
// tooltip and the context value that gates Resume and Pause.
void describe("TaskNode — held action while the saved status reads paused (bugs3 Step 12)", () => {
  void it("a paused task with no held action keeps the pause presentation", () => {
    const node = new TaskNode(makePausedTask("publish"), false);
    assert.strictEqual((node.iconPath as import("vscode").ThemeIcon).id, "debug-pause");
    assert.match((node.tooltip as import("vscode").MarkdownString).value, /Paused/);
    assert.match(String(node.contextValue), /paused/);
  });

  void it("a held operation makes the icon, tooltip and context value say running, not paused", () => {
    const task = makePausedTask("publish");
    const handle = taskOperations.begin(task.folderUri.fsPath, { label: "Publish Checks", stage: "publish", exclusive: true });
    assert.ok(handle);
    try {
      const node = new TaskNode(task, false);
      assert.strictEqual((node.iconPath as import("vscode").ThemeIcon).id, "loading~spin");
      const tooltip = (node.tooltip as import("vscode").MarkdownString).value;
      assert.match(tooltip, /Running/);
      assert.match(tooltip, /Publish Checks/);
      assert.doesNotMatch(tooltip, /Paused/);
      assert.doesNotMatch(String(node.contextValue), /paused/, "Resume must not be offered beside a running action");
    } finally {
      taskOperations.end(handle);
    }
  });
});

