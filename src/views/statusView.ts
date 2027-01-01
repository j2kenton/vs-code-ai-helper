import * as vscode from "vscode";
import { StatusSurface } from "../utils/notificationRouter";
import { formatTaskNameForDisplay, taskOperations } from "../utils/taskOperations";
import { TaskOperationSnapshot } from "../utils/taskOperations";
import { OperationKind } from "../utils/operationTaxonomy";
import { offerInterruptedOperationRecoveryV1, terminalEntryFor } from "../utils/operationNotificationBridge";
import { notificationFallbackUri } from "../utils/notificationContentProvider";
import { formatTimestampForDisplay } from "../utils/timeFormat";
import { STAGE_DISPLAY_NAMES, TaskStage } from "../types/taskProgress";
import { REVIEW_TARGETS } from "../utils/reviewReadiness";
import { describeOperationModelSegmentV1 } from "../utils/operationModelSegmentV1";
import { recordStageActionTerminalOutcomeV1 } from "../utils/stageActionRefusalV1";
import { buildRunningRowTooltipV1, formatDurationV1 } from "./runningRowTooltipV1";
import { PaneFilterV1, toggledChoicesV1 } from "./paneFilterMenuV1";

export const STATUS_VIEW_ID = "vs-code-ai-helper.statusView";

/** Only warnings and errors reveal the Notifications view; an info notice never moves the sidebar. */
export function shouldRevealStatusViewForLevelV1(level: "info" | "warning" | "error"): boolean {
  return level === "warning" || level === "error";
}

export interface StatusEntry {
  message: string;
  level: "info" | "warning" | "error";
  timestamp: Date;
  /** Absolute fsPath of the file this notification relates to, if any. Clicking the entry opens it. */
  filePath?: string;
  /**
   * Stringified vscode.Uri (vscode.Uri.parse() it, never vscode.Uri.file())
   * of the operation's result artifact/run log, when known. Distinct from
   * `filePath` — see TaskOperationSnapshot.resultTargetUri. Takes over the
   * click-to-open behavior only when `filePath` is absent.
   */
  resultTargetUri?: string;
  /**
   * Id of the taskOperations root operation this entry is about, when known.
   * Only used to conditionally show an inline cancel action (D10) when the
   * id still resolves to a currently live, cancellable root operation — see
   * getTreeItem. A terminal/history entry for an already-ended operation
   * never shows a cancel action.
   */
  sourceOperationId?: string;
  /**
   * An actionable follow-up command for notifications that report a skipped
   * automatic action the user can still trigger manually (e.g. "Auto-publish
   * skipped: publish manually once checks pass"). When present, it is
   * exposed as a separate inline action (see D11 below) alongside — not
   * instead of — the usual open-file/open-result/fallback-document click
   * behavior, so a prose-only warning still gives the user something to act
   * on directly from the Notifications list.
   */
  actionCommand?: { command: string; title: string; args?: unknown[] };
}

export interface StatusOperationNode {
  readonly kind: "operation";
  readonly id: string;
  readonly label: string;
  readonly taskName: string;
  readonly detail?: string;
  /** Shows the inline cancel button (see the ensemble-operation-cancellable menu contribution). */
  readonly cancellable: boolean;
  /** See TaskOperationHandle.setWaitingForUser — swaps the spinner for a non-spinning "waiting" icon. */
  readonly waitingForUser: boolean;
  readonly stage?: TaskStage;
  /**
   * The root operation's OWN persisted `stage` (never a descendant's),
   * i.e. what `getRootOperations()` reports — as opposed to `stage` above,
   * which is `getDisplayStage`'s result and may be overridden by an active
   * descendant. `getTreeItem` compares the two: REVIEW_TARGETS translation
   * is a stand-in for "no descendant is currently reporting a more specific
   * stage," so it must only apply when `stage === rootStage`. Applying it
   * unconditionally re-translates an already-correct descendant stage (e.g.
   * a Fast Forward root's nested "impl" Apply Review Edit child) back into
   * the review stage, showing "High-Level Code Review" while Implementation
   * is actually running.
   */
  readonly rootStage?: TaskStage;
  /**
   * `TaskOperationSnapshot.kind`, carried through for display translation
   * only (see the `stageLabel` computation in `getTreeItem`) — a
   * `kind: "review"` root's `stage` is legitimately still the pre-review
   * stage while the review runs (REVIEW_TARGETS, reviewReadiness.ts's doc
   * comment), so the row must translate it the same way
   * `hasActiveOperationTargetingStage` already does for other readers.
   */
  readonly operationKind?: OperationKind;
  /** The resolved provider/model identity, when the operation has one (see TaskOperationHandle.setModel). */
  readonly modelId?: string;
  /** See TaskOperationHandle.reportActivity. */
  readonly activity?: string;
  /** Elapsed-time origin for `activity`; falls back to `startedAt` when absent. */
  readonly activityStartedAt?: number;
  readonly startedAt: number;
}

/** Live elapsed-time display: seconds below one minute, `Xm Ys` below one
 * hour, `Xh Ym` from then on — matches the in-flight-activity worked
 * example ("2m 48s", "17m 42s"). `now` is injectable for tests. */
export function formatElapsedForDisplay(originMs: number, now: number = Date.now()): string {
  return formatDurationV1(now - originMs);
}

export type StatusTreeNode = StatusEntry | StatusOperationNode;

function isOperationNode(node: StatusTreeNode): node is StatusOperationNode {
  return (node as StatusOperationNode).kind === "operation";
}

const STATUS_STATE_KEY = "ensemble.notifications";
const RUNNING_OPERATIONS_STATE_KEY = "ensemble.runningOperations";
const LEVEL_FILTER_STATE_KEY = "ensemble.notificationLevelFilter";
const ALL_LEVELS: ReadonlyArray<StatusEntry["level"]> = ["info", "warning", "error"];
/** Label text above this length is truncated with an ellipsis; the full text is still in the hover tooltip. */
const LABEL_TRUNCATE_LENGTH = 150;
/** A notification's hover tooltip is cut at this many characters (the click target keeps the full text). */
export const TOOLTIP_MESSAGE_MAX_CHARS = 4000;
/**
 * A stored notification is cut at this many characters. Notifications are
 * summaries; check output and run logs live in the report and run-log files,
 * which are never truncated by this.
 */
export const MAX_STATUS_MESSAGE_CHARS = 20_000;
/**
 * 1.0.0 gate, A4 (task "1.0.0 Gate", Part A): `ensemble.notifications` is the
 * same kind of unbounded Memento-backed array as `workflowDecisions` — VS
 * Code rewrites it whole on every persist, so unretained growth is resident
 * memory, not just disk. Measured alongside the `workflowDecisions` overflow
 * that repeatedly OOM-killed the extension host, 2026-09-04: 0.31 MB here,
 * not yet the dominant contributor, but the identical unbounded shape.
 * Entries are newest-first (`unshift`), so trimming the tail drops the
 * OLDEST entries first — the same "keep what's actionable/recent" intent as
 * the decision store's cap, without that store's pending/settled distinction
 * (a notification is never "pending"; the user's own unread state lives
 * elsewhere).
 */
const MAX_STATUS_ENTRIES = 500;

export class StatusTreeProvider implements vscode.TreeDataProvider<StatusTreeNode>, StatusSurface, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<StatusTreeNode | StatusTreeNode[] | undefined | null | void>();
  /**
   * The operation row objects handed to the tree, kept by operation id so the
   * 1 Hz elapsed-time tick can repaint exactly those rows (an element-targeted
   * refresh needs the same object the tree already holds). Refilled by
   * `getChildren`, pruned to the live roots.
   */
  private readonly operationNodeCache = new Map<string, StatusOperationNode>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private entries: StatusEntry[];
  private writes: Promise<void> = Promise.resolve();
  private readonly operationsSub: vscode.Disposable;
  /** Which notification levels are shown; all by default. */
  private levelFilter: Set<StatusEntry["level"]>;
  /**
   * Drives the live elapsed-time counter on running-operation rows. Runs
   * only while at least one root operation is live, and is unref'd so it
   * can never keep the extension host process alive on its own — a tick
   * only calls `refresh()` (a presentation repaint): it never touches the
   * registry or persistence.
   */
  private tickTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * 1.19.8 report item 1: VS Code closes a row's open hover as soon as that
   * row's TreeItem is replaced, and the 1 Hz tick replaced every running row
   * each second, so the hover lived at most a second. The running row's
   * tooltip is now left out of `getTreeItem` and filled in by
   * `resolveTreeItem`, which VS Code calls when the pointer rests on the row.
   * That call marks the row as hovered until this time (ms since epoch), and
   * while it is held the tick and activity-only updates leave that row alone.
   * The other rows keep ticking. The hold renews every time VS Code resolves
   * the row again, and once it ends the row catches up in one repaint.
   */
  private readonly hoverHeldUntil = new Map<string, number>();
  private hoverReleaseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly state?: vscode.Memento) {
    const savedFilter = state?.get<string[]>(LEVEL_FILTER_STATE_KEY);
    this.levelFilter = new Set(
      Array.isArray(savedFilter)
        ? (savedFilter.filter((l): l is StatusEntry["level"] => (ALL_LEVELS as readonly string[]).includes(l)))
        : ALL_LEVELS
    );
    if (this.levelFilter.size === 0) {
      this.levelFilter = new Set(ALL_LEVELS);
    }
    const persisted = state?.get<Array<Omit<StatusEntry, "timestamp"> & { timestamp: string }>>(STATUS_STATE_KEY, []) ?? [];
    // Notifications are bounded to MAX_STATUS_ENTRIES (1.0.0 gate A4) rather
    // than retained for the lifetime of the workspace — the user can still
    // clear them early via Clear All. Trimmed here too (not just in
    // addEntry below) so a workspace whose array already exceeds the cap
    // from before this fix landed is bounded again the moment it next loads,
    // not only once enough new entries arrive to push old ones out.
    // sourceOperationId is stripped on load too, not just in persist() below
    // — state written by a version before that fix can still carry one on
    // disk, and loading it verbatim would reintroduce the same cross-session
    // id collision (D10) this fix exists to close.
    this.entries = persisted
      .filter(entry => typeof entry.message === "string" && typeof entry.timestamp === "string")
      .map(({ sourceOperationId: _sourceOperationId, ...entry }) => ({ ...entry, timestamp: new Date(entry.timestamp) }))
      .filter(entry => !Number.isNaN(entry.timestamp.getTime()))
      .slice(0, MAX_STATUS_ENTRIES);

    // Operations themselves are necessarily in-memory, but a tiny snapshot
    // lets a later activation tell the user that a live operation was cut off
    // by reload rather than silently losing its Notifications row.
    const interrupted = state?.get<SerializedOperation[]>(RUNNING_OPERATIONS_STATE_KEY, []) ?? [];
    for (const snapshot of interrupted) {
      if (snapshot.key) {
        recordStageActionTerminalOutcomeV1(snapshot.key, {
          kind: "interrupted",
          actionLabel: snapshot.label,
          reason: "window was reloaded or runner stopped",
          operationId: snapshot.id,
        });
      }
      const entry = terminalEntryFor({ ...snapshot, state: "interrupted", waitingForUser: false });
      if (entry) {
        this.entries.unshift({
          message: entry.message,
          level: "warning",
          timestamp: new Date(),
        });
      }
      // The warning entry explains what happened; the chat decision gives
      // the owner a durable stage-action recovery choice, including after a restart.
      void offerInterruptedOperationRecoveryV1({ ...snapshot, state: "interrupted", waitingForUser: false }).catch((error) => {
        console.warn("[statusView] Could not post recovery for an interrupted operation", error);
      });
    }
    if (interrupted.length > 0) {
      // 1.0.0 gate, A4 (review-narrowed, 2026-09-06): the array was already
      // trimmed to the cap above BEFORE these interrupted-operation entries
      // were unshifted in, so persisting here without re-trimming could write
      // more than MAX_STATUS_ENTRIES to disk whenever there are enough
      // interrupted operations to push the total back over the cap — the
      // exact "write path that can exceed its nominal cap" the review found.
      if (this.entries.length > MAX_STATUS_ENTRIES) {
        this.entries.length = MAX_STATUS_ENTRIES;
      }
      this.persist();
      void state?.update(RUNNING_OPERATIONS_STATE_KEY, []);
    }

    // taskOperations is a module singleton that outlives this provider, so the
    // subscription must be released on dispose or it will fire into a dead emitter.
    this.operationsSub = taskOperations.onDidChange((event) => {
      // Persisting is skipped for activity-only updates (persistenceRelevant:
      // false) — SerializedOperation never carries activity/activityStartedAt
      // anyway, so there is nothing new to persist, and every lifecycle/
      // detail/model/waiting-for-user change that DOES need persisting still
      // flags itself relevant exactly as before this event carried a payload.
      if (event.persistenceRelevant) {
        this.persistRunningOperations();
      }
      if (!event.persistenceRelevant && this.hasHeldHover()) {
        // Activity-only update while a running row is hovered: repaint the
        // other running rows (with fresh data) and leave the hovered one
        // open; it catches up when the hold ends (item 1).
        this.repaintRunningOperations({ syncFirst: true });
      } else {
        this.refresh();
      }
      this.ensureTicking();
    });
  }

  /** Starts the 1s elapsed-time tick while any root operation is live, and
   * stops it once none remain — see `tickTimer`. */
  private ensureTicking(): void {
    const hasLiveRoot = taskOperations.getRootOperations().length > 0;
    if (hasLiveRoot && !this.tickTimer) {
      this.tickTimer = setInterval(() => this.repaintRunningOperations(), 1000);
      // Node-only API (absent from the browser typings vscode's own lib
      // pulls in for webviews) — never let this timer keep the extension
      // host process alive on its own.
      (this.tickTimer as unknown as { unref?: () => void }).unref?.();
    } else if (!hasLiveRoot && this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  dispose(): void {
    this.operationsSub.dispose();
    if (this.hoverReleaseTimer) {
      clearTimeout(this.hoverReleaseTimer);
      this.hoverReleaseTimer = undefined;
    }
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
  }

  /**
   * Add a new status entry to the surface. Bounded to MAX_STATUS_ENTRIES
   * (1.0.0 gate A4) — the oldest entries drop off once the cap is reached;
   * the user can still clear them early via Clear All.
   */
  addEntry(
    message: string,
    level: "info" | "warning" | "error",
    filePath?: string,
    resultTargetUri?: string,
    sourceOperationId?: string,
    actionCommand?: { command: string; title: string; args?: unknown[] }
  ): void {
    const entry: StatusEntry = {
      // Keep the complete process/result text. The tree label is compacted
      // separately, while the persisted entry remains useful after reload.
      message: message.length > MAX_STATUS_MESSAGE_CHARS
        ? `${message.slice(0, MAX_STATUS_MESSAGE_CHARS)}… (${message.length - MAX_STATUS_MESSAGE_CHARS} more characters not kept here; the full text is in the run log or report)`
        : message,
      level,
      timestamp: new Date(),
      filePath,
      resultTargetUri,
      sourceOperationId,
      actionCommand,
    };

    // Insert newest first, then bound to MAX_STATUS_ENTRIES (1.0.0 gate A4)
    // by dropping the OLDEST overflow rather than letting the array grow
    // without limit.
    this.entries.unshift(entry);
    if (this.entries.length > MAX_STATUS_ENTRIES) {
      this.entries.length = MAX_STATUS_ENTRIES;
    }

    this.persist();
    this.refresh();
    // bugs4 item 20: never take keyboard focus, and reveal only for warnings and errors. A routine
    // info notice used to pull the sidebar away from the chat card on every entry. `.open` shows the
    // view without focusing it (`.focus` does the opposite).
    if (shouldRevealStatusViewForLevelV1(level)) {
      void vscode.commands.executeCommand(`${STATUS_VIEW_ID}.open`).then(undefined, () => undefined);
    }
  }

  /**
   * QuickPick for filtering notifications by type (info / warning / error).
   * Running-operation rows are never filtered out.
   */
  async chooseLevelFilter(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      ALL_LEVELS.map((level) => ({
        label: level[0]!.toUpperCase() + level.slice(1),
        picked: this.levelFilter.has(level),
        level,
      })),
      { canPickMany: true, title: "Filter notifications by type", placeHolder: "Select the notification types to show" }
    );
    if (!picked) return;
    this.levelFilter = picked.length === 0 ? new Set(ALL_LEVELS) : new Set(picked.map((item) => item.level));
    await this.state?.update(LEVEL_FILTER_STATE_KEY, [...this.levelFilter]);
    this.refresh();
  }

  /** What the filter menu needs (paneFilterMenuV1.ts). */
  readonly filterMenu: PaneFilterV1 = {
    isShown: (level) => (this.levelFilter as ReadonlySet<string>).has(level),
    isNarrowed: () => this.levelFilter.size < ALL_LEVELS.length,
    toggle: async (level) => {
      const shown = toggledChoicesV1(this.levelFilter, level, ALL_LEVELS);
      this.levelFilter = new Set(ALL_LEVELS.filter((each) => shown.has(each)));
      this.refresh();
      await this.state?.update(LEVEL_FILTER_STATE_KEY, [...this.levelFilter]);
    },
  };

  /**
   * Clear all status entries. Useful for testing.
   */
  clear(): void {
    this.entries = [];
    this.persist();
    this.refresh();
  }

  /**
   * Get all entries currently stored.
   */
  getEntries(): StatusEntry[] {
    return [...this.entries];
  }

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  /**
   * The elapsed-time tick. A full `refresh()` once a second re-sent every
   * notification row (up to MAX_STATUS_ENTRIES, each with its complete
   * message in the tooltip and in the row's click target) to the window's UI
   * process for as long as any operation ran — about 2 GB an hour of renderer
   * memory during a long Fix Linting & Code Errors or Publish Checks run
   * (post-1.0 fixes, item 12). Only the running-operation rows show elapsed
   * time, so only those are repainted; real changes still go through
   * `refresh()`.
   */
  private repaintRunningOperations(options: { syncFirst?: boolean } = {}): void {
    if (options.syncFirst) {
      // Refresh the cached row objects in place (getChildren reuses them), so
      // an element-targeted repaint shows the new activity.
      void this.getChildren();
    }
    const all = [...this.operationNodeCache.values()];
    if (all.length === 0) {
      this.refresh();
      return;
    }
    const rows = all.filter((row) => !this.isHoverHeld(row.id));
    if (rows.length === 0) {
      return;
    }
    this._onDidChangeTreeData.fire(rows);
  }

  /** How long a running row stays still after VS Code resolves its hover (item 1). */
  static readonly HOVER_HOLD_MS = 20_000;

  private isHoverHeld(operationId: string): boolean {
    const until = this.hoverHeldUntil.get(operationId);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.hoverHeldUntil.delete(operationId);
    return false;
  }

  private hasHeldHover(): boolean {
    return [...this.hoverHeldUntil.keys()].some((id) => this.isHoverHeld(id));
  }

  /** Marks a running row as hovered and schedules its catch-up repaint. */
  private holdHover(operationId: string): void {
    this.hoverHeldUntil.set(operationId, Date.now() + StatusTreeProvider.HOVER_HOLD_MS);
    if (this.hoverReleaseTimer) clearTimeout(this.hoverReleaseTimer);
    this.hoverReleaseTimer = setTimeout(() => {
      this.hoverReleaseTimer = undefined;
      if (!this.hasHeldHover()) {
        this.refresh();
      } else {
        // Another row's hold is still running; check again when it ends.
        const next = Math.max(...this.hoverHeldUntil.values()) - Date.now();
        this.hoverReleaseTimer = setTimeout(() => { this.hoverReleaseTimer = undefined; this.refresh(); }, Math.max(0, next));
        (this.hoverReleaseTimer as unknown as { unref?: () => void }).unref?.();
      }
    }, StatusTreeProvider.HOVER_HOLD_MS);
    (this.hoverReleaseTimer as unknown as { unref?: () => void }).unref?.();
  }

  /**
   * Called by VS Code when the pointer rests on a row whose tooltip is unset.
   * Running rows get their hover here (item 1), and the row is held still so
   * the hover stays open.
   */
  resolveTreeItem(item: vscode.TreeItem, element: StatusTreeNode): vscode.TreeItem {
    if (isOperationNode(element) && item.tooltip === undefined) {
      item.tooltip = this.buildOperationTooltip(element);
      this.holdHover(element.id);
    }
    return item;
  }

  private persist(): void {
    if (!this.state) return;
    // sourceOperationId is deliberately dropped here: taskOperations mints
    // ids from a counter that restarts at 0 every activation, so an id
    // persisted from a prior session can collide with an unrelated live
    // operation's id in a later session — surfacing a cancel button on a
    // stale entry that would abort the wrong, currently-running operation
    // (D10). serializeOperation and the interrupted-restore path below
    // already omit it for the same reason; this is the remaining path that
    // wrote it to disk.
    const serialized = this.entries.map(({ sourceOperationId: _sourceOperationId, ...rest }) => ({
      ...rest,
      timestamp: rest.timestamp.toISOString(),
    }));
    this.writes = this.writes.then(() => this.state!.update(STATUS_STATE_KEY, serialized));
    void this.writes.catch(() => undefined);
  }

  private persistRunningOperations(): void {
    if (!this.state) return;
    // Another window's work (mirrored) is not interrupted by THIS window's reload.
    const snapshots = taskOperations
      .getRootOperations()
      .filter((op) => !taskOperations.isMirroredOperation(op.id))
      .map(serializeOperation);
    this.writes = this.writes.then(() => this.state!.update(RUNNING_OPERATIONS_STATE_KEY, snapshots));
    void this.writes.catch(() => undefined);
  }

  /** The stage and activity segments a running row shows, shared by its line and its hover. */
  private describeOperationRow(element: StatusOperationNode): { stageLabel: string | undefined; activitySegment: string } {
      const displayStage =
      element.stage &&
      element.stage === element.rootStage &&
      (element.operationKind === "review" || element.operationKind === "fast-forward")
        ? REVIEW_TARGETS[element.stage] ?? element.stage
        : element.stage;
    const stageLabel = displayStage ? STAGE_DISPLAY_NAMES[displayStage] : undefined;
    const activitySegment =
      element.detail ?? element.activity ?? (element.waitingForUser ? "waiting for you" : "running");
    return { stageLabel, activitySegment };
  }

  /** The running row's hover text (bugs6 item 43), built when VS Code resolves the hover. */
  private buildOperationTooltip(element: StatusOperationNode): string {
    const label = `${element.label} — ${formatTaskNameForDisplay(element.taskName)}`;
    const { stageLabel, activitySegment } = this.describeOperationRow(element);
    const modelSegment = describeOperationModelSegmentV1({
      modelId: element.modelId,
      activity: element.activity,
      detail: element.detail,
    });
    return buildRunningRowTooltipV1({
      label,
      ...(stageLabel !== undefined ? { stageLabel } : {}),
      doing: activitySegment,
      ...(element.modelId !== undefined ? { modelId: element.modelId } : {}),
      ...(modelSegment !== undefined ? { modelSegment } : {}),
      startedAt: element.startedAt,
      ...(element.activityStartedAt !== undefined ? { activityStartedAt: element.activityStartedAt } : {}),
      now: Date.now(),
      cancellable: element.cancellable === true,
    });
  }

  getTreeItem(element: StatusTreeNode): vscode.TreeItem {
    if (isOperationNode(element)) {
      const label = `${element.label} — ${formatTaskNameForDisplay(element.taskName)}`;
      const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      item.id = `running:${element.id}`;

      // In-flight status line: stage · activity · provider/model · elapsed,
      // omitting any absent segment. `detail` (composite sub-status text
      // surfaced from a descendant, e.g. "waiting for your answer",
      // "cancelling…") takes precedence over the new `activity` signal when
      // both are present — it is more specific, real-time information that
      // predates this field and must keep showing exactly as before.
      // `kind: "review"` roots register with the pre-review stage
      // (resolved.progress.currentStage) because a rerun can be launched
      // before the task has advanced onto its review stage — the same
      // convention `hasActiveOperationTargetingStage` accounts for via
      // REVIEW_TARGETS. Translate here too, so a running High-Level Code
      // Review shows "High-Level Code Review", not "Implementation".
      // `kind: "fast-forward"` roots use the identical convention
      // (runFastForwardReviewWithAI registers with `stage:
      // resolved.progress.currentStage`, reviewActions.ts:5987) and
      // `runReviewForFolder`'s initial dispatch reports activity directly
      // through this root (reviewActions.ts:6090) whenever no usable review
      // exists yet — review blocker 6392c9ff…-1: without this, that row
      // showed the pre-review stage for the whole initial-review dispatch
      // instead of the review actually running. This is display-only and
      // does not affect `isReviewActivelyRerunningV1`, which deliberately
      // excludes "fast-forward" for an unrelated reason (avoiding
      // double-counting against its own nested "review"-kind child ops).
      //
      // Gated on `element.stage === element.rootStage`: `element.stage` is
      // `getDisplayStage`'s result, which is overridden by an active
      // descendant's own stage (e.g. a Fast Forward root's nested "impl"
      // Apply Review Edit child). When that override is in effect the
      // stage is already the real, current one and must NOT be translated
      // again — doing so turned a running "impl" child back into "High-
      // Level Code Review" (review blocker 476befdc…-1). Translation only
      // belongs to the fallback case, where no descendant is reporting a
      // more specific stage and `element.stage` is still the root's own
      // pre-review value.
      const { stageLabel, activitySegment } = this.describeOperationRow(element);
      const elapsedOrigin = element.activityStartedAt ?? element.startedAt;
      // One clock for the row and its hover, so the two never show different elapsed times.
      const now = Date.now();
      const elapsedSegment = formatElapsedForDisplay(elapsedOrigin, now);
      const modelSegment = describeOperationModelSegmentV1({
        modelId: element.modelId,
        activity: element.activity,
        detail: element.detail,
      });
      item.description = [stageLabel, activitySegment, modelSegment, elapsedSegment]
        .filter((segment): segment is string => segment !== undefined && segment.length > 0)
        .join(" · ");

      item.iconPath = element.waitingForUser
        ? new vscode.ThemeIcon("comment-unresolved", new vscode.ThemeColor("charts.yellow"))
        : new vscode.ThemeIcon("loading~spin", new vscode.ThemeColor("charts.blue"));
      // Cancellable operations get an inline stop button via the
      // view/item/context menu contribution keyed on this contextValue.
      item.contextValue = element.cancellable
        ? "ensemble-operation-cancellable"
        : "ensemble-operation";
      // bugs6 item 43: every running row has a hover listing what the grey
      // line holds. It is filled in by resolveTreeItem when the pointer rests
      // on the row, never here, so the 1 Hz repaint cannot close it (1.19.8
      // report item 1).
      return item;
    }

    // Tooltips are re-sent whenever the tree repaints; a check report pasted
    // into a notification must not ride along in full (item 12). The row's
    // click target still carries the complete text.
    const tooltipMessage =
      element.message.length > TOOLTIP_MESSAGE_MAX_CHARS
        ? `${element.message.slice(0, TOOLTIP_MESSAGE_MAX_CHARS)}… (${element.message.length - TOOLTIP_MESSAGE_MAX_CHARS} more characters)`
        : element.message;
    const isTruncated = element.message.length > LABEL_TRUNCATE_LENGTH;
    const label = isTruncated ? `${element.message.slice(0, LABEL_TRUNCATE_LENGTH)}…` : element.message;
    const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);

    // Displayed timestamp is HH:mm for today and YYYY-MM-DD for any earlier
    // day (a bare time is meaningless once the day has changed); the
    // underlying Date retains full precision and still drives ordering.
    item.description = formatTimestampForDisplay(element.timestamp);

    // Click still always navigates to the notification's full text/target
    // (D11) — `actionCommand`, when present, is exposed as a separate inline
    // context-menu button (see contextValue below) rather than hijacking the
    // row click, so users can still read the full notification before
    // deciding whether to act on it.
    if (element.filePath) {
      item.command = {
        command: "vscode.open",
        title: "Open File",
        arguments: [vscode.Uri.file(element.filePath)],
      };
      item.tooltip = new vscode.MarkdownString(
        `**[${element.level.toUpperCase()}]** ${tooltipMessage}\n\nTime: ${element.timestamp.toLocaleString()}\n\nClick to open the related file.`
      );
    } else if (element.resultTargetUri) {
      let targetUri: vscode.Uri | undefined;
      try {
        targetUri = vscode.Uri.parse(element.resultTargetUri, true);
      } catch {
        targetUri = undefined;
      }
      if (targetUri) {
        item.command = {
          command: "vscode.open",
          title: "Open Result",
          arguments: [targetUri],
        };
        item.tooltip = new vscode.MarkdownString(
          `**[${element.level.toUpperCase()}]** ${tooltipMessage}\n\nTime: ${element.timestamp.toLocaleString()}\n\nClick to open the result.`
        );
      } else {
        item.tooltip = `[${element.level.toUpperCase()}] ${tooltipMessage}\n\nTime: ${element.timestamp.toLocaleString()}`;
      }
    } else {
      // Nothing real to navigate to — open a read-only virtual document with
      // the full notification text rather than leaving the row unclickable.
      item.command = {
        command: "vscode.open",
        title: "Show Full Notification",
        arguments: [notificationFallbackUri(element.message, element.level, element.timestamp)],
      };
      item.tooltip = `[${element.level.toUpperCase()}] ${tooltipMessage}\n\nTime: ${element.timestamp.toLocaleString()}`;
    }

    // Icon based on severity
    let iconName = "info";
    let iconColor = "charts.blue";
    if (element.level === "warning") {
      iconName = "warning";
      iconColor = "charts.orange";
    } else if (element.level === "error") {
      iconName = "error";
      iconColor = "charts.red";
    }

    item.iconPath = new vscode.ThemeIcon(iconName, new vscode.ThemeColor(iconColor));

    // contextValue is a space-separated token list so an entry can expose
    // both the cancel affordance (D10) and the actionable follow-up button
    // at the same time; `when` clauses match individual tokens with `=~`.
    const contextTokens: string[] = [];

    // D10: a history/terminal entry gets the inline cancel action only when
    // its recorded operation id still resolves to a currently live,
    // cancellable root operation. Terminal, stale, and unknown ids
    // intentionally render with no cancel affordance.
    if (element.sourceOperationId && this.isLiveCancellableOperation(element.sourceOperationId)) {
      contextTokens.push("ensemble-notification-cancellable");
    }

    // A concrete follow-up (e.g. "Publish Anyway") is exposed as a separate
    // inline button, never as the row's click target — the click always
    // navigates to the notification's full text/target above.
    // RC7 item 4: the inline button only ever opens the chat, so only a
    // chat pointer gets it; any other direct action carries no button (the
    // notification text already says what to do).
    if (element.actionCommand?.command === "vs-code-ai-helper.openWorkflowDecision") {
      contextTokens.push("ensemble-notification-actionable");
      const actionTitle = element.actionCommand.title;
      const baseTooltip = item.tooltip instanceof vscode.MarkdownString
        ? item.tooltip.value
        : item.tooltip ?? `[${element.level.toUpperCase()}] ${tooltipMessage}`;
      item.tooltip = new vscode.MarkdownString(`${baseTooltip}\n\nAction available: ${actionTitle}.`);
    }

    if (contextTokens.length > 0) {
      item.contextValue = contextTokens.join(" ");
    }
    return item;
  }

  runAction(element: StatusTreeNode): void {
    if (isOperationNode(element) || !element.actionCommand) return;
    const { command, args } = element.actionCommand;
    void vscode.commands.executeCommand(command, ...(args ?? []));
  }

  private isLiveCancellableOperation(operationId: string): boolean {
    return taskOperations
      .getRootOperations()
      .some((op) => op.id === operationId && op.state === "running" && op.cancellable);
  }

  getChildren(element?: StatusTreeNode): vscode.ProviderResult<StatusTreeNode[]> {
    if (!element) {
      // Root operations only (C1 nesting): a composite like Fast Forward
      // renders exactly one in-progress row, never one per internal attempt.
      // getRootOperations surfaces the newest child detail on the root row.
      const runningNodes = taskOperations.getRootOperations().map((op): StatusOperationNode => ({
        kind: "operation",
        id: op.id,
        label: op.label,
        taskName: op.taskName,
        detail: op.detail,
        cancellable: op.cancellable,
        waitingForUser: op.waitingForUser,
        // Display-only: tracks whichever nested sub-stage (e.g. the
        // Implementation edit inside a running Apply Review Edit) is
        // actually running, without touching the root's own persisted
        // `stage` field — see TaskOperationRegistry.getDisplayStage's doc
        // comment for why this must stay a separate call from
        // getRootOperations() above.
        stage: taskOperations.getDisplayStage(op.id),
        rootStage: op.stage,
        operationKind: op.kind,
        modelId: op.modelId,
        activity: op.activity,
        activityStartedAt: op.activityStartedAt,
        startedAt: op.startedAt,
      })).map((fresh): StatusOperationNode => {
        // Reuse the row object the tree already holds, updated in place.
        const cached = this.operationNodeCache.get(fresh.id);
        if (cached) {
          return Object.assign(cached, fresh);
        }
        this.operationNodeCache.set(fresh.id, fresh);
        return fresh;
      });
      for (const id of [...this.operationNodeCache.keys()]) {
        if (!runningNodes.some((node) => node.id === id)) {
          this.operationNodeCache.delete(id);
        }
      }
      return [...runningNodes, ...this.filteredEntries()];
    }
    return [];
  }

  /** Entries surviving the level filter AND the active search. */
  private filteredEntries(): StatusEntry[] {
    return this.entries.filter(
      (entry) => this.levelFilter.has(entry.level) && notificationMatchesSearchV1(entry, this.searchQuery)
    );
  }

  /**
   * Session-only free-text search over the notification messages, applied
   * with the level filter to stored entries only — running-operation rows
   * are live state and are never hidden. Not written to workspace state: a
   * filter that survives a reload makes notifications look missing with
   * nothing to explain why.
   */
  private searchQuery = "";

  getSearchQuery(): string {
    return this.searchQuery;
  }

  setSearchQuery(query: string): void {
    this.searchQuery = query.trim();
    this.refresh();
  }

  clearSearch(): void {
    this.setSearchQuery("");
  }

  /** How many of the level-filtered entries the search keeps; `undefined` with no active search. */
  getSearchSummary(): { matched: number; total: number } | undefined {
    if (!this.searchQuery) {
      return undefined;
    }
    const total = this.entries.filter((entry) => this.levelFilter.has(entry.level));
    return {
      matched: total.filter((entry) => notificationMatchesSearchV1(entry, this.searchQuery)).length,
      total: total.length,
    };
  }
}

/**
 * Search match for the Notifications pane: case-insensitive, every
 * whitespace-separated word of `query` must appear in the FULL, untruncated
 * `entry.message` (the row's label may be shortened; the message is not). An
 * empty query matches everything. Exported for direct unit testing.
 */
export function notificationMatchesSearchV1(entry: Pick<StatusEntry, "message">, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) {
    return true;
  }
  const message = entry.message.toLowerCase();
  return words.every((word) => message.includes(word));
}

/** JSON-safe minimal representation of a root operation surviving reload. */
type SerializedOperation = Pick<
  TaskOperationSnapshot,
  "id" | "key" | "label" | "stage" | "taskName" | "startedAt" |
  "detail" | "exclusive" | "kind" | "parentId" | "cancellable"
>;

function serializeOperation(operation: TaskOperationSnapshot): SerializedOperation {
  const { id, key, label, stage, taskName, startedAt, detail, exclusive, kind, parentId, cancellable } = operation;
  return { id, key, label, stage, taskName, startedAt, detail, exclusive, kind, parentId, cancellable };
}
