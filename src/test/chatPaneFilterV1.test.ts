import * as assert from "node:assert/strict";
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

void describe("the chat's search and filter", () => {
  const windowStub = vscode.window as unknown as {
    _queueInputBoxResult(result: string | undefined): void;
    _queueQuickPickResult(result: unknown): void;
    _clearInteractionQueues(): void;
  };
  const commandsStub = vscode.commands as typeof vscode.commands & {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  let focused: string[];
  let saved: Map<string, unknown>;
  let posted: { type?: string; searchEdit?: number; paneFilter?: { query: string; kinds: string[] | null } }[];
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
  const type = (query: string, edit = 1): Promise<void> =>
    (provider as unknown as { searchTypedV1(query: string, edit: number): Promise<void> }).searchTypedV1(query, edit);
  const pick = (...kinds: string[]): void => windowStub._queueQuickPickResult(kinds.map((rowKind) => ({ rowKind })));
  const target = (stage: string): ChatTarget =>
    ({ canonicalId: "/w/t1", taskFolderPath: "/w/t1", stage, taskName: "T" }) as unknown as ChatTarget;

  beforeEach(() => {
    focused = [];
    saved = new Map();
    posted = [];
    commandsStub._executeCommandOverride = (id): Promise<unknown> => {
      if (id.endsWith(".focus")) focused.push(id);
      return Promise.resolve(undefined);
    };
    provider = makeProvider();
  });
  afterEach(() => {
    provider.dispose();
    commandsStub._executeCommandOverride = undefined;
    windowStub._clearInteractionQueues();
  });

  void it("searches for what is typed in the page's box, and an empty box clears it", async () => {
    await type("  quota ", 3);
    assert.equal(last().query, "quota");
    assert.equal(posted.at(-1)!.searchEdit, 3, "the page can tell which typing this answers");
    await type("", 4);
    assert.equal(last().query, "");
    assert.equal(saved.size, 0, "the search is session-only");
  });

  void it("remembers the filter, and picking nothing shows everything", async () => {
    pick("openCard");
    await provider.chooseChatFilter();
    assert.deepEqual(last().kinds, ["openCard"]);
    assert.deepEqual(saved.get(CHAT_ROW_FILTER_KEY_V1), ["openCard"]);

    provider.dispose();
    provider = makeProvider();
    await type("x");
    assert.deepEqual(last().kinds, ["openCard"], "a new window starts with the remembered filter");

    pick();
    await provider.chooseChatFilter();
    assert.equal(last().kinds, null);
  });

  void it("clears the search and leaves the filter on; Show everything clears both", async () => {
    pick("message");
    await provider.chooseChatFilter();
    await type("quota");
    await provider.clearChatSearch();
    assert.deepEqual([last().query, last().kinds], ["", ["message"]]);
    await (provider as unknown as { clearChatSearchAndFilter(): Promise<void> }).clearChatSearchAndFilter();
    assert.equal(last().kinds, null);
  });

  void it("drops the search, but keeps the filter, when another stage's chat opens", async () => {
    await provider.open(target("impl"));
    pick("openCard");
    await provider.chooseChatFilter();
    await type("quota");
    await provider.open(target("impl"));
    assert.equal(last().query, "quota", "opening the same chat keeps it");
    await provider.open(target("publish"));
    assert.deepEqual([last().query, last().kinds], ["", ["openCard"]]);
  });

  void it("never hides what the owner is about to look at: an open card, or a message just sent", async () => {
    pick("openCard");
    await provider.chooseChatFilter();
    await provider.showRowKindV1("openCard");
    assert.deepEqual(last().kinds, ["openCard"], "a filter that shows open cards stays");
    pick("message");
    await provider.chooseChatFilter();
    await type("quota");
    await provider.showRowKindV1("openCard");
    assert.deepEqual([last().query, last().kinds], ["", null]);
    pick("openCard", "closedCard");
    await provider.chooseChatFilter();
    await provider.showRowKindV1("message");
    assert.equal(last().kinds, null);
  });

  void it("Search Chat opens the chat and puts the cursor in its box", async () => {
    await provider.searchChat();
    assert.deepEqual(focused, ["vs-code-ai-helper.chatView.focus"]);
    assert.deepEqual(posted, [{ type: "focusSearch" }]);
  });

  void it("the filter menu ticks and unticks one kind, and unticking the last shows everything", async () => {
    const changes: string[] = [];
    provider.onDidChangeRowFilter(() => changes.push("change"));
    const menu = provider.filterMenu;
    assert.equal(menu.isNarrowed(), false);
    for (const kind of ["closedCard", "message", "status"]) await menu.toggle(kind);
    assert.deepEqual(last().kinds, ["openCard"]);
    assert.deepEqual(saved.get(CHAT_ROW_FILTER_KEY_V1), ["openCard"]);
    assert.deepEqual([menu.isShown("openCard"), menu.isShown("message"), menu.isNarrowed()], [true, false, true]);
    await menu.toggle("openCard");
    assert.equal(last().kinds, null);
    assert.equal(changes.length, 4);
  });
});
