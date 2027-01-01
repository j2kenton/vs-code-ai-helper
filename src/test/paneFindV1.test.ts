/** The find box of the three lists: when it may open, how it is set up, and holding repaints while it is typed in. */
import * as assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";
import { HeldTreeDataV1, PaneFindV1 } from "../views/paneFindV1";

void describe("PaneFindV1", () => {
  const commandsStub = vscode.commands as unknown as {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  const workspace = vscode.workspace as unknown as Record<string, unknown>;
  let originalConfiguration: unknown;
  let settings: Record<string, string>;
  let ran: string[];
  const target = (hidesOthers: boolean, isVisible = true): Parameters<PaneFindV1["open"]>[0] => ({
    viewId: "view",
    data: { hold: () => ran.push("hold"), release: () => ran.push("release") },
    isVisible: () => isVisible,
    hidesOthers,
  });
  beforeEach(() => {
    ran = [];
    settings = { defaultFindMode: "highlight", defaultFindMatchType: "fuzzy" };
    originalConfiguration = workspace.getConfiguration;
    workspace.getConfiguration = (): unknown => ({ get: (key: string) => settings[key] });
    commandsStub._executeCommandOverride = (id): Promise<unknown> => {
      ran.push(id);
      return Promise.resolve(undefined);
    };
  });
  afterEach(() => {
    workspace.getConfiguration = originalConfiguration;
    commandsStub._executeCommandOverride = undefined;
  });

  void it("sets the box up once, then only opens it, so its own buttons keep working", async () => {
    const find = new PaneFindV1();
    await find.open(target(true), true);
    assert.deepEqual(ran, ["view.focus", "list.toggleFindMode", "list.toggleFindMatchType", "hold", "list.find"]);
    ran.length = 0;
    await find.open(target(true), true);
    assert.deepEqual(ran, ["view.focus", "hold", "list.find"]);
  });

  void it("goes by the user's own defaults when it sets the box up", async () => {
    settings = { defaultFindMode: "filter", defaultFindMatchType: "contiguous" };
    await new PaneFindV1().open(target(true), true);
    assert.deepEqual(ran, ["view.focus", "hold", "list.find"]);
    ran.length = 0;
    await new PaneFindV1().open(target(false), true);
    assert.deepEqual(ran, ["view.focus", "list.toggleFindMode", "hold", "list.find"]);
  });

  void it("gives a hidden pane a moment, then goes to its list again, because the first time can miss", async () => {
    settings = { defaultFindMode: "filter", defaultFindMatchType: "contiguous" };
    await new PaneFindV1().open(target(true, false), true);
    assert.deepEqual(ran, ["view.focus", "view.focus", "hold", "list.find"]);
    ran.length = 0;
    await new PaneFindV1().open(target(true), true, false);
    assert.deepEqual(ran, ["view.focus", "view.focus", "hold", "list.find"], "the caller has already shown it");
  });

  void it("never opens for an empty list, where the box would open in another view", async () => {
    await new PaneFindV1().open(target(true), false);
    assert.deepEqual(ran, ["view.focus"]);
  });

  void it("closes the box in its own list, and only one that it opened", async () => {
    const find = new PaneFindV1();
    await find.close(target(true), true);
    assert.deepEqual(ran, ["release"]);
    await find.open(target(true), true);
    ran.length = 0;
    await find.close(target(true), true);
    assert.deepEqual(ran, ["release", "view.focus", "list.closeFind"]);
    ran.length = 0;
    await find.close(target(true), false);
    assert.deepEqual(ran, ["release"], "an empty list can't have the focus");
  });
});

void describe("HeldTreeDataV1", () => {
  function make(): { held: HeldTreeDataV1<string>; fire: (row?: string) => void; seen: unknown[] } {
    const source = new vscode.EventEmitter<string | undefined>();
    const held = new HeldTreeDataV1<string>({
      onDidChangeTreeData: source.event,
      getChildren: () => ["row"],
      getTreeItem: (row) => new vscode.TreeItem(row),
    });
    const seen: unknown[] = [];
    held.onDidChangeTreeData((changed) => seen.push(changed));
    return { held, fire: (row) => source.fire(row), seen };
  }

  void it("passes repaints on, and holds them as one full repaint", () => {
    const { held, fire, seen } = make();
    fire("row");
    assert.deepEqual(seen, ["row"]);
    held.hold();
    fire("row");
    fire();
    assert.deepEqual(seen, ["row"]);
    held.release();
    assert.deepEqual(seen, ["row", undefined]);
    held.hold();
    held.release();
    assert.equal(seen.length, 2, "nothing was missed, so nothing is repainted");
    held.dispose();
  });

  void it("lets go by itself", async () => {
    const { held, fire, seen } = make();
    held.hold(20);
    fire();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(seen.length, 1);
    held.dispose();
  });

  void it("offers only what the provider offers", () => {
    const { held } = make();
    assert.deepEqual([held.getParent, held.resolveTreeItem], [undefined, undefined]);
    assert.deepEqual(held.getChildren(), ["row"]);
  });
});
