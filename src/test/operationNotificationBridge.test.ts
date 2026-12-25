/**
 * The centralized operation → terminal-Notifications-entry policy (contract
 * C1 / operationTaxonomy): every root operation leaves exactly one persistent
 * entry when it ends, children leave none, and chat-response kinds record
 * only failures/cancellations. terminalEntryFor is the pure policy;
 * installOperationNotificationBridge is the activation-time subscription that
 * routes it through the NotificationRouter surface.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  installOperationNotificationBridge,
  terminalEntryFor,
} from "../utils/operationNotificationBridge";
import {
  runTrackedOperation,
  TaskOperationSnapshot,
  TaskOperationState,
} from "../utils/taskOperations";
import {
  initNotificationRouter,
  deactivateNotificationRouter,
} from "../utils/notificationRouter";
import { OperationKind } from "../utils/operationTaxonomy";
import {
  forgetOperationTerminalOutcomeV1,
  readOperationTerminalOutcomeV1,
  recordOperationTerminalOutcomeV1,
} from "../utils/operationEndedLineV1";

function snap(overrides: {
  state: TaskOperationState;
  kind?: OperationKind;
  parentId?: string;
  detail?: string;
  modelId?: string;
  label?: string;
  taskName?: string;
  endReasonV1?: string;
}): TaskOperationSnapshot {
  return {
    id: "op-1",
    key: "/dev/task_1",
    label: overrides.label ?? "Review",
    taskName: overrides.taskName ?? "task_1",
    startedAt: 1,
    finishedAt: 2,
    exclusive: true,
    cancellable: false,
    state: overrides.state,
    kind: overrides.kind,
    parentId: overrides.parentId,
    detail: overrides.detail,
    modelId: overrides.modelId,
    waitingForUser: false,
    ...(overrides.endReasonV1 !== undefined ? { endReasonV1: overrides.endReasonV1 } : {}),
  };
}

void describe("terminalEntryFor (taxonomy policy)", () => {
  void it("records succeeded roots as info 'completed' entries", () => {
    const entry = terminalEntryFor(snap({ state: "succeeded", kind: "review" }));
    assert.deepEqual(entry, { message: "Review — \"task_1\": completed", level: "info", sourceOperationId: "op-1" });
  });

  void it("quotes the human display name in the rendered message, unquoted in the snapshot", () => {
    const source = snap({ state: "succeeded", kind: "review", taskName: "ff for 1 pt 2" });
    const entry = terminalEntryFor(source);
    assert.equal(entry?.message, 'Review — "ff for 1 pt 2": completed');
    // Quoting is a render-time decision only — the semantic taskName that
    // snapshots (and persisted entries) carry stays quote-free.
    assert.equal(source.taskName.includes('"'), false);
  });

  void it("never shows the raw folder default as the task name when no display name exists", () => {
    const entry = terminalEntryFor(snap({ state: "succeeded", kind: "review", taskName: "2026-08-14_task_3" }));
    assert.equal(entry?.message, 'Review — "Task 3 (2026-08-14)": completed');
  });

  void it("appends the settled live detail (e.g. iteration x/y, a created folder name)", () => {
    const entry = terminalEntryFor(
      snap({ state: "succeeded", kind: "fast-forward", label: "Fast Forward Review", detail: "iteration 3/5" })
    );
    assert.equal(entry?.message, "Fast Forward Review — \"task_1\": completed (iteration 3/5)");
  });

  void it("names the model that actually finished and its primary failure reason", () => {
    const entry = terminalEntryFor(snap({
      state: "succeeded",
      kind: "review",
      modelId: "claude-cli:sonnet@high",
      detail: "Backup used; primary: codex-cli:gpt-6-luna@high cliExit",
    }));
    assert.match(entry?.message ?? "", /model: sonnet@high \(Claude Code\)/);
    assert.match(entry?.message ?? "", /primary: codex-cli:gpt-6-luna@high cliExit/);
  });

  void it("chat1 Step 19: no end entry for a refusal or failure the command already reported", () => {
    const reported = { ...snap({ state: "refused", kind: "complete-task", label: "Complete Task", endReasonV1: "Commit & Push is running" }), reportedByCommandV1: true };
    assert.equal(terminalEntryFor(reported), undefined);
    assert.equal(terminalEntryFor({ ...reported, state: "failed" }), undefined);
    // The flag never hides a completion or a cancellation.
    assert.ok(terminalEntryFor({ ...reported, state: "succeeded" }));
    assert.ok(terminalEntryFor({ ...reported, state: "cancelled" }));
  });

  void it("chat1 Step 5: a failed or refused end entry says why, so none reads just 'failed'", () => {
    const failed = terminalEntryFor(
      snap({ state: "failed", kind: "generate-plan", label: "Generate Plan", endReasonV1: "the model returned nothing." })
    );
    assert.equal(failed?.message, 'Generate Plan — "task_1": failed: the model returned nothing');
    const refused = terminalEntryFor(
      snap({ state: "refused", kind: "apply-review", label: "Apply Review", endReasonV1: "Commit & Push is still running" })
    );
    assert.equal(refused?.message, 'Apply Review — "task_1": refused — nothing was started: Commit & Push is still running');
    // A cancelled or completed operation keeps its own wording; a failure with no recorded reason is unchanged.
    assert.equal(
      terminalEntryFor(snap({ state: "failed", kind: "generate-plan", label: "Generate Plan" }))?.message,
      'Generate Plan — "task_1": failed'
    );
    assert.equal(
      terminalEntryFor(snap({ state: "succeeded", kind: "review", endReasonV1: "ignored" }))?.message,
      'Review — "task_1": completed'
    );
  });

  void it("records failed roots as error entries", () => {
    const entry = terminalEntryFor(snap({ state: "failed", kind: "generate-plan", label: "Generate Plan" }));
    assert.deepEqual(entry, { message: "Generate Plan — \"task_1\": failed", level: "error", sourceOperationId: "op-1" });
  });

  void it("records cancelled roots as warnings and drops the transient 'cancelling…' detail", () => {
    const entry = terminalEntryFor(snap({ state: "cancelled", kind: "review", detail: "cancelling…" }));
    assert.deepEqual(entry, { message: "Review — \"task_1\": cancelled", level: "warning", sourceOperationId: "op-1" });
  });

  void it("records instant mutations (terminal-always) on success", () => {
    const entry = terminalEntryFor(
      snap({ state: "succeeded", kind: "pause-task", label: "Pause Task" })
    );
    assert.deepEqual(entry, { message: "Pause Task — \"task_1\": completed", level: "info", sourceOperationId: "op-1" });
  });

  void it("skips chat-response successes (terminal-on-failure-only) but records their failures", () => {
    assert.equal(terminalEntryFor(snap({ state: "succeeded", kind: "chat-send", label: "Chat" })), undefined);
    const failed = terminalEntryFor(snap({ state: "failed", kind: "chat-send", label: "Chat" }));
    assert.deepEqual(failed, { message: "Chat — \"task_1\": failed", level: "error", sourceOperationId: "op-1" });
  });

  void it("never records child operations — the root's entry covers the composite", () => {
    assert.equal(
      terminalEntryFor(snap({ state: "succeeded", kind: "apply-review", parentId: "op-0" })),
      undefined
    );
    assert.equal(
      terminalEntryFor(snap({ state: "failed", kind: "apply-review", parentId: "op-0" })),
      undefined
    );
  });

  void it("records kind-less roots (defensive default: nothing disappears silently)", () => {
    const entry = terminalEntryFor(snap({ state: "succeeded" }));
    assert.equal(entry?.level, "info");
  });

  void it("passes through resultTargetUri (D11) when the snapshot carries one", () => {
    const withTarget = terminalEntryFor({
      ...snap({ state: "succeeded", kind: "generate-plan", label: "Generate Plan" }),
      resultTargetUri: "file:///dev/task_1/runs/001-plan.md",
    });
    assert.equal(withTarget?.resultTargetUri, "file:///dev/task_1/runs/001-plan.md");
  });

  void it("omits resultTargetUri entirely (no stray undefined key) when the snapshot has none", () => {
    const entry = terminalEntryFor(snap({ state: "succeeded", kind: "generate-plan" }));
    assert.equal("resultTargetUri" in (entry ?? {}), false);
  });
});

void describe("installOperationNotificationBridge (activation subscription)", () => {
  void it("routes real runTrackedOperation terminal states into the router surface", async () => {
    const captured: Array<{ message: string; level: string }> = [];
    initNotificationRouter({
      addEntry(message, level) {
        captured.push({ message, level });
      },
    });
    const bridge = installOperationNotificationBridge();
    const folder = `/dev/bridge_task_${Math.floor(Math.random() * 1e9)}`;

    try {
      await runTrackedOperation(
        folder,
        { label: "Pause Task", taskName: "bridge_task", kind: "pause-task" },
        () => Promise.resolve()
      );
      await runTrackedOperation(
        folder,
        { label: "Generate Plan", taskName: "bridge_task", kind: "generate-plan" },
        () => Promise.reject(new Error("provider exploded"))
      ).catch(() => undefined);

      assert.deepEqual(captured, [
        { message: "Pause Task — \"bridge_task\": completed", level: "info" },
        { message: "Generate Plan — \"bridge_task\": failed", level: "error" },
      ]);
    } finally {
      bridge.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("records an operation that declined to start as refused — never 'completed' (v1 fixes 2, step 11)", async () => {
    const captured: Array<{ message: string; level: string }> = [];
    initNotificationRouter({
      addEntry(message, level) {
        captured.push({ message, level });
      },
    });
    const bridge = installOperationNotificationBridge();
    const folder = `/dev/bridge_refused_${Math.floor(Math.random() * 1e9)}`;

    try {
      const refused = await runTrackedOperation(
        folder,
        { label: "Apply Review", taskName: "bridge_task", kind: "apply-review", refusedWhenFalse: true },
        () => Promise.resolve(false)
      );
      const dispatched = await runTrackedOperation(
        folder,
        { label: "Apply Review", taskName: "bridge_task", kind: "apply-review", refusedWhenFalse: true },
        () => Promise.resolve(true)
      );

      assert.equal(refused, false);
      assert.equal(dispatched, true);
      assert.deepEqual(captured, [
        { message: "Apply Review — \"bridge_task\": refused — nothing was started", level: "warning" },
        { message: "Apply Review — \"bridge_task\": completed", level: "info" },
      ]);
    } finally {
      bridge.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("keeps a chained re-review backup reason on the root terminal notification", async () => {
    const captured: Array<{ message: string; level: string }> = [];
    initNotificationRouter({
      addEntry(message, level) {
        captured.push({ message, level });
      },
    });
    const bridge = installOperationNotificationBridge();
    const folder = `/dev/bridge_child_backup_${Math.floor(Math.random() * 1e9)}`;

    try {
      await runTrackedOperation(
        folder,
        { label: "Apply Review", taskName: "bridge_task", kind: "apply-review" },
        async (root) => {
          await runTrackedOperation(
            folder,
            { parent: root, label: "Re-review", taskName: "bridge_task", kind: "review" },
            (child) => {
              child.setModel?.("codex-cli:gpt-6-luna@high");
              const reason = "Backup used: codex-cli:gpt-6-luna@high; primary: kimi-cli:kimi-k3 cliExit.1";
              child.report(reason);
              child.reportRootDetail?.(reason);
              return Promise.resolve();
            }
          );
        }
      );

      assert.equal(captured.length, 1);
      assert.match(captured[0]?.message ?? "", /model: gpt-6-luna@high \(OpenAI Codex\)/);
      assert.match(captured[0]?.message ?? "", /primary: kimi-cli:kimi-k3 cliExit\.1/);
    } finally {
      bridge.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("an operation without refusedWhenFalse still completes when its callback resolves false", async () => {
    const captured: Array<{ message: string; level: string }> = [];
    initNotificationRouter({
      addEntry(message, level) {
        captured.push({ message, level });
      },
    });
    const bridge = installOperationNotificationBridge();
    const folder = `/dev/bridge_plain_${Math.floor(Math.random() * 1e9)}`;
    try {
      await runTrackedOperation(
        folder,
        { label: "Pause Task", taskName: "bridge_task", kind: "pause-task" },
        () => Promise.resolve(false)
      );
      assert.deepEqual(captured, [{ message: "Pause Task — \"bridge_task\": completed", level: "info" }]);
    } finally {
      bridge.dispose();
      deactivateNotificationRouter();
    }
  });
});

void describe("a stopped run's end entry (v1f4 item 5)", () => {
  const fastForward = (): TaskOperationSnapshot =>
    snap({ state: "succeeded", kind: "fast-forward", label: "Fast Forward Review" });

  void it("says 'stopped' with the reason, as a warning, without taking the record", () => {
    recordOperationTerminalOutcomeV1("op-1", { state: "stopped", reason: "Fast Forward is waiting for your answer." });
    try {
      const entry = terminalEntryFor(fastForward());
      assert.equal(entry?.message, 'Fast Forward Review — "task_1": stopped: Fast Forward is waiting for your answer');
      assert.equal(entry?.level, "warning");
      assert.equal(readOperationTerminalOutcomeV1("op-1")?.state, "stopped");
    } finally {
      forgetOperationTerminalOutcomeV1("op-1");
    }
  });

  void it("still says 'completed' for a successful run", () => {
    recordOperationTerminalOutcomeV1("op-1", { state: "succeeded", reason: "clean review" });
    try {
      const entry = terminalEntryFor(fastForward());
      assert.equal(entry?.message, 'Fast Forward Review — "task_1": completed');
      assert.equal(entry?.level, "info");
    } finally {
      forgetOperationTerminalOutcomeV1("op-1");
    }
  });
});
