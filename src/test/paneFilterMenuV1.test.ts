/** The filter menus of the four panes: the ticks, the commands, and package.json against the code. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";
import {
  PANE_FILTER_CHOICES_V1,
  paneFilterCommandV1,
  paneFilterContextKeyV1,
  PaneFilterIdV1,
} from "../views/paneFilterChoicesV1";
import { registerPaneFilterMenuV1, toggledChoicesV1 } from "../views/paneFilterMenuV1";

void describe("toggledChoicesV1", () => {
  void it("ticks and unticks, and goes back to the usual choices when nothing is left", () => {
    assert.deepEqual([...toggledChoicesV1(["a", "b"], "b", ["a"])], ["a"]);
    assert.deepEqual([...toggledChoicesV1(["a"], "b", ["a"])], ["a", "b"]);
    assert.deepEqual([...toggledChoicesV1(["b"], "b", ["a", "c"])], ["a", "c"]);
  });
});

void describe("registerPaneFilterMenuV1", () => {
  const commandsStub = vscode.commands as unknown as {
    registerCommand: unknown;
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  let original: unknown;
  let commands: Map<string, () => Promise<void>>;
  let keys: [string, boolean][];
  beforeEach(() => {
    original = commandsStub.registerCommand;
    commands = new Map();
    keys = [];
    commandsStub.registerCommand = (id: string, run: () => Promise<void>): vscode.Disposable => {
      commands.set(id, run);
      return { dispose: () => void commands.delete(id) };
    };
    commandsStub._executeCommandOverride = (id, key, value): Promise<unknown> => {
      if (id === "setContext") keys.push([key as string, value as boolean]);
      return Promise.resolve(undefined);
    };
  });
  afterEach(() => {
    commandsStub.registerCommand = original;
    commandsStub._executeCommandOverride = undefined;
  });

  void it("keeps the ticks in step, sends only what changed, and ignores an entry that is out of date", async () => {
    const shown = new Set(["info", "warning", "error"]);
    const changed = new vscode.EventEmitter<void>();
    let released = 0;
    const menu = registerPaneFilterMenuV1(
      "notifications",
      {
        isShown: (choice) => shown.has(choice),
        isNarrowed: () => shown.size < 3,
        toggle: (choice) => {
          if (!shown.delete(choice)) shown.add(choice);
          return Promise.resolve();
        },
      },
      changed.event,
      { release: () => (released += 1) }
    );
    const key = (choice: string): string => paneFilterContextKeyV1("notifications", choice);
    assert.deepEqual(keys, [[key("info"), true], [key("warning"), true], [key("error"), true], [key("narrowed"), false]]);
    keys.length = 0;
    changed.fire();
    assert.deepEqual(keys, []);

    const run = (action: "hide" | "show"): Promise<void> =>
      commands.get(paneFilterCommandV1("notifications", "info", action))!();
    await run("hide");
    assert.deepEqual(keys, [[key("info"), false], [key("narrowed"), true]]);
    await run("hide");
    assert.equal(shown.has("info"), false, "pressed twice, it still hides");
    await run("show");
    assert.deepEqual([shown.has("info"), released], [true, 2]);

    shown.delete("error");
    changed.fire();
    assert.deepEqual(keys.at(-1), [key("narrowed"), true], "a filter changed elsewhere moves the ticks too");
    menu.dispose();
    assert.equal(commands.size, 0);
  });
});

void describe("filter menus — package.json", () => {
  interface Entry {
    command?: string;
    submenu?: string;
    when?: string;
    title?: string;
  }
  const { contributes } = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as {
    contributes: { commands: Entry[]; submenus: { id: string; icon: string }[]; menus: Record<string, Entry[]> };
  };
  const panes = Object.keys(PANE_FILTER_CHOICES_V1) as PaneFilterIdV1[];
  const pages: Partial<Record<PaneFilterIdV1, string>> = {
    tasks: "vs-code-ai-helper.tasksView",
    notifications: "vs-code-ai-helper.statusView",
    audit: "vs-code-ai-helper.auditView",
  };

  void it("has a ticked and an unticked entry for every choice, one at a time, and keeps them out of the palette", () => {
    for (const pane of panes) {
      const expected = PANE_FILTER_CHOICES_V1[pane].flatMap((choice) => {
        const key = paneFilterContextKeyV1(pane, choice);
        return [
          { command: paneFilterCommandV1(pane, choice, "hide"), when: key },
          { command: paneFilterCommandV1(pane, choice, "show"), when: `!${key}` },
        ];
      });
      const menus = pages[pane]
        ? [`vs-code-ai-helper.paneFilterMenu.${pane}`, `vs-code-ai-helper.paneFilterMenu.${pane}.narrowed`]
        : ["webview/context"];
      for (const menu of menus) {
        const only = "webviewId == 'vs-code-ai-helper.chatView' && ensembleChatFilter && ";
        assert.deepEqual(
          contributes.menus[menu]!.map(({ command, when }) => ({ command, when })),
          pages[pane] ? expected : expected.map((entry) => ({ ...entry, when: only + entry.when }))
        );
      }
      for (const { command } of expected) {
        const title = contributes.commands.find((entry) => entry.command === command)!.title!;
        assert.equal(title.startsWith("✓"), command.endsWith(".hide"), title);
        assert.equal(title, title.trim(), "VS Code trims a title, so the space before an unticked one must survive that");
        assert.equal(contributes.menus.commandPalette!.find((entry) => entry.command === command)?.when, "false");
      }
    }
  });

  void it("swaps to a filled icon while the filter hides something", () => {
    for (const [pane, view] of Object.entries(pages)) {
      const narrowed = paneFilterContextKeyV1(pane as PaneFilterIdV1, "narrowed");
      const entries = contributes.menus["view/title"]!.filter((entry) => entry.submenu?.includes(`.paneFilterMenu.${pane}`));
      assert.deepEqual(
        entries.map((entry) => [entry.when, contributes.submenus.find((menu) => menu.id === entry.submenu)!.icon]),
        [
          [`view == ${view} && !${narrowed}`, "$(filter)"],
          [`view == ${view} && ${narrowed}`, "$(filter-filled)"],
        ]
      );
    }
  });
});
