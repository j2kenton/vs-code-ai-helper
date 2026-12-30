/**
 * Coverage for the in-UI commit-message review flow (commitAndPushTask.ts):
 * a modal confirmation showing the AI-suggested message, the capped file
 * preview, and the push destination — no editor document, no file to save,
 * and no need to re-invoke the whole command to see it again.
 *
 * Regression coverage for a review finding: the previous implementation
 * (pendingCommitSession.ts, removed) required the user to review the
 * message in an untitled editor buffer and confirm via a special editor-title
 * button, which was reported as a headache ("I have to save the file, and
 * then I have to start again"). This flow instead confirms inline, and lets
 * the user ask for a different message ("Regenerate") without restarting
 * staging or PR-description generation.
 */
import * as assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";
import {
  commitAndPushTask,
  invokeCommitPushRowV1,
  resumeCommitPushMetadataInteractionV1,
  writeCommitMessageForViewerV1,
} from "../commands/commitAndPushTask";
import { configureViewerCommandForwarderV1, ViewerCommandForwarderV1 } from "../services/viewerForwardingV1";
import { configureEnsembleHostRoleForTestV1 } from "../state/hostRoleV1";
import { resolveTaskContext } from "../utils/resolveTaskContext";
import { TaskActionOutcomeV1 } from "../types/taskActionOutcomeV1";
import { TaskInventory } from "../state/taskInventory";
import { TaskProgress } from "../types/taskProgress";
import {
  deactivateNotificationRouter,
  initNotificationRouter,
} from "../utils/notificationRouter";
import { safeRemoveDir } from "./testFsUtils";
import { createChatInteractionTransactionStoreV1 } from "../services/chatInteractionTransactionStoreV1";
import {
  configureWorkflowPrivateStorageRootV1,
  getWorkflowFileStoreV1,
  getWorkflowPathRegistryV1,
  setChatInteractionTransactionStoreV1,
} from "../services/workflowRuntimeServicesV1";
import { getProductionActionConversationOrchestratorV1 } from "../actions/productionTaskActionRuntimeV1";
import { ChatViewProvider, ChatInteractionRefV1 } from "../views/chatView";
import { allocateHex128IdV1 } from "../types/actionCorrelationV1";
import { deriveTaskBindingV1 } from "../types/taskBindingV1";

// Monkey-patchable so the test can answer the chat confirmations the
// Commit & Push flow now asks (owner rule: every question is asked in chat).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const workflowDecisionModule = require("../utils/workflowDecisionDispatchV1") as {
  awaitWorkflowDecisionAnswerV1: (input: {
    decisionKey: string;
    whatHappened: string;
    options: { optionId: string; label: string }[];
  }) => Promise<string | undefined>;
};

// buildCommitMessage's AI path runs through the real production coordinator
// (createProductionTaskActionCoordinatorV1), which requires the Chat
// interaction transaction store to be wired exactly as extension.ts does at
// activation — otherwise getProductionActionConversationOrchestratorV1
// throws "not wired yet", which buildCommitMessage's catch-all silently
// swallows into the deterministic fallback subject, masking whether the
// configured provider was actually invoked.
const PRIVATE_STORAGE_ROOT = fs.mkdtempSync(
  path.join(os.tmpdir(), "ensemble-commit-message-review-private-")
);
// configureWorkflowPrivateStorageRootV1 MUST run (and its `rebuildFileStore()`
// side effect complete) before getWorkflowFileStoreV1() is called below —
// object-literal property evaluation runs top-to-bottom, so folding the
// configure call into the `privateRootId` property here would capture the
// PRE-registration (root-less) fileStore instance and every `begin()` write
// through it would fail closed with `workspaceRootUnsupported`, exactly as
// extension.ts's own activation wiring avoids by registering the root in its
// own statement first (src/extension.ts, `workflowPrivateStorageRootId`).
const PRIVATE_STORAGE_ROOT_ID = configureWorkflowPrivateStorageRootV1(PRIVATE_STORAGE_ROOT);
setChatInteractionTransactionStoreV1(
  createChatInteractionTransactionStoreV1({
    registry: getWorkflowPathRegistryV1(),
    fileStore: getWorkflowFileStoreV1(),
    privateRootId: PRIVATE_STORAGE_ROOT_ID,
  })
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const completionLintModule = require("../utils/completionLint") as {
  runCompletionLint: (...args: unknown[]) => Promise<unknown>;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const modelSelectionModule = require("../utils/modelSelection") as {
  resolveFreshModelForStage: (...args: unknown[]) => Promise<unknown>;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const runnerRegistryModule = require("../runners/runnerRegistry") as {
  resolveRunnerForModel: (...args: unknown[]) => unknown;
  checkRunnerAvailabilityForModel: (...args: unknown[]) => Promise<unknown>;
  createV1RunnerSelectionOpener: (...args: unknown[]) => unknown;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const productionRuntimeModule = require("../actions/productionTaskActionRuntimeV1") as {
  createProductionTaskActionCoordinatorV1: (options: unknown) => {
    executeAction: (request: unknown) => Promise<TaskActionOutcomeV1>;
    resumeAction: (request: unknown) => Promise<TaskActionOutcomeV1>;
  };
};

/**
 * commitAndPushTask's metadata generation now runs through the real V1
 * action coordinator (createProductionTaskActionCoordinatorV1), which
 * selects providers via runnerRegistry's `createV1RunnerSelectionOpener` —
 * NOT the legacy `resolveRunnerForModel` cascade. Framing a fake response
 * requires the V1 envelope format and this seam instead (mirrors
 * publishOwnershipMatrix.test.ts's identical helpers).
 */
function frameV1(json: unknown): string {
  return `<<<ENSEMBLE_AI_RESULT_V1>>>\n${JSON.stringify(json)}\n<<<END_ENSEMBLE_AI_RESULT_V1>>>\n`;
}

interface FakeAgentTransportV1 {
  readonly runnerId: string;
  invoke(
    request: { correlation: unknown },
    output: { write: (chunk: string) => boolean }
  ): Promise<{ kind: "completed" }>;
}

/** A V1 transport that frames a completed commit-metadata.v1 envelope. */
function commitMetadataTransportV1(
  subject: string,
  body?: string,
  runnerId = "stub-runner"
): FakeAgentTransportV1 {
  return {
    runnerId,
    invoke: (request, output): Promise<{ kind: "completed" }> => {
      output.write(
        frameV1({
          version: 1,
          correlation: request.correlation,
          kind: "completed",
          content: {
            contentType: "commit-metadata.v1",
            schemaVersion: 1,
            subject,
            ...(body !== undefined ? { body } : {}),
          },
        })
      );
      return Promise.resolve({ kind: "completed" as const });
    },
  };
}

/** A V1 transport that frames a `questions` envelope with a single required text question. */
function questionsTransportV1(runnerId = "stub-runner"): FakeAgentTransportV1 {
  return {
    runnerId,
    invoke: (request, output): Promise<{ kind: "completed" }> => {
      output.write(
        frameV1({
          version: 1,
          correlation: request.correlation,
          kind: "questions",
          questions: [
            {
              questionId: "q1",
              kind: "text",
              prompt: "What's the primary intent of this change?",
              required: true,
            },
          ],
        })
      );
      return Promise.resolve({ kind: "completed" as const });
    },
  };
}

/**
 * Patches runnerRegistry's `createV1RunnerSelectionOpener` factory so a
 * coordinator-run commit-metadata generation never reaches a real CLI or
 * Copilot provider. `runInvokedWithStage` records the taskStage each
 * reservation was opened for — the equivalent of the legacy stub's
 * `request.stage` observation.
 */
function stubV1RunnerSelection(
  transports: readonly FakeAgentTransportV1[],
  onOpen?: (taskStage: string) => void
): { restore: () => void } {
  const orig = runnerRegistryModule.createV1RunnerSelectionOpener;
  let cursor = 0;
  runnerRegistryModule.createV1RunnerSelectionOpener = () => (request: {
    session: { reserve: (input: Record<string, unknown>) => unknown };
    mode: unknown;
    taskStage: string;
  }) => {
    onOpen?.(request.taskStage);
    return {
      reserveNext(attemptId: string): unknown {
        const transport = transports[cursor];
        if (!transport) {
          return cursor === 0
            ? { kind: "noneRemaining", code: "providerModeUnavailable" }
            : { kind: "noneRemaining", code: "candidatesExhausted" };
        }
        cursor += 1;
        const handle = request.session.reserve({
          attemptId,
          mode: request.mode,
          runnerId: transport.runnerId,
          providerId: "copilot",
          modelId: "copilot:test",
        });
        return {
          kind: "reserved",
          reserved: {
            handle,
            providerLabel: "Test Provider",
            storedModelId: "copilot:test",
            createTransport: () => transport,
          },
        };
      },
    };
  };
  return { restore: (): void => { runnerRegistryModule.createV1RunnerSelectionOpener = orig; } };
}

function git(cwd: string, args: string[]): string {
  return cp.execFileSync("git", args, { cwd, windowsHide: true }).toString("utf8");
}

function makeGitFixtureWithRemote(): string {
  const repoRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "ensemble-commit-message-review-")
  );
  git(repoRoot, ["init"]);
  // The identity lives in the fixture repo, not in the machine running the
  // suite: the command under test commits with the ambient identity, and a
  // host with no global one (the Linux dev box) failed every commit here.
  git(repoRoot, ["config", "user.email", "test@example.invalid"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  git(repoRoot, ["config", "commit.gpgsign", "false"]);
  git(repoRoot, ["commit", "--allow-empty", "-m", "initial"]);
  git(repoRoot, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
  fs.mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "src", "foo.ts"), "export const x = 1;\n");
  fs.mkdirSync(path.join(repoRoot, "plans", "task_1"), { recursive: true });
  return repoRoot;
}

function fixtureTaskProgress(taskFolderPath: string): TaskProgress {
  return {
    taskFolder: "task_1",
    currentStage: "publish",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownership: {
      metaRoot: path.dirname(taskFolderPath),
      projectRoot: path.dirname(taskFolderPath),
      workspaceRoot: path.dirname(path.dirname(taskFolderPath)),
      boundAt: "2026-01-01T00:00:00.000Z",
      state: "resolved",
    },
  };
}

class RecordingSurface {
  entries: { message: string; level: "info" | "warning" | "error" }[] = [];
  addEntry(message: string, level: "info" | "warning" | "error"): void {
    this.entries.push({ message, level });
  }
}

function installFakeInventory(
  taskFolderPath: string,
  canonicalId: string,
  progressOverrides?: Partial<TaskProgress>
): TaskInventory {
  const task = {
    taskFolderPath,
    folderName: path.basename(taskFolderPath),
    canonicalId,
    sourceScopeKey: "test",
    workspaceFolder: undefined,
    progress: { ...fixtureTaskProgress(taskFolderPath), ...progressOverrides },
  };
  return {
    getTaskById: (id: string) => (id === canonicalId ? task : undefined),
    getVisibleTaskForSuppressedId: () => undefined,
    getTaskByPath: (p: string) => (p === taskFolderPath ? task : undefined),
    getVisibleTaskForSuppressedPath: () => undefined,
    getTasks: () => [task],
    refresh: () => Promise.resolve(undefined),
    // resumeCommitPushMetadataInteractionV1 looks the task up by its
    // durable Chat-transaction taskBindingId (plan §3.9), derived from this
    // task's own `progress.ownership`/`taskFolder`.
    getTaskByBindingId: (taskBindingId: string) => {
      const derived = deriveTaskBindingV1(task.progress);
      return derived.ok && derived.binding.bindingId === taskBindingId ? task : undefined;
    },
  } as unknown as TaskInventory;
}

interface Harness {
  repoRoot: string;
  taskFolderPath: string;
  inventory: TaskInventory;
  surface: RecordingSurface;
  /** Every showInformationMessage call (the commit-message review dialog). */
  infoCalls: { message: string; options: unknown; items: string[] }[];
  /** The `stage` argument of every resolveFreshModelForStage call. */
  modelStageCalls: string[];
  restore(): void;
}

function installHarness(
  answerReviewModal: (call: { message: string; items: string[] }) => string | undefined,
  progressOverrides?: Partial<TaskProgress>
): Harness {
  const repoRoot = makeGitFixtureWithRemote();
  const taskFolderPath = path.join(repoRoot, "plans", "task_1");
  // A real task-progress.json (with a validated ownership binding) is required
  // on disk: ensureWorkflowTaskFolderRootV1 (plan §3.9) reads it via raw node
  // fs, independent of the in-memory inventory stub / workspaceFs mock below,
  // and refuses to register a task-folder root with no ownership binding.
  fs.writeFileSync(
    path.join(taskFolderPath, "task-progress.json"),
    JSON.stringify({ ...fixtureTaskProgress(taskFolderPath), ...progressOverrides }, null, 2),
    "utf8"
  );
  const inventory = installFakeInventory(taskFolderPath, taskFolderPath, progressOverrides);

  const surface = new RecordingSurface();
  initNotificationRouter(surface);

  const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
  const originals = {
    workspaceFolders: vscode.workspace.workspaceFolders,
    runCompletionLint: completionLintModule.runCompletionLint,
    resolveFreshModelForStage: modelSelectionModule.resolveFreshModelForStage,
    showWarningMessage: vscode.window.showWarningMessage,
    showInformationMessage: vscode.window.showInformationMessage,
    showErrorMessage: vscode.window.showErrorMessage,
    awaitWorkflowDecisionAnswerV1: workflowDecisionModule.awaitWorkflowDecisionAnswerV1,
    fsWriteFile: workspaceFs.writeFile,
    fsRename: workspaceFs.rename,
    fsReadFile: workspaceFs.readFile,
  };
  // 2026-09-10 review completion blocker (new): commitAndPushTask now
  // actually consults reconcileWatchdogPauseAgainstAdmissionV1's result,
  // which reads task-progress.json via vscode.workspace.fs.readFile (not raw
  // node fs) — the default test stub throws "not implemented" for that call,
  // which reconciliation correctly treats as "unreadable" and now (correctly)
  // refuses to continue past. Bridge it to the real file already written to
  // disk above, so this test's task reads as a normal readable task.
  workspaceFs.readFile = (uri: vscode.Uri): Promise<Uint8Array> =>
    fs.promises.readFile(uri.fsPath).then((buf) => new Uint8Array(buf));

  (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = [
    { uri: vscode.Uri.file(repoRoot), name: "root", index: 0 },
  ];
  completionLintModule.runCompletionLint = () => Promise.resolve({
    passed: true, summary: "", runAt: new Date().toISOString(), issueCount: 0, failedChecks: [],
  });
  // Deterministic model resolution: the Copilot lm stub returns no models,
  // so buildCommitMessage always lands on its deterministic fallback subject.
  const modelStageCalls: string[] = [];
  modelSelectionModule.resolveFreshModelForStage = (
    ...args: unknown[]
  ) => {
    modelStageCalls.push(String(args[1]));
    return Promise.resolve({ modelId: "copilot:auto" });
  };
  // Commit & Push now asks every confirmation in the task chat. Answer the
  // scope/fallback decisions the way the old modal stub did, and route the
  // commit-message review through this file's own callback.
  const infoCalls: { message: string; options: unknown; items: string[] }[] = [];
  workflowDecisionModule.awaitWorkflowDecisionAnswerV1 = (
    input
  ): Promise<string | undefined> => {
    if (input.decisionKey === "commitPushReviewMessage") {
      const call = {
        message: input.whatHappened,
        options: undefined,
        items: input.options.map((option) => option.label),
      };
      infoCalls.push(call);
      const answer = answerReviewModal(call);
      return Promise.resolve(
        answer === "Commit & Push"
          ? "commitAndPush"
          : answer === "Regenerate"
            ? "regenerate"
            : undefined
      );
    }
    if (input.decisionKey === "commitPushFinalScopeConfirmation") {
      return Promise.resolve("commitAndPush");
    }
    // bugs5 Step 10: the run-the-checks-now card is answered "run" so the checks proceed as before.
    if (input.decisionKey === "commitPushRunChecksNow") {
      return Promise.resolve("runChecksNow");
    }
    return Promise.resolve(undefined);
  };
  vscode.window.showWarningMessage =
    (() => Promise.resolve(undefined)) as unknown as typeof vscode.window.showWarningMessage;
  vscode.window.showInformationMessage =
    (() => Promise.resolve(undefined)) as unknown as typeof vscode.window.showInformationMessage;
  vscode.window.showErrorMessage = (() => Promise.resolve(undefined)) as unknown as typeof vscode.window.showErrorMessage;
  workspaceFs.writeFile = () => Promise.resolve();
  workspaceFs.rename = () => Promise.resolve();

  return {
    repoRoot,
    taskFolderPath,
    inventory,
    surface,
    infoCalls,
    modelStageCalls,
    restore(): void {
      completionLintModule.runCompletionLint = originals.runCompletionLint;
      modelSelectionModule.resolveFreshModelForStage = originals.resolveFreshModelForStage;
      vscode.window.showWarningMessage = originals.showWarningMessage;
      vscode.window.showInformationMessage = originals.showInformationMessage;
      vscode.window.showErrorMessage = originals.showErrorMessage;
      workflowDecisionModule.awaitWorkflowDecisionAnswerV1 = originals.awaitWorkflowDecisionAnswerV1;
      workspaceFs.writeFile = originals.fsWriteFile;
      workspaceFs.rename = originals.fsRename;
      workspaceFs.readFile = originals.fsReadFile;
      (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = originals.workspaceFolders;
      deactivateNotificationRouter();
      safeRemoveDir(repoRoot);
    },
  };
}

/** Minimal vscode.Memento backing store for a standalone ChatViewProvider instance. */
function makeMemento(): vscode.Memento {
  const store = new Map<string, unknown>();
  return {
    get: <T>(key: string, defaultValue?: T): T => (store.has(key) ? (store.get(key) as T) : (defaultValue as T)),
    update: (key: string, value: unknown): Promise<void> => {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
      return Promise.resolve();
    },
    keys: (): readonly string[] => [...store.keys()],
  } as unknown as vscode.Memento;
}

/**
 * ChatViewProvider.askInteraction's first call for a task opens the webview
 * via `executeCommand("vs-code-ai-helper.chatView.focus")` (chatView.ts's
 * `open()`), which this test process never registers — mirrors
 * chatInteractionUI.test.ts's identical harness.
 */
function installExecuteCommandCapture(): { restore: () => void } {
  const commandsObj = vscode.commands as unknown as {
    _executeCommandOverride?: (id: string, ...args: unknown[]) => Promise<unknown>;
  };
  const orig = commandsObj._executeCommandOverride;
  commandsObj._executeCommandOverride = (): Promise<unknown> => Promise.resolve(undefined);
  return {
    restore: (): void => {
      commandsObj._executeCommandOverride = orig;
    },
  };
}

void describe("commit-message review (in-UI modal, no editor session)", () => {
  void it("shows a single modal with the message, file preview, and destination, then commits and pushes on confirm", async () => {
    const harness = installHarness(() => "Commit & Push");
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.equal(harness.infoCalls.length, 1, "exactly one review dialog for a single accept");
      const call = harness.infoCalls[0]!;
      assert.match(call.message, /Commit message:/);
      assert.match(call.message, /Files \(\d+ total\):/);
      assert.match(call.message, /foo\.ts/, "the file preview lists changed files");
      assert.match(call.message, /Destination: /);
      // bugs5 Step 9: the non-committing choice is "Not now", never "Cancel".
      assert.deepEqual(call.items, ["Commit & Push", "Regenerate", "Not now"]);

      assert.equal(
        git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
        "2",
        "confirming must create the commit"
      );
      assert.doesNotMatch(
        git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim(),
        /foo\.ts/,
        "the fallback commit subject must never be a filename list"
      );
    } finally {
      harness.restore();
    }
  });

  void it("the fallback commit subject uses the task.md title, not the raw folder slug", async () => {
    const harness = installHarness(() => "Commit & Push");
    const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
    const originalReadFile = workspaceFs.readFile;
    try {
      fs.writeFileSync(
        path.join(harness.taskFolderPath, "task.md"),
        "# Add background export queue\n\n## Task Description\n\nSome details.\n"
      );
      workspaceFs.readFile = (uri: vscode.Uri) =>
        Promise.resolve(new Uint8Array(fs.readFileSync(uri.fsPath)));

      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      const subject = git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim();
      assert.match(subject, /Add background export queue/, "fallback subject must use the task.md H1, not task_1");
      assert.doesNotMatch(subject, /task_1/, "fallback subject must not fall back to the folder slug when a title is available");
    } finally {
      workspaceFs.readFile = originalReadFile;
      harness.restore();
    }
  });

  void it("the fallback commit subject uses progress.displayName when task.md has no H1 (normal AI drafting)", async () => {
    // Normal Draft with AI never emits an H1 into task.md — it stores its
    // generated summary as progress.displayName and flips nameIsDefault to
    // false. Without this fallback the commit subject would regress to the
    // raw folder slug ("task_1") instead of the drafted intent.
    const harness = installHarness(() => "Commit & Push", {
      displayName: "Add background export queue",
      nameIsDefault: false,
    });
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      const subject = git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim();
      assert.match(
        subject,
        /Add background export queue/,
        "fallback subject must use progress.displayName, not task_1"
      );
      assert.doesNotMatch(
        subject,
        /task_1/,
        "fallback subject must not fall back to the folder slug when displayName is available"
      );
    } finally {
      harness.restore();
    }
  });

  void it("Regenerate re-shows the dialog without staging or committing anything", async () => {
    let calls = 0;
    const harness = installHarness(() => {
      calls += 1;
      return calls === 1 ? "Regenerate" : "Commit & Push";
    });
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.equal(harness.infoCalls.length, 2, "Regenerate must re-show the review dialog once");
      assert.equal(
        git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
        "2",
        "the eventual confirm must still create exactly one commit"
      );
    } finally {
      harness.restore();
    }
  });

  void it("resolves the model configured for the Publish stage, not some other stage or a fixed default", async () => {
    const harness = installHarness(() => "Commit & Push");
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.ok(harness.modelStageCalls.length > 0, "commit-message generation must resolve a model");
      assert.ok(
        harness.modelStageCalls.every((stage) => stage === "publish"),
        `every model resolution during commit-message generation must use the "publish" stage; got: ${JSON.stringify(harness.modelStageCalls)}`
      );
    } finally {
      harness.restore();
    }
  });

  void it("uses the configured Publish-stage CLI provider's run output, not the filename-list fallback", async () => {
    const harness = installHarness(() => "Commit & Push");
    const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
    const originalReadFile = workspaceFs.readFile;
    const originalCreateDirectory = workspaceFs.createDirectory;
    const subject = "Add background export queue";
    const body = "Lets large exports finish without blocking the UI.";
    let runInvokedWithStage: string | undefined;
    const runnerPatch = stubV1RunnerSelection(
      [commitMetadataTransportV1(subject, body)],
      (taskStage) => { runInvokedWithStage = taskStage; }
    );
    try {
      modelSelectionModule.resolveFreshModelForStage = () =>
        Promise.resolve({ modelId: "claude-cli:sonnet" });
      workspaceFs.createDirectory = () => Promise.resolve();
      // 2026-09-10 review completion blocker (new): this used to stub EVERY
      // read as empty, including task-progress.json — commitAndPushTask now
      // actually consults reconcileWatchdogPauseAgainstAdmissionV1's result,
      // and an empty/undecodable progress file reads as "unreadable", which
      // the command now (correctly) refuses to continue past. Fall back to
      // "" only for a path that genuinely has nothing on disk (e.g. task.md,
      // this fixture's original target), so task-progress.json — written for
      // real above — still reads its real content.
      workspaceFs.readFile = (uri: vscode.Uri) =>
        fs.promises.readFile(uri.fsPath).then(
          (buf) => new Uint8Array(buf),
          () => new TextEncoder().encode("")
        );
      // commitPushMetadataRowV1's promotion writes the generated metadata to
      // <task-folder>/runs/commit-metadata-<ts>.json via the real (raw-fs,
      // nonrecursive-mkdir) WorkflowFileStoreV1 — independent of the
      // vscode.workspace.fs mocking above. In production "runs/" already
      // exists by the time a task reaches Publish (every prior review/
      // implementation run writes a log there); this minimal harness never
      // creates it, so it must be seeded here.
      fs.mkdirSync(path.join(harness.taskFolderPath, "runs"), { recursive: true });

      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.equal(runInvokedWithStage, "publish", "the CLI runner must be invoked for the publish stage");
      assert.equal(harness.infoCalls.length, 1);
      assert.match(harness.infoCalls[0]!.message, /Add background export queue/);
      assert.doesNotMatch(
        harness.infoCalls[0]!.message,
        /^Commit message:\n\nUpdate /,
        "must not fall back to the deterministic filename-list subject when the CLI runner succeeds"
      );
    } finally {
      workspaceFs.readFile = originalReadFile;
      workspaceFs.createDirectory = originalCreateDirectory;
      runnerPatch.restore();
      harness.restore();
    }
  });

  void it("dismissing the review dialog cancels without staging, committing, or writing any file", async () => {
    const harness = installHarness(() => undefined);
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.equal(
        git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
        "1",
        "nothing may be committed when the review dialog is dismissed"
      );
      assert.equal(
        git(harness.repoRoot, ["status", "--porcelain"]).trim().length > 0,
        true,
        "the working tree changes must remain unstaged, exactly as before the run"
      );
      assert.ok(
        harness.surface.entries.some((e) => /Commit and push cancelled/.test(e.message)),
        "cancellation must be reported"
      );
    } finally {
      harness.restore();
    }
  });
});

/** Make `runs/` usable and collect the run logs the command writes. */
function captureRunLogs(harness: Harness): { logs: () => { name: string; content: string }[]; restore(): void } {
  const workspaceFs = vscode.workspace.fs as unknown as Record<string, unknown>;
  const originalWriteFile = workspaceFs.writeFile;
  const originalCreateDirectory = workspaceFs.createDirectory;
  const written: { name: string; content: string }[] = [];
  fs.mkdirSync(path.join(harness.taskFolderPath, "runs"), { recursive: true });
  // The fixture's task folder is not under `.ensemble/`, so keep its run files out of the checked tree.
  fs.appendFileSync(path.join(harness.repoRoot, ".git", "info", "exclude"), "\nplans/task_1/runs/\n");
  workspaceFs.createDirectory = () => Promise.resolve();
  workspaceFs.writeFile = (uri: vscode.Uri, bytes: Uint8Array) => {
    written.push({ name: path.basename(uri.fsPath), content: new TextDecoder().decode(bytes) });
    return Promise.resolve();
  };
  return {
    logs: () => written.filter((file) => file.name.endsWith("-commit-message-publish.md")),
    restore: (): void => {
      workspaceFs.writeFile = originalWriteFile;
      workspaceFs.createDirectory = originalCreateDirectory;
    },
  };
}

const STAND_IN_LINE = /This is a stand-in message\. The AI message couldn't be written: .+\. Regenerate tries again\./;

void describe("commit message stand-in: the reason is shown and logged", () => {
  void it("names the task by its display name when task.md only has the template heading", async () => {
    for (const heading of ["# Task", "#  task description "]) {
      const harness = installHarness(() => "Commit & Push", { displayName: "f7", nameIsDefault: false });
      const runLogs = captureRunLogs(harness);
      try {
        fs.writeFileSync(path.join(harness.taskFolderPath, "task.md"), `${heading}\n\n## Task Description\n\nx\n`);
        await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });
        assert.equal(
          git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim(),
          "chore: complete f7 changes for publish",
          heading
        );
      } finally {
        runLogs.restore();
        harness.restore();
      }
    }
  });

  void it("a failing request puts the reason on the card and in a run log", async () => {
    const harness = installHarness(() => "Commit & Push");
    const runLogs = captureRunLogs(harness);
    const runnerPatch = stubV1RunnerSelection([]);
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      const card = harness.infoCalls[0]!.message;
      assert.match(card, STAND_IN_LINE);
      assert.deepEqual(harness.infoCalls[0]!.items, ["Commit & Push", "Regenerate", "Not now"]);
      const logs = runLogs.logs();
      assert.equal(logs.length, 1);
      const reason = /couldn't be written: (.+)\. Regenerate tries again\./.exec(card)![1]!;
      assert.ok(logs[0]!.content.includes(`Reason: ${reason}`), logs[0]!.content);
      assert.match(logs[0]!.content, /Window role: standalone/);
      assert.match(logs[0]!.content, /chore: complete task_1 changes for publish/);
    } finally {
      runnerPatch.restore();
      runLogs.restore();
      harness.restore();
    }
  });

  void it("Regenerate after a failure can produce a normal message with no stand-in line", async () => {
    let hasModel = false;
    let calls = 0;
    const harness = installHarness(() => {
      calls += 1;
      hasModel = true;
      return calls === 1 ? "Regenerate" : "Commit & Push";
    });
    const runLogs = captureRunLogs(harness);
    const runnerPatch = stubV1RunnerSelection([commitMetadataTransportV1("feat: add background export queue")]);
    try {
      modelSelectionModule.resolveFreshModelForStage = () =>
        Promise.resolve({ modelId: hasModel ? "claude-cli:sonnet" : undefined });
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.equal(harness.infoCalls.length, 2);
      assert.match(harness.infoCalls[0]!.message, /no model is set up for the Publish stage/);
      assert.doesNotMatch(harness.infoCalls[1]!.message, STAND_IN_LINE);
      assert.equal(git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim(), "feat: add background export queue");
      assert.equal(runLogs.logs().length, 1, "only the failed attempt is logged");
    } finally {
      runnerPatch.restore();
      runLogs.restore();
      harness.restore();
    }
  });

  void it("a normally generated message shows no stand-in line and writes no log", async () => {
    const harness = installHarness(() => "Commit & Push");
    const runLogs = captureRunLogs(harness);
    const runnerPatch = stubV1RunnerSelection([commitMetadataTransportV1("feat: add background export queue")]);
    try {
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });

      assert.match(harness.infoCalls[0]!.message, /feat: add background export queue/);
      assert.doesNotMatch(harness.infoCalls[0]!.message, STAND_IN_LINE);
      assert.equal(runLogs.logs().length, 0);
    } finally {
      runnerPatch.restore();
      runLogs.restore();
      harness.restore();
    }
  });
});

void describe("commit message in a viewer window: the runner writes it", () => {
  async function runInViewer(
    forward: ViewerCommandForwarderV1,
    prepare?: (harness: Harness) => void
  ): Promise<{ card: string; subject: string; localModelRequests: number; logs: { content: string }[] }> {
    const harness = installHarness(() => "Commit & Push");
    const runLogs = captureRunLogs(harness);
    let localModelRequests = 0;
    try {
      prepare?.(harness);
      // The viewer has no Publish model of its own.
      modelSelectionModule.resolveFreshModelForStage = () => {
        localModelRequests += 1;
        return Promise.resolve({ modelId: undefined });
      };
      configureEnsembleHostRoleForTestV1("viewer");
      configureViewerCommandForwarderV1(forward);
      await commitAndPushTask(harness.inventory, { canonicalId: harness.taskFolderPath });
      return {
        card: harness.infoCalls[0]!.message,
        subject: git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim(),
        localModelRequests,
        logs: runLogs.logs(),
      };
    } finally {
      configureEnsembleHostRoleForTestV1(undefined);
      configureViewerCommandForwarderV1(undefined);
      runLogs.restore();
      harness.restore();
    }
  }

  void it("sends the files, shows the runner's message and makes no local model request", async () => {
    const sent: unknown[] = [];
    const seen = await runInViewer((commandId, _taskFolderPath, commandArg) => {
      sent.push([commandId, commandArg]);
      return Promise.resolve({ ok: true, result: { subject: "feat: from the runner", body: "" } });
    });
    assert.deepEqual(sent, [["vs-code-ai-helper.writeCommitMessage", { files: ["src/foo.ts"] }]]);
    assert.match(seen.card, /feat: from the runner/);
    assert.doesNotMatch(seen.card, STAND_IN_LINE);
    assert.equal(seen.subject, "feat: from the runner");
    assert.equal(seen.localModelRequests, 0);
    assert.equal(seen.logs.length, 0);
  });

  void it("a refusal, a runner failure and a malformed result each give a stand-in with a reason", async () => {
    const cases: [Awaited<ReturnType<ViewerCommandForwarderV1>>, RegExp][] = [
      [
        { ok: false, reason: '"vs-code-ai-helper.writeCommitMessage" cannot be run through the relay' },
        /the runner refused the command/,
      ],
      [{ ok: false, reason: "the runner has never reported here" }, /the runner has never reported here/],
      [{ ok: true, result: { reason: "no model is set up for the Publish stage" } }, /no model is set up/],
      [{ ok: true, result: { subject: "x".repeat(73), body: "" } }, /wasn't a usable commit message/],
      [{ ok: true }, /wasn't a usable commit message/],
    ];
    for (const [answer, reason] of cases) {
      const seen = await runInViewer(() => Promise.resolve(answer));
      assert.match(seen.card, STAND_IN_LINE);
      assert.match(seen.card, reason);
      assert.equal(seen.logs.length, 1);
      assert.match(seen.logs[0]!.content, /Window role: viewer/);
    }
  });

  void it("a change with too many files is not sent", async () => {
    let forwarded = 0;
    const seen = await runInViewer(
      () => {
        forwarded += 1;
        return Promise.resolve({ ok: true });
      },
      (harness) => {
        for (let i = 0; i < 501; i += 1) {
          fs.writeFileSync(path.join(harness.repoRoot, "src", `f${i}.ts`), "export {};\n");
        }
      }
    );
    assert.equal(forwarded, 0);
    assert.match(seen.card, /the change has too many files to send to the runner/);
  });
});

void describe("writeCommitMessageForViewerV1: the runner's side", () => {
  async function ask(
    transports: readonly FakeAgentTransportV1[],
    files: string[]
  ): Promise<{ answer: unknown; metadataFiles: string[]; commits: string }> {
    const harness = installHarness(() => undefined);
    const runLogs = captureRunLogs(harness);
    const runnerPatch = stubV1RunnerSelection(transports);
    try {
      const answer = await writeCommitMessageForViewerV1(harness.inventory, {
        taskFolderPath: harness.taskFolderPath,
        canonicalId: harness.taskFolderPath,
        files,
      });
      return {
        answer,
        metadataFiles: fs
          .readdirSync(path.join(harness.taskFolderPath, "runs"))
          .filter((name) => /^commit-metadata-\d+\.json$/.test(name)),
        commits: git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
      };
    } finally {
      runnerPatch.restore();
      runLogs.restore();
      harness.restore();
    }
  }

  void it("writes the message and its runs/ file, and commits nothing", async () => {
    const seen = await ask([commitMetadataTransportV1("feat: written here", "Why.")], ["src/foo.ts"]);
    assert.deepEqual(seen.answer, { subject: "feat: written here", body: "Why." });
    assert.equal(seen.metadataFiles.length, 1);
    assert.equal(seen.commits, "1");
  });

  void it("returns a reason when no file is left to describe", async () => {
    const seen = await ask([commitMetadataTransportV1("feat: unused")], ["plans/task_1/chat-v1.json"]);
    assert.deepEqual(seen.answer, { reason: "no files were sent to write a message about" });
    assert.equal(seen.metadataFiles.length, 0);
  });

  void it("returns a reason when the model asks a question instead", async () => {
    const seen = await ask([questionsTransportV1()], ["src/foo.ts"]);
    assert.deepEqual(seen.answer, { reason: "the model asked a question instead of writing a message" });
  });
});

/**
 * Direct coverage for the production `resumeCommitPushMetadataInteractionV1`
 * delegate (commitAndPushTask.ts) — the wiring extension.ts calls from the
 * Chat "Resume" control for Commit and Push's `commitPushMetadata.v1`
 * question (plan §5.5/§10.2 point 5). Unlike the review/apply-review rows,
 * this row declares `resumeSemantics: "replacementOperation"` (its
 * process-global token was released when the question was first posted), so
 * Resume must start a genuinely fresh, linked public Commit and Push
 * operation — its own token acquisition, index/privacy checks, and lint —
 * rather than resuming the original operation in place.
 */
void describe("resumeCommitPushMetadataInteractionV1 — production Resume delegate", () => {
  void it("resumes a questions-returning commit-metadata attempt end to end: settles \"supersededByReplacementOperation\" and commits with the resumed message", async () => {
    const harness = installHarness(() => "Commit & Push");
    // commitPushMetadataRowV1's promotion writes to
    // <task-folder>/runs/commit-metadata-<ts>.json via the real
    // WorkflowFileStoreV1 (see the identical seeding above).
    fs.mkdirSync(path.join(harness.taskFolderPath, "runs"), { recursive: true });
    // Real task folders live under `.ensemble/`, which the Commit & Push
    // tree fingerprint excludes. This fixture's folder is `plans/task_1`, so
    // the resumed attempt's own run artifact would count as a file changed
    // after the checks passed (bugs3 Step 17) and stop the commit. Keep it
    // out of the fingerprint without adding a file to the committed tree.
    fs.appendFileSync(path.join(harness.repoRoot, ".git", "info", "exclude"), "\nplans/task_1/runs/\n");

    const chatViewProvider = new ChatViewProvider(makeMemento());
    const execCapture = installExecuteCommandCapture();
    const askedRefs: ChatInteractionRefV1[] = [];
    const originalAskInteraction = chatViewProvider.askInteraction.bind(chatViewProvider);
    chatViewProvider.askInteraction = (async (question) => {
      askedRefs.push({
        operationId: question.operationId,
        interactionId: question.interactionId,
        // This coordinator-tracked caller always supplies a real binding;
        // only the no-coordinator local-only fallback omits it.
        taskBindingId: question.binding!.taskBindingId,
        chatDocumentId: question.binding!.chatDocumentId,
        sourceAttemptId: question.sourceAttemptId,
      });
      return originalAskInteraction(question);
    }) as typeof chatViewProvider.askInteraction;

    try {
      const initialRunnerPatch = stubV1RunnerSelection([questionsTransportV1()]);
      try {
        await commitAndPushTask(
          harness.inventory,
          { canonicalId: harness.taskFolderPath },
          undefined,
          undefined,
          undefined,
          chatViewProvider
        );
      } finally {
        initialRunnerPatch.restore();
      }

      assert.equal(askedRefs.length, 1, "the commit-metadata clarifying question must reach Chat With AI exactly once");
      assert.equal(harness.infoCalls.length, 0, "a questions outcome must never reach the commit-message review modal");
      assert.equal(
        git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
        "1",
        "a questions outcome must not commit anything"
      );

      const submitted = await getProductionActionConversationOrchestratorV1().submitAnswers(
        askedRefs[0]!,
        [{ questionId: "q1", kind: "text", state: "answered", value: "A background export queue." }],
        allocateHex128IdV1()
      );
      assert.equal(submitted.ok, true, "the clarifying answer must be accepted before Resume");

      const resumeRunnerPatch = stubV1RunnerSelection([
        commitMetadataTransportV1("Add background export queue", "Lets large exports finish without blocking the UI."),
      ]);
      try {
        const result = await resumeCommitPushMetadataInteractionV1(
          harness.inventory,
          chatViewProvider,
          askedRefs[0]!,
          allocateHex128IdV1()
        );

        assert.equal(result.ok, true, `expected Resume to settle successfully: ${result.ok ? "" : result.reason}`);
        if (result.ok) {
          assert.equal(
            result.settlement,
            "supersededByReplacementOperation",
            "commitPushMetadata.v1 declares replacementOperation resume semantics"
          );
        }
        assert.equal(
          git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
          "2",
          "the fresh linked operation Resume starts must actually commit and push"
        );
        assert.equal(
          git(harness.repoRoot, ["log", "-1", "--format=%s"]).trim(),
          "Add background export queue",
          "the commit must use the resumed attempt's own generated subject"
        );

        // A second Resume of the same interaction, with a fresh idempotency
        // id, must be rejected without starting another operation (AC-ID-04).
        // v1 fixes item 24: with something left to commit, it must still ask and commit nothing.
        fs.appendFileSync(path.join(harness.repoRoot, "src", "foo.ts"), "export const y = 2;\n");
        const confirmationsBefore = harness.infoCalls.length;
        const replayRunnerPatch = stubV1RunnerSelection([
          commitMetadataTransportV1("must not be invoked for a replay"),
        ]);
        try {
          const replay = await resumeCommitPushMetadataInteractionV1(
            harness.inventory,
            chatViewProvider,
            askedRefs[0]!,
            allocateHex128IdV1()
          );
          assert.equal(replay.ok, false, "a second Resume of an already-settled interaction must not report success");
          assert.equal(harness.infoCalls.length, confirmationsBefore, "no new confirmation");
          assert.equal(git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(), "2", "no new commit");
        } finally {
          replayRunnerPatch.restore();
        }
      } finally {
        resumeRunnerPatch.restore();
      }
    } finally {
      execCapture.restore();
      harness.restore();
    }
  });
});

/**
 * Item 2 / Step 57a completion fix (review, 2026-09-29): the shared
 * `dispatchProbe` object `reviewCommitMessage`'s confirmation loop threads
 * through EVERY commit-metadata generation attempt (the initial one, plus
 * every "Regenerate" click) used to be overwritten unconditionally on each
 * call. So an EARLIER attempt that timed out/was cancelled (its process may
 * still be running) had its trigger silently erased by a LATER attempt that
 * happened to complete after the user clicked Regenerate — losing exactly
 * the signal `invokeCommitPushRowV1`'s caller needs to hold the admission
 * marker (`heldAfterTimeoutV1`) rather than releasing it beside a possibly
 * still-running provider process. This proves the fix: the probe now stays
 * pinned to the first trigger-bearing outcome across the whole Regenerate
 * loop.
 */
void describe("commit-message review — dispatchProbe sticky across Regenerate", () => {
  void it("keeps the FIRST timed-out metadata outcome even after a later Regenerate completes", async () => {
    let modalCalls = 0;
    const harness = installHarness(() => {
      modalCalls += 1;
      // First generation attempt times out, so buildCommitMessage falls back
      // to its deterministic subject and the review dialog still opens with
      // that fallback text — the user regenerates once, and the second
      // attempt succeeds (also via the fallback path here, since no real
      // provider file is written by the fake coordinator below; only the
      // OUTCOME, not the generated text, matters for this test).
      return modalCalls === 1 ? "Regenerate" : "Commit & Push";
    });

    const originalCreateCoordinator = productionRuntimeModule.createProductionTaskActionCoordinatorV1;
    let coordinatorCalls = 0;
    const timedOutOutcome: TaskActionOutcomeV1 = {
      kind: "failed",
      code: "invocationDeadlineExceeded",
      retryable: true,
      correlation: {
        actionKey: "commitPushMetadata.v1",
        operationId: allocateHex128IdV1(),
        attemptId: allocateHex128IdV1(),
        taskBindingId: "metadata-task-binding",
        chatDocumentId: "metadata-chat-doc",
      },
    };
    productionRuntimeModule.createProductionTaskActionCoordinatorV1 = () => ({
      executeAction: (): Promise<TaskActionOutcomeV1> => {
        coordinatorCalls += 1;
        if (coordinatorCalls === 1) {
          return Promise.resolve(timedOutOutcome);
        }
        return Promise.resolve({
          kind: "completed",
          code: "completed",
          correlation: {
            actionKey: "commitPushMetadata.v1",
            operationId: allocateHex128IdV1(),
            attemptId: allocateHex128IdV1(),
            taskBindingId: "metadata-task-binding",
            chatDocumentId: "metadata-chat-doc",
          },
        });
      },
      resumeAction: (): Promise<TaskActionOutcomeV1> => {
        throw new Error("resumeAction must not be called in this test — no resumeInteraction is supplied");
      },
    });

    try {
      const resolvedTask = await resolveTaskContext(
        harness.inventory,
        { canonicalId: harness.taskFolderPath },
        { allowPaused: true }
      );
      assert.ok(resolvedTask, "the fixture task must resolve");

      const dispatchProbe: { coordinatorOutcome?: TaskActionOutcomeV1 } = {};
      await invokeCommitPushRowV1(resolvedTask, { inventory: harness.inventory }, dispatchProbe);

      assert.equal(coordinatorCalls, 2, "both the initial attempt and the Regenerate attempt must have dispatched");
      assert.equal(modalCalls, 2, "Regenerate must have re-shown the review dialog once");
      assert.equal(
        git(harness.repoRoot, ["rev-list", "--count", "HEAD"]).trim(),
        "2",
        "the eventual confirm must still commit, proving the sticky probe does not block the normal flow"
      );

      assert.equal(
        dispatchProbe.coordinatorOutcome?.kind,
        "failed",
        "the probe must stay pinned to the FIRST (timed-out) metadata outcome, not the later completed one"
      );
      assert.equal(
        dispatchProbe.coordinatorOutcome && "code" in dispatchProbe.coordinatorOutcome
          ? dispatchProbe.coordinatorOutcome.code
          : undefined,
        "invocationDeadlineExceeded"
      );
    } finally {
      productionRuntimeModule.createProductionTaskActionCoordinatorV1 = originalCreateCoordinator;
      harness.restore();
    }
  });

  void it("falls through to the row's own outcome when the metadata attempt never times out or cancels", async () => {
    // This fixture's remote ("https://example.invalid/repo.git") can never
    // actually be pushed to, so the ROW's own `commitPush.v1` outcome is
    // always "failed"/"commitPush.pushFailed" here regardless of the
    // metadata step — exactly like every other test in this file (none of
    // which inspect the row outcome, only that the commit itself landed).
    // With no trigger-bearing metadata outcome to pin, invokeCommitPushRowV1
    // falls back to that row outcome (see its own dispatchProbe doc comment
    // above `metadataDispatchProbe`) — this proves the sticky fix does not
    // change that pre-existing fallback for the ordinary "everything
    // completed" case.
    const harness = installHarness(() => "Commit & Push");
    const originalCreateCoordinator = productionRuntimeModule.createProductionTaskActionCoordinatorV1;
    productionRuntimeModule.createProductionTaskActionCoordinatorV1 = () => ({
      executeAction: (): Promise<TaskActionOutcomeV1> =>
        Promise.resolve({
          kind: "completed",
          code: "completed",
          correlation: {
            actionKey: "commitPushMetadata.v1",
            operationId: allocateHex128IdV1(),
            attemptId: allocateHex128IdV1(),
            taskBindingId: "metadata-task-binding",
            chatDocumentId: "metadata-chat-doc",
          },
        }),
      resumeAction: (): Promise<TaskActionOutcomeV1> => {
        throw new Error("resumeAction must not be called in this test — no resumeInteraction is supplied");
      },
    });

    try {
      const resolvedTask = await resolveTaskContext(
        harness.inventory,
        { canonicalId: harness.taskFolderPath },
        { allowPaused: true }
      );
      assert.ok(resolvedTask, "the fixture task must resolve");

      const dispatchProbe: { coordinatorOutcome?: TaskActionOutcomeV1 } = {};
      await invokeCommitPushRowV1(resolvedTask, { inventory: harness.inventory }, dispatchProbe);

      assert.equal(
        dispatchProbe.coordinatorOutcome?.kind,
        "failed",
        "with no trigger-bearing metadata outcome, the probe must reflect the row's own outcome"
      );
      assert.equal(
        dispatchProbe.coordinatorOutcome && "code" in dispatchProbe.coordinatorOutcome
          ? dispatchProbe.coordinatorOutcome.code
          : undefined,
        "commitPush.pushFailed"
      );
    } finally {
      productionRuntimeModule.createProductionTaskActionCoordinatorV1 = originalCreateCoordinator;
      harness.restore();
    }
  });
});
