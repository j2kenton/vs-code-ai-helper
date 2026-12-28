import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";

import { ChatViewProvider, type ChatTarget } from "../views/chatView";
import {
  CHAT_ROW_FILTER_KEY_V1,
  CHAT_ROW_KINDS_V1,
  chatPaneFilterPayloadV1,
  countChatRowsV1,
  normalizeChatRowFilterV1,
} from "../views/chatPaneFilterV1";

const ALL = CHAT_ROW_KINDS_V1.map((row) => row.kind);

void describe("the chat filter's choices", () => {
  void it("reads nothing, no known kind, or a malformed value as everything", () => {
    for (const raw of [undefined, [], ["gone"], "openCard", null]) {
      assert.deepEqual([...normalizeChatRowFilterV1(raw)], ALL);
    }
    assert.deepEqual([...normalizeChatRowFilterV1(["closedCard", "gone", "openCard"])], ["openCard", "closedCard"]);
  });

  void it("tells the page there is no filter when every kind is shown", () => {
    assert.deepEqual(chatPaneFilterPayloadV1("Quota  Reset", normalizeChatRowFilterV1([])), {
      query: "Quota  Reset",
      words: ["quota", "reset"],
      kinds: null,
      kindLabels: "Open cards, Closed cards, Messages, Status updates",
    });
    assert.deepEqual(chatPaneFilterPayloadV1("", normalizeChatRowFilterV1(["openCard"])).kinds, ["openCard"]);
  });

  void it("counts cards of every kind by whether they are open, and the rest as messages or status updates", () => {
    const open = { card: { state: "open" } };
    assert.deepEqual(
      countChatRowsV1({
        timeline: [
          { type: "message", value: { text: "hello" } },
          { type: "message", value: open },
          { type: "decision", value: { card: { state: "withdrawn" } } },
          { type: "statusGroup", value: { lines: [] } },
        ],
        interactions: [open, { card: { state: "answered" } }],
        forms: [{ card: { state: "retired" } }],
      }),
      { openCard: 2, closedCard: 3, message: 1, status: 1 }
    );
  });
});

void describe("the chat's title-bar search, filter and clear", () => {
  const windowStub = vscode.window as unknown as {
    _queueInputBoxResult(result: string | undefined): void;
    _queueQuickPickResult(result: unknown): void;
    _clearInteractionQueues(): void;
  };
  const commandsStub = vscode.commands as typeof vscode.commands & {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  let contextKey: unknown;
  let saved: Map<string, unknown>;
  let posted: { type?: string; paneFilter?: { query: string; kinds: string[] | null } }[];
  let provider: ChatViewProvider;

  function makeProvider(): ChatViewProvider {
    const made = new ChatViewProvider({
      get: (key: string, fallback?: unknown) => (saved.has(key) ? saved.get(key) : fallback),
      update: (key: string, value: unknown) => {
        saved.set(key, value);
        return Promise.resolve();
      },
      keys: () => [...saved.keys()],
    } as never);
    const internals = made as unknown as { view: unknown; render: () => Promise<void> };
    internals.view = { webview: { postMessage: (message: never) => void posted.push(message) } };
    internals.render = (): Promise<void> => Promise.resolve();
    return made;
  }
  const last = (): { query: string; kinds: string[] | null } => posted.at(-1)!.paneFilter!;
  const pick = (...kinds: string[]): void => windowStub._queueQuickPickResult(kinds.map((rowKind) => ({ rowKind })));
  const target = (stage: string): ChatTarget =>
    ({ canonicalId: "/w/t1", taskFolderPath: "/w/t1", stage, taskName: "T" }) as unknown as ChatTarget;

  beforeEach(() => {
    contextKey = undefined;
    saved = new Map();
    posted = [];
    commandsStub._executeCommandOverride = (id, key, value): Promise<unknown> => {
      if (id === "setContext" && key === "vs-code-ai-helper.chatSearchActive") contextKey = value;
      return Promise.resolve(undefined);
    };
    provider = makeProvider();
  });
  afterEach(() => {
    provider.dispose();
    commandsStub._executeCommandOverride = undefined;
    windowStub._clearInteractionQueues();
  });

  void it("searches from the input box; Esc keeps the search and an empty submit clears it", async () => {
    windowStub._queueInputBoxResult("  quota ");
    await provider.searchChat();
    assert.equal(last().query, "quota");
    assert.equal(contextKey, true);
    windowStub._queueInputBoxResult(undefined);
    await provider.searchChat();
    assert.equal(posted.length, 1);
    windowStub._queueInputBoxResult("");
    await provider.searchChat();
    assert.equal(last().query, "");
    assert.equal(contextKey, false);
    assert.equal(saved.size, 0, "the search is session-only");
  });

  void it("remembers the filter, and picking nothing shows everything", async () => {
    pick("openCard");
    await provider.chooseChatFilter();
    assert.deepEqual(last().kinds, ["openCard"]);
    assert.deepEqual(saved.get(CHAT_ROW_FILTER_KEY_V1), ["openCard"]);
    assert.equal(contextKey, undefined, "the clear icon is for a search only, as in Notifications");

    provider.dispose();
    provider = makeProvider();
    windowStub._queueInputBoxResult("x");
    await provider.searchChat();
    assert.deepEqual(last().kinds, ["openCard"], "a new window starts with the remembered filter");

    pick();
    await provider.chooseChatFilter();
    assert.equal(last().kinds, null);
  });

  void it("clears the search from the title bar and leaves the filter on; Show everything clears both", async () => {
    pick("message");
    await provider.chooseChatFilter();
    windowStub._queueInputBoxResult("quota");
    await provider.searchChat();
    assert.equal(contextKey, true);
    await provider.clearChatSearch();
    assert.deepEqual([last().query, last().kinds, contextKey], ["", ["message"], false]);
    await (provider as unknown as { clearChatSearchAndFilter(): Promise<void> }).clearChatSearchAndFilter();
    assert.equal(last().kinds, null);
  });

  void it("drops the search, but keeps the filter, when another stage's chat opens", async () => {
    await provider.open(target("impl"));
    pick("openCard");
    await provider.chooseChatFilter();
    windowStub._queueInputBoxResult("quota");
    await provider.searchChat();
    await provider.open(target("impl"));
    assert.equal(last().query, "quota", "opening the same chat keeps it");
    await provider.open(target("publish"));
    assert.deepEqual([last().query, last().kinds, contextKey], ["", ["openCard"], false]);
  });

  void it("never hides what the owner is about to look at: an open card, or a message just sent", async () => {
    pick("openCard");
    await provider.chooseChatFilter();
    await provider.showRowKindV1("openCard");
    assert.deepEqual(last().kinds, ["openCard"], "a filter that shows open cards stays");
    pick("message");
    await provider.chooseChatFilter();
    windowStub._queueInputBoxResult("quota");
    await provider.searchChat();
    await provider.showRowKindV1("openCard");
    assert.deepEqual([last().query, last().kinds], ["", null]);
    pick("openCard", "closedCard");
    await provider.chooseChatFilter();
    await provider.showRowKindV1("message");
    assert.equal(last().kinds, null);
  });
});

void describe("chat search and filter — package.json manifest", () => {
  interface Entry {
    command: string;
    when?: string;
    group?: string;
    icon?: string;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as {
    contributes: { commands: Entry[]; menus: Record<string, Entry[]> };
  };
  const command = (id: string): Entry | undefined =>
    manifest.contributes.commands.find((entry) => entry.command === `vs-code-ai-helper.${id}`);
  const title = (id: string): Entry | undefined =>
    manifest.contributes.menus["view/title"]!.find((entry) => entry.command === `vs-code-ai-helper.${id}`);

  void it("uses the Notifications icons, in the Notifications order", () => {
    for (const [chat, notifications] of [
      ["filterChat", "filterNotifications"],
      ["searchChat", "searchNotifications"],
      ["clearChatSearch", "clearNotificationsSearch"],
    ] as const) {
      assert.ok(command(chat)?.icon);
      assert.equal(command(chat)?.icon, command(notifications)?.icon);
      assert.equal(title(chat)?.group, title(notifications)?.group);
      assert.ok(title(chat)?.when?.startsWith("view == vs-code-ai-helper.chatView"));
    }
    assert.match(title("clearChatSearch")!.when!, /&& vs-code-ai-helper\.chatSearchActive$/);
  });
});
