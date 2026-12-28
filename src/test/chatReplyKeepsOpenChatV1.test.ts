/**
 * A chat reply that finishes after the owner has opened another chat must not pull Chat With AI back:
 * it is saved to the chat it was asked in, and Notifications says that it arrived. Driven through the
 * real send commands and the real panel provider, with a provider whose reply the test holds back.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import * as vscode from "vscode";

import { chatWithStage } from "../commands/chatWithStage";
import {
  GLOBAL_ASSISTANT_CANONICAL_ID,
  openGeneralAssistant,
  registerOpenGeneralAssistantCommand,
  resolveGlobalAssistantTarget,
} from "../commands/openGeneralAssistant";
import { setGlobalAssistantRuntimeDepsV1 } from "../utils/globalAssistantActions";
import { DISCLAIMER_VERSION } from "../legal/disclaimerVersion";
import { createChatInteractionTransactionStoreV1 } from "../services/chatInteractionTransactionStoreV1";
import {
  configureWorkflowPrivateStorageRootV1,
  getWorkflowFileStoreV1,
  getWorkflowPathRegistryV1,
  setChatInteractionTransactionStoreV1,
} from "../services/workflowRuntimeServicesV1";
import { TaskInventory } from "../state/taskInventory";
import type { AgentTransportV1 } from "../types/agentExecutionV1";
import type { TaskProgress, TaskStage } from "../types/taskProgress";
import { readChatHistory } from "../utils/chatHistoryStore";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { deactivateNotificationRouter, initNotificationRouter } from "../utils/notificationRouter";
import { ChatTarget, ChatViewProvider } from "../views/chatView";
import { copyPromptResources } from "./helpers/copyPromptResources";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

/* eslint-disable @typescript-eslint/no-var-requires */
const modelSelectionModule = require("../utils/modelSelection") as Record<string, unknown>;
const runnerRegistryModule = require("../runners/runnerRegistry") as Record<string, unknown>;
const contextPackModule = require("../utils/contextPack") as Record<string, unknown>;
/* eslint-enable @typescript-eslint/no-var-requires */

const REAL_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-chat-reply-"));
copyPromptResources(REAL_ROOT);
const PRIVATE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-chat-reply-private-"));
const PRIVATE_ROOT_ID = configureWorkflowPrivateStorageRootV1(PRIVATE_ROOT);
setChatInteractionTransactionStoreV1(
  createChatInteractionTransactionStoreV1({
    registry: getWorkflowPathRegistryV1(),
    fileStore: getWorkflowFileStoreV1(),
    privateRootId: PRIVATE_ROOT_ID,
  })
);
after(() => {
  safeRemoveDir(REAL_ROOT);
  safeRemoveDir(PRIVATE_ROOT);
});

interface Entry {
  readonly message: string;
  readonly level: string;
  readonly action?: { command: string; title: string; args?: unknown[] };
}

function makeTask(name: string, status: "active" | "paused"): { folder: string; progress: TaskProgress } {
  const folder = path.join(REAL_ROOT, "plans", name);
  fs.mkdirSync(folder, { recursive: true });
  const progress: TaskProgress = {
    taskFolder: name,
    displayName: name,
    currentStage: "plan",
    status,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownership: fixtureOwnershipFor(folder),
  };
  fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(progress, null, 2));
  fs.writeFileSync(path.join(folder, "task.md"), "# Task\n");
  return { folder, progress };
}

function inventoryOver(tasks: readonly { folder: string; progress: TaskProgress }[]): TaskInventory {
  const items = tasks.map((t) => ({
    canonicalId: t.folder,
    taskFolderPath: t.folder,
    folderName: path.basename(t.folder),
    sourceScopeKey: t.folder,
    progress: t.progress,
  }));
  const inv = Object.create(TaskInventory.prototype) as TaskInventory;
  Object.assign(inv, {
    refresh: () => Promise.resolve(),
    getTasks: () => items,
    getTaskById: (id: string) => items.find((t) => t.canonicalId === id),
    getTaskByPath: (p: string) => items.find((t) => t.taskFolderPath === p),
    getVisibleTaskForSuppressedId: () => undefined,
    getVisibleTaskForSuppressedPath: () => undefined,
  });
  return inv;
}

/** A provider that has been asked, and answers only when the test says so. */
function heldReply(): { transport: AgentTransportV1; asked: Promise<void>; answer: (text: string) => void } {
  let markAsked: () => void = () => undefined;
  const asked = new Promise<void>((resolve) => (markAsked = resolve));
  let answer: (text: string) => void = () => undefined;
  return {
    asked,
    answer: (text) => answer(text),
    transport: {
      runnerId: "stub-runner",
      invoke: (request, output) =>
        new Promise((resolve) => {
          answer = (text): void => {
            const result = {
              version: 1,
              correlation: request.correlation,
              kind: "completed",
              content: { contentType: "chat-message.v1", schemaVersion: 1, text },
            };
            output.write(`<<<ENSEMBLE_AI_RESULT_V1>>>\n${JSON.stringify(result)}\n<<<END_ENSEMBLE_AI_RESULT_V1>>>\n`);
            resolve({ kind: "completed" as const });
          };
          markAsked();
        }),
    },
  };
}

void describe("a chat reply that finishes after the owner opened another chat", () => {
  const commandsStub = vscode.commands as typeof vscode.commands & {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  const undo: (() => void)[] = [];
  const patch = (module: Record<string, unknown>, name: string, value: unknown): void => {
    const original = module[name];
    module[name] = value;
    undo.push(() => (module[name] = original));
  };
  const memento = (): vscode.Memento => {
    const saved = new Map<string, unknown>([
      [`aiHelper.consent.v${DISCLAIMER_VERSION}`, { acceptedAt: "2026-01-01T00:00:00.000Z", version: DISCLAIMER_VERSION }],
    ]);
    return {
      keys: () => [...saved.keys()],
      get: <T>(key: string, fallback?: T): T | undefined => (saved.has(key) ? (saved.get(key) as T) : fallback),
      update: (key: string, value: unknown) => Promise.resolve(void saved.set(key, value)),
    };
  };
  let run = 0;
  let entries: Entry[];
  let focused: number;
  let reply: ReturnType<typeof heldReply>;
  let provider: ChatViewProvider;
  let context: vscode.ExtensionContext;
  let first: ReturnType<typeof makeTask>;
  let second: ReturnType<typeof makeTask>;
  let inventory: TaskInventory;

  const target = (task: { folder: string; progress: TaskProgress }, stage: TaskStage = "plan"): ChatTarget => ({
    canonicalId: task.folder,
    taskFolderPath: task.folder,
    stage,
    taskName: task.progress.displayName,
  });
  const shown = (): ChatTarget | undefined => (provider as unknown as { target?: ChatTarget }).target;
  const send = (task: { folder: string }): Promise<unknown> =>
    chatWithStage(context, inventory, provider, { taskFolderPath: task.folder, stage: "plan", message: "what is left?" });
  const arrived = (): Entry[] => entries.filter((entry) => /The AI replied/.test(entry.message));

  beforeEach(() => {
    run += 1;
    entries = [];
    focused = 0;
    reply = heldReply();
    first = makeTask(`first-${run}`, "active");
    second = makeTask(`second-${run}`, "paused");
    inventory = inventoryOver([first, second]);
    initNotificationRouter({
      addEntry: (message, level, _file, _uri, _operation, action) => {
        entries.push({ message, level, ...(action ? { action } : {}) });
      },
    });
    commandsStub._executeCommandOverride = (id): Promise<unknown> => {
      if (id === `${ChatViewProvider.viewType}.focus`) focused += 1;
      return Promise.resolve(undefined);
    };
    const files = vscode.workspace.fs as unknown as Record<string, unknown>;
    patch(files, "readFile", (uri: vscode.Uri) => fs.promises.readFile(uri.fsPath).then((buf) => new Uint8Array(buf)));
    patch(files, "createDirectory", (uri: vscode.Uri) => fs.promises.mkdir(uri.fsPath, { recursive: true }).then(() => undefined));
    const workspace = vscode.workspace as unknown as Record<string, unknown>;
    const folder = { uri: vscode.Uri.file(REAL_ROOT), name: "root", index: 0 };
    patch(workspace, "workspaceFolders", [folder]);
    patch(workspace, "getWorkspaceFolder", () => folder);
    const model = { source: "settings", modelId: "claude-cli:sonnet@high" };
    patch(modelSelectionModule, "resolveModelForStage", () => Promise.resolve(model));
    patch(modelSelectionModule, "resolveFreshModelForStage", () => Promise.resolve(model));
    patch(contextPackModule, "generateContextPack", () => Promise.resolve("context"));
    patch(runnerRegistryModule, "checkRunnerAvailabilityForModel", () =>
      Promise.resolve({ availability: { available: true }, providerLabel: "Test Provider" })
    );
    patch(runnerRegistryModule, "preflightStageChainAvailabilityV1", () => Promise.resolve({ kind: "dispatchable" }));
    patch(
      runnerRegistryModule,
      "createV1RunnerSelectionOpener",
      () => (request: { session: { reserve: (input: Record<string, unknown>) => unknown }; mode: unknown }) => ({
        reserveNext: (attemptId: string) => ({
          kind: "reserved",
          reserved: {
            handle: request.session.reserve({
              attemptId,
              mode: request.mode,
              runnerId: "stub-runner",
              providerId: "copilot",
              modelId: model.modelId,
            }),
            providerLabel: "Test Provider",
            storedModelId: model.modelId,
            createTransport: () => reply.transport,
          },
        }),
      })
    );
    const state = memento();
    context = {
      subscriptions: [],
      extensionUri: vscode.Uri.file(REAL_ROOT),
      workspaceState: state,
      globalState: state,
    } as unknown as vscode.ExtensionContext;
    provider = new ChatViewProvider(state);
  });
  afterEach(() => {
    provider.dispose();
    while (undo.length > 0) undo.pop()!();
    commandsStub._executeCommandOverride = undefined;
    deactivateNotificationRouter();
  });

  const lastReply = async (task: { folder: string }): Promise<string | undefined> =>
    (await readChatHistory(task.folder, task.folder)).filter((m) => m.role === "assistant").at(-1)?.text;

  void it("stays on the other task's chat, saves the reply where it was asked, and says that it arrived", async () => {
    await provider.open(target(first));
    const sending = send(first);
    await reply.asked;
    await provider.open(target(second));
    const focusedBefore = focused;
    reply.answer("Two steps are left.");
    await sending;
    assert.equal(shown()?.canonicalId, second.folder, "the panel must not jump back");
    assert.equal(focused, focusedBefore, "nor take the focus");
    assert.equal(await lastReply(first), "Two steps are left.");
    assert.equal(arrived().length, 1);
    assert.match(arrived()[0]!.message, new RegExp(`first-${run}.*The AI replied in the Plan chat`));
    assert.equal(arrived()[0]!.action?.title, "Open Chat");
  });

  void it("stays on another stage of the same task", async () => {
    await provider.open(target(first));
    const sending = send(first);
    await reply.asked;
    await provider.open(target(first, "desc"));
    reply.answer("Two steps are left.");
    await sending;
    assert.equal(shown()?.stage, "desc");
    assert.equal(arrived().length, 1);
  });

  void it("shows the reply as before, with no extra notice, when its chat is still open", async () => {
    await provider.open(target(first));
    const sending = send(first);
    await reply.asked;
    const focusedBefore = focused;
    reply.answer("Two steps are left.");
    await sending;
    assert.equal(shown()?.canonicalId, first.folder);
    assert.equal(focused, focusedBefore + 1);
    assert.equal(arrived().length, 0);
  });

  void it("knows its own chat when that was opened with another spelling of the task's folder", async () => {
    const spelled = `${path.dirname(first.folder)}/x/../${path.basename(first.folder)}`;
    await provider.open({ ...target(first), taskFolderPath: spelled });
    await provider.showReplyV1(target(first));
    assert.equal(shown()?.taskFolderPath, first.folder);
    assert.equal(arrived().length, 0);
  });

  void it("the notice's Open Chat, and opening a chat on purpose, still go there", async () => {
    await provider.open(target(first));
    const sending = send(first);
    await reply.asked;
    await provider.open(target(second));
    reply.answer("Two steps are left.");
    await sending;
    const action = arrived()[0]!.action!;
    assert.equal(action.command, "vs-code-ai-helper.chatWithStage");
    await chatWithStage(context, inventory, provider, action.args![0] as never);
    assert.equal(shown()?.canonicalId, first.folder);
    assert.equal(shown()?.stage, "plan");
  });

  void it("takes the owner from an answered question's chat to a reply saved under a later stage, but from nowhere else", async () => {
    await provider.open(target(first, "desc"));
    await provider.showReplyV1(target(first, "plan"), "desc");
    assert.equal(shown()?.stage, "plan");
    await provider.open(target(second, "desc"));
    await provider.showReplyV1(target(first, "plan"), "desc");
    assert.equal(shown()?.canonicalId, second.folder);
    assert.equal(arrived().length, 1);
  });

  void it("shows the reply despite a remembered filter when its chat is opened, and only then", async () => {
    const setFilter = (provider as unknown as { setRowFilterV1(kinds: string[]): Promise<void> }).setRowFilterV1.bind(provider);
    const hides = (): boolean => !(provider as unknown as { rowFilterV1: Set<string> }).rowFilterV1.has("message");
    await provider.open(target(second));
    await provider.showReplyV1(target(first));
    await setFilter(["openCard"]);
    await provider.open(target(second, "desc"));
    assert.equal(hides(), true, "another chat keeps the filter");
    await provider.open(target(first));
    assert.equal(hides(), false);
    await setFilter(["openCard"]);
    await provider.open(target(second));
    await provider.open(target(first));
    assert.equal(hides(), true, "a reply that was seen no longer resets it");
  });

  void it("the Global Assistant's reply does not pull the panel back either", async () => {
    const store = Object.create(CurrentTaskStore.prototype) as CurrentTaskStore;
    store.get = (): undefined => undefined;
    setGlobalAssistantRuntimeDepsV1({ inventory, currentTaskStore: store, workspaceState: context.workspaceState });
    const registered = new Map<string, (arg?: unknown) => Promise<void>>();
    patch(vscode.commands as unknown as Record<string, unknown>, "registerCommand", (id: string, run: (arg?: unknown) => Promise<void>) => {
      registered.set(id, run);
      return { dispose: () => undefined };
    });
    registerOpenGeneralAssistantCommand(context, inventory, provider);
    const ask = (message: string): Promise<void> => registered.get("vs-code-ai-helper.globalAssistantSend")!({ message });
    await openGeneralAssistant(provider);
    const assistant = (await resolveGlobalAssistantTarget())!;
    const sending = ask("which task is next?");
    await reply.asked;
    await provider.open(target(second));
    reply.answer("The first one.");
    await sending;
    assert.equal(shown()?.canonicalId, second.folder);
    assert.equal(
      (await readChatHistory(assistant.taskFolderPath, GLOBAL_ASSISTANT_CANONICAL_ID)).at(-1)?.text,
      "The first one."
    );
    assert.equal(arrived().length, 1);
    assert.equal(arrived()[0]!.action?.command, "vs-code-ai-helper.openGeneralAssistant");

    // Still open when the next reply comes: shown as before.
    await openGeneralAssistant(provider);
    reply = heldReply();
    const again = ask("and then?");
    await reply.asked;
    reply.answer("The second one.");
    await again;
    assert.equal(shown()?.kind, "global");
    assert.equal(arrived().length, 1);
  });
});
