/**
 * The filter menus that drop from a pane's filter icon, and from the one in Chat With AI's search box.
 *
 * VS Code gives an extension's menu entry no tick of its own, so each choice is two commands with one place in
 * the menu: "✓ Active" hides active rows and shows while they are shown, and "Active" does the reverse. The
 * entries themselves are in package.json; `paneFilterMenuV1.test.ts` checks them against the lists here.
 */
import * as vscode from "vscode";
import { PANE_FILTER_CHOICES_V1, PaneFilterIdV1, paneFilterCommandV1, paneFilterContextKeyV1 } from "./paneFilterChoicesV1";

/** What a pane must offer for its menu to work. */
export interface PaneFilterV1 {
  isShown(choice: string): boolean;
  /** True when the filter hides something that the pane shows by default. */
  isNarrowed(): boolean;
  toggle(choice: string): Promise<void>;
}

/** The choices after one is ticked or unticked. Nothing ticked means the pane's usual ones, never an empty pane. */
export function toggledChoicesV1(
  shown: Iterable<string>,
  choice: string,
  usual: Iterable<string>
): ReadonlySet<string> {
  const next = new Set(shown);
  if (!next.delete(choice)) next.add(choice);
  return next.size === 0 ? new Set(usual) : next;
}

/** Registers a pane's menu commands and keeps the ticks right, whatever changes the filter. */
export function registerPaneFilterMenuV1(
  pane: PaneFilterIdV1,
  filter: PaneFilterV1,
  onDidChange: vscode.Event<unknown>,
  /** Lets the list repaint at once, when a search is being typed in it (paneFindV1.ts). */
  held?: { release(): void }
): vscode.Disposable {
  const sent = new Map<string, boolean>();
  const send = (key: string, value: boolean): void => {
    if (sent.get(key) === value) return;
    sent.set(key, value);
    void vscode.commands.executeCommand("setContext", key, value);
  };
  const choices = PANE_FILTER_CHOICES_V1[pane];
  const sync = (): void => {
    for (const choice of choices) send(paneFilterContextKeyV1(pane, choice), filter.isShown(choice));
    send(paneFilterContextKeyV1(pane, "narrowed"), filter.isNarrowed());
  };
  sync();
  const commands = choices.flatMap((choice) =>
    (["hide", "show"] as const).map((action) =>
      vscode.commands.registerCommand(paneFilterCommandV1(pane, choice, action), async () => {
        // The menu can be a moment behind, so an entry does only what it says.
        if (filter.isShown(choice) === (action === "hide")) {
          held?.release();
          await filter.toggle(choice);
        }
        sync();
      })
    )
  );
  const all = [onDidChange(sync), ...commands];
  return { dispose: () => all.forEach((each) => void each.dispose()) };
}
