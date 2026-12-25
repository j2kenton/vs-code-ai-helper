import * as vscode from "vscode";
import { runWithAutomaticOriginV1 } from "../state/automationDispatchContextV1";
import { taskOperations, TaskOperationHandle } from "./taskOperations";
import {
  announceAutoStartBestEffortV1,
  recordRunningIntentBestEffortV1,
  recordScheduledIntentBestEffortV1,
  recordTerminalIntentBestEffortV1,
  SchedulingIntentMetadataV1,
} from "../state/schedulingIntentV1";
import {
  openScheduledAutomationRoundLedgerRowBestEffortV1,
  setPendingAutomationRoundIntentV1,
  terminalizeRoundV1,
} from "./roundLedgerV1";
import { writeRunLog } from "./runLog";
import { appendChatMessageV1 } from "./chatHistoryStore";
import { peekRecentStageActionRefusalReasonV1 } from "./stageActionRefusalV1";
import {
  AutomationCommandOutcomeV1,
  clearAutomationCommandOutcomeV1,
  disarmAutomationCommandOutcomeV1,
  takeAutomationCommandOutcomeV1,
} from "./automationCommandOutcomeV1";

/**
 * Lock-safe guarded dispatch for automation chains (auto-review,
 * auto-advance, fast-forward). Several settings let one completed operation
 * automatically start the next command in the workflow, but the follow-up
 * command claims the same task's exclusive operation lock — dispatching it
 * inline while a root operation still holds that lock makes the follow-up
 * refuse against its own chain and silently never run.
 *
 * `scheduleAutomationChain` is the single dispatch point for those chains —
 * follow-ups are always dispatched as commands, never run inline inside a
 * live root operation. A chain is dispatched immediately when no root
 * operation is given (nothing holds the lock), or deferred until the root
 * operation ends successfully (a failed or cancelled root must not fire its
 * tail). The module also enforces a per-task duplicate-chain guard: at most
 * one chain with the same (taskKey, chainId) may be pending or running at a
 * time — a second schedule while the first is still outstanding is dropped,
 * not queued.
 */

export interface AutomationDispatch {
  command: string;
  arg?: unknown;
  /**
   * Duplicate-guard scope, normally the task folder path. When present, a
   * second chain with the same (taskKey, chainId) while this one is still
   * pending or running is dropped.
   */
  taskKey?: string;
  /**
   * Duplicate-guard identity within the task; defaults to `command`. Chains
   * that must never run concurrently even though they dispatch different
   * commands (e.g. a single review pass vs. the review-and-fix loop) share
   * an explicit chainId such as "auto-review".
   */
  chainId?: string;
  /**
   * Fire-time re-check for automatic chains: evaluated immediately before
   * the command is executed (both the immediate and the deferred dispatch
   * paths). When it returns false the chain is dropped — the guard slot is
   * released and the schedule promise resolves false without dispatching.
   *
   * Automatic schedulers attach a closure over their settings gate (e.g.
   * `() => resolveAutoRunMode(kind) !== "off"`), so a chain queued while an
   * automation option was on is dropped at fire time if the user has since
   * turned the option off. Manual invocations never route through this
   * module and are unaffected.
   */
  stillEnabled?: () => boolean;
  /**
   * wf10 item 14 / Part 7 step 17: when true, the DEFERRED dispatch path
   * fires once the root operation ends in ANY terminal state — succeeded,
   * failed, cancelled, or interrupted — instead of only "succeeded".
   *
   * Most chains are a genuine CONTINUATION of the root operation's own work
   * (e.g. "generate the plan, then review it") and correctly must not fire
   * after a failed/cancelled root — there is nothing finished to continue
   * from. A Publish-review dispatch is different: by the time it is
   * scheduled, `currentStage` has already been durably persisted to
   * "publish" (the write already landed on disk). That transition is a
   * committed fact regardless of how the triggering root operation's own
   * REMAINING work (a chained Fast-Forward loop, its post-loop reporting,
   * etc.) subsequently concludes. Requiring the whole root operation to
   * additionally end "succeeded" ties an already-committed stage's owed
   * verification to an unrelated operation's outcome — exactly the
   * "stage moves and its work does not" defect described in wf10 item 14.
   * Leave false for every other chain, whose semantics correctly depend on
   * the root actually succeeding.
   */
  dispatchEvenIfRootFails?: boolean;
  /**
   * Fires synchronously, once, immediately before the schedule promise
   * resolves `false` — i.e. whenever the chain is dropped rather than
   * dispatched. Lets a caller report the SPECIFIC reason a drop happened
   * (duplicate chain vs. automation disabled meanwhile vs. the root
   * operation ending unsuccessfully) instead of a single hardcoded message
   * that is only accurate for one of those causes (wf10 item 2: a refusal
   * must name its real condition, not a generic fallback that happens to
   * fit the most common case).
   */
  onDropped?: (reason: "duplicate-chain" | "automation-disabled" | "root-operation-unsuccessful") => void;
  /**
   * Fires once when the dispatched command ran but resolved `false` (it
   * declined to start any work), beside the ledger `dropped` write. Lets a
   * caller report that a hand-over it scheduled did not actually start.
   */
  onDeclined?: () => void;
  /**
   * Hand-off metadata for the scheduling-intent ledger (task: "Actionable
   * Hand-offs", PART 6) — what caused this dispatch, the `ensemble.*`
   * setting (if any) that controls it, roughly when it is expected, and
   * whether it will retry on its own. Omitted at most of the 12 call sites
   * today; those get a generic entry derived from `command` instead (see
   * `recordScheduledIntentBestEffortV1`), so the ledger is complete from day
   * one and enriched per site incrementally.
   */
  intent?: SchedulingIntentMetadataV1;
}

/** Snapshot shape scheduleAutomationChain needs from an ended operation. */
export interface AutomationChainEndSnapshot {
  readonly id: string;
  readonly state: string;
}

/** Injectable seams so the scheduling policy is unit-testable without a host. */
export interface AutomationChainDeps {
  onDidEnd(
    listener: (snapshot: AutomationChainEndSnapshot) => void
  ): { dispose(): void };
  execute(command: string, arg: unknown): Thenable<unknown>;
}

function defaultDeps(): AutomationChainDeps {
  return {
    onDidEnd: (listener) => taskOperations.onDidEnd(listener),
    execute: (command, arg) => vscode.commands.executeCommand(command, arg),
  };
}

/**
 * Chains currently pending or running, keyed by `${taskKey}::${chainId}`,
 * each mapped to a unique token identifying the specific claim plus that
 * claim's expiry. The token lets a superseded claim's own (delayed) release
 * become a safe no-op instead of deleting a different, later claim that has
 * since taken the same key — see releaseAutomationChain below. The expiry is
 * the fix for workflow-6 Item 1: this map is in-memory and this module's
 * `release` closures are the only thing that ever clears an entry, so a
 * dispatch whose owning process crashes, is cancelled, or otherwise never
 * reaches its `release()` call (any error path around `scheduleAutomationChain`
 * that does not go through its own release plumbing) leaves the entry behind
 * for the life of the extension host. `isAutomationChainActive` is consulted
 * by `scheduleTaskResume.ts`'s recovery reclaimer to decide whether a pending
 * continuation is safe to re-dispatch — an unbounded guard therefore does not
 * just leak a map entry, it can suppress recovery of a stranded task forever
 * (observed 2026-08-17: a completed run's rejected continuation sat idle for
 * ~2.5 hours because nothing ever cleared the guard). A live process renews
 * nothing here; the expiry is a ceiling on how long any one claim may block a
 * reclaim, not a lease that needs refreshing.
 */
interface ChainGuardEntryV1 {
  readonly token: symbol;
  readonly expiresAt: number;
}

const activeChainKeys = new Map<string, ChainGuardEntryV1>();

/**
 * How long a claimed guard slot may block a duplicate dispatch (or a
 * recovery reclaim) before it is treated as abandoned. Generous relative to
 * any legitimate chain observed in this codebase: a chain deferred until a
 * root operation ends can span a full CLI run (`cliRunTimeout` is 60
 * minutes — see cliAgentRunner.ts) plus review/finalize overhead on top, and
 * `scheduleTaskResume.ts`'s own `STALE_DISPATCH_GRACE_MS` uses 90 minutes as
 * its "clearly dead" threshold for the same class of stranded state. Two
 * hours keeps this guard clearly outside that range so it never
 * false-positives on a slow-but-live chain, while still guaranteeing it
 * cannot block recovery "forever" the way the unbounded version did.
 */
export const DEFAULT_CHAIN_GUARD_TTL_MS = 2 * 60 * 60 * 1000;

function chainGuardKey(taskKey: string, chainId: string): string {
  return `${taskKey}::${chainId}`;
}

/**
 * Drop `key`'s entry if it has expired. Called from both the read side
 * (`isAutomationChainActive`) and the write side (`claimChainGuard`) so an
 * expired guard is self-healing: the very next check or claim after
 * expiry clears it, with no separate sweep needed.
 */
function pruneIfExpiredV1(key: string, now: number): void {
  const entry = activeChainKeys.get(key);
  if (entry && entry.expiresAt <= now) {
    activeChainKeys.delete(key);
  }
}

/**
 * True when a chain with this (taskKey, chainId) is pending or running AND
 * its guard has not expired. An expired guard is pruned as a side effect and
 * reported inactive — see the module doc comment above.
 */
export function isAutomationChainActive(
  taskKey: string,
  chainId: string,
  now: number = Date.now()
): boolean {
  const key = chainGuardKey(taskKey, chainId);
  pruneIfExpiredV1(key, now);
  return activeChainKeys.has(key);
}

/** Test-only: clear guard state between unit tests. */
export function resetAutomationChainGuards(): void {
  activeChainKeys.clear();
}

/**
 * Test-only: install a guard entry with an explicit expiry, bypassing the
 * normal claim path. Lets a test simulate a claim that never reached its own
 * `release()` (a crashed/cancelled dispatch) and then assert on what happens
 * once that entry's expiry has passed, without needing a real clock or a
 * dispatch that actually hangs.
 */
export function __setAutomationChainGuardForTestV1(
  taskKey: string,
  chainId: string,
  expiresAt: number
): void {
  activeChainKeys.set(chainGuardKey(taskKey, chainId), { token: Symbol(chainId), expiresAt });
}

/**
 * Release a (taskKey, chainId) guard slot early, before the dispatch that
 * currently holds it has settled.
 *
 * Needed specifically for a review that auto-advances directly into the
 * *next* review stage and re-dispatches under the same "auto-review"
 * chainId (e.g. plan-high-review scoring above threshold and starting
 * plan-low-review): that follow-up call happens synchronously inside the
 * still-running command this very chain slot was claimed for, so without
 * releasing first, claimChainGuard sees its own not-yet-settled outer
 * dispatch as a "duplicate" and silently drops the follow-up — the task is
 * left sitting on the new review stage with nothing running. The caller
 * must only call this when it is actually handing off to a successor link
 * in the same logical chain, immediately before the next scheduleAutomationChain
 * call (synchronously, so no unrelated trigger can claim the slot in between).
 */
export function releaseAutomationChain(
  taskKey: string | undefined,
  chainId: string
): void {
  if (!taskKey) {
    return;
  }
  activeChainKeys.delete(chainGuardKey(taskKey, chainId));
}

/**
 * Claim the (taskKey, chainId) guard slot. Returns a release function, or
 * undefined when an identical chain is already pending/running (duplicate —
 * caller must drop the new chain).
 *
 * The returned release only clears the slot while it still holds THIS
 * claim's token — if releaseAutomationChain (or a later claim) has already
 * superseded it, release() is a safe no-op rather than deleting whatever
 * newer claim now owns the key.
 */
function claimChainGuard(
  taskKey: string | undefined,
  chainId: string,
  now: number = Date.now(),
  ttlMs: number = DEFAULT_CHAIN_GUARD_TTL_MS
): (() => void) | undefined {
  if (!taskKey) {
    return () => undefined; // Unscoped chains are not guarded.
  }
  const key = chainGuardKey(taskKey, chainId);
  pruneIfExpiredV1(key, now);
  if (activeChainKeys.has(key)) {
    return undefined;
  }
  const token = Symbol(key);
  activeChainKeys.set(key, { token, expiresAt: now + ttlMs });
  return () => {
    if (activeChainKeys.get(key)?.token === token) {
      activeChainKeys.delete(key);
    }
  };
}

/**
 * Best-effort close of the generic round-ledger row
 * `openScheduledAutomationRoundLedgerRowBestEffortV1` /
 * `openAutomationRoundLedgerRowBestEffortV1` opened for this dispatch (wf
 * "make the stage chat a record of work" Part 4 step 12/13) — called from
 * EVERY point this dispatch can end, not only the `deps.execute` settle
 * points: a chain dropped before it ever reaches `deps.execute` (automation
 * disabled meanwhile, or the root operation it was deferred behind ended
 * unsuccessfully) already has a `"scheduled"` row from the schedule-time open
 * above, and closing it here is what the narrowed blocker "dropped/cancelled
 * scheduling paths record only a terminal scheduling intent, never a ledger
 * ending" asks for. No-op when `taskKey`/`intentId` is absent (nothing was
 * ever opened to close) or when a richer call site (`claimReviewAttempt` +
 * its own terminalizer) already closed the SAME row with real per-round facts
 * — `terminalizeRoundV1` is idempotent, and the `deps.execute` settle points
 * fire strictly after the dispatched command's own promise (and any
 * terminalization it performed internally) has already resolved, so they can
 * only ever WIN the race for a row nothing else closed.
 *
 * `dropReason`, added 2026-08-27 (review follow-up, narrowed completion
 * blocker: "terminalizeGenericAutomationRoundBestEffortV1 creates an outcome
 * only for failed ... the root-unsuccessful branch also records the
 * scheduling intent as cancelled but the ledger as dropped ... leaving the
 * two durable classifications inconsistent"): every chain-drop call site
 * passes a short reason, so a dropped/cancelled row's `outcome.rejectionReason`
 * is never silently absent the way it was before — only `"failed"` carried
 * one.
 *
 * Ledger state corrected 2026-08-27 (second review follow-up, blocker "dropped
 * automation chains are terminalized as cancelled contrary to the plan"):
 * every chain-drop path below now passes the round-ledger's OWN `"dropped"`
 * state to this function — `RoundLedgerStateV1` (`taskProgress.ts`) has a
 * `"dropped"` value distinct from `"cancelled"` (the latter reserved for a
 * genuinely user-cancelled operation, `taskActionCoordinatorV1.ts`'s
 * `kind: "cancelled"`/`code: "userCancelled"`), so the plan's "chain-drop
 * paths terminalize the round ledger as `dropped`" requirement is directly
 * expressible and no longer needs to borrow the scheduling-intent store's
 * narrower vocabulary. The scheduling-intent record at each call site keeps
 * recording `"cancelled"` unchanged — a different store, with its own
 * `SchedulingIntentLifecycleStateV1` vocabulary that genuinely has no
 * `"dropped"` value — so the two stores now each use the state that is
 * actually correct for what they track, rather than being forced to agree on
 * one that fit neither.
 */
export function terminalizeGenericAutomationRoundBestEffortV1(
  taskKey: string | undefined,
  intentId: string | undefined,
  state: "completed" | "failed" | "dropped" | "cancelled",
  errorOrReason?: unknown,
  extraAttemptIds: readonly string[] = []
): void {
  if (!taskKey || !intentId) {
    return;
  }
  const outcome =
    state === "failed"
      ? { rejectionReason: errorOrReason instanceof Error ? errorOrReason.message : String(errorOrReason) }
      : (state === "dropped" || state === "cancelled") && typeof errorOrReason === "string"
        ? { rejectionReason: errorOrReason }
        : undefined;
  void terminalizeRoundV1(intentId, state, outcome, {
    taskFolderUri: vscode.Uri.file(taskKey),
    ...(extraAttemptIds.length > 0 ? { extraAttemptIds } : {}),
  })
    .then((result) => {
      // pre-1.0.0 register item 16 / plan step 10: a dispatched round that
      // never invoked a provider or changed anything was otherwise invisible
      // in runs/ — the one place an operator looks for what happened held
      // nothing. Write a short, honest run log for exactly this case
      // (dropped with a reason, on a row this call actually terminalized —
      // never on a row something else already closed), best-effort.
      if (state === "dropped" && result.ok && !result.alreadyTerminal) {
        const reason = typeof errorOrReason === "string" ? errorOrReason : "the dispatched command declined to run";
        void writeRunLog(
          vscode.Uri.file(taskKey),
          "automation",
          result.entry.stage,
          `# Automation Round Not Started\n\n` +
            `The scheduled \`${result.entry.mode}\` round for stage \`${result.entry.stage}\` ended ` +
            `without invoking a provider or changing anything, and was not started.\n\n` +
            `Reason: ${reason}\n`
        ).catch(() => {
          // Best-effort — never surfaces to the dispatch caller.
        });
      }
    })
    .catch(() => {
      // Best-effort — never surfaces to the dispatch caller.
    });
}

/**
 * A dispatched command that returned normally ends its round `completed` —
 * unless it reported that the round failed or was cancelled
 * (`reportAutomationCommandOutcomeV1`), in which case the row records that
 * state with the reason and every attempt the round made. Without this, a Plan
 * generation whose every candidate failed was recorded as a completed round
 * with no attempts.
 */
function terminalizeAfterCommandReturnedBestEffortV1(
  taskKey: string | undefined,
  intentId: string | undefined,
  reported: AutomationCommandOutcomeV1 | undefined
): void {
  if (reported === undefined) {
    terminalizeGenericAutomationRoundBestEffortV1(taskKey, intentId, "completed");
    return;
  }
  if (reported.state === "stopped") {
    void endStoppedAutomationRoundBestEffortV1(taskKey, intentId, reported);
    return;
  }
  terminalizeGenericAutomationRoundBestEffortV1(taskKey, intentId, reported.state, reported.reason, reported.attemptIds);
}

/**
 * The row ends `completed` with the stop reason as its chat line. When nothing
 * was left to close (a review adopted the row, or the ledger could not be
 * written), the reason is posted on its own so it is never lost.
 */
async function endStoppedAutomationRoundBestEffortV1(
  taskKey: string | undefined,
  intentId: string | undefined,
  stopped: Extract<AutomationCommandOutcomeV1, { state: "stopped" }>
): Promise<void> {
  if (!taskKey) {
    return;
  }
  if (intentId) {
    const closed = await terminalizeRoundV1(intentId, "completed", undefined, {
      taskFolderUri: vscode.Uri.file(taskKey),
      visibleEndingText: stopped.reason,
    }).catch(() => undefined);
    if (closed?.ok && !closed.alreadyTerminal) {
      return;
    }
  }
  await appendChatMessageV1(
    taskKey,
    { role: "assistant", text: stopped.reason, stage: stopped.stage, at: new Date().toISOString() },
    taskKey
  ).catch(() => undefined);
}

/** The scheduling-intent store has no `stopped`: the dispatch itself ran to its end. */
function terminalIntentStateForV1(
  reported: AutomationCommandOutcomeV1 | undefined
): "completed" | "failed" | "cancelled" {
  return reported === undefined || reported.state === "stopped" ? "completed" : reported.state;
}

/** A declined command's observer is part of settlement: it must not be able
 * to strand the already-open generic row by throwing before terminalization. */
function terminalizeDeclinedAutomationBestEffortV1(
  dispatch: AutomationDispatch,
  intentId: string | undefined
): void {
  let callbackFailed = false;
  let callbackError: unknown;
  try {
    dispatch.onDeclined?.();
  } catch (error) {
    callbackFailed = true;
    callbackError = error;
  }
  const state = callbackFailed ? "failed" : "dropped";
  // The declined command may have recorded WHY (a typed preflight refusal, a
  // guard clause): name that rather than the generic "declined to run".
  const statedReason = callbackFailed ? undefined : peekRecentStageActionRefusalReasonV1(dispatch.taskKey);
  const reason = callbackFailed
    ? callbackError instanceof Error
      ? callbackError.message
      : String(callbackError)
    : statedReason !== undefined
      ? `the dispatched command declined to run and no round was started: ${statedReason}`
      : `the dispatched command declined to run and no round was started; ${dispatch.command} recorded no cause (see this task's chat and the Ensemble output panel)`;
  void recordTerminalIntentBestEffortV1(intentId, callbackFailed ? "failed" : "cancelled");
  terminalizeGenericAutomationRoundBestEffortV1(
    dispatch.taskKey,
    intentId,
    state,
    reason
  );
}

/**
 * Dispatch `dispatch.command` once it is lock-safe to do so.
 *
 * - Without a `rootOperation`, the command runs immediately and the returned
 *   promise settles with its completion.
 * - With a `rootOperation`, dispatch is deferred until that operation ends;
 *   the command runs only when the root ended in `succeeded` — unless
 *   `dispatch.dispatchEvenIfRootFails` is set, in which case it runs
 *   whatever the root's terminal state (see that field's doc comment).
 *
 * Resolves `true` when the command was dispatched, `false` when the chain
 * was dropped — because the root operation failed/was cancelled (and
 * `dispatchEvenIfRootFails` was not set), because an identical
 * (taskKey, command) chain was already pending or running, or because
 * `stillEnabled` returned false. `dispatch.onDropped`, when provided, is
 * called synchronously with the specific reason before the promise resolves
 * false.
 *
 * `v1 fixes` Part 1a step 3 route audit — documented proof of safety, no
 * direct `acquireWorkAdmissionV1` call needed in this module: this function
 * never performs any setup of its own before the target command runs; its
 * only jobs are deciding WHEN to call `deps.execute(dispatch.command, ...)`
 * (immediately, or once `rootOperation` ends) and recording best-effort
 * scheduling-intent/round-ledger bookkeeping around that decision.
 * `deps.execute` invokes the target command directly — the exact same
 * command entry point a manual invocation would hit — so a command already
 * covered by this audit (`runReviewWithAI`, `fastForwardReviewWithAI`, etc.,
 * each registering admission synchronously at its own entry) is equally
 * covered when reached through an automation chain; a command NOT yet
 * covered is tracked as its own separate audit item, not a gap in this file.
 *
 * The waiting/deferred period itself is also covered, independent of that:
 * BOTH dispatch branches (immediate and deferred-behind-`rootOperation`)
 * start `intentIdPromise` synchronously, before any drop gate — it awaits
 * `recordScheduledIntentBestEffortV1` (durably writes a `"scheduled"`
 * scheduling-intent entry, which `hasLiveSchedulingIntentBestEffortV1`
 * treats as live) and then, once that succeeds, durably opens a `"scheduled"`
 * `roundLedger` row (which `hasOpenRoundLedgerRowV1` also treats as open).
 * Both branches then AWAIT `intentIdPromise` — and, in turn,
 * `announceAutoStartBestEffortV1` plus `recordRunningIntentBestEffortV1` —
 * before ever calling `deps.execute`, so by construction `deps.execute` is
 * never reached before at least one of those exemptions is durable. If the
 * best-effort scheduling-intent write itself fails (caught, `id` stays
 * `undefined`), no exemption from THIS module lands — but nothing in this
 * module performed unprotected setup either; the dispatched command's own
 * entry-point admission registration is the only protection that was ever
 * load-bearing for the work itself, exactly as for a manual invocation.
 */
export function scheduleAutomationChain(
  dispatch: AutomationDispatch,
  rootOperation?: Pick<TaskOperationHandle, "id">,
  deps: AutomationChainDeps = defaultDeps()
): Promise<boolean> {
  const release = claimChainGuard(dispatch.taskKey, dispatch.chainId ?? dispatch.command);
  if (!release) {
    dispatch.onDropped?.("duplicate-chain");
    return Promise.resolve(false); // Duplicate chain for this task — dropped.
  }
  // Best-effort scheduling-intent ledger instrumentation (PART 6). The
  // SCHEDULED write races the caller freely (nothing below awaits it before
  // proceeding, so a slow or failing ledger write cannot delay or break the
  // actual dispatch). The RUNNING write and the auto-start announcement are
  // different: review-flagged (2026-08-23) twice over — rendering a task as
  // "scheduled" while its automatic command is already executing is exactly
  // the invisible-auto-start defect this ledger exists to fix, and
  // "announce before acting" is not actually true if the announcement's
  // write is still in flight (or hasn't even started) when the command
  // begins. Both dispatch paths below now await the announcement AND the
  // running transition, in that order, before invoking `deps.execute` —
  // never the reverse. Both writes are still best-effort (they swallow their
  // own failure and never throw), so this only adds a short, bounded delay
  // ahead of a dispatch that was already asynchronous, never a new failure
  // mode.
  // 2026-08-27 review follow-up (narrowed blocker "rows are still created
  // directly as open rather than scheduled ... dropped/cancelled scheduling
  // paths record only a terminal scheduling intent, never a ledger ending"):
  // open THIS dispatch's round-ledger row as `"scheduled"` the moment its
  // intentId exists, before any of the drop gates below run, so every path
  // that can end this dispatch — including a drop before `deps.execute` is
  // ever reached — has a real row to terminalize instead of leaving only a
  // scheduling-intent record. `announceAutoStartBestEffortV1` (below) flips
  // this SAME row to `"open"` once the command actually starts.
  const intentIdPromise = recordScheduledIntentBestEffortV1({
    taskKey: dispatch.taskKey,
    command: dispatch.command,
    chainId: dispatch.chainId ?? dispatch.command,
    intent: dispatch.intent,
  }).then(async (id) => {
    if (dispatch.taskKey && id) {
      await openScheduledAutomationRoundLedgerRowBestEffortV1({
        taskFolderUri: vscode.Uri.file(dispatch.taskKey),
        roundId: id,
        command: dispatch.command,
      });
    }
    return id;
  });
  const rootOperationId = rootOperation?.id;
  if (!rootOperationId) {
    if (dispatch.stillEnabled && !dispatch.stillEnabled()) {
      release();
      void intentIdPromise.then((id) => {
        void recordTerminalIntentBestEffortV1(id, "cancelled");
        terminalizeGenericAutomationRoundBestEffortV1(
          dispatch.taskKey,
          id,
          "dropped",
          "automation was disabled before this round could start"
        );
      });
      dispatch.onDropped?.("automation-disabled");
      return Promise.resolve(false); // Automation disabled since scheduling — dropped.
    }
    return intentIdPromise
      .then(async (id) => {
        await announceAutoStartBestEffortV1({ taskKey: dispatch.taskKey, command: dispatch.command, intent: dispatch.intent, intentId: id });
        await recordRunningIntentBestEffortV1(id);
        // Stage this dispatch's intentId for the dispatched command to
        // consume the moment it opens its own round-ledger row (Part 4
        // review follow-up: see `setPendingAutomationRoundIntentV1`'s doc
        // comment) — set here, immediately before `deps.execute` runs, so a
        // consumer reading it during the command's own start-of-round logic
        // always sees the entry for THIS dispatch.
        if (dispatch.taskKey && id) {
          setPendingAutomationRoundIntentV1(dispatch.taskKey, id);
        }
      })
      .then(() =>
        runWithAutomaticOriginV1(() => {
          clearAutomationCommandOutcomeV1(dispatch.taskKey);
          return deps.execute(dispatch.command, dispatch.arg);
        })
      )
      .then(
        (executed) => {
          release();
          // Item 16 / plan step 10: a normal resolve is not automatically
          // "completed" — a dispatched command that declines (returns
          // `false`, e.g. an early guard clause before any round started)
          // ended the same way a chain drop does: nothing ran, so the
          // ledger records `"dropped"`, never a clean ending it never had.
          const declined = executed === false;
          const reported = takeAutomationCommandOutcomeV1(dispatch.taskKey);
          if (declined) {
            void intentIdPromise.then((id) => terminalizeDeclinedAutomationBestEffortV1(dispatch, id));
          } else {
            void intentIdPromise.then((id) => {
              void recordTerminalIntentBestEffortV1(id, terminalIntentStateForV1(reported));
              terminalizeAfterCommandReturnedBestEffortV1(dispatch.taskKey, id, reported);
            });
          }
          return true;
        },
        (error) => {
          release();
          disarmAutomationCommandOutcomeV1(dispatch.taskKey);
          // Review fix (wf "stage chat as a record of work" Part 4 step 13):
          // `deps.execute` rejecting means the dispatched command itself
          // threw — recording that as "completed" would durably misrepresent
          // an automation crash as a clean ending. No downstream consumer
          // branches on the specific terminal value today (posture derivation
          // only checks for "running"/"scheduled"), so this only corrects the
          // durable record, not current rendering.
          void intentIdPromise.then((id) => {
            void recordTerminalIntentBestEffortV1(id, "failed");
            terminalizeGenericAutomationRoundBestEffortV1(dispatch.taskKey, id, "failed", error);
          });
          throw error;
        }
      );
  }
  return new Promise<boolean>((resolve) => {
    const endSub = deps.onDidEnd((snapshot) => {
      if (snapshot.id !== rootOperationId) {
        return;
      }
      endSub.dispose();
      // dispatchEvenIfRootFails (wf10 item 14): a Publish-review dispatch
      // fires here regardless of how the root ended, because the stage
      // transition it verifies was already durably committed before this
      // chain was scheduled — an unrelated failure/cancellation/interruption
      // in the root's OWN remaining work must not silently strand that
      // already-committed transition with nothing running. Every other
      // chain keeps the original "succeeded" gate.
      if (snapshot.state === "succeeded" || dispatch.dispatchEvenIfRootFails === true) {
        if (dispatch.stillEnabled && !dispatch.stillEnabled()) {
          // Automation disabled between scheduling and the root operation
          // ending — drop the chain at fire time.
          release();
          void intentIdPromise.then((id) => {
            void recordTerminalIntentBestEffortV1(id, "cancelled");
            terminalizeGenericAutomationRoundBestEffortV1(
              dispatch.taskKey,
              id,
              "dropped",
              "automation was disabled before this round could start"
            );
          });
          dispatch.onDropped?.("automation-disabled");
          resolve(false);
          return;
        }
        // The announcement and the running transition are both awaited
        // BEFORE `deps.execute` is called, so the auto-start explanation is
        // durably persisted and a reader can never observe this task as
        // "scheduled" once its command has actually started. `resolve(true)`
        // still fires in the same tick as the `execute` call itself (not its
        // settlement) — the dispatch beyond that point is fire-and-forget
        // exactly as before (the root operation has already ended, so
        // nothing awaits this chain further; failures surface through the
        // command's own error handling). The guard slot is held until the
        // command settles so a duplicate cannot start while it runs.
        void intentIdPromise
          .then(async (id) => {
            await announceAutoStartBestEffortV1({ taskKey: dispatch.taskKey, command: dispatch.command, intent: dispatch.intent, intentId: id });
            await recordRunningIntentBestEffortV1(id);
            // Same staging as the immediate-dispatch branch above.
            if (dispatch.taskKey && id) {
              setPendingAutomationRoundIntentV1(dispatch.taskKey, id);
            }
          })
          .then(() => {
            Promise.resolve(
              runWithAutomaticOriginV1(() => {
                clearAutomationCommandOutcomeV1(dispatch.taskKey);
                return deps.execute(dispatch.command, dispatch.arg);
              })
            ).then(
              (executed) => {
                release();
                // Same fix as the immediate-dispatch branch above: a
                // declined (`false`) resolve is not a clean ending.
                const declined = executed === false;
                const reported = takeAutomationCommandOutcomeV1(dispatch.taskKey);
                if (declined) {
                  void intentIdPromise.then((id) => terminalizeDeclinedAutomationBestEffortV1(dispatch, id));
                } else {
                  void intentIdPromise.then((id) => {
                    void recordTerminalIntentBestEffortV1(id, terminalIntentStateForV1(reported));
                    terminalizeAfterCommandReturnedBestEffortV1(dispatch.taskKey, id, reported);
                  });
                }
              },
              (error) => {
                release();
                disarmAutomationCommandOutcomeV1(dispatch.taskKey);
                // Same fix as the immediate-dispatch branch above: the
                // deferred dispatch's command also rejected, so the real
                // terminal state is "failed", never "completed".
                void intentIdPromise.then((id) => {
                  void recordTerminalIntentBestEffortV1(id, "failed");
                  terminalizeGenericAutomationRoundBestEffortV1(dispatch.taskKey, id, "failed", error);
                });
              }
            );
            resolve(true);
          })
          .catch((error: unknown) => {
            // The announcement/running step (or a synchronous throw from the
            // dispatch itself) failed before the command's own handlers were
            // attached: release the guard slot and close the row as failed
            // rather than leaving it `scheduled` until an orphan sweep.
            release();
            void intentIdPromise.then((id) => {
              void recordTerminalIntentBestEffortV1(id, "failed");
              terminalizeGenericAutomationRoundBestEffortV1(dispatch.taskKey, id, "failed", error);
            });
            resolve(false);
          });
      } else {
        release();
        void intentIdPromise.then((id) => {
          void recordTerminalIntentBestEffortV1(id, "cancelled");
          terminalizeGenericAutomationRoundBestEffortV1(
            dispatch.taskKey,
            id,
            "dropped",
            "the operation this round was chained behind did not succeed"
          );
        });
        dispatch.onDropped?.("root-operation-unsuccessful");
        resolve(false);
      }
    });
  });
}
