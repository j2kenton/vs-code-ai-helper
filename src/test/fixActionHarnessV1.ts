/** Shared set-up for the Global Assistant fix tests: real temp task folders, settings and stub commands. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import { TaskInventory, type TaskWithProgress } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import type { GlobalAssistantContext } from "../utils/globalAssistantActions";
import type { ModelSettings } from "../utils/modelFallback";
import { taskOperations } from "../utils/taskOperations";
import type { TaskProgress } from "../types/taskProgress";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { safeRemoveDir } from "./testFsUtils";

export interface FixHarnessV1 {
  settings: ModelSettings;
  /** When true, a settings write is accepted but has no effect, as under a workspace override. */
  overridden: boolean;
  readonly writes: ModelSettings[];
  readonly commands: { id: string; arg: unknown }[];
  readonly cards: { text: string; labels: string[] }[];
  /** The answer to the next confirmation card; `before` runs while the card is "open". */
  answer: { choice: string | undefined; before?: () => void };
  makeTask(progress: Partial<TaskProgress> & { taskFolder: string }, files?: Record<string, string>): TaskWithProgress;
  writeProgress(task: TaskWithProgress, patch: Partial<TaskProgress>): void;
  stubCommand(id: string, run?: (arg: unknown) => unknown): void;
  context(tasks: TaskWithProgress[]): GlobalAssistantContext;
  restore(): void;
}

/** What a started run looks like: an operation that reports a model and ends. */
export function runsOnModelV1(taskFolderPath: string, modelId = "claude-cli:claude-opus"): void {
  const handle = taskOperations.begin(taskFolderPath, { label: "Review", taskName: "stub" })!;
  handle.setModel!(modelId);
  taskOperations.end(handle);
}

export const card = (
  decisionKey: string,
  createdAt: string,
  extra: Partial<WorkflowDecisionV1> = {}
): WorkflowDecisionV1 =>
  ({
    decisionId: `${decisionKey}-${createdAt}`,
    decisionKey,
    taskCanonicalId: "t",
    stage: "impl-high-review",
    whatHappened: `The ${decisionKey} card.`,
    whyUserNeeded: "",
    createdAt,
    options: [
      { optionId: "go", label: "Go", consequence: "Goes.", resumeKind: "continue", effect: { kind: "command", command: "x" } },
      { optionId: "no", label: "Not now", consequence: "Stays.", resumeKind: "continue", effect: { kind: "doNothing" } },
    ],
    recommendation: { kind: "none", reasoning: "" },
    ...extra,
  }) as unknown as WorkflowDecisionV1;

/** What an implementation review needs before it can start. */
export const REVIEW_INPUTS_V1 = {
  "plan.md": "# Plan\n\nDo the thing.\n",
  "plan-final.md": "# Plan\n\nDo the thing.\n",
  "impl-summary.md": "Did the thing.\n\n## Files Changed\n\n- `a.ts` changed\n",
};

export function installFixHarnessV1(): FixHarnessV1 {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai2-fix-"));
  const workspace = vscode.workspace as unknown as {
    getConfiguration: unknown;
    fs: { readFile: unknown };
  };
  const originalConfig = workspace.getConfiguration;
  const originalReadFile = workspace.fs.readFile;
  // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
  const chatChoice = require("../utils/chatChoiceV1") as {
    askChatChoiceV1: (req: { whatHappened: string; options: { label: string }[] }) => Promise<string | undefined>;
  };
  const originalAsk = chatChoice.askChatChoiceV1;
  const disposables: vscode.Disposable[] = [];

  const harness: FixHarnessV1 = {
    settings: {},
    overridden: false,
    writes: [],
    commands: [],
    cards: [],
    answer: { choice: "runAction" },
    makeTask(progress, files = {}) {
      const folder = path.join(root, progress.taskFolder);
      fs.mkdirSync(folder, { recursive: true });
      const full = {
        currentStage: "impl-high-review",
        status: "active",
        createdAt: "2026-11-05T05:00:00.000Z",
        updatedAt: "2026-11-05T06:31:00.000Z",
        ...progress,
      } as TaskProgress;
      fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(full, null, 2));
      for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), content);
      return { canonicalId: folder, taskFolderPath: folder, folderName: progress.taskFolder, sourceScopeKey: "s", progress: full };
    },
    writeProgress(task, patch) {
      const file = path.join(task.taskFolderPath, "task-progress.json");
      const now = JSON.parse(fs.readFileSync(file, "utf8")) as TaskProgress;
      fs.writeFileSync(file, JSON.stringify({ ...now, ...patch }, null, 2));
    },
    stubCommand(id, run) {
      disposables.push(
        vscode.commands.registerCommand(id, (arg: unknown) => {
          harness.commands.push({ id, arg });
          return run?.(arg);
        })
      );
    },
    context(tasks) {
      const inventory = Object.create(TaskInventory.prototype) as TaskInventory;
      inventory.getTasks = (): TaskWithProgress[] => tasks;
      inventory.refresh = async (): Promise<void> => {};
      const store = Object.create(CurrentTaskStore.prototype) as CurrentTaskStore;
      store.get = (): string | undefined => undefined;
      return {
        inventory,
        currentTaskStore: store,
        assistantFolderUri: vscode.Uri.file(path.join(root, "global-assistant")),
      };
    },
    restore() {
      workspace.getConfiguration = originalConfig;
      workspace.fs.readFile = originalReadFile;
      chatChoice.askChatChoiceV1 = originalAsk;
      for (const disposable of disposables) disposable.dispose();
      safeRemoveDir(root);
    },
  };

  workspace.fs.readFile = (uri: vscode.Uri) => fs.promises.readFile(uri.fsPath);
  workspace.getConfiguration = () => ({
    get: (key: string, fallback?: unknown): unknown => {
      if (key === "modelSettings") return harness.settings;
      if (key === "enabledProviders") return new Proxy({}, { get: () => true });
      return fallback;
    },
    inspect: () => undefined,
    update: (key: string, value: unknown): Promise<void> => {
      if (key === "modelSettings") {
        harness.writes.push(value as ModelSettings);
        if (!harness.overridden) harness.settings = value as ModelSettings;
      }
      return Promise.resolve();
    },
  });
  chatChoice.askChatChoiceV1 = (req) => {
    harness.cards.push({ text: req.whatHappened, labels: req.options.map((o) => o.label) });
    harness.answer.before?.();
    return Promise.resolve(harness.answer.choice);
  };
  return harness;
}
