/**
 * Coverage for PART 2 of "Replace hidden notification decision buttons with
 * explained, selectable decisions" — Chat With AI rendering and dispatch of
 * `WorkflowDecisionV1` records:
 *
 *  - render() surfaces a task/stage's pending decisions in the posted "state"
 *    message, scoped to the exact task + stage (a decision for a different
 *    task, a different stage of the same task, or posted while the global
 *    assistant is open must never appear).
 *  - The webview's single `resolveWorkflowDecision` message resolves the
 *    record in the store FIRST, then dispatches the chosen option's command
 *    effect exactly once; a `doNothing` option resolves without dispatching
 *    anything.
 *  - A second resolve of an already-settled decision is reported as
 *    informational ("already submitted"), never as a warning/error, and does
 *    not dispatch the command a second time (task: "an already-answered
 *    decision is not an error").
 *  - `notifyPendingWorkflowDecision` posts a single "Review decision in Chat"
 *    action that routes to `vs-code-ai-helper.openWorkflowDecision`, never
 *    itself carrying the decision's options.
 *
 * Also covers PART 4 of "Actionable Hand-offs: one contract, nine surfaces" —
 * the rendered chat state must be DERIVED from persisted state plus the live
 * in-flight registry, never a stale posture left over from an earlier render:
 *
 *  - Resolving a decision (doNothing or command) is acknowledged directly in
 *    the transcript, since the decision card itself simply disappears
 *    otherwise — indistinguishable from the click being lost.
 *  - A `question` message that has already been superseded by a later reply
 *    never renders as "awaiting your answer" again, even though its
 *    persisted `pending` flag is never rewritten (module comment on
 *    `ChatMessage.pending`).
 *  - `waitingForUser` AND the view badge are both tied to an actual in-flight
 *    task operation and nothing else — each goes true/set only while a live
 *    operation justifies it and clears the moment it ends. A
 *    persisted-but-not-live open question/interaction/decision is real and
 *    still renders its content and answer controls unconditionally, but does
 *    not by itself assert either active-posture claim (round 5, 2026-08-22:
 *    the badge was the last of them still keyed off persisted-only state
 *    after the banner was fixed in round 4).
 *  - Run-status text ("a round is running", "Running Implementation since
 *    …") is never posted to the chat panel at all — that belongs to the
 *    Tasks pane, the Notifications pane, and the status bar, not chat.
 *  - The rendered entry count always equals the persisted transcript length
 *    (no entry is ever synthesized or silently dropped).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";
import * as vscode from "vscode";
import { configureEnsembleHostRoleForTestV1 } from "../state/hostRoleV1";

import {
  ChatInteractionServiceResultV1,
  ChatInteractionServicesV1,
  ChatTarget,
  ChatViewProvider,
  DISMISS_DECISION_OPTION_ID_V1,
  notifyPendingWorkflowDecision,
} from "../views/chatView";
import { buildMoveOnSummaryV1 } from "../utils/moveOnSummaryV1";
import { CreateWorkflowDecisionInputV1, WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { TASK_PROGRESS_FILENAME, TaskProgress } from "../types/taskProgress";
import { acquireWorkAdmissionV1 } from "../state/workAdmissionV1";
import { patchTaskProgressStrictV1 } from "../services/taskProgressWriterV1";
import { taskOperations } from "../utils/taskOperations";
import {
  applyReviewerVerifiedTicksConfirmedV1,
  postApplyReviewerVerifiedTicksDecisionV1,
} from "../commands/applyReviewerVerifiedTicks";
import {
  applyReconciliationReviewVerifiedTicksConfirmedV1,
  postReconcilePlanChecklistDecisionV1,
} from "../commands/reconcilePlanChecklist";
import { TaskInventory } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { makeOwnedTaskFolder, bindingIdForOwnedFolder, fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";
import { initNotificationRouter, deactivateNotificationRouter, StatusSurface } from "../utils/notificationRouter";
import {
  LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
  readChatDocumentIdentityV1,
  readChatHistory,
  readChatInteractions,
  writeChatHistory,
} from "../utils/chatHistoryStore";
import * as chatHistoryStoreModule from "../utils/chatHistoryStore";
import * as effectiveReviewProgressModule from "../utils/effectiveReviewProgress";
import { StructuredAnswerV1, StructuredQuestionV1 } from "../types/structuredQuestionV1";
import { formatDisplayTimestampPairV1 } from "../utils/timeFormat";
import { GLOBAL_ASSISTANT_CANONICAL_ID } from "../utils/chatHistoryConstants";
import { AI_MODELS_NOT_OPENED_MESSAGE_V1, revealSettingsView } from "../commands/configureStepModels";
import type { SettingsViewProvider } from "../views/settingsView";

const QUESTIONS: readonly StructuredQuestionV1[] = [
  {
    questionId: "scope",
    kind: "singleChoice",
    prompt: "Which artifact?",
    required: true,
    options: [
      { optionId: "plan", label: "plan.md" },
      { optionId: "task", label: "task.md" },
    ],
  },
];

const VALID_ANSWERS: readonly StructuredAnswerV1[] = [
  { questionId: "scope", kind: "singleChoice", state: "answered", selectedOptionId: "plan" },
];

interface CapturedNotification {
  message: string;
  level: "info" | "warning" | "error";
  actionCommand?: { command: string; title: string; args?: unknown[] };
}

function installNotificationRouterCapture(): { entries: CapturedNotification[]; restore: () => void } {
  const entries: CapturedNotification[] = [];
  const stub: StatusSurface = {
    addEntry: (message, level, _filePath, _resultTargetUri, _sourceOperationId, actionCommand): void => {
      entries.push({ message, level, actionCommand });
    },
  };
  initNotificationRouter(stub);
  return { entries, restore: (): void => deactivateNotificationRouter() };
}

function installExecuteCommandCapture(resolveValue: unknown = undefined): {
  calls: Array<{ id: string; args: unknown[] }>;
  restore: () => void;
} {
  const commandsObj = vscode.commands as unknown as {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  const orig = commandsObj._executeCommandOverride;
  const calls: Array<{ id: string; args: unknown[] }> = [];
  commandsObj._executeCommandOverride = (id: string, ...args: unknown[]): Promise<unknown> => {
    calls.push({ id, args });
    return Promise.resolve(resolveValue);
  };
  return {
    calls,
    restore: (): void => {
      commandsObj._executeCommandOverride = orig;
    },
  };
}

/**
 * The test stub's `workspace.fs.readFile` is unimplemented by default (every
 * read fails closed, harmlessly, for suites that don't need real content).
 * The staleness-reconciliation tests below need `deriveApplicableVerifiedTicksV1`
 * (called from `chatView.ts`'s render path) to actually read plan-final.md and
 * the review artifact off real disk, so they can distinguish "still
 * applicable" from "already ticked" — without this, every read would fail and
 * every decision would look indistinguishable from "cannot tell".
 */
function installRealFs(): { restore: () => void } {
  const fsRecord = vscode.workspace.fs as unknown as Record<string, unknown>;
  const original = fsRecord.readFile;
  fsRecord.readFile = async (uri: vscode.Uri): Promise<Uint8Array> =>
    new TextEncoder().encode(await fs.promises.readFile(uri.fsPath, "utf8"));
  return {
    restore: (): void => {
      fsRecord.readFile = original;
    },
  };
}

function makeMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue?: T): T => (store.has(key) ? (store.get(key) as T) : (defaultValue as T)),
    update: (key: string, value: unknown): Promise<void> => {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
      return Promise.resolve();
    },
    keys: (): readonly string[] => [...store.keys()],
  } as unknown as vscode.Memento;
}

function makeFolder(): string {
  return makeOwnedTaskFolder("ensemble-chat-workflow-decision-").folder;
}

interface FakeWebviewView {
  readonly view: vscode.WebviewView;
  readonly posted: Array<Record<string, unknown>>;
  send(message: unknown): Promise<void>;
}

function makeFakeWebviewView(): FakeWebviewView {
  let handler: ((message: unknown) => unknown) | undefined;
  const posted: Array<Record<string, unknown>> = [];
  const webview = {
    options: {},
    html: "",
    postMessage: (msg: Record<string, unknown>): Promise<boolean> => {
      posted.push(msg);
      return Promise.resolve(true);
    },
    onDidReceiveMessage: (cb: (message: unknown) => unknown): vscode.Disposable => {
      handler = cb;
      return { dispose: (): void => undefined };
    },
  };
  const view = {
    webview,
    visible: true,
    onDidChangeVisibility: (): vscode.Disposable => ({ dispose: (): void => undefined }),
  } as unknown as vscode.WebviewView;
  return {
    view,
    posted,
    send: async (message: unknown): Promise<void> => {
      await handler?.(message);
    },
  };
}

function decisionInput(
  canonicalId: string,
  overrides: Partial<CreateWorkflowDecisionInputV1> = {}
): CreateWorkflowDecisionInputV1 {
  return {
    decisionId: "decision-1",
    decisionKey: "exampleDecision",
    taskCanonicalId: canonicalId,
    stage: "impl",
    whatHappened: "The scheduled round finished and the summary was rejected.",
    whyUserNeeded: "The system cannot tell whether to retry or restore the prior round.",
    options: [
      {
        optionId: "doIt",
        label: "Do it",
        consequence: "Applies the change immediately.",
        resumeKind: "unpause",
        effect: { kind: "command", command: "ensemble.doIt", args: ["arg1"] },
      },
    ],
    recommendation: { kind: "option", optionId: "doIt", reasoning: "It is safe and reversible." },
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function lastDecisions(fake: FakeWebviewView): readonly WorkflowDecisionV1[] {
  const lastState = fake.posted.filter((m) => m.type === "state").pop();
  return (lastState?.decisions as readonly WorkflowDecisionV1[] | undefined) ?? [];
}

/**
 * `open()` deliberately fires `render()` without awaiting it (matches
 * production — the panel focus command must not block on a full transcript
 * read/render), so a "state" message is not guaranteed to have posted the
 * instant `open()` resolves. Poll briefly instead of asserting on a race.
 */
async function waitForStateMessage(fake: FakeWebviewView): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (fake.posted.some((m) => m.type === "state")) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function lastState(fake: FakeWebviewView): Record<string, unknown> | undefined {
  return fake.posted.filter((m) => m.type === "state").pop();
}

/**
 * chat1 Steps 2 and 3: acknowledgements such as "Recorded: …", "Dismissed …" and "Withdrawn: …" are
 * status lines. They are stored in `chat-v1.json` tagged `outcome` (or `activity`), logged to
 * Notifications, and not posted to the panel as transcript entries; read them from the store.
 */
async function storedStatusLines(folder: string): Promise<Array<{ role: string; text: string; kind?: string }>> {
  return (await readChatHistory(folder)).filter((entry) => entry.kind === "outcome" || entry.kind === "activity");
}

/** Polls for a condition against the most recently posted "state" message —
 * state re-renders asynchronously via `taskOperations.onDidChange` ->
 * `render()`, not synchronously with `taskOperations.begin`/`end`. */
async function waitForState(fake: FakeWebviewView, predicate: (state: Record<string, unknown>) => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const state = lastState(fake);
    if (state && predicate(state)) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("timed out waiting for the expected state");
}

/**
 * Deterministically tracks every `render()` call a `ChatViewProvider`
 * instance makes — both the direct, un-coalesced calls (`open()`,
 * `resolveWebviewView`'s "ready" handler) and the ones
 * `scheduleReactiveRenderV1`'s coalescing loop drives (RC2 item 11, Steps
 * 43-44) — by shadowing the instance's own `render` with a wrapper that
 * keeps every in-flight call's promise, the same "reach into the instance"
 * technique the own-write coalescing tests below use directly on
 * `ChatViewProviderOwnWriteInternalsV1`.
 *
 * `settle()` waits for every render that either already started OR is still
 * one `taskOperations.onDidChange` fire away from starting. That fire is
 * itself coalesced through `queueMicrotask`, not a real timer
 * (`TaskOperationRegistry.triggerChange`) — so `ChatViewProvider`'s render
 * coalescing has no timer, real or mocked, for a caller to advance; letting
 * a queued microtask actually run (`flushMicrotasksV1`) is the deterministic
 * equivalent for this specific coalescing path. This replaces waiting on
 * wall-clock quiescence (a fixed "quiet window" can never prove a render
 * will not still land after the window closes, and either wastes time or,
 * under load, misattributes a late render to the wrong action) with the
 * real completion of the actual promises involved, so it takes exactly as
 * long as the pending work does — no more, no less — and cannot be flaky
 * under load.
 */
interface ChatViewProviderRenderTrackerInternalsV1 {
  render(): Promise<void>;
}

function flushMicrotasksV1(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(resolve));
}

function installRenderTrackerV1(provider: ChatViewProvider): { settle(): Promise<void> } {
  const internals = provider as unknown as ChatViewProviderRenderTrackerInternalsV1;
  const originalRender = internals.render.bind(internals);
  let pending: Promise<void>[] = [];
  internals.render = (): Promise<void> => {
    const result = originalRender();
    pending.push(result);
    return result;
  };
  return {
    settle: async (): Promise<void> => {
      for (;;) {
        // A taskOperations.onDidChange fire queued just before this call
        // (every begin/reportActivity/report/end call queues one) may not
        // have run yet — let it run: if it calls scheduleReactiveRenderV1,
        // that pushes a new render() call onto `pending` synchronously.
        await flushMicrotasksV1();
        const batch = pending;
        pending = [];
        if (batch.length === 0) return;
        await Promise.allSettled(batch);
      }
    },
  };
}

void describe("Chat With AI — no run-status is posted to the chat panel", () => {
  void it("a posted state for a running impl-stage round carries no busyText/busyDetail/schedulingPostureLine field", async () => {
    // Run status ("a round is running", "Running Implementation since …")
    // belongs to the Tasks pane, the Notifications pane, and the status bar
    // — never chat. This proves the posted "state" message itself carries
    // none of the fields that used to drive that text, even while a live,
    // ordinarily-busy (non-waiting) operation is running.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    let op: ReturnType<typeof taskOperations.begin> = null;
    try {
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      const postedBefore = fake.posted.filter((m) => m.type === "state").length;

      op = taskOperations.begin(folder, { label: "Doing work", stage: "impl" });
      assert.ok(op, "expected the exclusive operation lock to be acquired");
      await waitForState(fake, () => fake.posted.filter((m) => m.type === "state").length > postedBefore);

      const state = lastState(fake) ?? {};
      // `busy`/`busyLabel` remain only to disable Send (RC3 item 8); they
      // are not shown as run status.
      assert.equal(state.busy, true, "busy still drives the disabled Send button (RC3 item 8)");
      assert.equal(Object.prototype.hasOwnProperty.call(state, "busyText"), false, "no busyText field");
      assert.equal(Object.prototype.hasOwnProperty.call(state, "busyDetail"), false, "no busyDetail field");
      assert.equal(
        Object.prototype.hasOwnProperty.call(state, "schedulingPostureLine"),
        false,
        "no schedulingPostureLine field"
      );
      assert.equal(state.waitingForUser, false, "a live, non-waiting operation must not assert waitingForUser");
    } finally {
      if (op) taskOperations.end(op);
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

void describe("Chat With AI — WorkflowDecisionV1 rendering and dispatch", () => {
  void it("render() surfaces a pending decision for its exact task and stage", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      const posted = await provider.workflowDecisionStore.post(decisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake);
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]!.decisionId, "decision-1");

      // The card carries the same copy/time affordances as a regular message.
      const card = decisions[0] as unknown as { atLabel: string; atTitle: string; copyText: string };
      assert.ok(card.atLabel.length > 0, "a valid createdAt yields a time label");
      assert.ok(card.atTitle.length > 0);
      assert.match(card.copyText, /^(Decision needed|Optional)\n/);
      assert.doesNotMatch(`${card.atLabel}${card.atTitle}`, /Invalid|NaN/);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  // The store refuses an unparsable `createdAt` on post, so these cases damage
  // the persisted record (workspaceState) and the chat file after the fact —
  // the only way such a card can reach render() — and assert what is posted.
  async function postedDecisionTimeFor(options: {
    createdAt: string;
    anchorAt?: string;
  }): Promise<{ atLabel: string; atTitle: string }> {
    const folder = makeFolder();
    const memento = makeMemento();
    const provider = new ChatViewProvider(memento);
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      const posted = await provider.workflowDecisionStore.post(decisionInput(folder));
      assert.equal(posted.ok, true);
      const stored = memento.get<WorkflowDecisionV1[]>("workflowDecisions", []);
      await memento.update(
        "workflowDecisions",
        stored.map((d) => ({ ...d, createdAt: options.createdAt }))
      );
      if (options.anchorAt !== undefined) {
        await writeChatHistory(
          folder,
          [
            {
              role: "assistant",
              text: "Decision needed",
              stage: "impl",
              at: options.anchorAt,
              decisionId: "decision-1",
            },
          ],
          folder
        );
      }

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake);
      assert.equal(decisions.length, 1);
      const card = decisions[0] as unknown as { atLabel: string; atTitle: string; copyText: string };
      assert.match(card.copyText, /^(Decision needed|Optional)\n/);
      assert.doesNotMatch(`${card.atLabel}${card.atTitle}`, /Invalid|NaN/);
      return { atLabel: card.atLabel, atTitle: card.atTitle };
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  }

  /** Post the given stored cards and chat lines, open the stage and return what reaches the page. */
  async function postedChat(
    cards: ReadonlyArray<Partial<CreateWorkflowDecisionInputV1> & { decisionId: string }>,
    withdrawn: readonly string[],
    history: (folder: string) => Parameters<typeof writeChatHistory>[1]
  ): Promise<{ timeline: unknown; entries: unknown }> {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      for (const card of cards) {
        assert.equal((await provider.workflowDecisionStore.post(decisionInput(folder, card))).ok, true);
        if (withdrawn.includes(card.decisionId)) {
          await provider.workflowDecisionStore.withdraw(card.decisionId, "replaced");
        }
      }
      await writeChatHistory(folder, history(folder), folder);
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      const state = lastState(fake)!;
      return { timeline: state.timeline, entries: state.entries };
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  }

  const anchorLine = (decisionId: string, text: string, at: string) => ({
    role: "assistant" as const,
    kind: "decision" as const,
    text: `Decision raised: ${text}`,
    stage: "impl" as const,
    at,
    decisionId,
  });

  void it("never posts the anchor of a withdrawn card that a newer one replaced", async () => {
    const posted = await postedChat(
      [
        { decisionId: "old", createdAt: "2026-02-20T08:00:00.000Z", whatHappened: "The old wording." },
        { decisionId: "new", createdAt: "2026-02-20T09:00:00.000Z", whatHappened: "The new wording." },
      ],
      ["old"],
      () => [
        anchorLine("old", "The old wording.", "2026-02-20T08:00:00.000Z"),
        anchorLine("new", "The new wording.", "2026-02-20T09:00:00.000Z"),
      ]
    );
    assert.deepEqual(posted.entries, []);
    assert.doesNotMatch(JSON.stringify(posted.timeline), /Decision raised|The old wording/);
  });

  void it("posts each plan deviation's text once: in its card", async () => {
    const first = "Step 24 was built in a different place than the plan says, inside the parser module.";
    const second = "Step 22 keeps the older cleanup behaviour instead of the one the plan describes here.";
    const posted = await postedChat(
      [
        { decisionId: "d1", decisionKey: "ownerPlanDecision:plan-deviation-1", whatHappened: first },
        { decisionId: "d2", decisionKey: "ownerPlanDecision:plan-deviation-2", whatHappened: second },
      ],
      [],
      () => {
        const now = new Date().toISOString();
        return [
          anchorLine("d1", first, now),
          anchorLine("d2", second, now),
          {
            role: "assistant",
            text: `Apply Review completed with plan deviation(s): ${first}; ${second}. Decision card(s) raised for owner approval.`,
            stage: "impl",
            at: now,
          },
        ];
      }
    );
    const timeline = posted.timeline as Array<{
      type: string;
      value: { whatHappened?: string; card?: { shortTitle?: string }; lines?: Array<{ text: string }> };
    }>;
    const cards = timeline.filter((item) => item.type === "decision");
    assert.deepEqual(cards.map((item) => item.value.whatHappened), [first, second]);
    assert.equal(cards[0]!.value.card?.shortTitle, "Plan deviation reported by round");
    const elsewhere = JSON.stringify(timeline.filter((item) => item.type !== "decision"));
    assert.doesNotMatch(elsewhere, /Step 24|Step 22/);
    assert.match(elsewhere, /Apply Review completed · 2 decisions below/);
    assert.deepEqual(posted.entries, []);
  });

  void it("an unparsable createdAt with no anchoring message posts empty time labels", async () => {
    const time = await postedDecisionTimeFor({ createdAt: "not-a-date" });
    assert.deepEqual(time, { atLabel: "", atTitle: "" });
  });

  void it("an unparsable anchor message time falls back to the decision's createdAt", async () => {
    const createdAt = "2026-01-15T10:30:00.000Z";
    const time = await postedDecisionTimeFor({ createdAt, anchorAt: "not-a-date" });
    assert.deepEqual(time, formatDisplayTimestampPairV1(createdAt));
    assert.notEqual(time.atLabel, "");
  });

  void it("an unparsable createdAt AND anchor message time post empty time labels", async () => {
    const time = await postedDecisionTimeFor({ createdAt: "not-a-date", anchorAt: "also-not-a-date" });
    assert.deepEqual(time, { atLabel: "", atTitle: "" });
  });

  void it("a valid anchor message time wins over createdAt", async () => {
    const anchorAt = "2026-02-20T08:15:00.000Z";
    const time = await postedDecisionTimeFor({ createdAt: "2026-01-15T10:30:00.000Z", anchorAt });
    assert.deepEqual(time, formatDisplayTimestampPairV1(anchorAt));
  });

  void it("the store refuses an unparsable createdAt on post", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    try {
      const posted = await provider.workflowDecisionStore.post(decisionInput(folder, { createdAt: "not-a-date" }));
      assert.equal(posted.ok, false);
    } finally {
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("render() excludes a decision posted for a different stage of the same task", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder, { stage: "impl-high-review" }));

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      assert.equal(lastDecisions(fake).length, 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("render() excludes task decisions when the global assistant is open", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl", kind: "global" });
      await waitForStateMessage(fake);

      assert.equal(lastDecisions(fake).length, 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("renders and resolves a Global Assistant task-selection decision in global chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(GLOBAL_ASSISTANT_CANONICAL_ID, {
          decisionId: "global-task-selection",
          decisionKey: "selectTaskForStageChange",
          stage: "desc",
          options: [
            {
              optionId: "task-0",
              label: "Choose task one",
              consequence: "Set the selected task's stage.",
              resumeKind: "unpause",
              effect: {
                kind: "command",
                command: "vs-code-ai-helper.setTaskStage",
                args: [{ canonicalId: folder, stage: "impl", expectedSourceStage: "desc" }],
              },
            },
          ],
          recommendation: { kind: "none", reasoning: "The task is a personal choice." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({
        canonicalId: GLOBAL_ASSISTANT_CANONICAL_ID,
        taskFolderPath: folder,
        stage: "desc",
        taskName: "Global Assistant",
        kind: "global",
      });
      await waitForStateMessage(fake);
      assert.equal(lastDecisions(fake).length, 1);
      cmds.calls.length = 0;

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "global-task-selection", optionId: "task-0" });

      assert.deepEqual(cmds.calls, [
        {
          id: "vs-code-ai-helper.setTaskStage",
          args: [{ canonicalId: folder, stage: "impl", expectedSourceStage: "desc" }],
        },
      ]);
      assert.equal(lastDecisions(fake).length, 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  // Task "Actionable Hand-offs" PART 5: a decision that supplies `gating`
  // must render its real content, distinguishable from one that does not.
  void it("render() carries a decision's own gating claim through to the posted state", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          gating: { holdsTaskPaused: true, unblocksProgress: true, detail: "Resolving this resumes the paused task." },
        })
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake) as unknown as Array<{
        gatingLine?: string;
        isGating?: boolean;
      }>;
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]!.isGating, true);
      assert.match(decisions[0]!.gatingLine ?? "", /Resolving this resumes the paused task\./);
      assert.doesNotMatch(decisions[0]!.gatingLine ?? "", /not recorded/i);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("render() falls back to an explicit 'not recorded' gating line for a decision that omits it", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake) as unknown as Array<{
        gatingLine?: string;
        isGating?: boolean;
      }>;
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]!.isGating, false);
      assert.match(decisions[0]!.gatingLine ?? "", /not recorded — unknown/i);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolveWorkflowDecision dispatches the chosen option's command exactly once and clears the pending card", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      assert.equal(lastDecisions(fake).length, 1, "expected the decision to render before resolving it");
      cmds.calls.length = 0; // drop the focus-command call `open()` itself issues

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      assert.deepEqual(cmds.calls, [{ id: "ensemble.doIt", args: ["arg1"] }]);
      assert.equal(lastDecisions(fake).length, 0, "a resolved decision must no longer render as pending");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("selecting the exhausted type-check recovery option dispatches one resume-and-implementation command with its errors", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const errors = "src/rejected.ts(1,1): error TS2304: Cannot find name 'x'.";
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionKey: "implementationTypeCheckFailed",
          options: [
            {
              optionId: "runImplementationFix",
              label: "Run another Implementation round to fix the build",
              consequence: "Starts an Implementation round with the reported errors in its prompt.",
              resumeKind: "continue",
              effect: {
                kind: "command",
                command: "vs-code-ai-helper.resumeAndDispatchImplementation",
                args: [{ taskFolderPath: folder, implementationTypeCheckErrorsV1: errors }],
              },
            },
          ],
          recommendation: {
            kind: "option",
            optionId: "runImplementationFix",
            reasoning: "The reported build errors need to be cleared before review can continue.",
          },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      cmds.calls.length = 0;

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "runImplementationFix" });

      assert.deepEqual(cmds.calls, [
        {
          id: "vs-code-ai-helper.resumeAndDispatchImplementation",
          args: [{ taskFolderPath: folder, implementationTypeCheckErrorsV1: errors }],
        },
      ]);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolveWorkflowDecision resolves a doNothing option without dispatching any command", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          options: [
            {
              optionId: "wait",
              label: "Wait",
              consequence: "Leaves the round as-is; nothing changes.",
              resumeKind: "unpause",
              effect: { kind: "doNothing" },
            },
          ],
          recommendation: { kind: "option", optionId: "wait", reasoning: "Nothing needs to happen yet." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      cmds.calls.length = 0; // drop the focus-command call `open()` itself issues

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "wait" });

      assert.deepEqual(cmds.calls, [], "a doNothing option must never dispatch a command");
      assert.equal(lastDecisions(fake).length, 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a second resolve of an already-settled decision is informational, not an error, and does not re-dispatch", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      cmds.calls.length = 0; // drop the focus-command call `open()` itself issues

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });
      notify.entries.length = 0;
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      assert.deepEqual(cmds.calls, [{ id: "ensemble.doIt", args: ["arg1"] }], "must dispatch exactly once total");
      assert.equal(notify.entries.length, 1);
      assert.equal(notify.entries[0]!.level, "info", "an already-settled decision must not read as a failure");
      assert.match(notify.entries[0]!.message, /already submitted/i);

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const ack = entries.find((e) => e.role === "assistant" && /already submitted/i.test(e.text));
      assert.ok(
        ack,
        "an already-settled race outcome must leave a transcript trace, not only a NotificationRouter entry"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving a decision that no longer exists is acknowledged in the transcript, not only notified", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "no-such-decision", optionId: "doIt" });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const ack = entries.find((e) => e.role === "assistant" && /no longer pending/i.test(e.text));
      assert.ok(ack, "a missing decision must leave a transcript trace, not only a NotificationRouter entry");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving a decision with an unknown option is acknowledged in the transcript as declined", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "no-such-option" });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const ack = entries.find((e) => e.role === "assistant" && /Could not record your choice/.test(e.text));
      assert.ok(ack, "a rejected option choice must leave a transcript trace, not only a NotificationRouter entry");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("notifyPendingWorkflowDecision posts a single 'Review decision in Chat' action, not the options themselves", () => {
    const folder = makeFolder();
    const notify = installNotificationRouterCapture();
    try {
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl", taskName: "My Task" };
      const decision: WorkflowDecisionV1 = {
        decisionId: "decision-1",
        decisionKey: "exampleDecision",
        taskCanonicalId: folder,
        stage: "impl",
        whatHappened: "The scheduled round finished and the summary was rejected.",
        whyUserNeeded: "The system cannot tell whether to retry or restore the prior round.",
        options: [
          {
            optionId: "doIt",
            label: "Do it",
            consequence: "Applies the change immediately.",
            resumeKind: "unpause",
            effect: { kind: "command", command: "ensemble.doIt" },
          },
        ],
        recommendation: { kind: "option", optionId: "doIt", reasoning: "It is safe and reversible." },
        createdAt: new Date().toISOString(),
        state: "pending",
      };

      notifyPendingWorkflowDecision(decision, target);

      assert.equal(notify.entries.length, 1);
      const entry = notify.entries[0]!;
      assert.match(entry.message, /My Task/);
      assert.match(entry.message, /rejected/);
      assert.ok(entry.actionCommand);
      assert.equal(entry.actionCommand.command, "vs-code-ai-helper.openWorkflowDecision");
      assert.equal(entry.actionCommand.title, "Review decision in Chat");
      assert.deepEqual(entry.actionCommand.args, [target]);
    } finally {
      notify.restore();
      safeRemoveDir(folder);
    }
  });

  void it("a non-gating decision (holdsTaskPaused:false, unblocksProgress:false) is not announced as 'Decision needed' and does not post a warning", () => {
    const folder = makeFolder();
    const notify = installNotificationRouterCapture();
    try {
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl", taskName: "My Task" };
      const decision: WorkflowDecisionV1 = {
        decisionId: "decision-1",
        decisionKey: "exampleDecision",
        taskCanonicalId: folder,
        stage: "impl",
        whatHappened: "The scheduled round finished and the summary was rejected.",
        whyUserNeeded: "The system cannot tell whether to retry or restore the prior round.",
        options: [
          {
            optionId: "doIt",
            label: "Do it",
            consequence: "Applies the change immediately.",
            resumeKind: "unpause",
            effect: { kind: "command", command: "ensemble.doIt" },
          },
        ],
        recommendation: { kind: "option", optionId: "doIt", reasoning: "It is safe and reversible." },
        gating: { holdsTaskPaused: false, unblocksProgress: false, detail: "This does not resume the task." },
        createdAt: new Date().toISOString(),
        state: "pending",
      };

      notifyPendingWorkflowDecision(decision, target);

      assert.equal(notify.entries.length, 1);
      const entry = notify.entries[0]!;
      assert.equal(entry.level, "info", "a non-gating decision must not be posted as a warning");
      assert.doesNotMatch(entry.message, /Decision needed/);
      // The reported fact is still `whatHappened` — only the headline/severity
      // change with gating, never the content itself (see the module comment
      // on notifyPendingWorkflowDecision).
      assert.match(entry.message, /The scheduled round finished and the summary was rejected\./);
      // Review-flagged (2026-08-24): the non-blocking path must ALSO carry
      // `gating.detail` (why it does not need urgent attention), not only
      // `whatHappened` — dropping it left the notification with no basis for
      // its own "Optional" claim.
      assert.match(entry.message, /This does not resume the task\./);
    } finally {
      notify.restore();
      safeRemoveDir(folder);
    }
  });

  void it("render() marks a non-gating decision so the panel does not headline it 'Decision needed'", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      const posted = await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          gating: { holdsTaskPaused: false, unblocksProgress: false, detail: "This does not resume the task." },
        })
      );
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake) as ReadonlyArray<WorkflowDecisionV1 & { isBlockingDecision?: boolean }>;
      assert.equal(decisions.length, 1);
      assert.equal(decisions[0]!.isBlockingDecision, false);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  // Review-flagged (2026-08-24): the previous coverage only asserted the
  // host-side `isBlockingDecision` field posted into "state" — it never
  // executed the webview's own script, so a regression that re-hardcoded
  // `title.textContent='Decision needed'` inside the webview (the surface
  // the plan item actually targets) would leave every existing test green.
  // This extracts and evaluates the ACTUAL production expression from the
  // HTML `resolveWebviewView` assigns to `webview.html` — the same string
  // VS Code would hand to the real webview — rather than re-deriving the
  // predicate independently, so a hardcoded headline fails this test either
  // by no longer matching the expected expression shape at all, or by
  // computing the wrong string once evaluated.
  void it("the webview's own title expression computes 'Decision needed' vs 'Optional' from isBlockingDecision, not a hardcoded string", () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const html = fake.view.webview.html;
      // bugs5 Step 1: the host-computed `headingText` ("For information", "<Command> is waiting for
      // your answer", "Decision needed", "Optional") wins; the fallback below is for a render that
      // predates it.
      const match = html.match(
        /const heading=(dcs\.headingText\|\|\(\(dcs\.isBlockingDecision!==false\)\?'Decision needed':'Optional'\));/
      );
      assert.ok(
        match,
        "expected the decision card title in the webview script to be computed from dcs.headingText / dcs.isBlockingDecision, not hardcoded"
      );
      const expression = match[1]!;
      const computeTitle = (isBlockingDecision: boolean | undefined, headingText?: string): unknown =>
        vm.runInNewContext(expression, { dcs: { isBlockingDecision, headingText } });
      assert.equal(computeTitle(true), "Decision needed");
      assert.equal(computeTitle(false), "Optional");
      // Absence (a decision predating the gating field) must default to
      // blocking, matching the host-side predicate's own "absence is never
      // positive evidence" rule.
      assert.equal(computeTitle(undefined), "Decision needed");
      assert.equal(computeTitle(false, "For information"), "For information");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

void describe("Chat With AI — PART 4: rendered state is derived from persisted state, never stale", () => {
  void it("lines that quote a card quote its own text, not the move-on summary it leads with", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const summary = buildMoveOnSummaryV1({
      planOfRecord: "<!-- ensemble:implementation-checklist -->\n- [ ] Wire the new button.\n",
      recommended: true,
      why: "the review is clean.",
    });
    assert.ok(summary);
    const card = (decisionId: string, decisionKey: string, own: string): CreateWorkflowDecisionInputV1 =>
      decisionInput(folder, {
        decisionId,
        decisionKey,
        whatHappened: `${summary}\n\n${own}`,
        options: [
          {
            optionId: "advance",
            label: "Advance",
            consequence: "Moves the task on.",
            resumeKind: "continue",
            effect: { kind: "command", command: "ensemble.doIt", args: [] },
          },
        ],
        recommendation: { kind: "option", optionId: "advance", reasoning: "The review is clean." },
      });
    try {
      await provider.workflowDecisionStore.post(card("decision-1", "reviewPlateauEscalation", "The review stalled."));
      await provider.workflowDecisionStore.post(card("decision-2", "watchdogStalledEscalation", "The task stalled."));
      await provider.workflowDecisionStore.post(card("decision-3", "exampleDecision", "The publish review ended."));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({
        type: "resolveWorkflowDecision",
        decisionId: "decision-3",
        optionId: DISMISS_DECISION_OPTION_ID_V1,
      });
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "advance" });

      const lines = (await storedStatusLines(folder)).map((entry) => entry.text);
      const text = lines.join("\n");
      assert.ok(lines.some((line) => line.includes('"The publish review ended."')), text);
      assert.ok(lines.some((line) => line.includes('closes: "The task stalled."')), text);
      assert.doesNotMatch(text, /plan items are settled/);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving a doNothing decision is acknowledged in the transcript as doing nothing further", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          options: [
            {
              optionId: "wait",
              label: "Wait",
              consequence: "Leaves the round as-is; nothing changes.",
              resumeKind: "unpause",
              effect: { kind: "doNothing" },
            },
          ],
          recommendation: { kind: "option", optionId: "wait", reasoning: "Nothing needs to happen yet." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "wait" });

      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.text.includes("Wait"));
      assert.ok(ack, "expected a stored entry acknowledging the resolved decision");
      assert.match(ack.text, /does nothing further/i);
      assert.equal(ack.kind, "outcome", "a status line, tagged at its source");
      assert.deepEqual(
        ((lastState(fake)?.entries as Array<{ text: string }> | undefined) ?? []).filter((e) => e.text.includes("Wait")),
        [],
        "the acknowledgement is not a chat entry"
      );

      const persisted = await readChatHistory(folder);
      assert.equal(persisted.length, 1, "the acknowledgement must actually be written to the transcript, not only rendered");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving a command-effect decision is acknowledged in the transcript as applying", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.text.includes("Do it"));
      assert.ok(ack, "expected a stored entry acknowledging the resolved decision");
      assert.match(ack.text, /applying now/i);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("records deferred post-install owner checks in both the run log and Chat outcome", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder, {
        decisionKey: "reviewPlateauEscalation",
        recommendation: {
          kind: "option",
          optionId: "checkAfterInstall",
          reasoning: "The check is intentionally deferred until the owner can install this build.",
        },
        options: [{
          optionId: "checkAfterInstall",
          label: "I'll check after install — move on",
          consequence: "Advances to Publish. These owner checks remain owed: compare the installed UI. After installing this build, record its result under Owner evidence in task.md.",
          resumeKind: "continue",
          effect: { kind: "command", command: "vs-code-ai-helper.nextStage", args: [{ taskFolderPath: folder }] },
        }],
      }));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "checkAfterInstall" });

      const entries = await readChatHistory(folder);
      const ack = entries.find((entry) => entry.text.includes("I'll check after install"));
      assert.ok(ack);
      assert.match(ack.text, /compare the installed UI/);
      assert.ok(cmds.calls.some((call) => call.id === "vs-code-ai-helper.nextStage"));
      const runFiles = fs.readdirSync(path.join(folder, "runs"));
      assert.equal(runFiles.length, 1);
      const runLog = fs.readFileSync(path.join(folder, "runs", runFiles[0]!), "utf8");
      assert.match(runLog, /compare the installed UI/);
      assert.match(runLog, /Owner evidence in task\.md/);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("shows a card-started operation's stage, progress, start time and end in Chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const commandsObj = vscode.commands as unknown as {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const originalCommand = commandsObj._executeCommandOverride;
    commandsObj._executeCommandOverride = () => {
      const operation = taskOperations.begin(folder, {
        label: "Publish Checks",
        stage: "publish",
        taskName: "chat operation trace",
        exclusive: false,
      });
      assert.ok(operation);
      operation.reportActivity("lint, test, verify:workflow-safety");
      return new Promise((resolve) => setTimeout(() => {
        operation.reportActivity("test");
        setTimeout(() => {
          taskOperations.end(operation, "succeeded");
          resolve(undefined);
        }, 20);
      }, 20));
    };
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      let entries = await readChatHistory(folder);
      for (let retry = 0; retry < 10 && !entries.some((entry) => entry.text.includes("Ended Publish Checks")); retry++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        entries = await readChatHistory(folder);
      }
      const texts = entries.map((entry) => entry.text);
      assert.ok(texts.some((text) => /Started Publish Checks — Publish(?::.*)? at \d{2}:\d{2}/.test(text)));
      assert.ok(texts.some((text) => text.includes("lint, test, verify:workflow-safety")));
      assert.ok(texts.some((text) => text.includes("Ended Publish Checks — succeeded")));
      // chat1 Steps 3 and 4: no per-tick Progress line; Started is `activity`, Ended is `outcome`.
      assert.ok(!texts.some((text) => text.startsWith("Progress:")), "progress belongs to the live strip");
      assert.equal(entries.find((entry) => entry.text.startsWith("Started Publish Checks"))?.kind, "activity");
      assert.equal(entries.find((entry) => entry.text.startsWith("Ended Publish Checks"))?.kind, "outcome");
      // chat1 Step 2: and the chat posted to the panel shows none of those status lines.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const posted = lastState(fake) as { entries?: Array<{ text: string }>; timeline?: Array<{ type: string; value: { text?: string } }> };
      const shown = (posted.entries ?? []).map((entry) => entry.text);
      assert.ok(shown.every((text) => !/^(Started|Ended|Progress:|Resumed)/.test(text)), shown.join("\n"));
      assert.ok(
        (posted.timeline ?? []).every((item) => item.type !== "message" || !/^(Started|Ended|Progress:)/.test(item.value.text ?? ""))
      );
      // chat2: this stage's own status line is posted inside a collapsed row instead.
      const grouped = (posted.timeline ?? []).flatMap((item) =>
        item.type === "statusGroup" ? (item.value as unknown as { lines: Array<{ text: string }> }).lines : []
      );
      assert.ok(grouped.some((line) => line.text.startsWith("Recorded:")), JSON.stringify(posted.timeline));
    } finally {
      commandsObj._executeCommandOverride = originalCommand;
      notify.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * bugs3 Step 12: a decision-dispatched action holds the task (admission claim) before it
   * registers an operation. The chat says it started preparing, and when the claim is
   * released with no operation ever registered (a preflight refusal) it closes that line,
   * instead of leaving a Started line with no outcome.
   */
  void it("closes a 'preparing' line with an Ended line when the dispatched action releases the task without ever running a command", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const commandsObj = vscode.commands as unknown as {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const originalCommand = commandsObj._executeCommandOverride;
    commandsObj._executeCommandOverride = async () => {
      const held = await acquireWorkAdmissionV1({ taskFolderPath: folder, purpose: "admission", commandId: "runPublishChecks" });
      assert.equal(held.outcome, "acquired");
      // Longer than the announcer's poll interval, so the claim-only state is observed.
      await new Promise((resolve) => setTimeout(resolve, 2600));
      if (held.outcome === "acquired") {
        await held.handle.release();
      }
      return undefined;
    };
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });
      let texts: string[] = [];
      for (let retry = 0; retry < 40; retry++) {
        texts = (await readChatHistory(folder)).map((entry) => entry.text);
        if (texts.some((text) => text.startsWith("Do it stopped before it started"))) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      // bugs5 Step 18: the lines name the action the owner chose and use no internal terms.
      const started = texts.findIndex((text) => text === "Do it is starting — wait here; progress appears below.");
      const ended = texts.findIndex((text) => text.startsWith("Do it stopped before it started, so nothing ran."));
      assert.ok(started >= 0, "the starting line is said once the claim is observed");
      assert.ok(ended > started, "and closed by an Ended line after it");
      assert.equal(texts.filter((text) => text.includes("is starting — wait here")).length, 1);
      assert.ok(
        texts.every((text) => !/holds this task|admission|no command has started/.test(text)),
        "no internal wording reaches the chat"
      );
    } finally {
      commandsObj._executeCommandOverride = originalCommand;
      notify.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("does not add its own Ended line when the dispatched action registers an operation, which the operation mirror closes", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const commandsObj = vscode.commands as unknown as {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const originalCommand = commandsObj._executeCommandOverride;
    commandsObj._executeCommandOverride = async () => {
      const held = await acquireWorkAdmissionV1({ taskFolderPath: folder, purpose: "admission", commandId: "runPublishChecks" });
      assert.equal(held.outcome, "acquired");
      await new Promise((resolve) => setTimeout(resolve, 2600));
      const operation = taskOperations.begin(folder, { label: "Publish Checks", stage: "publish", taskName: "mirror", exclusive: false });
      assert.ok(operation);
      operation.reportActivity("test");
      await new Promise((resolve) => setTimeout(resolve, 40));
      taskOperations.end(operation, "succeeded");
      if (held.outcome === "acquired") {
        await held.handle.release();
      }
      return undefined;
    };
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });
      let texts: string[] = [];
      for (let retry = 0; retry < 60 && !texts.some((text) => text.includes("Ended Publish Checks")); retry++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        texts = (await readChatHistory(folder)).map((entry) => entry.text);
      }
      await new Promise((resolve) => setTimeout(resolve, 2300));
      texts = (await readChatHistory(folder)).map((entry) => entry.text);
      assert.ok(texts.some((text) => text.includes("Ended Publish Checks — succeeded")));
      assert.ok(!texts.some((text) => text.startsWith("Ended — the action released the task")), "an action that ran is not reported as never started");
    } finally {
      commandsObj._executeCommandOverride = originalCommand;
      notify.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * bugs4 Step 9 (item 33): "Advance to Publish" on the no-progress breaker card dispatches
   * Publish Checks through the same decision handler as "Move on", so the checks it starts
   * AFTER the command returned still post Started / Progress / Ended lines in the chat.
   */
  void it("shows Started / Progress / Ended for Publish Checks started after the breaker card's Advance command returned", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const commandsObj = vscode.commands as unknown as {
      _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
    };
    const originalCommand = commandsObj._executeCommandOverride;
    let commandId = "";
    commandsObj._executeCommandOverride = async (id: string) => {
      // Only the card's own command starts checks: opening the chat runs a focus command too, and checks
      // started by that one hold the card back when the machine is slow.
      if (id !== "vs-code-ai-helper.resumeAndSetTaskStage") return undefined;
      commandId = id;
      const held = await acquireWorkAdmissionV1({ taskFolderPath: folder, purpose: "admission", commandId: "runPublishChecks" });
      assert.equal(held.outcome, "acquired");
      // The command resolves now; the checks register their operation afterwards, under the claim.
      setTimeout(() => {
        const operation = taskOperations.begin(folder, { label: "Publish Checks", stage: "publish", taskName: "breaker advance", exclusive: false });
        assert.ok(operation);
        operation.reportActivity("test");
        setTimeout(() => {
          taskOperations.end(operation, "succeeded");
          if (held.outcome === "acquired") {
            void held.handle.release();
          }
        }, 60);
      }, 80);
      return undefined;
    };
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionKey: "reviewPlateauEscalation",
          options: [
            {
              optionId: "advance",
              label: "Advance to Publish",
              consequence: "Accepts the current state and moves the task to Publish. Continues fast-forwarding at Publish.",
              resumeKind: "continue",
              effect: {
                kind: "command",
                command: "vs-code-ai-helper.resumeAndSetTaskStage",
                args: [{ taskFolderPath: folder, stage: "publish", resumeFastForward: true }],
              },
            },
          ],
          recommendation: { kind: "option", optionId: "advance", reasoning: "The review is clean." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "advance" });
      let texts: string[] = [];
      for (let retry = 0; retry < 80 && !texts.some((text) => text.includes("Ended Publish Checks")); retry++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        texts = (await readChatHistory(folder)).map((entry) => entry.text);
      }
      assert.equal(commandId, "vs-code-ai-helper.resumeAndSetTaskStage");
      assert.ok(texts.some((text) => /Started Publish Checks — Publish(?::.*)? at \d{2}:\d{2}/.test(text)), texts.join("\n"));
      // The activity reported right after the operation registered rides on the Started line itself.
      assert.ok(texts.some((text) => text.includes("Started Publish Checks — Publish: test")));
      assert.ok(texts.some((text) => text.includes("Ended Publish Checks — succeeded")));
    } finally {
      commandsObj._executeCommandOverride = originalCommand;
      notify.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * Review-flagged (2026-08-23): `goToReviewAndApplyV1` reports a failed
   * multi-step sequence by resolving `false` rather than throwing
   * (`setTaskStage` already reports its own failure by notification and
   * returns normally), so the dispatcher's try/catch never saw it — the
   * "applying now" acknowledgement stood uncorrected even when the command it
   * described did not actually happen. This is the two-choice shape of the
   * pre-Implementation routing decision (`preImplementationRouting`):
   * "Go to Review & Apply" (a command effect that can resolve `false`) next
   * to "Keep running Implementation" (a `doNothing` no-op) — both choices must be
   * acknowledged, and a `false` resolution must be visibly distinct from a
   * successful "applying now".
   */
  void it("resolving a command-effect decision whose command reports failure by returning false is acknowledged as not completed", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture(false);
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          options: [
            {
              optionId: "goToReviewAndApply",
              label: "Go to Review & Apply",
              consequence: "Moves the task to review and cancels the running round first.",
              resumeKind: "continue",
              effect: { kind: "command", command: "vs-code-ai-helper.goToReviewAndApply", args: ["arg1"] },
            },
            {
              optionId: "letItRun",
              label: "Keep running Implementation",
              consequence: "Does nothing further.",
              resumeKind: "continue",
              effect: { kind: "doNothing" },
            },
          ],
          recommendation: { kind: "option", optionId: "goToReviewAndApply", reasoning: "Apply Review can fix it." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      cmds.calls.length = 0; // drop the focus-command call `open()` itself issues

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "goToReviewAndApply" });

      assert.deepEqual(
        cmds.calls,
        [{ id: "vs-code-ai-helper.goToReviewAndApply", args: ["arg1"] }],
        "the command must still be dispatched exactly once"
      );
      const entries = [
        ...(await storedStatusLines(folder)),
        ...((lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? []),
      ];
      const applyingAck = entries.find((e) => e.text.includes("Go to Review & Apply") && /applying now/i.test(e.text));
      assert.ok(applyingAck, "expected the immediate 'applying now' acknowledgement before the command resolves");
      const failureAck = entries.find((e) => e.text.includes("Go to Review & Apply") && /did not complete/i.test(e.text));
      assert.ok(failureAck, "expected a follow-up acknowledgement that the command did not actually complete");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * RC2 item 9: `WorkflowDecisionCommandResultV1` lets a command answer
   * "refused" on the SAME card's own thread instead of the generic
   * "did not complete" line — and, critically, without posting a new card
   * (the "Run now" bug: every refused press used to hand back an identical
   * fresh card).
   */
  void it("resolving a command-effect decision whose command returns a structured 'refused' result renders that message, not the generic failure line, and posts no new decision", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture({ outcome: "refused", message: "Still claimed until 3:00:00 PM." });
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      assert.equal(lastDecisions(fake).length, 1, "the one card is pending before it is answered");

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const refusalAck = entries.find((e) => e.text.includes("Still claimed until 3:00:00 PM."));
      assert.ok(refusalAck, "expected the structured refusal message in the transcript");
      const genericFailure = entries.find((e) => /did not complete/i.test(e.text));
      assert.equal(genericFailure, undefined, "the generic failure line is reserved for a plain `false` return");
      assert.equal(
        lastDecisions(fake).length,
        0,
        "the answered card is resolved (no longer pending) and a refused structured result must never post a NEW pending decision either"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving a command-effect decision whose command returns a structured 'alreadyDone' result renders that message on the same card", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture({
      outcome: "alreadyDone",
      message: "Already done: the 2 reviewer-verified ticks are applied.",
    });
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "doIt" });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const alreadyDoneAck = entries.find((e) => e.text.includes("Already done: the 2 reviewer-verified ticks"));
      assert.ok(alreadyDoneAck, "expected the 'already done' message in the transcript, not a bare information message");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * RC2 item 8, Step 34: resolving an option whose `resumeKind` is
   * "continue" resumes the task via `resumePausedTask`, which withdraws
   * every OTHER pending card whose `gating.holdsTaskPaused` is true
   * (`ESCALATION_DECISION_KEYS_V1`) — this must be named on the SAME
   * confirmation line the click produces, not only as a later separate
   * "Withdrawn: …" line on the other card's own thread (the RC1 bug:
   * choosing "Apply … and try again" silently made an unrelated plateau
   * card vanish with no visible link between the two).
   */
  void it("RC2 item 8: an answer whose option resumes the task names, in its own confirmation, every other pending card the resume will close", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionId: "plateau-1",
          decisionKey: "reviewPlateauEscalation",
          whatHappened:
            "The stage plateaued with 1 blocker outstanding and Low-Level Code Review has not run yet.",
          options: [
            {
              optionId: "keepIterating",
              label: "Keep iterating",
              consequence: "Runs Apply Review once more.",
              resumeKind: "continue",
              effect: { kind: "command", command: "ensemble.keepIterating" },
            },
          ],
          recommendation: { kind: "option", optionId: "keepIterating", reasoning: "The blocker may still clear." },
          gating: { holdsTaskPaused: true, unblocksProgress: true, detail: "This is what holds the task paused." },
        })
      );
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionId: "apply-ticks-1",
          // Deliberately NOT "applyReviewerVerifiedTicks": that key has its
          // own render-time staleness predicate (re-derives against real
          // disk via `deriveApplicableVerifiedTicksV1`) that would withdraw
          // this synthetic card immediately — this test is about Step 34's
          // "closes" note, not that predicate.
          decisionKey: "exampleApplyTicksCard",
          whatHappened: "impl-high-review.md named 2 plan item(s) as verified complete.",
          options: [
            {
              optionId: "apply",
              label: "Apply 2 Reviewer-Verified Ticks and resume the task",
              consequence: "Ticks these items, then dispatches this stage's next action.",
              resumeKind: "continue",
              effect: { kind: "command", command: "ensemble.applyTicks" },
            },
          ],
          recommendation: { kind: "option", optionId: "apply", reasoning: "The reviewer already verified these." },
          gating: { holdsTaskPaused: false, unblocksProgress: true, detail: "This does not itself hold the task paused." },
        })
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      assert.equal(lastDecisions(fake).length, 2, "both cards are pending before either is answered");

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "apply-ticks-1", optionId: "apply" });

      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.text.includes('Recorded: "Apply 2 Reviewer-Verified Ticks and resume the task"'));
      assert.ok(ack, "expected the confirmation line for the Apply option");
      assert.match(
        ack.text,
        /stage plateaued with 1 blocker outstanding/,
        "the confirmation must name the other pending card the resume will close"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * RC2 item 8, Step 34 (negative case): an option whose `resumeKind` is
   * "unpause" (e.g. a plain "Leave it paused" choice) never resumes the
   * task, so it must never claim to close anything even when another
   * paused-gating card happens to be pending for the same task.
   */
  void it("RC2 item 8: an 'unpause' option's confirmation never claims to close another pending card", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionId: "plateau-1",
          decisionKey: "reviewPlateauEscalation",
          whatHappened: "The stage plateaued with 1 blocker outstanding.",
          options: [
            {
              optionId: "keepIterating",
              label: "Keep iterating",
              consequence: "Runs Apply Review once more.",
              resumeKind: "continue",
              effect: { kind: "command", command: "ensemble.keepIterating" },
            },
          ],
          recommendation: { kind: "option", optionId: "keepIterating", reasoning: "The blocker may still clear." },
          gating: { holdsTaskPaused: true, unblocksProgress: true, detail: "This is what holds the task paused." },
        })
      );
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          decisionId: "other-1",
          decisionKey: "otherDecision",
          whatHappened: "Something else needs a human decision.",
          options: [
            {
              optionId: "leaveIt",
              label: "Leave it paused — I'll fix it",
              consequence: "Leaves the task paused; nothing is dispatched.",
              resumeKind: "unpause",
              effect: { kind: "doNothing" },
            },
          ],
          recommendation: { kind: "option", optionId: "leaveIt", reasoning: "The human should decide." },
          gating: { holdsTaskPaused: false, unblocksProgress: false, detail: "This leaves the task exactly as it was." },
        })
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "other-1", optionId: "leaveIt" });

      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.text.includes('Recorded: "Leave it paused'));
      assert.ok(ack, "expected the confirmation line for the doNothing option");
      assert.doesNotMatch(
        ack.text,
        /closes:/,
        "a resumeKind: 'unpause' doNothing option never resumes the task, so it must never claim to close anything"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("resolving the sibling doNothing option of a two-choice routing decision is acknowledged and never claims a failure", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture(false);
    try {
      await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          options: [
            {
              optionId: "goToReviewAndApply",
              label: "Go to Review & Apply",
              consequence: "Moves the task to review and cancels the running round first.",
              resumeKind: "continue",
              effect: { kind: "command", command: "vs-code-ai-helper.goToReviewAndApply", args: ["arg1"] },
            },
            {
              optionId: "letItRun",
              label: "Keep running Implementation",
              consequence: "Does nothing further.",
              resumeKind: "continue",
              effect: { kind: "doNothing" },
            },
          ],
          recommendation: { kind: "option", optionId: "goToReviewAndApply", reasoning: "Apply Review can fix it." },
        })
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      cmds.calls.length = 0; // drop the focus-command call `open()` itself issues

      await fake.send({ type: "resolveWorkflowDecision", decisionId: "decision-1", optionId: "letItRun" });

      assert.equal(cmds.calls.length, 0, "a doNothing option must never dispatch a command");
      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.text.includes("Keep running Implementation"));
      assert.ok(ack, "expected a transcript entry acknowledging the resolved decision");
      assert.match(ack.text, /does nothing further/i);
      assert.doesNotMatch(ack.text, /did not complete/i);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("refuses an answer to a missing question without saving or dispatching it", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      cmds.calls.length = 0;
      await provider.answerQuestion(target, "missing-question", "must not be saved", "impl");
      const messages = await readChatHistory(folder);
      assert.equal(messages.some((message) => message.text === "must not be saved"), false);
      assert.equal(cmds.calls.length, 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a viewer refuses an answer to a command-bound question: the waiter lives in the runner, so nothing would act on it (bugs3 Step 8)", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      // Asked by some other activation (the runner), so no waiter is registered in this process.
      await provider.ask(
        { ...target, question: "Which folder?\n<!-- ensemble:chat-answer:abc123 -->\n<!-- ensemble:chat-owner:11111111-1111-1111-1111-111111111111 -->" },
        true,
        false
      );
      const asked = (await readChatHistory(folder)).find((entry) => entry.role === "question");
      assert.ok(asked);
      const key = asked.id ?? asked.at;
      cmds.calls.length = 0;
      configureEnsembleHostRoleForTestV1("viewer");
      try {
        await provider.answerQuestion(target, key, "an answer nothing can receive", "impl");
      } finally {
        configureEnsembleHostRoleForTestV1(undefined);
      }
      const after = await readChatHistory(folder);
      assert.equal(after.some((message) => message.text === "an answer nothing can receive"), false, "the answer is not saved");
      assert.equal(cmds.calls.length, 0);
      assert.ok(
        notify.entries.some((entry) => /runner window/i.test(entry.message)),
        "the viewer says to answer in the runner window"
      );
      // The same answer in the runner (or standalone) host still goes through the ordinary path.
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a question superseded by a later reply never renders as awaiting an answer again", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      await provider.ask({ ...target, question: "Which approach should I take?" }, true, false);

      let entries =
        (lastState(fake)?.entries as
          | Array<{ role: string; at: string; id?: string; awaitingAnswer?: boolean }>
          | undefined) ?? [];
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.awaitingAnswer, true, "an unanswered question must render as awaiting");

      // Bound reply channel (Part 10 item 13e), not the shared send box —
      // an ordinary append("user", ...) no longer settles anything (see the
      // dedicated regression test below).
      await provider.answerQuestion(target, entries[0]!.id ?? entries[0]!.at, "Use approach B.", "impl");

      entries =
        (lastState(fake)?.entries as
          | Array<{ role: string; at: string; id?: string; awaitingAnswer?: boolean }>
          | undefined) ?? [];
      assert.equal(entries.length, 2);
      assert.equal(
        entries[0]!.awaitingAnswer,
        false,
        "the earlier question is superseded by the reply and must no longer render as awaiting"
      );

      // The persisted record's own `pending` flag is never rewritten — this
      // is the source of the defect (module comment on ChatMessage.pending),
      // and proves the fix is in rendering, not in silently mutating history.
      const persisted = await readChatHistory(folder);
      assert.equal(persisted[0]!.pending, true, "the persisted flag itself is untouched by design");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("owner-evidence submission writes the answer and starts one stage review instead of Apply Review", async () => {
    const folder = makeFolder();
    fs.writeFileSync(path.join(folder, "task.md"), "# Task\n\n## Draft with AI\n\nDraft\n");
    const provider = new ChatViewProvider(makeMemento());
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture(true);
    try {
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" };
      await provider.open(target);
      await provider.ask({
        ...target,
        question:
          "Owner evidence needed — <!-- ensemble:owner-evidence-answer -->\n" +
          "Paste the output, or type what you found.\n\nBlocker: Owner evidence needed: inspect the installed UI",
      }, true, false);
      const question = (await readChatHistory(folder)).find((entry) => entry.role === "question");
      assert.ok(question);
      await provider.workflowDecisionStore.post(decisionInput(folder, {
        decisionId: "owner-evidence-decision",
        decisionKey: "reviewPlateauEscalation",
        stage: "impl-high-review",
        whatHappened: "Owner evidence needed: inspect the installed UI",
        options: [{
          optionId: "keepIterating",
          label: "Keep iterating: run Apply Review",
          consequence: "Apply Review edits and re-reviews.",
          resumeKind: "continue",
          effect: { kind: "command", command: "vs-code-ai-helper.resumeAndApplyCurrentStageAction", args: [{ taskFolderPath: folder }] },
        }],
        recommendation: { kind: "option", optionId: "keepIterating", reasoning: "Continue." },
      }));
      cmds.calls.length = 0;

      await provider.answerQuestion(target, question.id ?? question.at, "Installed UI output\nline two", "impl-high-review");

      assert.deepEqual(cmds.calls.map(({ id }) => id), ["vs-code-ai-helper.resumeAndRerunReview"]);
      assert.deepEqual(cmds.calls[0]!.args, [
        { taskFolderPath: folder },
        { skipUnchangedTreeGuardV1: true },
      ]);
      assert.match(fs.readFileSync(path.join(folder, "task.md"), "utf8"), /Installed UI output\nline two/);
      assert.equal(provider.workflowDecisionStore.listPending().length, 0, "the superseded plateau card should be withdrawn");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * Review blocker (2026-08-30): the no-context escalation fallback used to
   * post a legacy free-text question whose bound option button carried only
   * `{ optionId, label, description }` — clicking it recorded the label as
   * ordinary chat text and dispatched nothing. That mechanism is gone; the
   * fallback now posts a real `singleChoice` interaction with
   * `actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1` and an `optionEffects`
   * map (`askInteraction`), settled entirely within `chatView.ts` — these
   * tests exercise that mechanism directly through the same
   * `confirmInteraction` webview message every other structured question
   * uses.
   */
  void it("confirming a local-only singleChoice interaction with a command effect actually dispatches the command", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const interactionId = "7".repeat(32);
      const operationId = "8".repeat(32);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId,
          operationId,
          actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
          optionEffects: {
            plan: { kind: "command", command: "vs-code-ai-helper.openAiModels" },
            task: { kind: "doNothing" },
          },
        },
        true,
        false
      );
      cmds.calls.length = 0; // drop any focus-command call askInteraction may issue

      await fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });

      assert.deepEqual(
        cmds.calls,
        [{ id: "vs-code-ai-helper.openAiModels", args: [] }],
        "the chosen option's bound command must actually be dispatched"
      );
      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.role === "assistant" && /applying now/i.test(e.text));
      assert.ok(ack, "expected an 'applying now' acknowledgement, matching the decision-card effect path");

      const interactions = await readChatInteractions(folder, folder);
      const settled = interactions.find((i) => i.interactionId === interactionId);
      assert.equal(settled?.state, "resumed", "a local-only interaction settles as resumed, with no separate Resume step");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("confirming a local-only singleChoice interaction with a doNothing effect dispatches no command", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const interactionId = "9".repeat(32);
      const operationId = "e".repeat(32);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId,
          operationId,
          actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
          optionEffects: {
            plan: { kind: "doNothing" },
            task: { kind: "command", command: "vs-code-ai-helper.openAiModels" },
          },
        },
        true,
        false
      );
      cmds.calls.length = 0;

      await fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });

      assert.deepEqual(cmds.calls, [], "a doNothing effect must dispatch no command");
      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.role === "assistant" && /does nothing further/i.test(e.text));
      assert.ok(ack, "expected a 'does nothing further' acknowledgement for the doNothing option");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("confirming a local-only interaction persists the durable, stable selectedOptionId", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const interactionId = "a".repeat(32);
      const operationId = "b".repeat(32);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId,
          operationId,
          actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
          optionEffects: { plan: { kind: "doNothing" }, task: { kind: "doNothing" } },
        },
        true,
        false
      );

      await fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });

      const interactions = await readChatInteractions(folder, folder);
      const settled = interactions.find((i) => i.interactionId === interactionId);
      assert.equal(
        settled?.answers?.[0]?.kind === "singleChoice" && settled.answers[0].state === "answered"
          ? settled.answers[0].selectedOptionId
          : undefined,
        "plan",
        "the durable record must carry the chosen option's stable id"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * Review blocker (2026-08-30, second round, now against the interaction
   * mechanism): a stale render still showing an enabled Confirm button (or
   * any other double-submit) must not re-run the chosen option's effect a
   * second time. `settleLocalOnlyInteractionAnswersV1` checks the
   * interaction's own `state` before doing anything.
   */
  void it("confirming an already-resolved local-only interaction a second time does not re-run its effect", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const interactionId = "d".repeat(32);
      const operationId = "f".repeat(32);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId,
          operationId,
          actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
          optionEffects: { plan: { kind: "command", command: "vs-code-ai-helper.openAiModels" }, task: { kind: "doNothing" } },
        },
        true,
        false
      );

      await fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });
      cmds.calls.length = 0; // drop the first confirm's own dispatch

      await fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });

      assert.deepEqual(cmds.calls, [], "the second confirm must not re-run the option's effect");
      const interactions = await readChatInteractions(folder, folder);
      const settled = interactions.find((i) => i.interactionId === interactionId);
      assert.equal(settled?.state, "resumed", "the interaction remains settled from the first confirm");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  /**
   * Review blocker (2026-09-02): the previous fix for the reentrancy
   * deadlock at the top of this describe block introduced a folder-wide
   * `queueActiveFolders` bypass in `ChatViewProvider`'s `runQueued` that could
   * not distinguish a genuinely nested call from an unrelated concurrent
   * caller for the same folder — a second `confirmInteraction` arriving while
   * the first was still awaiting I/O would see the folder "active" and run
   * outside the queue entirely, reading the pre-settlement `"unresolved"`
   * record and re-running the command effect a second time. Fixed by moving
   * the effect's execution out of the queued write
   * (`settleLocalOnlyInteractionAnswersV1` now only returns the pending
   * effect; the caller runs it after the queued call resolves) so `runQueued`
   * could go back to being a plain FIFO with no reentrancy case.
   *
   * Review blocker (2026-09-03): an earlier version of this test fired both
   * confirmations back-to-back inside one `Promise.all` without awaiting the
   * first, on the theory that their real fs I/O would "genuinely interleave".
   * Nothing forces that: `Promise.all([a(), b()])` calls `a()` and `b()`
   * synchronously in order, and each call's own synchronous prefix (up to its
   * first `await`) already runs to completion before the next expression is
   * evaluated — so whether the second confirmation's queued callback actually
   * becomes active while the first's is still running depends on incidental
   * timing, not anything the test controls. A pass there does not prove the
   * former bypass is unreachable.
   *
   * Review blocker (2026-09-02, second pass): a prior version of this test
   * gated the FIRST call to `readChatInteractions` — before it had even run
   * — and released it only after asserting nothing had dispatched. That
   * proves too little: the first callback had not yet captured the
   * pre-settlement `"unresolved"` record at the point the assertion ran, so
   * an implementation that let the second confirmation's read happen first
   * (settling before the first ever read the record) would also pass. The
   * scenario this test exists to rule out is specifically a SECOND read
   * observing the STILL-STALE `"unresolved"` record while the first
   * callback is genuinely suspended mid-settlement — which requires the
   * gate to sit AFTER the first callback's own read (so it has already
   * captured `"unresolved"`) and AT the first persistence write
   * (`recordChatInteractionAnswers`, called only once validation of that
   * captured record passes), not before the read.
   *
   * This version gates `recordChatInteractionAnswers` instead, and counts
   * calls to both it and `readChatInteractions` for two complementary
   * checks. First, WHILE the first callback sits suspended (having already
   * read the stale `"unresolved"` record), nothing else may call
   * `readChatInteractions` — under strict FIFO (`runQueued`) the second
   * callback cannot begin until the first's whole callback, including this
   * persistence write, has resolved, so that count must stay at 1
   * throughout the gated window; under the removed folder-wide reentrancy
   * bypass it would start immediately (this test's gate deliberately makes
   * the first "active"), firing its own read and observing the same stale
   * record. Second, and decisively, after both confirmations finish,
   * `recordChatInteractionAnswers` must have been called exactly ONCE
   * total: `settleLocalOnlyInteractionAnswersV1` only reaches that call when
   * its own fresh read still shows `"unresolved"`, so a second callback
   * that correctly observes the first's `"resumed"` settlement short-
   * circuits without calling it again, while one that (as under the removed
   * bypass) reads the stale `"unresolved"` record calls it a second time and
   * re-runs the option's effect — the exact double-dispatch this test
   * exists to catch.
   */
  void it("two concurrent confirmations of the same local-only interaction dispatch the command exactly once", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const originalReadChatInteractions = chatHistoryStoreModule.readChatInteractions;
    const originalRecordChatInteractionAnswers = chatHistoryStoreModule.recordChatInteractionAnswers;
    // Declared outside the `try` so `finally` can release it unconditionally.
    let releaseFirst: () => void = () => undefined;
    try {
      provider.resolveWebviewView(fake.view);
      const interactionId = "1".repeat(32);
      const operationId = "2".repeat(32);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId,
          operationId,
          actionKey: LOCAL_ONLY_INTERACTION_ACTION_KEY_V1,
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
          optionEffects: { plan: { kind: "command", command: "vs-code-ai-helper.openAiModels" }, task: { kind: "doNothing" } },
        },
        true,
        false
      );
      cmds.calls.length = 0; // drop any focus-command call askInteraction may issue

      // Count every `readChatInteractions` call (never gated) so the
      // assertion below can prove the second confirmation's queued callback
      // has not even reached its own read while the first is held.
      let readCallCount = 0;
      (
        chatHistoryStoreModule as unknown as { readChatInteractions: typeof originalReadChatInteractions }
      ).readChatInteractions = async (
        ...args: Parameters<typeof originalReadChatInteractions>
      ): ReturnType<typeof originalReadChatInteractions> => {
        readCallCount += 1;
        return originalReadChatInteractions(...args);
      };

      // Gate the FIRST call to `recordChatInteractionAnswers`, and count
      // every call to it: by the time `doSubmitInteractionAnswers` reaches
      // it, the callback has already read `readChatInteractions`, found the
      // record `"unresolved"`, and validated the answers — so blocking here
      // suspends the callback strictly AFTER it holds the stale
      // pre-settlement state, immediately before the write that would
      // resolve that staleness. `settleLocalOnlyInteractionAnswersV1` only
      // reaches this call when its freshly-read `record.state ===
      // "unresolved"`, so the call COUNT is the real correctness signal: a
      // second callback that (correctly) observes the first's settlement
      // must short-circuit without ever calling this, while one that
      // (incorrectly) re-reads the stale `"unresolved"` record — the
      // removed folder-wide bypass's failure mode — calls it a second time
      // and re-runs the option's effect.
      let recordCallCount = 0;
      const firstIsBlockedAfterStaleRead = new Promise<void>((resolveActive) => {
        let gated = false;
        (
          chatHistoryStoreModule as unknown as {
            recordChatInteractionAnswers: typeof originalRecordChatInteractionAnswers;
          }
        ).recordChatInteractionAnswers = async (
          ...args: Parameters<typeof originalRecordChatInteractionAnswers>
        ): ReturnType<typeof originalRecordChatInteractionAnswers> => {
          recordCallCount += 1;
          if (!gated) {
            gated = true;
            resolveActive();
            await new Promise<void>((resolveRelease) => {
              releaseFirst = resolveRelease;
            });
          }
          return originalRecordChatInteractionAnswers(...args);
        };
      });

      const firstSend = fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });
      await firstIsBlockedAfterStaleRead; // the first confirmation has read the stale record and is now suspended at persistence
      assert.equal(
        readCallCount,
        1,
        "only the first confirmation's own read should have happened by the time it reaches persistence"
      );

      const secondSend = fake.send({ type: "confirmInteraction", operationId, interactionId, answers: VALID_ANSWERS });
      // Safety margin only (the second send's synchronous handler prefix —
      // up to its own `runQueued` enqueue — has already run by the time the
      // `fake.send` call above returns): flush a couple of microtask turns
      // before checking that nothing has fired yet.
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(
        readCallCount,
        1,
        "strict FIFO must not let the second confirmation's queued callback begin — and re-read the still-stale " +
          "record — while the first is suspended mid-settlement; a folder-wide reentrancy bypass would let this read fire early"
      );
      assert.deepEqual(
        cmds.calls,
        [],
        "the command must not dispatch while the first confirmation's settlement is still suspended"
      );

      releaseFirst();
      await Promise.all([firstSend, secondSend]);

      // The decisive assertion: `recordChatInteractionAnswers` must have
      // been called exactly ONCE across both confirmations. Note this is
      // NOT the same claim as "`readChatInteractions` was called exactly
      // twice" — `render()` and other post-settlement bookkeeping also call
      // `readChatInteractions` incidentally once each confirmation's queued
      // op resolves, so that count is not a reliable signal by itself and is
      // only asserted above, during the suspended window, where it IS
      // meaningful (nothing else reads while the first is genuinely
      // blocked). Once released, the second confirmation's callback finally
      // gets to read — and under the fix it observes `"resumed"`, takes the
      // `record.state !== "unresolved"` short-circuit in
      // `settleLocalOnlyInteractionAnswersV1`, and never reaches this call a
      // second time. Under the removed folder-wide bypass, the second
      // callback would instead have read the still-stale `"unresolved"`
      // record already (while the first was suspended, which the assertion
      // above independently rules out) or upon release would still validate
      // and persist again, driving this count to 2.
      assert.equal(
        recordCallCount,
        1,
        "the second confirmation must never re-persist the answers — it must observe the first's settlement " +
          "(\"resumed\") and short-circuit, not the stale \"unresolved\" record"
      );
      assert.deepEqual(
        cmds.calls,
        [{ id: "vs-code-ai-helper.openAiModels", args: [] }],
        "the option's bound command must be dispatched exactly once, however the two confirmations interleave"
      );
      const interactions = await originalReadChatInteractions(folder, folder);
      const settled = interactions.find((i) => i.interactionId === interactionId);
      assert.equal(settled?.state, "resumed", "the interaction settles exactly once");
    } finally {
      // Release unconditionally: an assertion failure above (or the "await
      // firstIsBlockedAfterStaleRead" step itself throwing) must not leave
      // the first confirmation's queued callback suspended forever, which
      // would otherwise hang this task's `runQueued` chain for the rest of
      // the test run.
      releaseFirst();
      (
        chatHistoryStoreModule as unknown as { readChatInteractions: typeof originalReadChatInteractions }
      ).readChatInteractions = originalReadChatInteractions;
      (
        chatHistoryStoreModule as unknown as {
          recordChatInteractionAnswers: typeof originalRecordChatInteractionAnswers;
        }
      ).recordChatInteractionAnswers = originalRecordChatInteractionAnswers;
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("an ordinary chat send is never silently interpreted as an answer to a pending question", async () => {
    // Review blocker, 2026-08-29 (wf "stage chat as a record of work" Part 10
    // item 13e): a plain `role: "user"` message posted through the shared
    // chat-send box (i.e. no `answersQuestionAt` correlation) must never
    // settle a pending question, however many are outstanding. Only a reply
    // through that specific question's own bound control
    // (`ChatViewProvider.answerQuestion`) may settle it.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      await provider.ask({ ...target, question: "Which approach should I take?" }, true, false);

      // An ordinary chat turn — same shape a user typing into the shared
      // send box would produce — carries no `answersQuestionAt`.
      await provider.append("user", "Just a general remark, not an answer.", "impl", target);

      const entries =
        (lastState(fake)?.entries as Array<{ role: string; awaitingAnswer?: boolean }> | undefined) ?? [];
      assert.equal(entries.length, 2);
      assert.equal(
        entries[0]!.awaitingAnswer,
        true,
        "an ordinary chat send must not settle a pending question it does not explicitly answer"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("the rendered entry count always equals the persisted transcript length", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await provider.append("user", "hello", "impl", target);
      await provider.ask({ ...target, question: "which way?" }, true, false);
      await provider.append("user", "this way", "impl", target);
      await waitForStateMessage(fake);

      const persisted = await readChatHistory(folder);
      const entries = (lastState(fake)?.entries as unknown[] | undefined) ?? [];
      assert.equal(entries.length, persisted.length);
      assert.equal(persisted.length, 3);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a chat-history write from outside this provider instance re-renders an already-open panel", async () => {
    // Regression coverage for the review-flagged gap: `actions/rows/
    // chatSendRowV1.ts` and `globalAssistantSendRowV1.ts` both write
    // chat-v1.json directly through `writeChatHistory`, bypassing this
    // provider's own append()/ask() (which already re-render themselves).
    // Before `onDidChangeChatHistoryV1`, an already-open panel had no
    // subscription to the persisted chat store itself — only to
    // `taskOperations` and `workflowDecisionStore` — so a write from one of
    // those row actions left it stale until an unrelated trigger happened to
    // re-render it. This calls `writeChatHistory` directly, exactly as those
    // row actions do, with no call into the provider at all.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      assert.equal((lastState(fake)?.entries as unknown[] | undefined)?.length, 0, "starts empty");

      await writeChatHistory(folder, [{ role: "assistant", text: "written externally", stage: "impl", at: new Date().toISOString() }], folder);

      await waitForState(fake, (s) => ((s.entries as unknown[] | undefined)?.length ?? 0) === 1);
      const persisted = await readChatHistory(folder);
      assert.equal(persisted.length, 1);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a chat-history write for a different task does not re-render a panel open on another task", async () => {
    const folder = makeFolder();
    const otherFolder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      // `resolveWebviewView` and `open()` each fire an un-awaited render(),
      // so more than one "state" message can still be in flight once the
      // first appears — wait for one that actually reflects the opened
      // target, then let any trailing redundant render settle before
      // snapshotting the count, or a stray extra state message from THAT
      // settling (not from the unrelated write below) would make this test
      // flaky.
      await waitForState(fake, (s) => (s.target as ChatTarget | undefined)?.canonicalId === folder);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = fake.posted.length;

      await writeChatHistory(otherFolder, [{ role: "assistant", text: "unrelated task", stage: "impl", at: new Date().toISOString() }], otherFolder);
      // No predicate to wait on (nothing should change) — give any stray
      // re-render a turn to happen, then assert none did.
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(fake.posted.length, before, "a write for a different task must not re-render this panel");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
      safeRemoveDir(otherFolder);
    }
  });

  void it("an unrelated assistant message appended after an unanswered question does not falsely settle it", async () => {
    // Regression coverage for the review-flagged defect: settlement was
    // previously computed from "is this the transcript's last entry", which
    // falsely marked a question as answered the moment ANY later entry
    // appeared — not only a user reply. Only a role:"user" entry may settle
    // a question (module comment on ChatMessage.pending).
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      await provider.ask({ ...target, question: "Which approach should I take?" }, true, false);
      await provider.append("assistant", "A status update, not an answer.", "impl", target);

      const entries =
        (lastState(fake)?.entries as Array<{ role: string; awaitingAnswer?: boolean }> | undefined) ?? [];
      assert.equal(entries.length, 2);
      assert.equal(
        entries[0]!.awaitingAnswer,
        true,
        "an unrelated later assistant message must not settle a question the user never answered"
      );
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "no live task operation is registered — a persisted-only unanswered question must not assert the active waiting posture, even though its content (awaitingAnswer above) still renders"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a decision resolved directly through the store re-renders this panel without a stale card", async () => {
    // Simulates a decision settled from elsewhere (another window, or an
    // automated dispatch) sharing the same underlying Memento — bypassing
    // this panel's own `resolveWorkflowDecision` webview message entirely —
    // and proves the panel's own onDidChange subscription still catches it.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(decisionInput(folder));
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      assert.equal(lastDecisions(fake).length, 1, "expected the decision to render before resolving it");

      await provider.workflowDecisionStore.resolve("decision-1", "doIt");

      await waitForState(fake, (s) => ((s.decisions as unknown[] | undefined) ?? []).length === 0);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("an answer submitted with no runner connected is refused in the transcript, never saved", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "1".repeat(32),
          operationId: "2".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
        },
        true,
        false
      );
      await fake.send({
        type: "submitInteractionAnswers",
        operationId: "2".repeat(32),
        interactionId: "1".repeat(32),
        answers: VALID_ANSWERS,
      });
      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      assert.ok(entries.some((e) => e.role === "assistant" && /operation is unavailable/.test(e.text)));
      assert.ok(!entries.some((e) => /Recorded: your answer was submitted/.test(e.text)));
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("an answer-only submission (not confirmInteraction) is acknowledged in the transcript", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    provider.setInteractionServices({
      submitAnswers: (): Promise<ChatInteractionServiceResultV1> => Promise.resolve({ ok: true }),
      cancel: (): Promise<ChatInteractionServiceResultV1> => Promise.resolve({ ok: true }),
    });
    try {
      provider.resolveWebviewView(fake.view);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "1".repeat(32),
          operationId: "2".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
        },
        true,
        false
      );

      await fake.send({
        type: "submitInteractionAnswers",
        operationId: "2".repeat(32),
        interactionId: "1".repeat(32),
        answers: VALID_ANSWERS,
      });

      const entries = await storedStatusLines(folder);
      const ack = entries.find((e) => e.role === "assistant" && /Recorded: your answer was submitted/.test(e.text));
      assert.ok(ack, "expected an answer-only submission to be acknowledged directly in the stored transcript");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("an invalid answer submission is acknowledged in the transcript as declined, not only notified", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "3".repeat(32),
          operationId: "4".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
        },
        true,
        false
      );

      // Missing the required answer entirely — decodeStructuredAnswersArrayV1 rejects.
      await fake.send({
        type: "submitInteractionAnswers",
        operationId: "4".repeat(32),
        interactionId: "3".repeat(32),
        answers: [],
      });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const ack = entries.find((e) => e.role === "assistant" && /Could not submit your answers/.test(e.text));
      assert.ok(ack, "a declined submission must leave a transcript trace, not only a NotificationRouter entry");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a refused cancel is acknowledged in the transcript as declined, not only notified", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const services: ChatInteractionServicesV1 = {
      submitAnswers: (): Promise<ChatInteractionServiceResultV1> => Promise.resolve({ ok: true }),
      cancel: (): Promise<ChatInteractionServiceResultV1> =>
        Promise.resolve({ ok: false, reason: "cannot cancel now" }),
    };
    provider.setInteractionServices(services);
    try {
      provider.resolveWebviewView(fake.view);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "5".repeat(32),
          operationId: "6".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
        },
        true,
        false
      );

      await fake.send({
        type: "cancelInteraction",
        operationId: "6".repeat(32),
        interactionId: "5".repeat(32),
      });

      const entries = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      const ack = entries.find((e) => e.role === "assistant" && /Could not cancel: cannot cancel now/.test(e.text));
      assert.ok(ack, "a refused cancel must leave a transcript trace, not only a NotificationRouter entry");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a stacked second pending question is settled by its own bound reply, not the older unanswered one too", async () => {
    // Regression coverage for the review-flagged correlation defect:
    // settling every earlier pending question off a single later reply had
    // no correlation to which question the reply actually addressed. `ask()`
    // has no lock preventing a second question from stacking before the
    // first is answered, so this is a real, reachable state. Each question's
    // bound reply control (Part 10 item 13e) names exactly which question it
    // answers via `answersQuestionAt`, so this is now settled by explicit
    // correlation rather than "the nearest one".
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      await provider.ask({ ...target, question: "First question?" }, true, false);
      await provider.ask({ ...target, question: "Second question?" }, true, false);
      const beforeReply =
        (lastState(fake)?.entries as Array<{ role: string; text: string; at: string; id?: string }> | undefined) ??
        [];
      const secondQuestion = beforeReply.find((e) => e.text.includes("Second question?"));
      assert.ok(secondQuestion, "expected the second question to be in the transcript");
      await provider.answerQuestion(target, secondQuestion.id ?? secondQuestion.at, "answering the second one", "impl");

      const entries =
        (lastState(fake)?.entries as Array<{ role: string; text: string; awaitingAnswer?: boolean }> | undefined) ??
        [];
      assert.equal(entries.length, 3);
      assert.equal(
        entries[0]!.awaitingAnswer,
        true,
        "the first, older question was never actually answered and must stay awaiting"
      );
      assert.equal(
        entries[1]!.awaitingAnswer,
        false,
        "the second question is settled by the reply that immediately followed it"
      );
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "no live task operation is registered — the still-unanswered older question renders its content (awaitingAnswer above) but must not assert the active waiting posture on its own"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("two questions sharing the same `at` timestamp are still settled independently by their own id", async () => {
    // Regression coverage for the review-flagged collision defect: before
    // `ChatMessage.id` existed, correlation was keyed solely by `entry.at`,
    // so two questions posted within the same millisecond (a real,
    // reachable case for two escalations raised back-to-back) would share a
    // map key and a reply to either one would settle whichever question
    // happened to occupy that key last. This seeds two `role: "question"`
    // entries with an IDENTICAL `at` value but distinct `id`s directly via
    // `writeChatHistory` (bypassing `ask()`'s own clock) to force the
    // collision, then proves a reply naming one `id` settles only that one.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      const sharedAt = new Date().toISOString();
      await writeChatHistory(
        folder,
        [
          { role: "question", text: "First question?", stage: "impl", at: sharedAt, pending: true, id: "question-one" },
          { role: "question", text: "Second question?", stage: "impl", at: sharedAt, pending: true, id: "question-two" },
        ],
        folder
      );

      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForState(fake, (s) => (s.entries as unknown[] | undefined)?.length === 2);

      let entries =
        (lastState(fake)?.entries as Array<{ text: string; id?: string; awaitingAnswer?: boolean }> | undefined) ??
        [];
      assert.equal(entries[0]!.awaitingAnswer, true);
      assert.equal(entries[1]!.awaitingAnswer, true);

      await provider.answerQuestion(target, "question-two", "answering only the second one", "impl");

      entries =
        (lastState(fake)?.entries as Array<{ text: string; id?: string; awaitingAnswer?: boolean }> | undefined) ??
        [];
      assert.equal(
        entries[0]!.awaitingAnswer,
        true,
        "the first question shares the second's `at` but a different `id`, and must stay awaiting"
      );
      assert.equal(entries[1]!.awaitingAnswer, false, "the second question is the one the reply named by id");
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("a persisted-only pending question shows no active posture, but its content still renders", async () => {
    // Proves that a genuinely pending, durably-persisted question with ZERO
    // live `taskOperations` entries registered asserts no active posture
    // banner (`waitingForUser`) — per AC3's own text, "The chat panel cannot
    // show a pending posture without a live in-flight transaction," and the
    // persisted record is not itself a transaction. The question's content
    // is still real and must still render (`awaitingAnswer` on its
    // transcript entry) — that is what satisfies Part 4.2's "settled renders
    // settled... with or without controls" without asserting an unbacked
    // active posture.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      await provider.ask({ ...target, question: "Which way?" }, true, false);
      await waitForState(fake, (s) => (s.entries as Array<{ text: string }> | undefined)?.length === 1);

      const entries = (lastState(fake)?.entries as Array<{ text: string; awaitingAnswer?: boolean }> | undefined) ?? [];
      const askedEntry = entries.find((e) => e.text.includes("Which way?"));
      assert.ok(askedEntry, "the question's content must still render");
      assert.equal(askedEntry.awaitingAnswer, true, "the question's content must still show as awaiting an answer");
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "no task operation is registered — a persisted-only pending question must not assert the active waiting-for-user posture either"
      );
      assert.equal(
        taskOperations.getTaskOperations(folder).length,
        0,
        "sanity: genuinely no live operation is registered for this task"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("waitingForUser is only ever asserted from a live operation; persisted-only records render their content without asserting the posture", async () => {
    // Review-flagged (2026-08-22, rounds 2-4): AC3's own text is "The chat
    // panel cannot show a pending posture without a live in-flight
    // transaction" — no carve-out for a persisted-but-not-live record. This
    // proves the property directly: `waitingForUser`/`waitingForUserSource`
    // are true, and name "liveOperation", ONLY while a live `taskOperations`
    // entry justifies it (case 2); every other case that would previously
    // have set it from a persisted-only record (a legacy free-text question,
    // a WorkflowDecisionV1, a structured interaction — cases 3-5) instead
    // leaves both false, while the record's own content still renders in
    // full and is checked against its real identity, proving the content
    // itself is not lost even though it no longer drives the posture claim.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    let op: ReturnType<typeof taskOperations.begin> = null;
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      // Case 1: nothing pending — no claim at all.
      assert.equal(lastState(fake)?.waitingForUser, false, "no source: waitingForUser must be false");
      assert.equal(lastState(fake)?.waitingForUserSource, undefined, "no source: no source name is reported");
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "the view badge mirrors waitingForUser and must be unset with nothing pending"
      );

      // Case 2: a live task operation flagged as waiting on the user — the
      // only case that may legitimately set the posture, and the only case
      // that may legitimately light the view badge (it asserts the same
      // claim as the banner, on a different widget — see the review-flagged
      // 2026-08-22 round-5 fix for the badge specifically).
      op = taskOperations.begin(folder, { label: "Doing work" });
      assert.ok(op, "expected the exclusive operation lock to be acquired");
      op.setWaitingForUser(true);
      await waitForState(fake, (s) => s.waitingForUser === true);
      assert.equal(lastState(fake)?.waitingForUserSource, "liveOperation");
      assert.deepEqual(
        (fake.view as unknown as { badge?: { value: number; tooltip: string } }).badge,
        { value: 1, tooltip: "Waiting for your answer" },
        "a live waiting-for-user operation must light the view badge"
      );
      taskOperations.end(op);
      op = null;
      await waitForState(fake, (s) => s.waitingForUser === false);
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "the badge must clear the instant the live operation ends"
      );

      // Case 3: a legacy free-text pending question, no live operation. The
      // posture claim must NOT fire, but the content must still render, with
      // the exact transcript entry marked `awaitingAnswer` — proving the
      // record is real even though it no longer drives the banner.
      await provider.ask({ ...target, question: "Which way?" }, true, false);
      await waitForState(fake, (s) => (s.entries as Array<{ text: string }> | undefined)?.length === 1);
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "a persisted-only question must not assert the waiting posture"
      );
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);
      const questionEntries =
        (lastState(fake)?.entries as
          | Array<{ role: string; text: string; at: string; id?: string; awaitingAnswer?: boolean }>
          | undefined) ?? [];
      const askedEntry = questionEntries.find((e) => e.text.includes("Which way?"));
      assert.ok(askedEntry, "the question's content must still exist in the rendered transcript");
      assert.equal(askedEntry.awaitingAnswer, true, "the content must still show as awaiting an answer");
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "a persisted-only pending question must not light the view badge either"
      );
      // Bound reply channel (Part 10 item 13e), not the shared send box.
      await provider.answerQuestion(target, askedEntry.id ?? askedEntry.at, "This way.", "impl");
      await waitForState(fake, (s) => (s.entries as Array<{ awaitingAnswer?: boolean }> | undefined)?.[0]?.awaitingAnswer === false);
      assert.equal(lastState(fake)?.waitingForUser, false);
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);

      // Case 4: a pending WorkflowDecisionV1 record, no live operation. The
      // posture claim must NOT fire, but the rendered `decisions` array must
      // still carry the real decision id.
      await provider.workflowDecisionStore.post(decisionInput(folder));
      await waitForState(fake, (s) => (s.decisions as unknown[] | undefined)?.length === 1);
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "a persisted-only decision must not assert the waiting posture"
      );
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);
      const renderedDecisions =
        (lastState(fake)?.decisions as ReadonlyArray<{ decisionId: string }> | undefined) ?? [];
      assert.equal(renderedDecisions.length, 1);
      assert.equal(renderedDecisions[0]!.decisionId, "decision-1", "the decision content must name the actual record");
      await provider.workflowDecisionStore.resolve("decision-1", "doIt");
      await waitForState(fake, (s) => ((s.decisions as unknown[] | undefined) ?? []).length === 0);
      assert.equal(lastState(fake)?.waitingForUser, false);
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);

      // Case 5: an unresolved structured interaction, no live operation. The
      // chat document already exists (cases 3-4 created it), so its binding
      // must be read back rather than reusing the literal "chat-document-id"
      // the other, document-creating tests in this file use.
      const identity = await readChatDocumentIdentityV1(folder, folder);
      assert.ok(identity, "expected the chat document created by earlier cases to exist");
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "7".repeat(32),
          operationId: "8".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: identity.taskBindingId, chatDocumentId: identity.documentId },
        },
        true,
        false
      );
      await waitForState(fake, (s) => (s.interactions as unknown[] | undefined)?.length === 1);
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "a persisted-only structured interaction must not assert the waiting posture"
      );
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);
      const renderedInteractions = lastState(fake)?.interactions as ReadonlyArray<{ interactionId?: string }> | undefined;
      assert.equal(
        renderedInteractions?.[0]?.interactionId,
        "7".repeat(32),
        "the interaction content must name the actual posted interaction"
      );
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "a persisted-only structured interaction must not light the view badge either"
      );
    } finally {
      if (op) taskOperations.end(op);
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("no active posture is shown for a persisted-only record, even with all three waiting sources open at once", async () => {
    // Named to answer the review's second Part 4 blocker directly (rounds
    // 3-4): "Part 4 still lacks a conforming pending-requires-inflight/
    // explicit-unknown invariant test." This proves `waitingForUser` — the
    // panel's one remaining active-posture banner — stays false under the
    // hardest compound case: all three persisted "someone needs to look at
    // this" sources (question, decision, interaction) open simultaneously,
    // zero live task operations registered throughout. If the posture were
    // ever derived from anything but a live `taskOperations` entry, this is
    // where it would leak true. Their content (checked in the previous test,
    // case by case) still renders — this test only asserts the posture
    // boolean.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);

      assert.equal(taskOperations.getTaskOperations(folder).length, 0, "sanity: no live operation registered yet");

      await provider.ask({ ...target, question: "Which artifact?" }, true, false);
      await waitForState(fake, (s) => (s.entries as Array<{ text: string }> | undefined)?.length === 1);
      await provider.workflowDecisionStore.post(decisionInput(folder));
      await waitForState(fake, (s) => (s.decisions as unknown[] | undefined)?.length === 1);

      const identity = await readChatDocumentIdentityV1(folder, folder);
      assert.ok(identity, "expected the chat document created above to exist");
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "9".repeat(32),
          operationId: "a".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "d".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: identity.taskBindingId, chatDocumentId: identity.documentId },
        },
        true,
        false
      );
      await waitForState(fake, (s) => (s.interactions as unknown[] | undefined)?.length === 1);

      assert.equal(
        taskOperations.getTaskOperations(folder).length,
        0,
        "sanity: still genuinely no live operation registered for this task"
      );
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "no live task operation is registered anywhere — waitingForUser must ALSO stay false with all three persisted sources open, per AC3: no pending posture without a live in-flight transaction"
      );
      assert.equal(lastState(fake)?.waitingForUserSource, undefined);
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "the view badge is the same active-posture claim as waitingForUser and must stay unset under the same compound case"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  function writeIsWaitingForHumanFixtureProgress(folder: string, fields: Record<string, unknown>): void {
    const ownership = fixtureOwnershipFor(folder);
    fs.writeFileSync(
      path.join(folder, TASK_PROGRESS_FILENAME),
      JSON.stringify(
        {
          taskFolder: path.basename(folder),
          currentStage: "impl",
          createdAt: "2026-07-01T10:00:00.000Z",
          updatedAt: "2026-07-02T11:30:00.000Z",
          ownership,
          ...fields,
        },
        null,
        2
      )
    );
  }

  void it("item 16: the view badge also lights up from isWaitingForHumanV1 when no live operation is running", async () => {
    // Pre-1.0.0 fixes register item 16 ("a task whose nextActor is human
    // shows that where the user looks") names the chat badge explicitly,
    // alongside the tree row and status bar, as a surface that must consume
    // `isWaitingForHumanV1` (`taskWatchdogV1.ts:99`). This is a narrower,
    // independently-grounded fact read fresh from `TaskProgress` itself —
    // not "any unresolved chat record" — so it does not reopen the AC3 leak
    // the round-5/round-2-4 rework closed (see the two tests above): a
    // persisted-only question/decision/interaction with no such task-level
    // fact behind it still does not light the badge, and this fallback only
    // ever fires from a fresh, successfully-read `TaskProgress`.
    const folder = makeFolder();
    // `status: "active"`, `nextActor: "human"`, nothing owed/scheduled and no
    // open round-ledger row — exactly `isWaitingForHumanV1`'s contract.
    writeIsWaitingForHumanFixtureProgress(folder, { status: "active", nextActor: "human" });
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    // The test stub's `workspace.fs.readFile` is unimplemented by default —
    // this fallback is sourced from a real progress-file read, so it needs
    // the real filesystem swapped in (see `installRealFs`'s own doc comment).
    const realFs = installRealFs();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      assert.deepEqual(
        (fake.view as unknown as { badge?: { value: number; tooltip: string } }).badge,
        { value: 1, tooltip: "Waiting for you" },
        "isWaitingForHumanV1 alone, with no live operation, must light the badge"
      );
      assert.equal(
        lastState(fake)?.waitingForUser,
        false,
        "the fallback lights only the badge, not the AC3-governed waitingForUser banner"
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("item 16: a completed task's stale nextActor: human does not light the badge", async () => {
    // `isWaitingForHumanV1` requires `status === "active"`; a completed task
    // is not actually waiting on anyone, whatever its last-written
    // `nextActor` says.
    const folder = makeFolder();
    writeIsWaitingForHumanFixtureProgress(folder, { status: "completed", nextActor: "human" });
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "a completed task's stale nextActor must not light the badge"
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("item 16: a live waiting-for-user operation keeps its own badge tooltip even when isWaitingForHumanV1 also holds", async () => {
    const folder = makeFolder();
    writeIsWaitingForHumanFixtureProgress(folder, { status: "active", nextActor: "human" });
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    const op = taskOperations.begin(folder, { label: "Doing work" });
    assert.ok(op, "expected the exclusive operation lock to be acquired");
    try {
      op.setWaitingForUser(true);
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForState(fake, (s) => s.waitingForUser === true);
      assert.deepEqual(
        (fake.view as unknown as { badge?: { value: number; tooltip: string } }).badge,
        { value: 1, tooltip: "Waiting for your answer" },
        "a live waiting-for-user operation keeps its own badge tooltip, not the fallback's"
      );
    } finally {
      taskOperations.end(op);
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("item 16 (2026-09-24 review): a live, ordinarily-busy operation suppresses the isWaitingForHumanV1 badge fallback", async () => {
    // Review-flagged: a live, non-waiting operation is derived independently
    // from `targetOps`, and the fallback below previously guarded only on
    // `!waitingForUser` — not on there being no live operation at all. A
    // task mid-round can still carry a not-yet-updated `nextActor: "human"`
    // in `TaskProgress` (the write that would flip it to "automation" lands
    // with the round's own progress patch, which a still-running round has
    // not reached yet), and this operation has not opened a round-ledger row
    // yet either, so `isWaitingForHumanV1` alone would still read true. The
    // running round and the "Waiting for you" badge must not both claim the
    // task's state at once — mirror the tree row's own gate
    // (`taskOperations.getTaskOperations(tKey).length === 0`) rather than
    // `!waitingForUser` alone.
    const folder = makeFolder();
    writeIsWaitingForHumanFixtureProgress(folder, { status: "active", nextActor: "human" });
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    let op: ReturnType<typeof taskOperations.begin> = null;
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      assert.deepEqual(
        (fake.view as unknown as { badge?: { value: number; tooltip: string } }).badge,
        { value: 1, tooltip: "Waiting for you" },
        "before any operation begins, isWaitingForHumanV1 alone must light the badge"
      );
      const postedBefore = fake.posted.filter((m) => m.type === "state").length;
      op = taskOperations.begin(folder, { label: "Doing work", stage: "impl" });
      assert.ok(op, "expected the exclusive operation lock to be acquired");
      // Wait for the badge itself to clear, not merely for any new state post:
      // a render that began before `begin` may still post stale state (empty
      // `targetOps`, badge lit) and would satisfy a bare post-count wait.
      await waitForState(
        fake,
        () =>
          fake.posted.filter((m) => m.type === "state").length > postedBefore &&
          (fake.view as unknown as { badge?: unknown }).badge === undefined
      );
      assert.equal(
        (fake.view as unknown as { badge?: unknown }).badge,
        undefined,
        "starting a live, ordinarily-busy operation must suppress the isWaitingForHumanV1 badge fallback"
      );
    } finally {
      if (op) taskOperations.end(op);
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("draws status lines only inside status groups, and keeps untyped entries as conversation", () => {
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    try {
      provider.resolveWebviewView(fake.view);
      const html = fake.view.webview.html;
      assert.match(
        html,
        /item\.type==='statusGroup'\)\{[^}]*renderStatusGroup\(item\.value\)/,
        "the host posts status lines only as groups"
      );
      assert.equal(
        html.includes("activity-group"),
        false,
        "no collapsed Activity group: activity is not replaced by another surface"
      );
      assert.equal(
        html.includes("startsWith('_Auto-starting:')"),
        false,
        "an untyped entry counts as conversation; absence of a kind never means activity"
      );
      for (const goneMarker of ["scheduling-posture", "busy-spinner", "s.busyText"]) {
        assert.equal(
          html.includes(goneMarker),
          false,
          `run-status plumbing ("${goneMarker}") no longer belongs in Chat With AI`
        );
      }
      // chat1 Step 6: "is it running?" has exactly one answer, the strip: a single element, replaced
      // in place by `runStrip` messages and never appended to the transcript.
      assert.equal(html.split('id="busy-indicator"').length - 1, 1, "one strip element");
      assert.match(html, /s\.type==='runStrip'/, "progress ticks arrive as their own message");
      assert.equal(html.includes("Progress:"), false, "the webview writes no Progress line of its own");
    } finally {
      provider.dispose();
    }
  });

  void it("confirmInteraction acknowledges the submitted answer immediately, before a slow Resume completes", async () => {
    // Regression coverage for the review-flagged deferred-acknowledgement
    // defect: the "your answer was submitted" line used to be folded into
    // resumeInteraction's own message and so only appeared once the resume
    // round (potentially a long provider-backed run) had already finished.
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    let releaseResume: (() => void) | undefined;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const services: ChatInteractionServicesV1 = {
      submitAnswers: (): Promise<ChatInteractionServiceResultV1> => Promise.resolve({ ok: true }),
      cancel: (): Promise<ChatInteractionServiceResultV1> => Promise.resolve({ ok: true }),
      resume: async () => {
        await resumeGate; // held open by the test until explicitly released
        return { ok: true, settlement: "resumed" };
      },
    };
    provider.setInteractionServices(services);
    try {
      provider.resolveWebviewView(fake.view);
      await provider.askInteraction(
        {
          canonicalId: folder,
          taskFolderPath: folder,
          stage: "impl",
          interactionId: "7".repeat(32),
          operationId: "8".repeat(32),
          actionKey: "generatePlan.v1",
          sourceAttemptId: "c".repeat(32),
          questions: QUESTIONS,
          binding: { taskBindingId: bindingIdForOwnedFolder(folder), chatDocumentId: "chat-document-id" },
        },
        true,
        false
      );

      const sendPromise = fake.send({
        type: "confirmInteraction",
        operationId: "8".repeat(32),
        interactionId: "7".repeat(32),
        answers: VALID_ANSWERS,
      });

      // Poll for the immediate submission acknowledgement while Resume is
      // still held open by resumeGate — proving it does not wait on it.
      // chat1: the acknowledgements are status lines, so they are read from the stored transcript.
      let entries = await storedStatusLines(folder);
      for (
        let retry = 0;
        retry < 200 &&
        !entries.some((e) => e.role === "assistant" && /Recorded: your answer was submitted\. Resuming…/.test(e.text));
        retry++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        entries = await storedStatusLines(folder);
      }
      assert.ok(
        entries.some((e) => e.role === "assistant" && /Recorded: your answer was submitted\. Resuming…/.test(e.text)),
        "the submission is acknowledged while resume() is still held open"
      );
      assert.ok(
        !entries.some((e) => e.role === "assistant" && /^Resumed/.test(e.text)),
        "the resume-completion message must not appear before resume() has actually resolved"
      );

      releaseResume?.();
      await sendPromise;

      entries = await storedStatusLines(folder);
      assert.ok(
        entries.some((e) => e.role === "assistant" && /^Resumed — the action is continuing\./.test(e.text)),
        "expected the resume outcome to be acknowledged once resume() actually completes"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/**
 * wf10 item 6d / step 7: "Apply N Reviewer-Verified Ticks" is posted from a
 * snapshot of plan-final.md and the review taken at post time. If the named
 * item(s) get ticked some other way before the user answers (a later round's
 * own echo, a hand edit, a differently-sourced reconcile), the stored record
 * still reads "pending" — `listPending`'s fresh store read (PART 4, above)
 * only re-checks `state`, not whether the underlying claim is still true.
 * `withdrawStaleDecisionsV1` (chatView.ts) re-derives applicability against
 * the CURRENT plan-final.md on every render and withdraws (item 13c: a
 * system-determined `state: "withdrawn"`, distinct from a user `dismiss`) a
 * decision whose target items are already ticked, rather than leaving a
 * stale, now-no-op control in the panel.
 */
void describe("Chat With AI — a pending 'applyReviewerVerifiedTicks' decision is re-checked against disk on render (wf10 item 6d)", () => {
  const REVIEW_WITH_VERIFIED_ITEM = [
    "Readiness: 9/10",
    "",
    "<!-- verified-complete:start -->",
    "- Wire the completeness gate",
    "<!-- verified-complete:end -->",
    "",
    "<!-- blockers:start -->",
    "<!-- blockers:end -->",
  ].join("\n");

  function applyTicksDecisionInput(folder: string): CreateWorkflowDecisionInputV1 {
    return decisionInput(folder, {
      decisionKey: "applyReviewerVerifiedTicks",
      stage: "impl-high-review",
      whatHappened:
        "impl-high-review.md named 1 plan item(s) as verified complete that are still unticked in plan-final.md.",
      options: [
        {
          optionId: "apply",
          label: "Apply 1 Reviewer-Verified Tick",
          consequence: "Ticks 1 item(s) in plan-final.md, sourced from impl-high-review.md:\n- Wire the completeness gate",
          resumeKind: "continue",
          effect: {
            kind: "command",
            command: "vs-code-ai-helper.applyReviewerVerifiedTicksConfirmed",
            args: [{ taskFolderPath: folder, canonicalId: folder, reviewStage: "impl-high-review" }],
          },
        },
        {
          optionId: "skip",
          label: "Not yet",
          consequence: "Does nothing. The items stay unticked until you apply this or tick them yourself.",
          resumeKind: "unpause",
          effect: { kind: "doNothing" },
        },
      ],
      recommendation: {
        kind: "option",
        optionId: "apply",
        reasoning: "The reviewer already verified this item against the tree.",
      },
    });
  }

  void it("stays pending when the named item is still unticked in plan-final.md", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [ ] Wire the completeness gate", ""].join("\n")
      );
      fs.writeFileSync(`${folder}/impl-high-review.md`, REVIEW_WITH_VERIFIED_ITEM);
      const posted = await provider.workflowDecisionStore.post(applyTicksDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake);
      assert.ok(
        decisions.some((d) => d.decisionId === "decision-1"),
        "the decision must still render — its named item is genuinely still unticked"
      );
      assert.equal(
        provider.workflowDecisionStore.get("decision-1")?.state,
        "pending",
        "the store record must not be dismissed while the item is still unticked"
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("is withdrawn on render once the named item is already ticked in plan-final.md", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      // Ticked from the start — simulates the item having been ticked by
      // some OTHER path (a later round's own echo, a hand edit, a
      // differently-sourced reconcile) after this decision was posted.
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [x] Wire the completeness gate", ""].join("\n")
      );
      fs.writeFileSync(`${folder}/impl-high-review.md`, REVIEW_WITH_VERIFIED_ITEM);
      const posted = await provider.workflowDecisionStore.post(applyTicksDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      const decisions = lastDecisions(fake);
      assert.ok(
        !decisions.some((d) => d.decisionId === "decision-1"),
        "a decision whose target item is already ticked must not render as an actionable pending card"
      );
      const stored = provider.workflowDecisionStore.get("decision-1");
      assert.equal(
        stored?.state,
        "withdrawn",
        "the stale decision must be withdrawn in the store, not just hidden from this one render"
      );
      assert.ok(
        stored?.withdrawnReason && stored.withdrawnReason.length > 0,
        "a withdrawal must record why, distinct from a user dismiss which carries no reason"
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("posts a 'Withdrawn: ...' transcript line, visible on the NEXT render", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [x] Wire the completeness gate", ""].join("\n")
      );
      fs.writeFileSync(`${folder}/impl-high-review.md`, REVIEW_WITH_VERIFIED_ITEM);
      const posted = await provider.workflowDecisionStore.post(applyTicksDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);
      // The withdrawal write happens inside the render pass above, after
      // `entries` for THAT pass was already captured — a second render picks
      // up the freshly-appended message, exactly like any other transcript
      // write that lands mid-render.
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      let stored = await storedStatusLines(folder);
      for (let retry = 0; retry < 200 && !stored.some((e) => e.text.startsWith("Withdrawn: ")); retry++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        stored = await storedStatusLines(folder);
      }
      // chat1: the line is a status line — stored as an `outcome`, logged to Notifications, not a chat entry.
      const withdrawn = stored.find((e) => e.role === "assistant" && e.text.startsWith("Withdrawn: "));
      assert.ok(withdrawn, "expected a stored line recording why the card was withdrawn");
      assert.equal(withdrawn.kind, "outcome");
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      const shown = (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
      assert.ok(!shown.some((e) => e.text.startsWith("Withdrawn: ")), "and the chat does not show it");
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/** Writes a minimal, strictly-decodable task-progress.json for `folder`,
 * merging in `extra` on top of the same ownership-backed base
 * `writeOwnershipBackedTaskProgress` (taskFolderFixture.ts) writes — reused
 * here (rather than called directly) so a caller can also set `implRecovery`,
 * `pendingImplReviewFiles` or `checklistChangeProposals`, none of which that
 * shared helper's minimal shape carries. */
function writeTaskProgressWithExtra(folder: string, extra: Record<string, unknown>): void {
  const progress = {
    taskFolder: folder.replace(/\\/g, "/").split("/").pop(),
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-07-01T10:00:00.000Z",
    updatedAt: "2026-07-02T11:30:00.000Z",
    ownership: fixtureOwnershipFor(folder),
    ...extra,
  };
  fs.writeFileSync(`${folder}/task-progress.json`, JSON.stringify(progress, null, 2), "utf8");
}

/**
 * Part 11's transition-driven withdrawal for `restoreRejectedImplementationRound`:
 * a "Keep this round's changes" / "Revert this round's changes" card is only
 * defensible while there is still something restorable
 * (`implementationRecoveryV1.ts`'s `offerRestoreOption` doc comment). If
 * `implRecovery` has since been cleared or `pendingImplReviewFiles` is now
 * empty, the choice the card offers no longer applies to anything, and
 * `withdrawStaleDecisionsV1` (chatView.ts) re-checks this on every render.
 */
void describe("Chat With AI — a pending 'restoreRejectedImplementationRound' decision is re-checked against disk on render (Part 11)", () => {
  function restoreDecisionInput(folder: string): CreateWorkflowDecisionInputV1 {
    return decisionInput(folder, {
      decisionKey: "restoreRejectedImplementationRound",
      stage: "impl-high-review",
      options: [
        { optionId: "keep", label: "Keep this round's changes", consequence: "Does nothing.", resumeKind: "unpause", effect: { kind: "doNothing" } },
        {
          optionId: "restore",
          label: "Revert this round's changes",
          consequence: "Restores the prior round's files.",
          resumeKind: "unpause",
          effect: { kind: "command", command: "vs-code-ai-helper.restoreRejectedImplementationRound", args: ["a", "b"] },
        },
      ],
      recommendation: { kind: "option", optionId: "keep", reasoning: "The work is intact." },
    });
  }

  void it("stays pending while implRecovery and pendingImplReviewFiles still name something restorable", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      writeTaskProgressWithExtra(folder, {
        implRecovery: {
          sourceAttemptId: "attempt-1",
          reason: "test",
          trigger: "roundIncomplete",
          mode: "inspect-and-complete",
          dispatch: "pending",
          at: "2026-08-01T00:00:00.000Z",
        },
        pendingImplReviewFiles: ["src/example.ts"],
      });
      const posted = await provider.workflowDecisionStore.post(restoreDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      assert.ok(
        lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "the decision must still render — there is genuinely something to restore"
      );
      assert.equal(provider.workflowDecisionStore.get("decision-1")?.state, "pending");
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("is withdrawn once implRecovery is cleared and pendingImplReviewFiles is empty", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      // No implRecovery, no pendingImplReviewFiles — simulates the
      // continuation having already landed (or the round already reviewed)
      // after this decision was posted.
      writeTaskProgressWithExtra(folder, {});
      const posted = await provider.workflowDecisionStore.post(restoreDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      assert.ok(
        !lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "a decision with nothing left to restore must not render as an actionable pending card"
      );
      const stored = provider.workflowDecisionStore.get("decision-1");
      assert.equal(stored?.state, "withdrawn");
      assert.ok(stored?.withdrawnReason && stored.withdrawnReason.length > 0);
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/**
 * Part 11's transition-driven withdrawal for `checklistChangeProposed`: the
 * card is only answerable while its own proposal row is still `"pending"` —
 * once it has been discarded or adopted some other way, choosing an option on
 * a stale copy of the card would act on a proposal that no longer exists in
 * that state.
 */
void describe("Chat With AI — a pending 'checklistChangeProposed' decision is re-checked against disk on render (Part 11)", () => {
  function proposalDecisionInput(folder: string): CreateWorkflowDecisionInputV1 {
    return decisionInput(folder, {
      decisionKey: "checklistChangeProposed",
      stage: "impl",
      options: [
        {
          optionId: "revise",
          label: "Revise the plan",
          consequence: "Starts a plan revision.",
          resumeKind: "continue",
          effect: { kind: "command", command: "vs-code-ai-helper.reviseChecklistChangeProposalConfirmed", args: ["a"] },
        },
        {
          optionId: "discard",
          label: "Discard the proposal",
          consequence: "Leaves the plan untouched.",
          resumeKind: "unpause",
          effect: { kind: "command", command: "vs-code-ai-helper.discardChecklistChangeProposalConfirmed", args: ["a"] },
        },
      ],
      recommendation: { kind: "option", optionId: "revise", reasoning: "New work was discovered." },
    });
  }

  void it("stays pending while its proposal row is still 'pending'", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      writeTaskProgressWithExtra(folder, {
        currentStage: "impl",
        checklistChangeProposals: [
          {
            at: "2026-08-01T00:00:00.000Z",
            roundId: "round-1",
            stage: "impl",
            kind: "added",
            proposedItems: ["- [ ] New step"],
            removedItems: [],
            status: "pending",
          },
        ],
      });
      const posted = await provider.workflowDecisionStore.post(proposalDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      assert.ok(
        lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "the decision must still render — the proposal is genuinely still pending"
      );
      assert.equal(provider.workflowDecisionStore.get("decision-1")?.state, "pending");
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("is withdrawn once its proposal row is no longer 'pending' (discarded)", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      writeTaskProgressWithExtra(folder, {
        currentStage: "impl",
        checklistChangeProposals: [
          {
            at: "2026-08-01T00:00:00.000Z",
            roundId: "round-1",
            stage: "impl",
            kind: "added",
            proposedItems: ["- [ ] New step"],
            removedItems: [],
            status: "discarded",
          },
        ],
      });
      const posted = await provider.workflowDecisionStore.post(proposalDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);

      assert.ok(
        !lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "a decision whose proposal is already discarded must not render as an actionable pending card"
      );
      const stored = provider.workflowDecisionStore.get("decision-1");
      assert.equal(stored?.state, "withdrawn");
      assert.ok(stored?.withdrawnReason && stored.withdrawnReason.length > 0);
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/**
 * Part 11's transition-driven withdrawal for `sterileRoundRouting` /
 * `preImplementationRouting`: both recommend "Go to Review & Apply" from a
 * snapshot of `decidePostReviewActionV1` taken when the round that posted
 * them finished. If a LATER review clears the task-fixable blockers (or the
 * checklist is completed, or a continuation becomes owed), the recommendation
 * no longer describes the current tree — `withdrawStaleDecisionsV1` re-runs
 * the same decision function fresh on every render rather than trusting the
 * card's own frozen claim.
 */
void describe("Chat With AI — a pending 'sterileRoundRouting' decision is re-checked against disk on render (Part 11)", () => {
  function sterileDecisionInput(folder: string): CreateWorkflowDecisionInputV1 {
    return decisionInput(folder, {
      decisionKey: "sterileRoundRouting",
      stage: "impl-high-review",
      options: [
        {
          optionId: "goToReviewAndApply",
          label: "Go to Review & Apply",
          consequence: "Moves the task to review and opens Apply Review.",
          resumeKind: "continue",
          effect: {
            kind: "command",
            command: "vs-code-ai-helper.goToReviewAndApply",
            args: [{ taskFolderPath: folder, reviewStage: "impl-high-review" }],
          },
        },
        { optionId: "notNow", label: "Not now", consequence: "Does nothing.", resumeKind: "unpause", effect: { kind: "doNothing" } },
      ],
      recommendation: { kind: "option", optionId: "goToReviewAndApply", reasoning: "Only Apply Review can fix this." },
    });
  }

  void it("stays pending while the newest review still reports task-fixable blockers", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      writeTaskProgressWithExtra(folder, {
        currentStage: "impl-high-review",
        reviewScoreHistory: [
          {
            stage: "impl-high-review",
            score: 6,
            attemptId: "attempt-1",
            at: "2026-08-01T00:00:00.000Z",
            blockerCount: 2,
            taskFixableCount: 2,
          },
        ],
      });
      const posted = await provider.workflowDecisionStore.post(sterileDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      assert.ok(
        lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "the recommendation is still correct — the newest review still carries the blockers it was posted about"
      );
      assert.equal(provider.workflowDecisionStore.get("decision-1")?.state, "pending");
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("is withdrawn once a fresh review clears the task-fixable blockers it was posted about", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      writeTaskProgressWithExtra(folder, {
        currentStage: "impl-high-review",
        reviewScoreHistory: [
          {
            stage: "impl-high-review",
            score: 6,
            attemptId: "attempt-1",
            at: "2026-08-01T00:00:00.000Z",
            blockerCount: 2,
            taskFixableCount: 2,
          },
          // A LATER round's review, landed after the decision was posted,
          // clearing every task-fixable blocker.
          {
            stage: "impl-high-review",
            score: 9,
            attemptId: "attempt-2",
            at: "2026-08-02T00:00:00.000Z",
            blockerCount: 0,
            taskFixableCount: 0,
          },
        ],
      });
      const posted = await provider.workflowDecisionStore.post(sterileDecisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      assert.ok(
        !lastDecisions(fake).some((d) => d.decisionId === "decision-1"),
        "a fresh review clearing the blockers must withdraw the now-stale recommendation"
      );
      const stored = provider.workflowDecisionStore.get("decision-1");
      assert.equal(stored?.state, "withdrawn");
      assert.ok(stored?.withdrawnReason && stored.withdrawnReason.length > 0);
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

// ---------------------------------------------------------------------------
// A3 Part 3 / Step 12 (2026-09-06 review, completion blocker): the chat header
// is the third of the three surfaces the plan names for the implementation
// row's live checklist percentage (alongside the task tree and the status
// bar) — previously the header showed no number for the impl stage at all.
// ---------------------------------------------------------------------------
void describe("Chat With AI — implementation checklist percentage in the header (A3 Part 3 / Step 12)", () => {
  void it("appends the live checklist percentage to the header label for an impl-stage chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        [
          "<!-- ensemble:implementation-checklist -->",
          "",
          "- [x] One",
          "- [x] Two",
          "- [x] Three",
          "- [x] Four",
          "- [ ] Five",
          "",
        ].join("\n")
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForState(fake, (state) => typeof state.label === "string" && state.label.includes("%"));

      const state = lastState(fake);
      const label = String(state?.label ?? "");
      // Ticks with no reviewer verification on file read as provisional
      // (Part 3), so the percentage carries that split.
      assert.match(
        label,
        /— 80% \(0 verified, 4 provisional\)$/,
        `expected the header label to end with the checklist percentage, got "${label}"`
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("sends an AI message read for formatting, and the owner's as typed", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      await writeChatHistory(
        folder,
        [
          { role: "user", text: "is **this** ok?", stage: "plan", at: "2026-12-28T10:00:00.000Z" },
          { role: "assistant", text: "**Yes**", stage: "plan", at: "2026-12-28T10:01:00.000Z" },
        ],
        folder
      );
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "plan" });
      await waitForState(fake, (state) => (state.entries as unknown[]).length === 2);
      const [owner, reply] = lastState(fake)!.entries as Record<string, unknown>[];
      assert.equal(owner!.blocks, undefined);
      assert.deepEqual(reply!.blocks, [{ t: "p", c: [{ t: "b", c: ["Yes"] }] }]);
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("never appends a percentage for a non-impl stage chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [x] One", "- [ ] Two", ""].join("\n")
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForStateMessage(fake);

      const state = lastState(fake);
      const label = String(state?.label ?? "");
      assert.ok(
        !label.includes("%"),
        `implementationProgress is scoped to the impl stage only, got "${label}"`
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

// ---------------------------------------------------------------------------
// A3 Part 3 / Step 12 (2026-09-06 review, completion blocker): the chat header
// must also carry the REVIEW row's score for a review-stage chat — the
// previous round wired the implementation percentage to all three plan-named
// surfaces but left the review score off the status bar and chat header
// entirely, so a review-stage chat showed no number whatsoever.
// ---------------------------------------------------------------------------
void describe("Chat With AI — review stage score in the header (A3 Part 3 / Step 12)", () => {
  void it("appends the review score to the header label for a review-stage chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(`${folder}/impl-high-review.md`, "Readiness: 6/10\n");

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForState(fake, (state) => typeof state.label === "string" && state.label.includes("6/10"));

      const state = lastState(fake);
      const label = String(state?.label ?? "");
      assert.match(
        label,
        /— 6\/10$/,
        `expected the header label to end with the review score, got "${label}"`
      );
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it('shows "no score" (never reviewed), not nothing, for a review-stage chat with no artifact', async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForState(fake, (state) => typeof state.label === "string" && state.label.includes("no score"));

      const state = lastState(fake);
      const label = String(state?.label ?? "");
      assert.match(
        label,
        /stage chat — no score$/,
        `expected the header label to end with "no score", got "${label}"`
      );

      await provider.open({
        canonicalId: folder,
        taskFolderPath: folder,
        stage: "impl-high-review",
        taskName: "2026-12-27_task_2",
      });
      await waitForState(fake, (state) => String(state.label).includes('"Task 2 (2026-12-27)"'));
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("never appends the review score for an impl-stage chat", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    try {
      fs.writeFileSync(`${folder}/impl-high-review.md`, "Readiness: 6/10\n");
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [x] One", "- [ ] Two", ""].join("\n")
      );

      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForState(fake, (state) => typeof state.label === "string" && state.label.includes("%"));

      const state = lastState(fake);
      const label = String(state?.label ?? "");
      assert.ok(!label.includes("6/10"), `a review score must never appear on an impl-stage row, got "${label}"`);
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

// ---------------------------------------------------------------------------
// 2026-09-06 review, completion blocker: `render()`'s own async-boundary
// staleness guards used the task-level `sameIdentity` (canonicalId + folder
// only), so a same-task STAGE switch mid-read was invisible to them. A render
// begun for the impl stage could resume after the user switched to a review
// stage of the SAME task and publish the stale impl-stage label/percentage
// under the review stage's own target. Fixed via `sameRenderTarget`, which
// also compares `stage` and `kind`.
// ---------------------------------------------------------------------------
void describe("Chat With AI — render() drops a stale render across a same-task stage switch (2026-09-06 review, completion blocker)", () => {
  void it("does not publish a stale impl-stage percentage under a review-stage target reached mid-read", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    const originalReadProgress = effectiveReviewProgressModule.readEffectivePlanChecklistProgressV1;
    let releaseImplRead: (() => void) | undefined;
    const implReadGate = new Promise<void>((resolve) => {
      releaseImplRead = resolve;
    });
    try {
      fs.writeFileSync(
        `${folder}/plan-final.md`,
        ["<!-- ensemble:implementation-checklist -->", "", "- [x] One", "- [x] Two", "- [x] Three", "- [x] Four", "- [ ] Five", ""].join(
          "\n"
        )
      );
      fs.writeFileSync(`${folder}/impl-high-review.md`, "Readiness: 6/10\n");

      // Only the impl-stage read (the FIRST render, below) is gated — a
      // subsequent read for a different stage/module call must not hang the
      // whole suite on this held-open promise.
      let gatedOnce = false;
      (
        effectiveReviewProgressModule as unknown as {
          readEffectivePlanChecklistProgressV1: typeof originalReadProgress;
        }
      ).readEffectivePlanChecklistProgressV1 = async (
        ...args: Parameters<typeof originalReadProgress>
      ): ReturnType<typeof originalReadProgress> => {
        if (!gatedOnce) {
          gatedOnce = true;
          await implReadGate;
        }
        return originalReadProgress(...args);
      };

      provider.resolveWebviewView(fake.view);
      // open() awaits only the memento write and the focus command, then
      // fires render() WITHOUT awaiting it (see waitForStateMessage's doc
      // comment above) — so by the time this resolves, the impl-stage
      // render has captured `target` and is blocked inside the gated read.
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });

      // Switch to a review stage of the SAME task while the impl-stage
      // render is still suspended in its gated read.
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl-high-review" });
      await waitForState(fake, (state) => typeof state.label === "string" && state.label.includes("6/10"));

      const stateBeforeRelease = lastState(fake);
      const labelBeforeRelease = String(stateBeforeRelease?.label ?? "");
      assert.match(
        labelBeforeRelease,
        /— 6\/10$/,
        `expected the review-stage render to publish its own score, got "${labelBeforeRelease}"`
      );
      assert.ok(
        !labelBeforeRelease.includes("%"),
        `a stale impl-stage percentage must never appear on the review-stage header, got "${labelBeforeRelease}"`
      );

      // Now let the suspended impl-stage render resume: with the fix, it
      // must detect the stage mismatch and return without posting anything
      // further; without it, it would publish the stale "impl stage chat —
      // 80%" label under `target: this.target` (the review target).
      const postedCountBeforeResume = fake.posted.filter((m) => m.type === "state").length;
      releaseImplRead?.();
      // Give the resumed render a chance to run to completion (or to wrongly
      // post) before asserting.
      await new Promise((resolve) => setTimeout(resolve, 50));

      const finalState = lastState(fake);
      const finalLabel = String(finalState?.label ?? "");
      assert.ok(
        !finalLabel.includes("%"),
        `the resumed impl-stage render must not leak its percentage into a later state, got "${finalLabel}"`
      );
      assert.match(
        finalLabel,
        /— 6\/10$/,
        `the review stage's own label/score must remain the last published state, got "${finalLabel}"`
      );
      const postedCountAfterResume = fake.posted.filter((m) => m.type === "state").length;
      assert.equal(
        postedCountAfterResume,
        postedCountBeforeResume,
        "the stale impl-stage render must not post a state message at all once it resumes after the stage switch"
      );
    } finally {
      (
        effectiveReviewProgressModule as unknown as {
          readEffectivePlanChecklistProgressV1: typeof originalReadProgress;
        }
      ).readEffectivePlanChecklistProgressV1 = originalReadProgress;
      releaseImplRead?.();
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/**
 * RC2 item 8, Step 38: the literal three-card scenario observed live on RC1
 * (2026-09-26 23:06) — a real `applyReviewerVerifiedTicks` card, a real
 * `reconcilePlanChecklist` card (whose duplicate option Step 36 relabels
 * because the ticks card is pending), and a plateau escalation card holding
 * the task paused — all pending at once through ChatViewProvider's real
 * `resolveWorkflowDecision` dispatch (no `_executeCommandOverride`, so the
 * commands registered below via `vscode.commands.registerCommand` really
 * run, exactly as production dispatch does). Only
 * `vs-code-ai-helper.resumeAndApplyCurrentStageAction` is stubbed — the
 * plateau card's own withdrawal by a resumed task is Part 3's concern, not
 * this card-closing/already-done wiring's.
 */
void describe("Chat With AI — RC2 item 8, Step 38: the real three-card scenario", () => {
  function step38WriteProgress(folder: string, progress: TaskProgress): void {
    fs.writeFileSync(path.join(folder, TASK_PROGRESS_FILENAME), JSON.stringify(progress, undefined, 2), "utf8");
  }

  /**
   * `makeFolder()`/`makeOwnedTaskFolder` above, not a bare mkdtemp folder:
   * chat-history identity resolution (`identityForDecision`,
   * `appendChatMessageV1`'s own binding lookup) requires the strict
   * ownership-backed `task-progress.json` shape this fixture writes — a
   * folder missing `ownership` silently resolves no identity, so every
   * `append()` in `resolveWorkflowDecision` is skipped and the transcript
   * stays empty (discovered live while writing this test: `entries` came
   * back `[]` with a hand-rolled progress object).
   */
  function makeStep38Task(): { folder: string; canonicalId: string; progress: TaskProgress } {
    const folder = makeFolder();
    const plan = [
      "<!-- ensemble:implementation-checklist -->",
      "",
      "- [x] Split the artifacts",
      "- [ ] Wire the completeness gate",
      "- [ ] Add the retry button",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(folder, "plan-final.md"), plan, "utf8");
    const review = [
      "Readiness: 9/10",
      "",
      "<!-- verified-complete:start -->",
      "- Wire the completeness gate",
      "- Add the retry button",
      "<!-- verified-complete:end -->",
      "",
      "<!-- blockers:start -->",
      "<!-- blockers:end -->",
    ].join("\n");
    fs.writeFileSync(path.join(folder, "impl-high-review.md"), review, "utf8");
    const progress: TaskProgress = {
      taskFolder: path.basename(folder),
      currentStage: "impl-high-review",
      status: "active",
      displayName: "Task A",
      createdAt: "2026-09-26T00:00:00.000Z",
      updatedAt: "2026-09-26T00:00:00.000Z",
      ownership: fixtureOwnershipFor(folder),
      // The reconcile card's render-time staleness predicate
      // (chatView.ts's `reconcilePlanChecklist` entry) only treats the card
      // as still current while this latch is set — matching the real RC1
      // scenario this test reproduces ("This task's plan checklist is
      // flagged unreliable").
      checklistProgressUnreliable: true,
    } as TaskProgress;
    step38WriteProgress(folder, progress);
    return { folder, canonicalId: folder, progress };
  }

  function makeStep38Inventory(canonicalId: string, folder: string, progress: TaskProgress): TaskInventory {
    const inv = Object.create(TaskInventory.prototype) as TaskInventory;
    const task = {
      canonicalId,
      taskFolderPath: folder,
      folderName: path.basename(folder),
      sourceScopeKey: canonicalId,
      progress,
    };
    // @ts-expect-error — direct field init on stub
    inv.visibleTasks = [task];
    // @ts-expect-error — direct field init on stub
    inv.taskByCanonicalId = new Map([[canonicalId, task]]);
    // @ts-expect-error — direct field init on stub
    inv.suppressionAliasMap = new Map();
    inv.refresh = (): Promise<void> => Promise.resolve();
    inv.getTasks = (): Array<typeof task> => [task];
    inv.getTaskById = (id: string): typeof task | undefined => (id === canonicalId ? task : undefined);
    inv.getTaskByPath = (p: string): typeof task | undefined => (p === folder ? task : undefined);
    inv.getVisibleTaskForSuppressedId = (): undefined => undefined;
    inv.getVisibleTaskForSuppressedPath = (): undefined => undefined;
    return inv;
  }

  function makeStep38Store(canonicalId: string): CurrentTaskStore {
    const store = Object.create(CurrentTaskStore.prototype) as CurrentTaskStore;
    store.get = (): string | undefined => canonicalId;
    store.set = (): Promise<void> => Promise.resolve();
    store.clear = (): Promise<void> => Promise.resolve();
    return store;
  }

  /** Real read AND write, unlike the file's own read-only `installRealFs()`
   * above — the confirmed apply commands under test genuinely write
   * plan-final.md through `writeTextFileIfUnchangedV1`. */
  function installStep38RealReadWriteFs(): { restore: () => void } {
    const fsApi = vscode.workspace.fs as unknown as Record<string, unknown>;
    const orig = { readFile: fsApi.readFile, writeFile: fsApi.writeFile, createDirectory: fsApi.createDirectory };
    fsApi.readFile = async (uri: vscode.Uri): Promise<Uint8Array> =>
      new TextEncoder().encode(await fs.promises.readFile(uri.fsPath, "utf8"));
    fsApi.writeFile = async (uri: vscode.Uri, data: Uint8Array): Promise<void> => {
      await fs.promises.writeFile(uri.fsPath, Buffer.from(data));
    };
    fsApi.createDirectory = async (uri: vscode.Uri): Promise<void> => {
      await fs.promises.mkdir(uri.fsPath, { recursive: true });
    };
    return {
      restore: (): void => {
        fsApi.readFile = orig.readFile;
        fsApi.writeFile = orig.writeFile;
        fsApi.createDirectory = orig.createDirectory;
      },
    };
  }

  function installStep38WorkspaceFolders(folder: string): { restore: () => void } {
    const orig = (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders;
    (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = [
      { uri: vscode.Uri.file(path.dirname(folder)), name: "step38-root", index: 0 },
    ];
    return {
      restore: (): void => {
        (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = orig;
      },
    };
  }

  void it(
    "with the ticks, reconcile and plateau cards all pending: Apply on the ticks card names the plateau card it closes, then the reconcile card's duplicate Apply reports 'Already done'",
    async () => {
      const { folder, canonicalId, progress } = makeStep38Task();
      const memento = makeMemento();
      const context = {
        subscriptions: [] as vscode.Disposable[],
        extensionUri: vscode.Uri.file(folder),
        workspaceState: memento,
        globalState: memento,
      } as unknown as vscode.ExtensionContext;
      __extensionContextV1TestOnly.set(context);

      const inventory = makeStep38Inventory(canonicalId, folder, progress);
      const currentTaskStore = makeStep38Store(canonicalId);
      const resumeCalls: unknown[] = [];
      const disposeApplyTicks = vscode.commands.registerCommand(
        "vs-code-ai-helper.applyReviewerVerifiedTicksConfirmed",
        (arg?: unknown) => applyReviewerVerifiedTicksConfirmedV1(inventory, currentTaskStore, arg as never)
      );
      const disposeApplyRecon = vscode.commands.registerCommand(
        "vs-code-ai-helper.applyReconciliationReviewVerifiedTicksConfirmed",
        (arg?: unknown) => applyReconciliationReviewVerifiedTicksConfirmedV1(inventory, currentTaskStore, arg as never)
      );
      const disposeResume = vscode.commands.registerCommand(
        "vs-code-ai-helper.resumeAndApplyCurrentStageAction",
        (arg?: unknown) => {
          resumeCalls.push(arg);
        }
      );
      // `ChatViewProvider.open()` focuses the view via this command — not
      // under test here (no `_executeCommandOverride` is installed in this
      // suite, since that would swallow the real dispatch under test too).
      const disposeFocus = vscode.commands.registerCommand(`${ChatViewProvider.viewType}.focus`, () => undefined);

      const provider = new ChatViewProvider(memento);
      const fake = makeFakeWebviewView();
      const notify = installNotificationRouterCapture();
      const realFs = installStep38RealReadWriteFs();
      const workspace = installStep38WorkspaceFolders(folder);
      try {
        // Card 1: the real reviewer-verified-ticks card.
        const ticksPost = await postApplyReviewerVerifiedTicksDecisionV1(
          vscode.Uri.file(folder),
          canonicalId,
          folder,
          "impl-high-review",
          "Task A"
        );
        assert.equal(ticksPost.kind, "posted");

        // Card 2: the real reconcile card, posted while card 1 is pending —
        // Step 36 must relabel its duplicate option to point at card 1.
        const reconcilePost = await postReconcilePlanChecklistDecisionV1(vscode.Uri.file(folder), canonicalId, folder, {
          currentStage: "impl-high-review",
          displayName: "Task A",
        });
        assert.equal(reconcilePost.kind, "posted");

        // Card 3: the plateau escalation card holding the task paused —
        // built the same way the Step 34/35 tests above construct a real
        // pending `reviewPlateauEscalation` card (that card-building logic
        // is reviewEscalation.ts's own, already covered by
        // reviewEscalation.test.ts / escalationCardPairingV1.test.ts; what
        // is under test here is ChatView's dispatch, not card construction).
        const plateauPosted = await provider.workflowDecisionStore.post(
          decisionInput(canonicalId, {
            decisionId: "plateau-1",
            decisionKey: "reviewPlateauEscalation",
            stage: "impl-high-review",
            whatHappened: "The stage plateaued with 1 blocker outstanding.",
            options: [
              {
                optionId: "keepIterating",
                label: "Keep iterating",
                consequence: "Runs Apply Review once more.",
                resumeKind: "continue",
                effect: { kind: "command", command: "ensemble.keepIterating" },
              },
            ],
            recommendation: { kind: "option", optionId: "keepIterating", reasoning: "The blocker may still clear." },
            gating: { holdsTaskPaused: true, unblocksProgress: true, detail: "This is what holds the task paused." },
          })
        );
        assert.ok(plateauPosted.ok, plateauPosted.ok ? undefined : plateauPosted.reason);

        provider.resolveWebviewView(fake.view);
        await provider.open({ canonicalId, taskFolderPath: folder, stage: "impl-high-review" });
        await waitForStateMessage(fake);

        const pending = provider.workflowDecisionStore.listPending(canonicalId);
        assert.equal(pending.length, 3, "all three cards must be pending before either is answered");
        const ticksDecision = pending.find((d) => d.decisionKey === "applyReviewerVerifiedTicks");
        assert.ok(ticksDecision, "the reviewer-verified-ticks card must be pending");
        const reconcileDecision = pending.find((d) => d.decisionKey === "reconcilePlanChecklist");
        assert.ok(reconcileDecision, "the reconcile card must be pending");

        // Step 36: the reconcile card's duplicate option must already point
        // at the ticks card above, before either is answered.
        const reconcileApplyOption = reconcileDecision.options.find((o) => o.optionId === "applyVerifiedTicks");
        assert.ok(reconcileApplyOption, "the reconcile card must offer applyVerifiedTicks");
        assert.match(
          reconcileApplyOption.label,
          /Same as the reviewer-verified ticks card above/,
          "Step 36: the duplicate option must be relabeled to point at the pending ticks card"
        );

        // Click Apply on the ticks card.
        await fake.send({ type: "resolveWorkflowDecision", decisionId: ticksDecision.decisionId, optionId: "apply" });

        const entriesAfterTicks = await storedStatusLines(folder);
        const ticksAck = entriesAfterTicks.find((e) =>
          e.text.includes('Recorded: "Apply 2 Reviewer-Verified Ticks and try again (one cycle, then stops)"')
        );
        assert.ok(ticksAck, "expected the confirmation line for the ticks card's Apply option");
        assert.match(
          ticksAck.text,
          /stage plateaued with 1 blocker outstanding/,
          "Step 34: the confirmation must name the plateau card the resume will close"
        );

        const finalPlan = fs.readFileSync(path.join(folder, "plan-final.md"), "utf8");
        assert.match(finalPlan, /- \[x\] Wire the completeness gate/);
        assert.match(finalPlan, /- \[x\] Add the retry button/);
        assert.equal(resumeCalls.length, 1, "the ticks card's Apply must dispatch resumeAndApplyCurrentStageAction once");

        // Click Apply on the reconcile card's duplicate option — both items
        // are already ticked via card 1 above, so this must report
        // "Already done", not the generic failure line, and must not tick
        // anything a second time or dispatch resume again.
        await fake.send({
          type: "resolveWorkflowDecision",
          decisionId: reconcileDecision.decisionId,
          optionId: "applyVerifiedTicks",
        });

        const entriesAfterReconcile =
          (lastState(fake)?.entries as Array<{ role: string; text: string }> | undefined) ?? [];
        const alreadyDoneAck = entriesAfterReconcile.find((e) =>
          e.text.includes("Already done: the 2 reviewer-verified ticks are applied.")
        );
        assert.ok(alreadyDoneAck, "expected the structured 'Already done' message on the reconcile card's own thread");
        assert.ok(
          !entriesAfterReconcile.some((e) => e.text.includes("did not complete")),
          "the duplicate Apply must never render the generic failure line"
        );
        assert.equal(
          resumeCalls.length,
          1,
          "the already-done reconcile duplicate must not dispatch resumeAndApplyCurrentStageAction again"
        );
      } finally {
        realFs.restore();
        workspace.restore();
        notify.restore();
        disposeApplyTicks.dispose();
        disposeApplyRecon.dispose();
        disposeResume.dispose();
        disposeFocus.dispose();
        provider.dispose();
        __extensionContextV1TestOnly.reset();
        safeRemoveDir(folder);
      }
    }
  );
});

void describe("Chat With AI — operations re-render gating (RC2 item 11, Steps 43-44)", () => {
  void it("ignores another task's operations and coalesces same-task activity ticks that do not change what the panel shows", async () => {
    const folder = makeFolder();
    const otherFolder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    let op: ReturnType<typeof taskOperations.begin> = null;
    let otherOp: ReturnType<typeof taskOperations.begin> = null;
    const stateCount = (): number => fake.posted.filter((m) => m.type === "state").length;
    const renders = installRenderTrackerV1(provider);
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      // `open()` fires render() without awaiting it, and that render can
      // itself leave a follow-up reactive render queued (Steps 43-44's
      // coalescing loop) — settle() (deterministic: it tracks the actual
      // render() calls and their promises, not wall-clock quiescence) fully
      // before taking the baseline count, or that trailing render could land
      // during the next step's check and be misattributed to it.
      await provider.open(target);
      await renders.settle();
      const countAfterOpen = stateCount();

      // Another task's operation (begin + an activity tick) must never
      // re-render THIS panel — taskOperations.onDidChange carries no payload
      // identifying which task changed, so without the Step 43 signature
      // gate every task's every tick re-rendered every open chat panel.
      otherOp = taskOperations.begin(otherFolder, { label: "Other task work", stage: "impl" });
      assert.ok(otherOp, "expected the other task's operation to be admitted");
      otherOp.reportActivity("doing something");
      await renders.settle();
      assert.equal(stateCount(), countAfterOpen, "another task's operation must not re-render this panel");

      // This task's own operation starting is a new operation for this panel
      // and renders once.
      op = taskOperations.begin(folder, { label: "Doing work", stage: "impl" });
      assert.ok(op, "expected the exclusive operation lock to be acquired");
      await renders.settle();
      assert.ok(stateCount() > countAfterOpen, "starting this task's own operation must render");
      assert.equal(lastState(fake)?.busy, true, "starting this task's own operation must flip busy true");
      const countAfterBusy = stateCount();

      // Progress from the running operation — reportActivity ticks and
      // report()'s `detail` — is run status, which the chat no longer shows
      // (ui14), so none of it may add a render under the signature gate.
      op.reportActivity("step 1");
      op.reportActivity("step 2");
      op.reportActivity("step 3");
      op.report("halfway there");
      op.report("halfway there");
      await renders.settle();
      assert.equal(stateCount(), countAfterBusy, "run-status updates must not add a render");
    } finally {
      if (op) taskOperations.end(op);
      if (otherOp) taskOperations.end(otherOp);
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
      safeRemoveDir(otherFolder);
    }
  });
});

/**
 * The local-append/state-post integration regression the implementation
 * review required (2026-09-28, narrowed Step 44 blocker): the tests above
 * drive the coalescing primitive's two branches directly (necessary for the
 * exact in-flight/already-settled timing), but neither of them goes through
 * the real public `append()` write path or observes an actual webview
 * `state` post — so neither proves the production wiring (persistAppend ->
 * appendChatMessageV1 -> persistDocument -> the synchronous
 * onDidChangeChatHistoryV1 fire -> chatHistorySub -> scheduleReactiveRenderV1
 * -> renderAfterOwnWriteV1) actually produces exactly one render per write.
 * This test drives that whole chain for real, through a real `ChatViewProvider`
 * and fake webview, and counts the posted "state" messages.
 */
void describe("Chat With AI — a single append() produces exactly one render (RC2 item 11, Step 44 local-append regression)", () => {
  void it("append() through the real chatHistorySub signal posts exactly one 'state' message reflecting the new message", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const stateCount = (): number => fake.posted.filter((m) => m.type === "state").length;
    try {
      provider.resolveWebviewView(fake.view);
      const target: ChatTarget = { canonicalId: folder, taskFolderPath: folder, stage: "impl" };
      await provider.open(target);
      await waitForStateMessage(fake);
      // Let the panel's own startup renders (the direct render from open(),
      // plus anything the initial subscriptions may have queued) settle
      // completely before measuring — the assertions below are about the
      // delta ONE subsequent append() adds, not about startup's own count.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const countBeforeAppend = stateCount();

      // `append()` is the real, public production write path used by every
      // chat-send/question/answer flow. It persists to chat-v1.json via
      // `persistAppend` -> `appendChatMessageV1` -> `persistDocument`, which
      // fires `onDidChangeChatHistoryV1` SYNCHRONOUSLY as part of that same
      // write (chatHistoryStore.ts) — the exact in-process signal
      // `chatHistorySub` (chatView.ts's constructor) reacts to by calling
      // `scheduleReactiveRenderV1()`. `append()` then awaits
      // `renderAfterOwnWriteV1`, which folds into (or recognizes the
      // already-settled completion of) that very reactive render instead of
      // starting a redundant second one — by the time `append()` resolves,
      // the one render answering for this write has already posted.
      await provider.append("assistant", "step44-local-append-marker-1", "impl");

      assert.equal(
        stateCount(),
        countBeforeAppend + 1,
        "a single append() must produce exactly one further 'state' post — not zero (a stale render) and not two (a redundant second render)"
      );
      const entriesAfterFirst = (lastState(fake)?.entries as Array<{ text?: string }> | undefined) ?? [];
      assert.ok(
        entriesAfterFirst.some((e) => e.text === "step44-local-append-marker-1"),
        "the one render that happened must actually reflect the appended message, not a stale snapshot from before the write"
      );

      // A second, independent append() must likewise cost exactly one more
      // render — proving the first result was not a one-off coincidence of
      // startup timing.
      const countAfterFirst = stateCount();
      await provider.append("assistant", "step44-local-append-marker-2", "impl");
      assert.equal(
        stateCount(),
        countAfterFirst + 1,
        "a second append() must also produce exactly one further 'state' post"
      );
      const entriesAfterSecond = (lastState(fake)?.entries as Array<{ text?: string }> | undefined) ?? [];
      assert.ok(
        entriesAfterSecond.some((e) => e.text === "step44-local-append-marker-2"),
        "the second render must reflect the second write"
      );
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

/**
 * `ChatViewProvider`'s own-write render-coalescing primitive
 * (`scheduleReactiveRenderV1`/`renderAfterOwnWriteV1`), reached into directly
 * via a narrow internals interface — the implementation review's narrowed
 * Step 44 blocker (2026-09-28) is about the EXACT timing relationship
 * between a write's own synchronous `chatHistorySub`/`decisionsSub` fire and
 * whichever call site later reaches `renderAfterOwnWriteV1`, which is not
 * reliably reproducible by racing real async I/O through the public
 * `append()` API. These tests drive that relationship directly instead.
 */
interface ChatViewProviderOwnWriteInternalsV1 {
  render(): Promise<void>;
  scheduleReactiveRenderV1(): void;
  renderAfterOwnWriteV1(sinceGenerationV1: number): Promise<void>;
  reactiveRenderRequestGenerationV1: number;
  reactiveRenderSettledV1: Promise<void>;
}

void describe("Chat With AI — own-write render exactly-once (RC2 item 11, Step 44 narrowed blocker)", () => {
  void it("does not start a second render while its own write's reactive render is still in flight", async () => {
    const provider = new ChatViewProvider(makeMemento());
    const internals = provider as unknown as ChatViewProviderOwnWriteInternalsV1;
    let renderCalls = 0;
    let releaseGate: (() => void) | undefined;
    internals.render = (): Promise<void> =>
      new Promise<void>((resolve) => {
        renderCalls++;
        releaseGate = resolve;
      });
    try {
      // Captured BEFORE the write, exactly as every real call site does.
      const sinceGenerationV1 = internals.reactiveRenderRequestGenerationV1;
      // The write's own synchronous chatHistorySub/decisionsSub fire.
      internals.scheduleReactiveRenderV1();
      assert.equal(renderCalls, 1, "expected the reactive render to have started synchronously");

      const ownWrite = internals.renderAfterOwnWriteV1(sinceGenerationV1);
      let ownWriteSettled = false;
      void ownWrite.then(() => {
        ownWriteSettled = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(renderCalls, 1, "the own-write helper must not start a second, concurrent render() call");
      assert.equal(ownWriteSettled, false, "renderAfterOwnWriteV1 must still be waiting on the in-flight render");

      assert.ok(releaseGate, "expected a pending render to release");
      releaseGate();
      await ownWrite;
      assert.equal(renderCalls, 1, "renderAfterOwnWriteV1 must not add a redundant render once the in-flight one lands");
    } finally {
      provider.dispose();
    }
  });

  void it("does not render again when the reactive render for its own write already fully settled before the helper ran", async () => {
    const provider = new ChatViewProvider(makeMemento());
    const internals = provider as unknown as ChatViewProviderOwnWriteInternalsV1;
    let renderCalls = 0;
    internals.render = (): Promise<void> => {
      renderCalls++;
      return Promise.resolve();
    };
    try {
      const sinceGenerationV1 = internals.reactiveRenderRequestGenerationV1;
      // The write's own synchronous fire, allowed to fully settle BEFORE the
      // write path reaches renderAfterOwnWriteV1 — the exact ordering a path
      // like resolveWorkflowDecision can hit (it awaits further appends and a
      // dispatched command between its own write and this call).
      internals.scheduleReactiveRenderV1();
      await internals.reactiveRenderSettledV1;
      assert.equal(renderCalls, 1, "expected the reactive render to have completed");

      await internals.renderAfterOwnWriteV1(sinceGenerationV1);
      assert.equal(
        renderCalls,
        1,
        "renderAfterOwnWriteV1 must recognize the already-settled render reflects this write, and not render again"
      );
    } finally {
      provider.dispose();
    }
  });

  void it("still renders directly when the write's own event never fired (fallback path)", async () => {
    const provider = new ChatViewProvider(makeMemento());
    const internals = provider as unknown as ChatViewProviderOwnWriteInternalsV1;
    let renderCalls = 0;
    internals.render = (): Promise<void> => {
      renderCalls++;
      return Promise.resolve();
    };
    try {
      const sinceGenerationV1 = internals.reactiveRenderRequestGenerationV1;
      // No scheduleReactiveRenderV1() call happened on this write's behalf
      // (e.g. it failed before reaching persistDocument, or this instance
      // wasn't showing the write's target) — a direct render is still owed.
      await internals.renderAfterOwnWriteV1(sinceGenerationV1);
      assert.equal(renderCalls, 1, "expected a direct fallback render when the write's own event never fired");
    } finally {
      provider.dispose();
    }
  });
});

void describe("bugs5 Step 6: Dismiss on the idle 'checklist is flagged unreliable' card", () => {
  void it("records a Dismissed line, hides the card across a reload, and a new generation brings it back", async () => {
    const folder = makeFolder();
    const memento = makeMemento();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    const target = { canonicalId: folder, taskFolderPath: folder, stage: "impl" as const };
    const flagGeneration = async (setAt: string): Promise<void> => {
      await patchTaskProgressStrictV1(vscode.Uri.file(folder), (progress) => ({
        ...progress,
        checklistProgressUnreliable: true,
        checklistProgressUnreliableReason: "claims did not match any plan item",
        checklistProgressUnreliableSetAt: setAt,
      }));
    };
    const idleCards = (fake: FakeWebviewView): readonly WorkflowDecisionV1[] =>
      lastDecisions(fake).filter((d) => d.decisionId.startsWith("idle-reconcile:"));
    try {
      await flagGeneration("2026-11-01T18:00:00.000Z");

      const first = new ChatViewProvider(memento);
      const firstView = makeFakeWebviewView();
      first.resolveWebviewView(firstView.view);
      await first.open(target);
      await waitForStateMessage(firstView);
      const cards = idleCards(firstView);
      assert.equal(cards.length, 1, "the idle card is shown while the flag is set");

      await firstView.send({ type: "resolveWorkflowDecision", decisionId: cards[0]!.decisionId, optionId: "__dismiss__" });
      const entries = await storedStatusLines(folder);
      assert.ok(
        entries.some((e) => e.role === "assistant" && /^Dismissed "This task's plan checklist is flagged unreliable"/.test(e.text)),
        "a Dismissed line is recorded in the task's stored chat (and logged to Notifications)"
      );
      assert.equal(idleCards(firstView).length, 0, "the card is gone after Dismiss");
      first.dispose();

      // A reload: a new provider over the same stored state still hides it.
      const second = new ChatViewProvider(memento);
      const secondView = makeFakeWebviewView();
      second.resolveWebviewView(secondView.view);
      await second.open(target);
      await waitForStateMessage(secondView);
      assert.equal(idleCards(secondView).length, 0, "the card stays hidden after a reload");
      second.dispose();

      // A new round sets the flag again: a new generation, so the card comes back.
      await flagGeneration("2026-11-01T19:30:00.000Z");
      const third = new ChatViewProvider(memento);
      const thirdView = makeFakeWebviewView();
      third.resolveWebviewView(thirdView.view);
      await third.open(target);
      await waitForStateMessage(thirdView);
      assert.equal(idleCards(thirdView).length, 1, "the card returns when a round flags the checklist again");
      third.dispose();
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      safeRemoveDir(folder);
    }
  });

  void it("dismissing the real reconcile card does not make the idle card appear in its place", async () => {
    const folder = makeFolder();
    const memento = makeMemento();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs();
    const target = { canonicalId: folder, taskFolderPath: folder, stage: "impl" as const };
    try {
      await patchTaskProgressStrictV1(vscode.Uri.file(folder), (progress) => ({
        ...progress,
        checklistProgressUnreliable: true,
        checklistProgressUnreliableSetAt: "2026-11-01T18:00:00.000Z",
      }));
      const provider = new ChatViewProvider(memento);
      const view = makeFakeWebviewView();
      const posted = await provider.workflowDecisionStore.post(
        decisionInput(folder, { decisionId: "real-reconcile", decisionKey: "reconcilePlanChecklist" })
      );
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);
      provider.resolveWebviewView(view.view);
      await provider.open(target);
      await waitForStateMessage(view);
      await view.send({ type: "resolveWorkflowDecision", decisionId: "real-reconcile", optionId: "__dismiss__" });
      const remaining = lastDecisions(view);
      assert.equal(remaining.length, 0, "neither the real card nor an idle replacement is shown");
      provider.dispose();
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      safeRemoveDir(folder);
    }
  });
});

void describe("bugs5 Steps 7 and 9: a card a running command waits on", () => {
  const commitPushCard = (folder: string): CreateWorkflowDecisionInputV1 =>
    decisionInput(folder, {
      decisionId: "cp-1",
      decisionKey: "commitPushFinalScopeConfirmation",
      stage: "publish",
      options: [
        {
          optionId: "commitAndPush",
          label: "Commit & Push",
          consequence: "Stages these files, commits them, and pushes the branch.",
          recordedNext: "staging, committing and pushing now",
          resumeKind: "continue",
          effect: { kind: "doNothing" },
        },
        {
          optionId: "viewFullList",
          label: "View Full List",
          consequence: "Shows every file, then asks this same question again.",
          recordedNext: "showing the list; the confirmation is offered again",
          resumeKind: "continue",
          effect: { kind: "doNothing" },
        },
        {
          optionId: "cancel",
          label: "Not now",
          consequence: "Nothing is staged, committed or pushed. Choose Commit & Push again when you're ready.",
          recordedNext: "stopped; nothing was staged, committed or pushed",
          resumeKind: "continue",
          effect: { kind: "doNothing" },
        },
      ],
      recommendation: { kind: "option", optionId: "commitAndPush", reasoning: "Looks right." },
      gating: {
        holdsTaskPaused: false,
        unblocksProgress: true,
        detail: "the commit and push",
        waitingCommand: "Commit & Push",
        waitingNothingDone: "committed",
      },
    });

  void it("records each choice in its own words, never 'this does nothing further'", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const view = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      const posted = await provider.workflowDecisionStore.post(commitPushCard(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);
      provider.resolveWebviewView(view.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "publish" });
      await waitForStateMessage(view);
      const [card] = lastDecisions(view) as ReadonlyArray<WorkflowDecisionV1 & { headingText?: string; dismissTitle?: string; waitingNote?: string }>;
      assert.equal(card?.headingText, "Commit & Push is waiting for your answer");
      assert.match(card?.waitingNote ?? "", /Dismissing stops this Commit & Push; nothing is committed\./);
      assert.match(card?.dismissTitle ?? "", /Dismissing stops this Commit & Push; nothing is committed\./);

      await view.send({ type: "resolveWorkflowDecision", decisionId: "cp-1", optionId: "commitAndPush" });
      const entries = await storedStatusLines(folder);
      const recorded = entries.find((e) => e.role === "assistant" && e.text.startsWith("Recorded:"));
      assert.ok(recorded, "a Recorded line is written");
      assert.match(recorded.text, /^Recorded: "Commit & Push" — staging, committing and pushing now\./);
      assert.doesNotMatch(recorded.text, /does nothing further/);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("Dismiss says the command stopped, that nothing was committed, and how to start again", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const view = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      await provider.workflowDecisionStore.post(commitPushCard(folder));
      provider.resolveWebviewView(view.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "publish" });
      await waitForStateMessage(view);
      await view.send({ type: "resolveWorkflowDecision", decisionId: "cp-1", optionId: "__dismiss__" });
      const entries = await storedStatusLines(folder);
      const dismissed = entries.find((e) => e.role === "assistant" && e.text.startsWith("Dismissed"));
      assert.ok(dismissed);
      assert.match(
        dismissed.text,
        /Commit & Push stopped because the confirmation was dismissed; nothing was committed\. Choose Commit & Push to start again\./
      );
      assert.doesNotMatch(dismissed.text, /Nothing was run and task\.md was not changed/);
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

void describe("Chat With AI — stage arrows", () => {
  void it("marks the button towards the current stage's open card, with the Tasks pane's count", async () => {
    const folder = makeFolder(); // current stage: impl
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    const realFs = installRealFs(); // the count needs the task's current stage from task-progress.json
    try {
      const posted = await provider.workflowDecisionStore.post(decisionInput(folder));
      assert.ok(posted.ok, posted.ok ? undefined : posted.reason);
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "plan-low-review" });
      await waitForState(fake, (s) => (s.target as { stage?: string } | undefined)?.stage === "plan-low-review");
      const nav = lastState(fake)?.stageNav as {
        previous?: { stage: string; attention: number };
        next?: { stage: string; label: string; attention: number };
      };
      assert.equal(nav.previous?.stage, "plan-high-review");
      assert.equal(nav.previous?.attention, 0);
      assert.equal(nav.next?.stage, "impl");
      assert.equal(nav.next?.label, "Chat with Implementation [1]");
    } finally {
      realFs.restore();
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });

  void it("opens the chosen stage of the same task, and ignores anything that isn't a stage", async () => {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture();
    try {
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl", taskName: "T" });
      await waitForStateMessage(fake);
      await fake.send({ type: "openStage", stage: "../escape", canonicalId: folder });
      await fake.send({ type: "openStage", stage: "completed", canonicalId: folder });
      // A click painted for another task (the panel switched before the new buttons painted).
      await fake.send({ type: "openStage", stage: "publish", canonicalId: "/some/other/task" });
      await fake.send({ type: "openStage", stage: "impl-high-review", canonicalId: folder });
      await waitForState(fake, (s) => (s.target as { stage?: string } | undefined)?.stage === "impl-high-review");
      const target = lastState(fake)?.target as { stage: string; canonicalId: string; taskName?: string };
      assert.equal(target.stage, "impl-high-review");
      assert.equal(target.canonicalId, folder);
      assert.equal(target.taskName, "T");
      const stages = fake.posted
        .filter((m) => m.type === "state")
        .map((m) => (m.target as { stage: string }).stage);
      assert.ok(!stages.includes("completed") && !stages.includes("../escape") && !stages.includes("publish"));
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  });
});

void describe("Chat With AI — an option that only opens AI Models keeps its card (v1 fixes 3, item 7)", () => {
  const OPEN = "vs-code-ai-helper.openAiModels";

  async function withCard(
    run: (input: {
      provider: ChatViewProvider;
      cmds: ReturnType<typeof installExecuteCommandCapture>;
      folder: string;
      state: () => string | undefined;
      lines: () => Promise<string[]>;
    }) => Promise<void>
  ): Promise<void> {
    const folder = makeFolder();
    const provider = new ChatViewProvider(makeMemento());
    const fake = makeFakeWebviewView();
    const notify = installNotificationRouterCapture();
    const cmds = installExecuteCommandCapture({ outcome: "done" });
    try {
      const posted = await provider.workflowDecisionStore.post(
        decisionInput(folder, {
          options: [{
            optionId: "doIt",
            label: "Change the model in AI Models",
            consequence: "Opens AI Models.",
            resumeKind: "unpause",
            effect: { kind: "command", command: OPEN, args: ["impl"] },
          }],
        })
      );
      assert.ok(posted.ok);
      provider.resolveWebviewView(fake.view);
      await provider.open({ canonicalId: folder, taskFolderPath: folder, stage: "impl" });
      await waitForStateMessage(fake);
      cmds.calls.length = 0;
      await run({
        provider,
        cmds,
        folder,
        state: () => provider.workflowDecisionStore.get("decision-1")?.state,
        lines: async () => (await storedStatusLines(folder)).map((entry) => entry.text),
      });
    } finally {
      notify.restore();
      cmds.restore();
      provider.dispose();
      safeRemoveDir(folder);
    }
  }

  void it("stays pending in a normal window, with one chat line and no 'applying now'", async () => {
    await withCard(async ({ provider, cmds, state, lines }) => {
      await provider.resolveWorkflowDecision("decision-1", "doIt");
      assert.deepEqual(cmds.calls.filter((call) => call.id === OPEN), [{ id: OPEN, args: ["impl"] }]);
      assert.equal(state(), "pending");
      const text = (await lines()).join("\n");
      assert.match(text, /card is still open/);
      assert.doesNotMatch(text, /applying now/);
    });
  });

  void it("stays pending in a viewer, which opens the view itself and sends nothing to the runner", async () => {
    await withCard(async ({ provider, cmds, state }) => {
      let relayed = 0;
      provider.setInteractionServices({
        resolveWorkflowDecision: () => {
          relayed += 1;
          return Promise.resolve({ ok: true });
        },
      } as unknown as ChatInteractionServicesV1);
      await provider.resolveWorkflowDecision("decision-1", "doIt");
      assert.equal(relayed, 0);
      assert.equal(cmds.calls.filter((call) => call.id === OPEN).length, 1);
      assert.equal(state(), "pending");
    });
  });

  void it("an answer relayed by an older viewer is handed back and leaves the card pending", async () => {
    await withCard(async ({ provider, cmds, state }) => {
      const outcome = await provider.resolveWorkflowDecisionForRelayV1("decision-1", "doIt");
      assert.deepEqual(outcome.viewerEffect, { command: OPEN, args: ["impl"] });
      assert.equal(outcome.transitioned, false);
      assert.equal(cmds.calls.length, 0, "the runner opens nothing");
      assert.equal(state(), "pending");
    });
  });

  void it("a late click on an answered card never says the card is still open", async () => {
    await withCard(async ({ provider, lines }) => {
      await provider.workflowDecisionStore.resolve("decision-1", "doIt");
      await provider.resolveWorkflowDecision("decision-1", "doIt");
      assert.doesNotMatch((await lines()).join("\n"), /card is still open/);
    });
  });

  for (const failure of ["the sidebar opens but the view doesn't", "the focus command fails"]) {
    void it(`when ${failure}, the result is refused, the chat says so and the card stays`, async () => {
      await withCard(async ({ provider, state, lines }) => {
        const commands = vscode.commands as unknown as {
          _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
        };
        const neverVisible = { reveal: () => false, isVisible: () => false } as unknown as SettingsViewProvider;
        const results: unknown[] = [];
        const ran: string[] = [];
        commands._executeCommandOverride = async (id: string): Promise<unknown> => {
          ran.push(id);
          if (id === OPEN) {
            results.push(await revealSettingsView(neverVisible, 20));
            return results[0];
          }
          if (id.endsWith("settingsView.focus") && failure.startsWith("the focus")) throw new Error("no such command");
          return undefined;
        };
        await provider.resolveWorkflowDecision("decision-1", "doIt");
        assert.deepEqual(results, [{ outcome: "refused", message: AI_MODELS_NOT_OPENED_MESSAGE_V1 }]);
        assert.ok(ran.includes("workbench.view.extension.ai-helper"), "the sidebar is the last resort");
        assert.ok((await lines()).join("\n").includes(AI_MODELS_NOT_OPENED_MESSAGE_V1));
        assert.equal(state(), "pending");
      });
    });
  }
});
