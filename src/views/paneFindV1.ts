/**
 * The search box of Tasks, Notifications and Audit: VS Code's own find box, which opens inside the list.
 *
 * An extension can open it and nothing more: it can't read what is typed or see the box close. Two of its limits
 * are worked around here and in `AuditTreeProviderV1.setFinding`:
 * - It looks only at the labels of rows that are loaded.
 * - Whenever a list is repainted while it has the focus, VS Code moves the cursor from the box to the list, and
 *   these lists repaint every second during a run. `HeldTreeDataV1` holds the repaints while the search is typed.
 *   Commands that change a list call `release` first, so that a button never seems dead (`releaseHeldLists` in
 *   extension.ts).
 */
import * as vscode from "vscode";

/** Long enough to type a search and look through its matches. Using the list, or a command on it, ends the wait. */
export const PANE_FIND_HOLD_MS_V1 = 20_000;

/** A pane that was hidden or collapsed takes a moment before its list can have the focus. */
const SHOW_MS = 300;

/** A list's data, with a way to hold its repaints for a moment. */
export class HeldTreeDataV1<T> implements vscode.TreeDataProvider<T>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<T | T[] | undefined | null | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  readonly getTreeItem: vscode.TreeDataProvider<T>["getTreeItem"];
  readonly getChildren: vscode.TreeDataProvider<T>["getChildren"];
  readonly getParent?: vscode.TreeDataProvider<T>["getParent"];
  readonly resolveTreeItem?: vscode.TreeDataProvider<T>["resolveTreeItem"];
  private readonly source: vscode.Disposable | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private missed = false;

  constructor(provider: vscode.TreeDataProvider<T>) {
    this.getTreeItem = provider.getTreeItem.bind(provider);
    this.getChildren = provider.getChildren.bind(provider);
    // VS Code looks for these to decide what a list can do, so they are here only when the provider has them.
    if (provider.getParent) this.getParent = provider.getParent.bind(provider);
    if (provider.resolveTreeItem) this.resolveTreeItem = provider.resolveTreeItem.bind(provider);
    this.source = provider.onDidChangeTreeData?.((changed) => {
      if (this.timer === undefined) this.emitter.fire(changed);
      else this.missed = true;
    });
  }

  hold(ms: number = PANE_FIND_HOLD_MS_V1): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.release(), ms);
  }

  /** Repaint as usual again, and catch up on what was held. */
  release(): void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.missed) return;
    this.missed = false;
    this.emitter.fire(undefined);
  }

  /** Using the list ends the wait, so that it answers at once. */
  releaseOnUse(view: vscode.TreeView<T>): vscode.Disposable {
    const release = (): void => this.release();
    const all = [
      view.onDidChangeSelection(release),
      view.onDidExpandElement(release),
      view.onDidCollapseElement(release),
      view.onDidChangeVisibility(release),
    ];
    return { dispose: () => all.forEach((each) => void each.dispose()) };
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.source?.dispose();
    this.emitter.dispose();
  }
}

export interface PaneFindTargetV1 {
  readonly viewId: string;
  readonly data: { hold(): void; release(): void };
  readonly isVisible: () => boolean;
  /**
   * Whether the box hides the rows that don't match. VS Code never hides a closed row whose inside it hasn't
   * loaded, so in Tasks, where most are closed, the box marks the matches and goes to them instead.
   */
  readonly hidesOthers: boolean;
}

export class PaneFindV1 {
  private readonly prepared = new Set<string>();

  /**
   * `wasVisible`: whether the pane was showing before the command, for a caller that has already shown it.
   *
   * `hasRows` must be false for a list with nothing in it. VS Code can't focus an empty list, and "list.find"
   * goes to the last list that had focus, so the box would open in the Explorer or another view.
   */
  async open(target: PaneFindTargetV1, hasRows: boolean, wasVisible = target.isVisible()): Promise<void> {
    await vscode.commands.executeCommand(`${target.viewId}.focus`);
    if (!hasRows) return;
    if (!wasVisible) {
      await new Promise((resolve) => setTimeout(resolve, SHOW_MS));
      await vscode.commands.executeCommand(`${target.viewId}.focus`);
    }
    await this.prepare(target);
    target.data.hold();
    await vscode.commands.executeCommand("list.find");
  }

  /** Closes a box that `open` opened, so that it doesn't go on hiding rows. `hasRows` is as for `open`. */
  async close(target: PaneFindTargetV1, hasRows: boolean): Promise<void> {
    target.data.release();
    if (!hasRows || !this.prepared.has(target.viewId)) return;
    await vscode.commands.executeCommand(`${target.viewId}.focus`);
    await vscode.commands.executeCommand("list.closeFind");
  }

  /**
   * Match the text as typed, as Ensemble's own search does. VS Code has only toggles for these two choices and
   * keeps them per list, so each is set once a window, and the box's own buttons still work.
   */
  private async prepare({ viewId, hidesOthers }: PaneFindTargetV1): Promise<void> {
    if (this.prepared.has(viewId)) return;
    this.prepared.add(viewId);
    const list = vscode.workspace.getConfiguration("workbench.list");
    if ((list.get("defaultFindMode") === "filter") !== hidesOthers) {
      await vscode.commands.executeCommand("list.toggleFindMode");
    }
    if (list.get("defaultFindMatchType") !== "contiguous") {
      await vscode.commands.executeCommand("list.toggleFindMatchType");
    }
  }
}
