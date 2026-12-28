/**
 * The "Not in sync with current task / stage" headline (chatSyncNoticeV1.ts): when it shows, that it
 * follows the current task without a repaint, and what its button opens.
 */
import * as assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";
import type { TaskStage, TaskStatus } from "../types/taskProgress";
import {
  buildChatSyncNoticeV1,
  createCurrentChatPlaceSourceV1,
  type ChatSyncNoticeV1,
  type CurrentChatPlaceV1,
} from "../views/chatSyncNoticeV1";
import { ChatTarget, ChatViewProvider } from "../views/chatView";

const chat = (id: string, stage: TaskStage, kind?: "global"): ChatTarget => ({
  canonicalId: id,
  taskFolderPath: id,
  stage,
  taskName: `Task ${id}`,
  ...(kind ? { kind } : {}),
});
const place = (id: string, stage: TaskStage, status: TaskStatus = "active"): CurrentChatPlaceV1 => ({
  canonicalId: id,
  taskFolderPath: id,
  stage,
  status,
  taskName: `Task ${id}`,
});

void describe("buildChatSyncNoticeV1", () => {
  void it("says nothing when the open chat is the current task's current stage", () => {
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/a", "impl")), undefined);
  });

  void it("names the task when another task is current, whatever the stages", () => {
    for (const stage of ["impl", "publish"] as const) {
      const notice = buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/b", stage));
      assert.equal(notice?.text, "Not in sync with current task");
      assert.equal(notice?.button, "Jump to current task");
    }
    assert.match(
      buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/b", "publish"))!.tooltip,
      /^Open the Publish chat of "Task \/w\/b"\. Nothing here is deleted\.$/
    );
  });

  void it("names the stage when the same task is at another stage, before or after the open one", () => {
    for (const stage of ["plan", "publish"] as const) {
      const notice = buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/a", stage));
      assert.equal(notice?.text, "Not in sync with current stage");
      assert.equal(notice?.button, "Jump to current stage");
    }
  });

  void it("still shows for a paused current task, and for the hidden chat of a finished one", () => {
    // The open chat's own status plays no part: a finished task's chat is exactly what to get away from.
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "publish"), place("/w/b", "impl", "paused"))?.kind, "task");
  });

  void it("says nothing when there is nowhere to jump to, or the open chat belongs to no task", () => {
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "impl"), undefined), undefined);
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/b", "publish", "completed")), undefined);
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "impl"), place("/w/b", "publish", "archived")), undefined);
    assert.equal(buildChatSyncNoticeV1(chat("/w/g", "desc", "global"), place("/w/b", "impl")), undefined);
    assert.equal(buildChatSyncNoticeV1(undefined, place("/w/b", "impl")), undefined);
  });

  void it("treats two spellings of one folder as the same task", () => {
    const current = { ...place("/w/a", "impl"), canonicalId: "other-key", taskFolderPath: "/w/x/../a" };
    assert.equal(buildChatSyncNoticeV1(chat("/w/a", "impl"), current), undefined);
  });
});

void describe("the current place the headline compares with", () => {
  void it("has none without a current task or when that task is gone, and passes on changes of either source", async () => {
    let currentId: string | undefined;
    const storeListeners = new Set<() => void>();
    const inventoryListeners = new Set<() => void>();
    const on = (set: Set<() => void>) => (listener: () => void): { dispose(): void } => {
      set.add(listener);
      return { dispose: () => void set.delete(listener) };
    };
    const task = {
      canonicalId: "/w/none/b",
      taskFolderPath: "/w/none/b",
      progress: { currentStage: "impl", displayName: "B", status: "active" },
    };
    const source = createCurrentChatPlaceSourceV1(
      { get: () => currentId, onDidChange: on(storeListeners) } as never,
      {
        getTaskById: (id: string) => (id === task.canonicalId ? task : undefined),
        getTasks: () => [],
        onDidChange: on(inventoryListeners),
      } as never
    );
    assert.equal(await source.read(), undefined);
    currentId = "/w/none/gone";
    assert.equal(await source.read(), undefined);
    currentId = task.canonicalId;
    // Its progress file cannot be read here, so the inventory's copy answers.
    assert.deepEqual(await source.read(), {
      canonicalId: "/w/none/b",
      taskFolderPath: "/w/none/b",
      stage: "impl",
      taskName: "B",
      status: "active",
    });
    let changes = 0;
    const sub = source.onDidChange(() => void (changes += 1));
    for (const listener of [...storeListeners, ...inventoryListeners]) listener();
    assert.equal(changes, 2);
    sub.dispose();
    assert.equal(storeListeners.size + inventoryListeners.size, 0);
  });

  void it("is the only active task when the stored one is lost (a window reload) or paused, and never a guess", async () => {
    const task = (id: string, status: TaskStatus): unknown => ({
      canonicalId: id,
      taskFolderPath: id,
      progress: { currentStage: "impl", displayName: id, status },
    });
    const currentOf = async (stored: string | undefined, tasks: Record<string, TaskStatus>): Promise<string | undefined> => {
      const all = new Map(Object.entries(tasks).map(([id, status]) => [id, task(id, status)]));
      const source = createCurrentChatPlaceSourceV1(
        { get: () => stored } as never,
        { getTaskById: (id: string) => all.get(id), getTasks: () => [...all.values()] } as never
      );
      return (await source.read())?.canonicalId;
    };
    assert.equal(await currentOf(undefined, { "/w/none/a": "paused", "/w/none/b": "active" }), "/w/none/b");
    assert.equal(await currentOf("/w/none/a", { "/w/none/a": "paused", "/w/none/b": "active" }), "/w/none/b");
    assert.equal(await currentOf(undefined, { "/w/none/a": "active", "/w/none/b": "active" }), undefined);
    assert.equal(await currentOf("/w/none/a", { "/w/none/a": "paused", "/w/none/b": "paused" }), "/w/none/a");
    assert.equal(await currentOf("/w/none/a", { "/w/none/a": "active", "/w/none/b": "active" }), "/w/none/a");
  });
});

void describe("the panel's side of the headline", () => {
  const commandsStub = vscode.commands as typeof vscode.commands & {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  let current: CurrentChatPlaceV1 | undefined;
  let changed: () => void;
  let posted: { type: string; syncNotice?: ChatSyncNoticeV1 | null }[];
  let send: (message: unknown) => Promise<void>;
  let provider: ChatViewProvider;
  const opened = (): ChatTarget | undefined => (provider as unknown as { target?: ChatTarget }).target;
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

  beforeEach(async () => {
    commandsStub._executeCommandOverride = () => Promise.resolve(undefined);
    posted = [];
    provider = new ChatViewProvider({ get: (_key: string, fallback?: unknown) => fallback, update: () => Promise.resolve(), keys: () => [] } as never);
    (provider as unknown as { render: () => Promise<void> }).render = () => Promise.resolve();
    provider.setCurrentPlaceSourceV1({
      read: () => Promise.resolve(current),
      onDidChange: (listener) => {
        changed = listener;
        return { dispose: () => undefined };
      },
    });
    provider.resolveWebviewView({
      visible: true,
      webview: {
        options: {},
        html: "",
        postMessage: (message: never) => void posted.push(message),
        onDidReceiveMessage: (handler: (message: unknown) => Promise<void>) => void (send = handler),
      },
      onDidChangeVisibility: () => undefined,
    } as never);
    current = place("/w/a", "impl");
    await provider.open(chat("/w/a", "impl"));
    posted.length = 0;
  });
  afterEach(() => {
    provider.dispose();
    commandsStub._executeCommandOverride = undefined;
  });

  void it("puts the headline up when the current task moves on, once, and never moves the chat itself", async () => {
    current = place("/w/b", "plan");
    changed();
    changed();
    await settle();
    changed();
    await settle();
    assert.deepEqual(posted.map((m) => [m.type, m.syncNotice?.text]), [["syncNotice", "Not in sync with current task"]]);
    assert.equal(opened()?.canonicalId, "/w/a");
    current = place("/w/a", "impl");
    changed();
    await settle();
    assert.equal(posted.at(-1)?.syncNotice, null);
  });

  void it("opens the current task at its current stage when the button is pressed", async () => {
    current = place("/w/b", "impl-high-review");
    await send({ type: "openCurrentPlace" });
    assert.deepEqual(opened(), chat("/w/b", "impl-high-review"));
  });

  void it("opens what is current at the press, not what the headline was painted for", async () => {
    current = place("/w/b", "plan");
    changed();
    await settle();
    current = place("/w/c", "publish");
    await send({ type: "openCurrentPlace" });
    assert.equal(opened()?.canonicalId, "/w/c");
    assert.equal(opened()?.stage, "publish");
  });

  void it("only takes the headline down when there is nowhere left to jump to", async () => {
    current = place("/w/b", "plan");
    changed();
    await settle();
    current = undefined;
    await send({ type: "openCurrentPlace" });
    await settle();
    assert.equal(opened()?.canonicalId, "/w/a");
    assert.equal(posted.at(-1)?.syncNotice, null);
  });

  void it("shows no headline, and breaks nothing, when the current task cannot be read", async () => {
    provider.setCurrentPlaceSourceV1({
      read: () => Promise.reject(new Error("unreadable")),
      onDidChange: (listener) => {
        changed = listener;
        return { dispose: () => undefined };
      },
    });
    changed();
    await settle();
    assert.ok(posted.every((m) => m.syncNotice === null));
  });
});
