/**
 * Notifications in-flight visibility (Part II/III) — REAL behavioral
 * coverage for the Implementation dispatch family, complementing
 * `reviewActionsWorkflowActivityIntegration.test.ts`'s review-family
 * coverage. Review blocker 7bf9f2ec…-0 (narrowed): the prior evidence for
 * this family was source-ordering assertions only
 * (`reviewActionsStageActivity.test.ts`) plus a source-shape proof that
 * `executeImplementationRun`'s dispatch try-block has no intervening
 * `catch` around `runImplementationOrSealedV1` — never a real invocation of
 * the actual dispatch function observed through the actual registry.
 *
 * This suite drives the REAL exported `runImplementationWithAI`
 * (reviewActions.ts) end to end, through its REAL `executeImplementationRun`
 * / `runImplementationOrSealedV1` dispatch. Only the innermost provider call
 * is faked, at the same seam `runEditActionV1.test.ts` already proves works
 * for exercising this exact dispatcher for real:
 * `runnerRegistry.runImplementationForModel` (a CLI-resolved model's direct
 * edit invocation never touches the coordinator at all, so patching this one
 * function is the full "provider" boundary for this family). The patched
 * function is CONTROLLABLE (does not settle until the test says so), which
 * is what makes it possible to observe the registry row while the
 * "provider" is genuinely still running.
 *
 * Covers the two acceptance points this family adds beyond the review
 * family: the boundary-only changed-file count report (fired only once the
 * dispatch result is known, from `result.filesChanged`), and a genuine
 * unexpected-exit throw propagating uncaught through
 * `executeImplementationRun`'s try/finally (no intervening catch) — unlike
 * the review family's coordinator, which classifies a transport failure
 * into a normal outcome instead of throwing.
 */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import { runImplementationWithAI } from "../commands/reviewActions";
import { taskOperations } from "../utils/taskOperations";
import {
  initNotificationRouter,
  deactivateNotificationRouter,
} from "../utils/notificationRouter";
import { StatusTreeProvider } from "../views/statusView";
import type { AgentTransportV1 } from "../types/agentExecutionV1";
import { createChatInteractionTransactionStoreV1 } from "../services/chatInteractionTransactionStoreV1";
import {
  configureWorkflowPrivateStorageRootV1,
  getWorkflowFileStoreV1,
  getWorkflowPathRegistryV1,
  setChatInteractionTransactionStoreV1,
} from "../services/workflowRuntimeServicesV1";
import { DISCLAIMER_VERSION } from "../legal/disclaimerVersion";

/* eslint-disable @typescript-eslint/no-var-requires */
const settingsModule = require("../config/settings") as Record<string, unknown>;
const modelSelectionModule = require("../utils/modelSelection") as Record<string, unknown>;
const runnerRegistryModule = require("../runners/runnerRegistry") as Record<string, unknown>;
const productionRuntimeModule = require("../actions/productionTaskActionRuntimeV1") as Record<string, unknown>;
const promptTemplatesModule = require("../utils/promptTemplates") as Record<string, unknown>;
const runLogModule = require("../utils/runLog") as Record<string, unknown>;
const implContinuationModule = require("../commands/implContinuationTextDispatchV1") as Record<string, unknown>;
const contextPackModule = require("../utils/contextPack") as Record<string, unknown>;
const promptSizeGuardModule = require("../utils/promptSizeGuard") as Record<string, unknown>;
/* eslint-enable @typescript-eslint/no-var-requires */

const REAL_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-impl-activity-"));

// `executeImplementationRun`'s pre-run safety check (reviewActions.ts) calls
// the REAL `isGitWorkspace`/`getUnrelatedWorkspaceChanges` (both defined and
// called within the same module, so they cannot be patched like every other
// dependency in this file) — `git rev-parse --show-toplevel` walks UP from
// `cwd` looking for the nearest enclosing repo, so on a machine where
// `os.tmpdir()` itself happens to sit inside some unrelated ambient git
// repository, `isGitWorkspace(REAL_ROOT)` resolves true and the run falls
// into the "unrelated changes" branch instead of the (patched-for) "not a
// git workspace" one — which then runs a REAL `git status` against whatever
// that ambient repo's actual toplevel is, an unbounded, non-deterministic
// operation this suite must never depend on. `git init` here makes REAL_ROOT
// itself the nearest enclosing repo (with no commits, so every task file is
// untracked and — being under the task's own folder — excluded by
// `getUnrelatedWorkspaceChanges`'s own path filter), which is deterministic
// and environment-independent instead of accidentally correct.
try {
  execFileSync("git", ["init", "--quiet"], { cwd: REAL_ROOT });
} catch (error) {
  // Sandboxed test runners may deny child-process creation entirely. In that
  // case the production git probes also resolve as unavailable and the suite
  // exercises its explicit non-git-workspace path. Do not mask real Git
  // failures: only EPERM is an environment limitation we can safely tolerate.
  if (!error || typeof error !== "object" || (error as NodeJS.ErrnoException).code !== "EPERM") {
    throw error;
  }
}

const PRIVATE_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-impl-activity-private-"));
const PRIVATE_STORAGE_ROOT_ID = configureWorkflowPrivateStorageRootV1(PRIVATE_STORAGE_ROOT);
setChatInteractionTransactionStoreV1(
  createChatInteractionTransactionStoreV1({
    registry: getWorkflowPathRegistryV1(),
    fileStore: getWorkflowFileStoreV1(),
    privateRootId: PRIVATE_STORAGE_ROOT_ID,
  })
);

const IMPLEMENTATION_CHECKLIST_MARKER = "<!-- ensemble:implementation-checklist -->";

function makeImplTaskFolder(name: string): { folderPath: string } {
  const folderPath = path.join(REAL_ROOT, "plans", name);
  fs.mkdirSync(folderPath, { recursive: true });
  const progress = {
    taskFolder: name,
    currentStage: "impl",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownership: {
      metaRoot: path.join(REAL_ROOT, "plans"),
      projectRoot: REAL_ROOT,
      workspaceRoot: REAL_ROOT,
      boundAt: "2026-01-01T00:00:00.000Z",
    },
  };
  fs.writeFileSync(path.join(folderPath, "task-progress.json"), JSON.stringify(progress, null, 2), "utf8");
  fs.writeFileSync(path.join(folderPath, "task.md"), "# Task\n\nDo the thing.\n", "utf8");
  fs.writeFileSync(path.join(folderPath, "plan.md"), "# Plan\n\n1. Do the thing.\n", "utf8");
  // Already carries the checklist marker with no unticked items, so
  // runImplementationWithAI's own checklist-generation sub-step (a SEPARATE
  // model-backed dispatch, already covered by the source-ordering suite) is
  // skipped entirely — this test isolates the main implementation dispatch.
  // hasImplementationChecklistV1 requires the marker to be followed by at
  // least one actual `- [ ]`/`- [x]` checklist item (not just any text) —
  // this must be a REAL rendered checklist, ticked, so needsChecklist is
  // false and this test isolates the main implementation dispatch instead
  // of also driving the (separately covered) checklist-generation sub-step.
  fs.writeFileSync(
    path.join(folderPath, "plan-final.md"),
    `# Implementation Notes\n\n${IMPLEMENTATION_CHECKLIST_MARKER}\n\n- [x] Do the thing.\n`,
    "utf8"
  );
  return { folderPath };
}

/**
 * Same shape as `makeImplTaskFolder`, but plan-final.md deliberately carries
 * NO implementation-checklist marker — this is what makes
 * `runImplementationWithAI`'s `needsChecklist` branch fire for real, driving
 * the checklist-generation sub-dispatch (`invokeGenerateImplementationActionV1`,
 * the same coordinator/V1-runner-selection seam the standalone "Generate
 * Implementation" command uses) instead of the pre-seeded-checklist shortcut
 * every other test in this file takes.
 */
function makeImplTaskFolderNeedingChecklist(name: string): { folderPath: string } {
  const folderPath = path.join(REAL_ROOT, "plans", name);
  fs.mkdirSync(folderPath, { recursive: true });
  const progress = {
    taskFolder: name,
    currentStage: "impl",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownership: {
      metaRoot: path.join(REAL_ROOT, "plans"),
      projectRoot: REAL_ROOT,
      workspaceRoot: REAL_ROOT,
      boundAt: "2026-01-01T00:00:00.000Z",
    },
  };
  fs.writeFileSync(path.join(folderPath, "task-progress.json"), JSON.stringify(progress, null, 2), "utf8");
  fs.writeFileSync(path.join(folderPath, "task.md"), "# Task\n\nDo the thing.\n", "utf8");
  fs.writeFileSync(path.join(folderPath, "plan.md"), "# Plan\n\n1. Do the thing.\n", "utf8");
  fs.writeFileSync(
    path.join(folderPath, "plan-final.md"),
    "# Implementation Notes\n\nNo checklist generated yet.\n",
    "utf8"
  );
  return { folderPath };
}

function frame(json: unknown): string {
  return `<<<ENSEMBLE_AI_RESULT_V1>>>\n${JSON.stringify(json)}\n<<<END_ENSEMBLE_AI_RESULT_V1>>>\n`;
}

/** A controllable V1 transport for the checklist-generation coordinator
 * dispatch — same shape/purpose as `reviewActionsWorkflowActivityIntegration
 * .test.ts`'s `controllableTransport`: `invoke()` does not settle until the
 * test releases it, so the registry row can be observed mid-flight. */
function controllableV1Transport(runnerId = "stub-runner"): {
  transport: AgentTransportV1;
  invoked: Promise<void>;
  resolveWith: (markdown: string) => void;
} {
  let markInvoked: () => void = () => {};
  const invoked = new Promise<void>((resolve) => { markInvoked = resolve; });
  let settleResolve: (markdown: string) => void = () => {};
  const transport: AgentTransportV1 = {
    runnerId,
    invoke: (request, output) => {
      markInvoked();
      return new Promise((resolve) => {
        settleResolve = (markdown: string): void => {
          output.write(
            frame({
              version: 1,
              correlation: request.correlation,
              kind: "completed",
              content: { contentType: "markdown-artifact.v1", schemaVersion: 1, markdown },
            })
          );
          resolve({ kind: "completed" as const });
        };
      });
    },
  };
  return {
    transport,
    invoked,
    resolveWith: (markdown: string): void => settleResolve(markdown),
  };
}

/** Same seam `reviewActionsWorkflowActivityIntegration.test.ts` patches:
 * routes a real coordinator dispatch (here, the checklist-generation
 * sub-action) to a fake V1 transport instead of a real CLI/Copilot provider. */
function stubV1RunnerSelection(transports: readonly AgentTransportV1[]): Patched {
  let cursor = 0;
  const fakeOpener = (request: {
    session: { reserve: (input: Record<string, unknown>) => unknown };
    mode: unknown;
  }): { reserveNext: (attemptId: string) => unknown } => ({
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
        modelId: "claude-cli:opus@max",
      });
      return {
        kind: "reserved",
        reserved: {
          handle,
          providerLabel: "Test Provider",
          storedModelId: "claude-cli:opus@max",
          createTransport: () => transport,
        },
      };
    },
  });
  const openerPatch = patch(runnerRegistryModule, "createV1RunnerSelectionOpener", () => fakeOpener);
  const preflightPatch = patch(
    runnerRegistryModule,
    "preflightStageChainAvailabilityV1",
    () => Promise.resolve({ kind: "dispatchable" })
  );
  return {
    restore: (): void => {
      preflightPatch.restore();
      openerPatch.restore();
    },
  };
}

function installFsBridge(): { restore: () => void } {
  const target = vscode.workspace.fs as unknown as Record<string, unknown>;
  const orig = { ...target };
  target.readFile = (uri: vscode.Uri): Promise<Uint8Array> =>
    fs.promises.readFile(uri.fsPath).then((buf) => new Uint8Array(buf));
  target.writeFile = async (uri: vscode.Uri, content: Uint8Array): Promise<void> => {
    await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
    await fs.promises.writeFile(uri.fsPath, content);
  };
  target.rename = async (
    source: vscode.Uri,
    dest: vscode.Uri,
    _options?: { overwrite?: boolean }
  ): Promise<void> => {
    await fs.promises.rm(dest.fsPath, { force: true });
    await fs.promises.rename(source.fsPath, dest.fsPath);
  };
  target.delete = (uri: vscode.Uri): Promise<void> =>
    fs.promises.rm(uri.fsPath, { force: true, recursive: true });
  target.createDirectory = (uri: vscode.Uri): Promise<void> =>
    fs.promises.mkdir(uri.fsPath, { recursive: true }).then(() => undefined);
  return {
    restore: (): void => {
      for (const key of ["readFile", "writeFile", "rename", "delete", "createDirectory"]) {
        target[key] = orig[key];
      }
    },
  };
}

function installWorkspaceFoldersStub(): { restore: () => void } {
  const ws = vscode.workspace as unknown as Record<string, unknown>;
  const orig = ws.workspaceFolders;
  ws.workspaceFolders = [{ uri: vscode.Uri.file(REAL_ROOT), name: "root", index: 0 }];
  return { restore: (): void => { ws.workspaceFolders = orig; } };
}

/** The test-stubs `vscode` module has no `window.tabGroups` at all — fine for
 * every other test in this file, but `deletePath` (fileUtils.ts, used by the
 * round-progress.md cleanup below) reads `vscode.window.tabGroups.all` to
 * close any open editor for the path first. With no stub that access throws,
 * which `deletePath`'s caller swallows as best-effort — silently turning
 * every deletion in this suite into a no-op. An empty tab list is enough:
 * `findOpenTabsUnder` short-circuits on nothing to `flatMap`. */
function installTabGroupsStub(): { restore: () => void } {
  const win = vscode.window as unknown as Record<string, unknown>;
  const orig = win.tabGroups;
  win.tabGroups = { all: [], close: () => Promise.resolve(true) };
  return { restore: (): void => { win.tabGroups = orig; } };
}

/** The non-git-workspace safety modal executeImplementationRun shows before
 * any dispatch (REAL_ROOT is a plain temp dir, not a git repo) — answered
 * exactly as a user clicking through it would. */
function installProceedAnywayStub(): { restore: () => void } {
  const win = vscode.window as unknown as Record<string, unknown>;
  const orig = win.showWarningMessage;
  win.showWarningMessage = (): Promise<string> => Promise.resolve("Proceed Anyway");
  return { restore: (): void => { win.showWarningMessage = orig; } };
}

function makeExtensionContext(): vscode.ExtensionContext {
  const backing = new Map<string, unknown>([
    [
      `aiHelper.consent.v${DISCLAIMER_VERSION}`,
      { acceptedAt: "2026-01-01T00:00:00.000Z", version: DISCLAIMER_VERSION },
    ],
  ]);
  const memento = {
    keys: (): readonly string[] => [...backing.keys()],
    get: <T>(key: string, defaultValue?: T): T | undefined =>
      backing.has(key) ? (backing.get(key) as T) : defaultValue,
    update: (key: string, value: unknown): Thenable<void> => {
      if (value === undefined) { backing.delete(key); } else { backing.set(key, value); }
      return Promise.resolve();
    },
  };
  return {
    subscriptions: [] as vscode.Disposable[],
    extensionUri: vscode.Uri.file(REAL_ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext;
}

interface Patched { restore: () => void }

function patch(module: Record<string, unknown>, name: string, replacement: unknown): Patched {
  const orig = module[name];
  module[name] = replacement;
  return { restore: (): void => { module[name] = orig; } };
}

/**
 * Pin the two same-module safety probes to an empty repository view for this
 * fixture. `git init` is best-effort because sandbox policies can reject
 * synchronous child creation; these callbacks keep the test's branch choice
 * deterministic either way and never inspect the enclosing checkout.
 */
/**
 * Spies on the registry's own `reportActivity` choke point (every
 * `TaskOperationHandle.reportActivity`/`reportStageStartingV1`/
 * `reportStageRunningV1` call resolves to this one method — see its doc
 * comment in taskOperations.ts) so a test can assert the REAL ordered
 * sequence of activity labels a dispatch reported, instead of only the
 * final value observable after `await`ing back to a synchronization point.
 * This is what makes it possible to prove a fast, un-awaited label (e.g.
 * "generating implementation checklist") actually fired, even though a
 * later label overwrites it before the test's own code resumes.
 */
function spyOnReportedActivity(): { log: (string | undefined)[]; restore: () => void } {
  const log: (string | undefined)[] = [];
  const orig = taskOperations.reportActivity.bind(taskOperations);
  (taskOperations as unknown as Record<string, unknown>).reportActivity = (
    id: string,
    activity: string | undefined,
    options?: { resetElapsedOrigin?: boolean; stageToken?: number; elapsedOrigin?: number }
  ): number | undefined => {
    const result = orig(id, activity, options);
    // Only a call that actually mutated (found a live root) reflects a real
    // report — a stale/no-op call (dead id, superseded stageToken) must not
    // pollute the sequence a test asserts against.
    if (result !== undefined) { log.push(activity); }
    return result;
  };
  return {
    log,
    restore: (): void => { (taskOperations as unknown as Record<string, unknown>).reportActivity = orig; },
  };
}

/** A controllable stand-in for `runnerRegistry.runImplementationForModel` —
 * the real seam runImplementationOrSealedV1 calls directly for a
 * CLI-resolved model (see runEditActionV1.test.ts's identical patch target).
 * `invoke()` does not settle until the test releases it. */
function controllableImplementationRun(): {
  invoked: Promise<void>;
  resolveWith: (result: Record<string, unknown>) => void;
  rejectWith: (err: Error) => void;
  fn: (...args: unknown[]) => Promise<unknown>;
} {
  let markInvoked: () => void = () => {};
  const invoked = new Promise<void>((resolve) => { markInvoked = resolve; });
  let settleResolve: (result: Record<string, unknown>) => void = () => {};
  let settleReject: (err: Error) => void = () => {};
  const fn = (): Promise<unknown> => {
    markInvoked();
    return new Promise((resolve, reject) => {
      settleResolve = resolve;
      settleReject = reject;
    });
  };
  return {
    invoked,
    resolveWith: (result: Record<string, unknown>): void => settleResolve(result),
    rejectWith: (err: Error): void => settleReject(err),
    fn,
  };
}

function installImplementationPatches(): Patched[] {
  return [
    patch(settingsModule, "isAutoAdvanceEnabled", () => false),
    // Bypasses executeImplementationRun's "unrelated uncommitted changes"
    // modal unconditionally (reviewActions.ts calls this cross-module, so —
    // unlike isGitWorkspace/getUnrelatedWorkspaceChanges, defined in the same
    // module — it CAN be patched here). Without this, a PRIOR test's own
    // task folder under the same git-initialized REAL_ROOT (see REAL_ROOT's
    // `git init` above) shows up as an unrelated uncommitted change for every
    // test that runs after it, sending the run down the real warning-dialog
    // branch this suite must never depend on.
    patch(settingsModule, "allowsDirtyWorktreeChanges", () => true),
    patch(modelSelectionModule, "resolveModelForStage", () =>
      Promise.resolve({ source: "settings", modelId: "claude-cli:sonnet@high" })),
    patch(modelSelectionModule, "resolveFreshModelForStage", () =>
      Promise.resolve({ source: "settings", modelId: "claude-cli:sonnet@high" })),
    patch(modelSelectionModule, "resolveEffectiveStageChainV1", () => ({
      originStage: "impl",
      source: "stage",
      primary: "claude-cli:sonnet@high",
      backups: [],
    })),
    patch(promptTemplatesModule, "renderPromptTemplate", () => Promise.resolve("stub prompt")),
    patch(runLogModule, "writeRunLog", () => Promise.resolve(vscode.Uri.file(path.join(REAL_ROOT, "runs", "round.md")))),
    patch(contextPackModule, "generateContextPack", () => Promise.resolve("# Context\n")),
    patch(runnerRegistryModule, "checkImplementationAvailabilityForModel", () =>
      Promise.resolve({
        availability: { available: true },
        providerLabel: "Claude Code",
        provider: "claude-cli",
        modelId: "claude-cli:sonnet@high",
        nativeModelId: "sonnet",
      })),
  ];
}

void describe("runImplementationWithAI — real in-flight activity through the production dispatcher", () => {
  void it("terminalizes the sealed stale-preflight refusal through the real failed-dispatch branch", async () => {
    const { folderPath } = makeImplTaskFolder(
      `impl-activity-stale-preflight-${Math.floor(Math.random() * 1e9)}`
    );

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const originalWorkspaceFolders = (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders;
    const copilotModelId = "copilot:gpt-4.1";
    const patches = [
      ...installImplementationPatches(),
      patch(modelSelectionModule, "resolveModelForStage", () =>
        Promise.resolve({ source: "settings", modelId: copilotModelId })
      ),
      patch(modelSelectionModule, "resolveFreshModelForStage", () =>
        Promise.resolve({ source: "settings", modelId: copilotModelId })
      ),
      patch(modelSelectionModule, "resolveEffectiveStageChainV1", () => ({
        originStage: "impl",
        source: "stage",
        primary: copilotModelId,
        backups: [],
      })),
      patch(runnerRegistryModule, "checkImplementationAvailabilityForModel", () =>
        Promise.resolve({
          availability: { available: true },
          providerLabel: "GitHub Copilot",
          provider: "copilot",
          modelId: copilotModelId,
          nativeModelId: "gpt-4.1",
        })
      ),
      patch(productionRuntimeModule, "createProductionTaskActionCoordinatorV1", () => ({
        executeAction: () => Promise.resolve({
          kind: "completed",
          code: "completed",
          correlation: {
            taskBindingId: "test-binding",
            chatDocumentId: "test-chat-document",
            actionKey: "implementation.v1",
            operationId: "missing-sealed-operation",
            attemptId: "test-attempt",
          },
        }),
      })),
    ];

    try {
      await runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        makeExtensionContext(),
        { taskFolderPath: folderPath }
      );

      const progress = JSON.parse(fs.readFileSync(path.join(folderPath, "task-progress.json"), "utf8")) as {
        roundLedger?: Array<{ state?: string; outcome?: { rejectionReason?: string } }>;
      };
      const row = progress.roundLedger?.find((entry) => entry.state === "failed");
      assert.ok(row, "the real failed-dispatch branch must close its opened implementation row");
      assert.match(row?.outcome?.rejectionReason ?? "", /No sealed plan exists/);
    } finally {
      for (const p of patches.reverse()) { p.restore(); }
      (vscode.workspace as unknown as Record<string, unknown>).workspaceFolders = originalWorkspaceFolders;
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("reports starting -> model -> running live, then the boundary-only changed-file count once the real dispatch result is known", async () => {
    const { folderPath } = makeImplTaskFolder(`impl-activity-live-${Math.floor(Math.random() * 1e9)}`);

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const controllable = controllableImplementationRun();
    const activitySpy = spyOnReportedActivity();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
    ];

    const ended: { state: string }[] = [];
    const endSub = taskOperations.onDidEnd((snap) => {
      if (snap.key.includes("impl-activity-live")) { ended.push({ state: snap.state }); }
    });

    let liveRowActivity: string | undefined;
    let liveRowModelId: string | undefined;
    let liveRowOrigin: number | undefined;
    let countRowActivity: string | undefined;

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );

      // Wait for the real dispatch to reach the real (still-pending)
      // provider call — proves reportStageStartingV1/setModel/
      // reportStageRunningV1 all actually ran along the real code path.
      await controllable.invoked;

      const liveRow = taskOperations.getTaskOperations(folderPath)[0];
      assert.ok(liveRow, "the root operation must still be live while the implementation dispatch is in flight");
      liveRowActivity = liveRow?.activity;
      liveRowModelId = liveRow?.modelId;
      liveRowOrigin = liveRow?.activityStartedAt;

      await new Promise((resolve) => setTimeout(resolve, 20));

      controllable.resolveWith({
        status: "completed",
        filesChanged: ["src/a.ts", "src/b.ts"],
        summary: "stub implementation run",
        // Runner-synthesized (the sealed CLI edit pipeline's own shape,
        // matching runEditActionV1.test.ts's identical stand-in) — a plain
        // model-authored summary with no `## Files Changed` section fails
        // `describeIncompleteImplementationRoundV1`'s shape checks, which
        // routes around the "writing summary" report entirely (it lives
        // behind the `!summaryIssue` gate) and this test needs that report
        // to fire.
        summaryIsSynthetic: true,
        runnerId: "claude-cli",
        actualProviderLabel: "Claude Code",
        actualStoredModelId: "claude-cli:sonnet@high",
      });

      // The boundary-only file-count report fires synchronously once the
      // result is known, before the rest of executeImplementationRun's
      // longer post-run bookkeeping (summary write, round-ledger close,
      // etc.) — poll briefly for it rather than assuming a specific await
      // ordering inside that bookkeeping.
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const row = taskOperations.getTaskOperations(folderPath)[0];
        if (row?.activity && /file/.test(row.activity)) {
          countRowActivity = row.activity;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      await dispatchPromise;

      // "writing summary" (review blocker 7bf9f2ec…-0, narrowed: the explicit
      // summary-boundary transition had no behavioral coverage) fires once
      // the round's result is known, after the boundary file-count report —
      // both land inside executeImplementationRun's post-dispatch bookkeeping,
      // which has already fully run by the time dispatchPromise settles, so
      // asserting against the real ordered log (not a poll) is the only
      // reliable way to observe it.
      const filesIdx = activitySpy.log.findIndex((a) => typeof a === "string" && /file/.test(a));
      const summaryIdx = activitySpy.log.indexOf("writing summary");
      assert.ok(filesIdx >= 0, "the boundary file-count activity must have been reported");
      assert.ok(summaryIdx >= 0, "the 'writing summary' explicit boundary activity must have been reported");
      assert.ok(
        summaryIdx > filesIdx,
        "'writing summary' must be reported after the file-count boundary, not before"
      );

      assert.equal(liveRowActivity, "running", "the real dispatch must have reported 'running' before the provider call");
      assert.equal(
        liveRowModelId,
        "claude-cli:sonnet@high",
        "the real dispatch must have attached the resolved model via setModel before the provider call"
      );
      assert.equal(typeof liveRowOrigin, "number", "an elapsed origin must be set for the running stage");
      assert.equal(
        countRowActivity,
        "2 files changed",
        "the boundary-only file-count report must fire from the real result once known"
      );

      assert.deepEqual(
        taskOperations.getTaskOperations(folderPath),
        [],
        "the live row must be gone once the real dispatch completes"
      );
      assert.deepEqual(ended.map((e) => e.state), ["succeeded"], "the real lifecycle must end as succeeded");
    } finally {
      activitySpy.restore();
      endSub.dispose();
      for (const p of patches.reverse()) { p.restore(); }
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("propagates a genuine unexpected provider exit uncaught through the real dispatch, cleaning up through the real lifecycle with no resurrected row", async () => {
    // Unlike the review family (whose coordinator classifies a transport
    // rejection into a normal, non-throwing outcome), a CLI-resolved
    // implementation dispatch's runImplementationForModel rejecting IS an
    // uncaught throw that propagates through executeImplementationRun's
    // try/finally (no intervening catch — see
    // reviewActionsStageActivity.test.ts's source-shape pin of that same
    // fact) and out through runTrackedOperation, which is what actually ends
    // the operation as failed. This is the real behavioral proof of that
    // previously only source-shape-asserted claim.
    const { folderPath } = makeImplTaskFolder(`impl-activity-exit-${Math.floor(Math.random() * 1e9)}`);

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const controllable = controllableImplementationRun();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
    ];

    const ended: { state: string }[] = [];
    const endSub = taskOperations.onDidEnd((snap) => {
      if (snap.key.includes("impl-activity-exit")) { ended.push({ state: snap.state }); }
    });

    let liveRowActivitySeen: string | undefined;

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );

      await controllable.invoked;
      const liveRow = taskOperations.getTaskOperations(folderPath)[0];
      liveRowActivitySeen = liveRow?.activity;

      controllable.rejectWith(new Error("simulated CLI provider crash"));

      // runImplementationWithAI wraps its whole dispatch in ONE
      // runTrackedOperation call with no enclosing try/catch of its own, so
      // an uncaught throw from inside it (propagated up through
      // executeImplementationRun's try/finally, which has no catch) reaches
      // the caller here too — this is the real, end-to-end proof of what
      // was previously only a source-shape claim.
      await assert.rejects(() => dispatchPromise, /simulated CLI provider crash/);

      assert.equal(liveRowActivitySeen, "running", "must be observably running before the unexpected exit");
      assert.deepEqual(
        taskOperations.getTaskOperations(folderPath),
        [],
        "an unexpected provider exit must still clear the live row through the real lifecycle"
      );
      assert.deepEqual(
        ended.map((e) => e.state),
        ["failed"],
        "the real lifecycle must end as failed — never leaving a stale live row alongside a terminal outcome"
      );
    } finally {
      endSub.dispose();
      for (const p of patches.reverse()) { p.restore(); }
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("reports the checklist-generation sub-dispatch (reading context, generating checklist, model swap) through the real coordinator seam, then hands off to the main dispatch's own reading-context boundary", async () => {
    // Review blocker 7bf9f2ec…-0 (narrowed): every other test in this file
    // pre-seeds plan-final.md with an already-ticked checklist marker
    // specifically to SKIP this branch and isolate the main dispatch. That
    // left `needsChecklist`'s whole sub-dispatch — "generating implementation
    // checklist", the checklist's own "reading context (N KB)" boundary, and
    // the model swap to/from the checklist's resolved model — with no
    // behavioral coverage, only source-order assertions
    // (reviewActionsStageActivity.test.ts). This test removes the pre-seeded
    // marker so `needsChecklist` is genuinely true, and drives the REAL
    // `invokeGenerateImplementationActionV1` coordinator dispatch that
    // sub-step uses (the same function the standalone "Generate
    // Implementation" command calls), through the same
    // stubV1RunnerSelection/controllable-transport seam
    // `reviewActionsWorkflowActivityIntegration.test.ts` already proved works
    // for a real coordinator round trip. It then lets the run continue into
    // the main implementation dispatch, proving the main dispatch's OWN
    // "reading context (N KB)" boundary (reviewActions.ts:11280) and final
    // "running" transition also fire for real, and that the model segment
    // correctly swaps checklist -> main -> (never resets) across the whole
    // sequence.
    const { folderPath } = makeImplTaskFolderNeedingChecklist(
      `impl-activity-checklist-${Math.floor(Math.random() * 1e9)}`
    );

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const activitySpy = spyOnReportedActivity();

    let freshModelCallCount = 0;
    const checklistTransport = controllableV1Transport();
    const mainRunControllable = controllableImplementationRun();
    const modelIdsSeen: (string | undefined)[] = [];
    const origSetModel = taskOperations.setModel.bind(taskOperations);
    (taskOperations as unknown as Record<string, unknown>).setModel = (
      id: string,
      modelId: string | undefined
    ): void => {
      modelIdsSeen.push(modelId);
      return origSetModel(id, modelId);
    };

    const patches = [
      patch(settingsModule, "isAutoAdvanceEnabled", () => false),
      // See installImplementationPatches's identical patch for why this is
      // required: a prior test's own task folder under the shared,
      // git-initialized REAL_ROOT otherwise reads as an unrelated
      // uncommitted change.
      patch(settingsModule, "allowsDirtyWorktreeChanges", () => true),
      // Call #1 (before runTrackedOperation begins) resolves the MAIN
      // implementation model; call #2 (inside needsChecklist) resolves the
      // checklist's own model — genuinely different models, so the row's
      // model segment provably swaps rather than coincidentally repeating
      // the same string.
      patch(modelSelectionModule, "resolveFreshModelForStage", () => {
        freshModelCallCount += 1;
        return Promise.resolve({
          source: "settings",
          modelId: freshModelCallCount === 1 ? "claude-cli:sonnet@high" : "claude-cli:opus@max",
        });
      }),
      patch(modelSelectionModule, "resolveModelForStage", () =>
        Promise.resolve({ source: "settings", modelId: "claude-cli:sonnet@high" })),
      patch(modelSelectionModule, "resolveEffectiveStageChainV1", () => ({
        originStage: "impl",
        source: "stage",
        primary: "claude-cli:sonnet@high",
        backups: [],
      })),
      patch(promptTemplatesModule, "renderPromptTemplate", () => Promise.resolve("stub prompt")),
      patch(runLogModule, "writeRunLog", () => Promise.resolve(undefined)),
      patch(contextPackModule, "generateContextPack", () => Promise.resolve("# Context\n")),
      patch(runnerRegistryModule, "checkImplementationAvailabilityForModel", () =>
        Promise.resolve({
          availability: { available: true },
          providerLabel: "Claude Code",
          provider: "claude-cli",
          modelId: "claude-cli:sonnet@high",
          nativeModelId: "sonnet",
        })),
      patch(runnerRegistryModule, "runImplementationForModel", mainRunControllable.fn),
      stubV1RunnerSelection([checklistTransport.transport]),
    ];

    const ended: { state: string }[] = [];
    const endSub = taskOperations.onDidEnd((snap) => {
      if (snap.key.includes("impl-activity-checklist")) { ended.push({ state: snap.state }); }
    });

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );

      // Wait for the checklist sub-dispatch's real (still-pending) coordinator
      // round trip — proves "generating implementation checklist", the
      // checklist's "reading context (N KB)" boundary, and the model swap to
      // the checklist model all really ran along the real code path first.
      await checklistTransport.invoked;
      const checklistLiveRow = taskOperations.getTaskOperations(folderPath)[0];
      assert.ok(checklistLiveRow, "the root operation must be live during the checklist sub-dispatch");
      assert.equal(
        checklistLiveRow?.activity,
        "running",
        "the checklist sub-dispatch must report 'running' before its own provider call"
      );
      assert.equal(
        checklistLiveRow?.modelId,
        "claude-cli:opus@max",
        "the checklist sub-dispatch must attach its OWN resolved model, not the main implementation model"
      );

      checklistTransport.resolveWith("# Implementation Notes\n\n<!-- ensemble:implementation-checklist -->\n\n- [ ] Do the thing.\n");

      // Once the checklist succeeds, the run continues into the main
      // dispatch, which resolves its own "reading context (N KB)" boundary
      // and reports "running" again (with the model swapped BACK to the main
      // model) before reaching the real (still-pending) main provider call.
      await mainRunControllable.invoked;
      const mainLiveRow = taskOperations.getTaskOperations(folderPath)[0];
      assert.ok(mainLiveRow, "the root operation must still be live during the main dispatch");
      assert.equal(
        mainLiveRow?.activity,
        "running",
        "the main dispatch must report 'running' again before its own provider call"
      );
      assert.equal(
        mainLiveRow?.modelId,
        "claude-cli:sonnet@high",
        "the main dispatch must restore the MAIN implementation model after the checklist sub-dispatch completes"
      );

      mainRunControllable.resolveWith({
        status: "completed",
        filesChanged: ["src/a.ts"],
        summary: "stub implementation run",
        summaryIsSynthetic: true,
        runnerId: "claude-cli",
        actualProviderLabel: "Claude Code",
        actualStoredModelId: "claude-cli:sonnet@high",
      });

      await dispatchPromise;

      // The real ordered sequence, proving every explicit boundary this
      // branch adds actually fired, in the right order, and that the
      // checklist's transient labels were not simply skipped en route to the
      // final "running" state observed above. Consecutive duplicates are
      // collapsed first: a coarse label reported twice in a row is the same
      // observable state (reportActivity REPLACES, never appends — see
      // reviewActions.ts's own "harmless: reportActivity replaces, never
      // appends" comment), so this asserts the sequence of DISTINCT states
      // rather than pinning an incidental duplicate report as a boundary.
      const dedupedLog = activitySpy.log.filter((activity, index) => activity !== activitySpy.log[index - 1]);
      assert.deepEqual(
        dedupedLog,
        [
          "starting",
          "generating implementation checklist",
          "reading context (0 KB)", // checklist's own context pack ("# Context\n")
          "running", // checklist sub-dispatch, checklist model
          "reading context (0 KB)", // main dispatch's own context pack
          "running", // main dispatch, main model restored
          "1 file changed",
          "writing summary",
        ],
        "every explicit activity boundary in the checklist-generation branch, then the main dispatch, must fire in order"
      );

      assert.deepEqual(
        modelIdsSeen.filter((modelId, index) => modelId !== modelIdsSeen[index - 1]),
        ["claude-cli:sonnet@high", "claude-cli:opus@max", "claude-cli:sonnet@high"],
        "the model segment must swap main -> checklist -> main across the two sub-dispatches; repeated main-model attachment is one visible segment"
      );

      assert.deepEqual(
        taskOperations.getTaskOperations(folderPath),
        [],
        "the live row must be gone once the real dispatch completes"
      );
      // Two "succeeded" ends are expected here (unlike the other tests in
      // this file): the checklist sub-dispatch runs as its own CHILD tracked
      // operation under the same lockKey (reviewActions.ts's "Generating
      // implementation checklist" runTrackedOperation, parented to `op`), so
      // it fires its own onDidEnd in addition to the root's — both must
      // still end as "succeeded", never anything else, and never leave a
      // live row behind (asserted above).
      assert.ok(ended.length > 0, "at least the root operation must have ended");
      assert.ok(
        ended.every((e) => e.state === "succeeded"),
        `every ended operation (root + checklist child) must end as succeeded, got: ${JSON.stringify(ended)}`
      );
    } finally {
      (taskOperations as unknown as Record<string, unknown>).setModel = origSetModel;
      activitySpy.restore();
      endSub.dispose();
      for (const p of patches.reverse()) { p.restore(); }
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("ends the root operation as refused, never succeeded, when the user declines the implementation prompt-size confirmation (pre-1.0.0 fixes register item 8 / Part 4 review fix)", async () => {
    // Review blocker (2026-09-24, this file's own `runImplementationWithAI`
    // family): `checkAndConfirmPromptSize` returning "declined" is one of
    // several guard-clause `return false` sites inside this dispatch's body
    // that carried no explicit `op.settleAs(...)` call — before this round's
    // fix, `runTrackedOperation`'s normal-return default settled the root
    // "succeeded" for a round that never actually ran the provider. The root
    // spec now carries `refusedWhenFalse: true`, which is the general fix;
    // this test pins the user-declined-prompt-size path specifically, since
    // it needs no coordinator/transport machinery to construct.
    const { folderPath } = makeImplTaskFolder(`impl-activity-declined-size-${Math.floor(Math.random() * 1e9)}`);

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    let providerInvoked = false;
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", () => {
        providerInvoked = true;
        return Promise.reject(new Error("must not be invoked — the size confirmation was declined"));
      }),
      patch(promptSizeGuardModule, "checkAndConfirmPromptSize", () => Promise.resolve("declined")),
    ];

    const ended: { state: string }[] = [];
    const endSub = taskOperations.onDidEnd((snap) => {
      if (snap.key.includes("impl-activity-declined-size")) { ended.push({ state: snap.state }); }
    });

    try {
      const context = makeExtensionContext();
      const result = await runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );

      assert.equal(result, false, "a declined prompt-size confirmation must not report a dispatched round");
      assert.equal(
        providerInvoked,
        false,
        "the real provider must never be invoked once the size confirmation was declined"
      );
      assert.deepEqual(
        taskOperations.getTaskOperations(folderPath),
        [],
        "the live row must be gone once the declined dispatch resolves"
      );
      assert.deepEqual(
        ended.map((e) => e.state),
        ["refused"],
        "a declined prompt-size confirmation must end the root operation as refused, never succeeded"
      );
    } finally {
      endSub.dispose();
      for (const p of patches.reverse()) { p.restore(); }
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });
});

/**
 * RC1 item 6 / f3 Part 10: round-progress.md lifecycle. The in-round
 * bookkeeping file must never survive past the round it belongs to, whether
 * that round's report is accepted and banked or rejected as malformed — a
 * survivor would leave the display-only merge in effectiveReviewProgress.ts
 * showing a later round's percentage as if it still carried the earlier
 * round's (never-validated) ticks. Drives the REAL `executeImplementationRun`
 * end to end, same seam as the suite above, with a round-progress.md file
 * seeded on real disk before dispatch.
 */
void describe("round-progress.md lifecycle through the real implementation dispatch", () => {
  async function runReportCorrectionScenario(input: {
    readonly safeTransport: boolean;
    readonly planText?: string;
    readonly originalFilesChanged?: readonly string[];
    readonly trackedSourceFiles?: readonly string[];
    readonly originalSummary?: string;
    readonly correction?: {
      readonly status: "completed" | "failed";
      readonly filesChanged: string[];
      readonly filesChangedUnknown: boolean;
      readonly summary: string;
      readonly runnerId: string;
      readonly storedModelId: string;
    };
  }): Promise<{ corrections: number; modelIds: string[]; primaryOnly: boolean[]; summary: string; plan: string; changedFiles: readonly string[]; progress: Record<string, unknown> }> {
    const { folderPath } = makeImplTaskFolder(`impl-report-correction-${Math.floor(Math.random() * 1e9)}`);
    if (input.trackedSourceFiles?.length) {
      const progressPath = path.join(folderPath, "task-progress.json");
      const progress = JSON.parse(fs.readFileSync(progressPath, "utf8")) as Record<string, unknown>;
      progress["implReviewFiles"] = [...input.trackedSourceFiles];
      fs.writeFileSync(progressPath, JSON.stringify(progress, null, 2), "utf8");
      for (const sourceFile of input.trackedSourceFiles) {
        const absolute = path.join(REAL_ROOT, sourceFile);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, "seeded tested source\n", "utf8");
      }
    }
    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const controllable = controllableImplementationRun();
    let corrections = 0;
    const modelIds: string[] = [];
    const primaryOnly: boolean[] = [];
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
      patch(implContinuationModule, "isSummaryOnlyDispatchAvailableV1", () => input.safeTransport),
      patch(implContinuationModule, "runSummaryOnlyContinuationV1", (options: { modelId?: string; restrictToPrimaryModel?: boolean }) => {
        corrections += 1;
        modelIds.push(options.modelId ?? "<missing>");
        primaryOnly.push(options.restrictToPrimaryModel === true);
        const result = input.correction;
        if (!result) throw new Error("correction should not have been dispatched");
        return Promise.resolve({
          ...result,
          summaryIsSynthetic: false,
          providerLabel: "Claude Code",
        });
      }),
    ];
    try {
      if (input.planText) {
        fs.writeFileSync(path.join(folderPath, "plan-final.md"), input.planText, "utf8");
      }
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        makeExtensionContext(),
        { taskFolderPath: folderPath }
      );
      await controllable.invoked;
      for (const relativePath of input.originalFilesChanged ?? []) {
        const changedPath = path.join(REAL_ROOT, relativePath);
        fs.mkdirSync(path.dirname(changedPath), { recursive: true });
        fs.writeFileSync(changedPath, "original round edit\n", "utf8");
      }
      controllable.resolveWith({
        status: "completed",
        filesChanged: [...(input.originalFilesChanged ?? [])],
        filesChangedUnknown: false,
        summary: input.originalSummary ?? "The work is complete, but the required final report is missing.",
        summaryIsSynthetic: false,
        runnerId: "claude-cli",
        actualProviderLabel: "Claude Code",
        actualStoredModelId: "claude-cli:sonnet@high",
        storedModelId: "claude-cli:sonnet@high",
      });
      await dispatchPromise;
      return {
        corrections,
        modelIds,
        primaryOnly,
        summary: fs.existsSync(path.join(folderPath, "impl-summary.md"))
          ? fs.readFileSync(path.join(folderPath, "impl-summary.md"), "utf8")
          : "",
        plan: fs.readFileSync(path.join(folderPath, "plan-final.md"), "utf8"),
        changedFiles: input.originalFilesChanged ?? [],
        progress: JSON.parse(fs.readFileSync(path.join(folderPath, "task-progress.json"), "utf8")) as Record<string, unknown>,
      };
    } finally {
      for (const p of patches.reverse()) p.restore();
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  }

  void it("requests one report correction from the original model and accepts only its grounded report", async () => {
    const result = await runReportCorrectionScenario({
      safeTransport: true,
      correction: {
        status: "completed", filesChanged: [], filesChangedUnknown: false,
        summary: ["## Files Changed", "- none", "## Verification", "- Not run.",
          "## Plan Item Checklist", "- [x] Do the thing."].join("\n"),
        runnerId: "claude-cli", storedModelId: "claude-cli:sonnet@high",
      },
    });
    assert.equal(result.corrections, 1, "the correction lifecycle makes one report-only attempt");
    assert.deepEqual(result.modelIds, ["claude-cli:sonnet@high"], "the correction remains on the original model");
    assert.deepEqual(result.primaryOnly, [true], "only the correction dispatch disables the backup chain");
    assert.match(result.summary, /## Plan Item Checklist/);
  });

  void it("writes a named folder with no changed files to the run log", async () => {
    const changedPath = "src/folder-log-edit.txt";
    // The stubbed `writeRunLog` only returns this path; the section is appended to an existing log.
    const logPath = path.join(REAL_ROOT, "runs", "round.md");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, "# Run\n", "utf8");
    await runReportCorrectionScenario({
      safeTransport: false,
      originalFilesChanged: [changedPath],
      originalSummary: [
        "## Files Changed", `- \`${changedPath}\`: edit`, "- `docs/nothing/`: notes",
        "## Verification", "- Not run.", "## Plan Item Checklist", "- [x] Do the thing.",
      ].join("\n"),
    });
    const log = fs.readFileSync(logPath, "utf8");
    assert.match(log, /## Folders that matched nothing/);
    assert.match(log, /names the folder `docs\/nothing\/`, which contains none of this round's changed files/);
  });

  void it("does not dispatch a correction when no enforced safe transport exists", async () => {
    const changedPath = "src/report-correction-safe-fallback-edit.txt";
    const result = await runReportCorrectionScenario({ safeTransport: false, originalFilesChanged: [changedPath] });
    assert.equal(result.corrections, 0);
    assert.doesNotMatch(result.summary, /## Plan Item Checklist/);
    assert.equal(fs.readFileSync(path.join(REAL_ROOT, changedPath), "utf8"), "original round edit\n",
      "unavailable correction retains the original implementation edit");
    assert.ok(result.progress.implRecovery, "the rejected report leaves durable continuation recovery");
    assert.match(
      JSON.stringify(result.progress.implRecovery),
      /resolved model has no enforced safe report-only transport/,
      "durable recovery explains why report correction was unavailable"
    );
    assert.deepEqual(result.progress.pendingImplReviewFiles, [changedPath],
      "recovery retains the original changed-file attribution");
  });

  void it("rejects a correction that reports workspace edits and keeps the original report", async () => {
    const changedPath = "src/report-correction-rejected-edit.txt";
    const result = await runReportCorrectionScenario({
      safeTransport: true,
      originalFilesChanged: [changedPath],
      correction: {
        status: "completed", filesChanged: ["src/changed-by-correction.ts"], filesChangedUnknown: false,
        summary: ["## Files Changed", "- none", "## Verification", "- Not run.",
          "## Plan Item Checklist", "- [x] Do the thing."].join("\n"),
        runnerId: "claude-cli", storedModelId: "claude-cli:sonnet@high",
      },
    });
    assert.equal(result.corrections, 1);
    assert.doesNotMatch(result.summary, /## Plan Item Checklist/);
    assert.equal(fs.readFileSync(path.join(REAL_ROOT, changedPath), "utf8"), "original round edit\n",
      "a rejected correction does not discard the original round's edits");
    assert.deepEqual(result.progress.pendingImplReviewFiles, [changedPath],
      "recovery retains the original edit attribution");
    assert.match(JSON.stringify(result.progress.implRecovery), /could not prove that it made no project edits/,
      "durable recovery states why the correction was rejected");
  });

  void it("accepts a partial match and accounts for the unmatched claim", async () => {
    const item = "Update the greeting text.";
    const changedPath = "src/report-correction-original-edit.txt";
    const result = await runReportCorrectionScenario({
      safeTransport: true,
      planText: `# Implementation Notes\n\n${IMPLEMENTATION_CHECKLIST_MARKER}\n\n- [ ] ${item}\n`,
      originalFilesChanged: [changedPath],
      correction: {
        status: "completed", filesChanged: [], filesChangedUnknown: false,
        summary: [IMPLEMENTATION_CHECKLIST_MARKER, `- [x] ${item}`, "- [x] Invented item",
          "## Files Changed", `- ${changedPath}`, "## Verification", "- Not run."].join("\n"),
        runnerId: "claude-cli", storedModelId: "claude-cli:sonnet@high",
      },
    });
    assert.equal(result.corrections, 1);
    assert.ok(result.plan.includes(`- [x] ${item}`), "the matching open plan item is newly recorded");
    assert.equal(fs.readFileSync(path.join(REAL_ROOT, changedPath), "utf8"), "original round edit\n",
      "a report-only correction must retain the original round's workspace edit");
    assert.deepEqual(result.changedFiles, [changedPath]);
    assert.match(result.summary, /Report correction accepted: 2 claimed, 1 matched, 1 unmatched, 1 newly recorded items/);
  });

  void it("corrects an unrelated checklist and retains the reason when the correction still does not match", async () => {
    const item = "Step 1: Preserve the task's actual plan item.";
    const result = await runReportCorrectionScenario({
      safeTransport: true,
      planText: `# Plan\n\n${IMPLEMENTATION_CHECKLIST_MARKER}\n\n- [ ] ${item}\n`,
      originalSummary: [
        IMPLEMENTATION_CHECKLIST_MARKER, "- [x] A model-generated replacement item.",
        "## Files Changed", "- none", "## Verification", "- Not run.",
      ].join("\n"),
      correction: {
        status: "completed", filesChanged: [], filesChangedUnknown: false,
        summary: [
          IMPLEMENTATION_CHECKLIST_MARKER, "- [x] Still an invented checklist item.",
          "## Files Changed", "- none", "## Verification", "- Not run.",
        ].join("\n"),
        runnerId: "claude-cli", storedModelId: "claude-cli:sonnet@high",
      },
    });
    assert.equal(result.corrections, 1, `an unrelated original list gets exactly one correction attempt; recovery=${JSON.stringify(result.progress.implRecovery)}`);
    assert.doesNotMatch(result.summary, /## Plan Item Checklist/, "an unrelated correction is not accepted");
    assert.match(
      JSON.stringify(result.progress.implRecovery),
      /checklist claims still did not match the plan/,
      "durable recovery retains the no-match correction reason"
    );
    assert.deepEqual(result.progress.pendingImplReviewFiles ?? [], [],
      "the report-only mismatch does not invent an implementation change set");
  });

  void it("persists a passing test report when an accepted correction adds no new checklist tick", async () => {
    const item = "Add regression tests for the summary writer.";
    const sourcePath = "src/test/summary-writer.test.ts";
    const result = await runReportCorrectionScenario({
      safeTransport: true,
      planText: `# Implementation Notes\n\n${IMPLEMENTATION_CHECKLIST_MARKER}\n\n- [x] ${item}\n`,
      trackedSourceFiles: [sourcePath],
      originalFilesChanged: [sourcePath],
      originalSummary: ["## Files Changed", `- ${sourcePath}`, "## Verification",
        "- `node src/test/summary-writer.test.js` — 1 passed, 0 failed",
        "- Tests ran against the post-edit source state."].join("\n"),
      correction: {
        status: "completed", filesChanged: [], filesChangedUnknown: false,
        summary: ["## Files Changed", "- none", "## Verification",
          "- `node src/test/summary-writer.test.js` — 1 passed, 0 failed",
          "- Tests ran against the post-edit source state.",
          "## Plan Item Checklist", `- ${item} — done — test: summary-writer.test.js`].join("\n"),
        runnerId: "claude-cli", storedModelId: "claude-cli:sonnet@high",
      },
    });
    assert.equal(result.corrections, 1);
    const evidence = result.progress.planItemEvidence as Array<{
      itemText: string;
      testReports?: Array<{ command: string; passed: number; failed: number; roundId: string; sourceFiles?: string[]; sourceFileStates?: Array<{ path: string; sha256: string }> }>;
    }>;
    const row = evidence.find((entry) => entry.itemText === item);
    assert.ok(row, "evidence is persisted for the already-ticked plan item");
    assert.deepEqual(row?.testReports?.map(({ command, passed, failed }) => ({ command, passed, failed })), [
      { command: "node src/test/summary-writer.test.js", passed: 1, failed: 0 },
    ]);
    assert.ok(row?.testReports?.[0]?.roundId, "the report remains attributed to the originating round");
    assert.ok(row?.testReports?.[0]?.sourceFiles?.includes(sourcePath), "the report records the accumulated task source scope it tested");
    assert.match(row?.testReports?.[0]?.sourceFileStates?.find((state) => state.path === sourcePath)?.sha256 ?? "", /^[a-f0-9]{64}$/,
      "the post-edit source state is captured as a content hash, not only accepted from report prose");
  });

  void it("accepted-replaces: a banked (accepted) round deletes round-progress.md", async () => {
    const { folderPath } = makeImplTaskFolder(`impl-activity-rp-accept-${Math.floor(Math.random() * 1e9)}`);
    const roundProgressPath = path.join(folderPath, "round-progress.md");

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const controllable = controllableImplementationRun();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
    ];

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );
      await controllable.invoked;

      // Written only AFTER the provider has been invoked — i.e. after the
      // round-start deletion at the top of executeImplementationRun has
      // already run (review fix, 2026-09-27: writing before dispatch let
      // that round-start delete satisfy this assertion even if the
      // TERMINAL cleanup below were removed). This simulates the round
      // itself appending ticks while it runs, so only the accepted-path
      // cleanup below can make this assertion pass.
      fs.writeFileSync(roundProgressPath, "- [x] Do the thing.\n", "utf8");

      controllable.resolveWith({
        status: "completed",
        filesChanged: ["src/a.ts"],
        summary: "stub implementation run",
        summaryIsSynthetic: true,
        runnerId: "claude-cli",
        actualProviderLabel: "Claude Code",
        actualStoredModelId: "claude-cli:sonnet@high",
      });

      await dispatchPromise;

      assert.equal(
        fs.existsSync(roundProgressPath),
        false,
        "an accepted, banked round must delete its in-round bookkeeping file"
      );
    } finally {
      for (const p of patches.reverse()) { p.restore(); }
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("rejected-reverts: a round whose summary fails the shape gate still deletes round-progress.md", async () => {
    const { folderPath } = makeImplTaskFolder(`impl-activity-rp-reject-${Math.floor(Math.random() * 1e9)}`);
    const roundProgressPath = path.join(folderPath, "round-progress.md");

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const controllable = controllableImplementationRun();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
      // The base patch set stubs `writeRunLog` to resolve `undefined` — fine
      // for the accepted/incomplete paths this suite otherwise exercises, but
      // the rejected-summary path below reads `logUri.fsPath` to name the run
      // log in the unusable-summary stamp, so this path needs a real Uri.
      patch(runLogModule, "writeRunLog", () =>
        Promise.resolve(vscode.Uri.joinPath(vscode.Uri.file(folderPath), "runs", "001-test.md"))),
    ];

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );
      await controllable.invoked;

      // Written only AFTER the provider has been invoked — same reasoning
      // as the accepted-path test above: writing it before dispatch would
      // let the ROUND-START delete (top of executeImplementationRun)
      // satisfy this assertion even with the rejected-path cleanup removed.
      fs.writeFileSync(roundProgressPath, "- [x] Do the thing.\n", "utf8");

      controllable.resolveWith({
        status: "completed",
        filesChanged: ["src/a.ts"],
        // Model-authored (not synthetic), with `## Files Changed` present
        // but NO `## Verification` — fails
        // `describeImplementationSummaryShapeIssue` while still passing
        // `describeIncompleteImplementationRoundV1` (a present, non-empty
        // `## Files Changed` section is enough to rule out "incomplete").
        // (A missing checklist echo no longer rejects — RC2 #10.)
        summary: "## Files Changed\n\n- `src/a.ts` — did a thing\n",
        summaryIsSynthetic: false,
        runnerId: "claude-cli",
        actualProviderLabel: "Claude Code",
        actualStoredModelId: "claude-cli:sonnet@high",
      });

      await dispatchPromise;

      assert.equal(
        fs.existsSync(roundProgressPath),
        false,
        "a rejected round must also delete its in-round bookkeeping file — it never earned its ticks"
      );
      assert.ok(
        fs.readFileSync(path.join(folderPath, "impl-summary.md"), "utf8").startsWith(
          "<!-- ensemble:implementation-summary-unusable -->"
        ),
        "sanity check: this really took the rejected path (impl-summary.md stamped unusable)"
      );
    } finally {
      for (const p of patches.reverse()) { p.restore(); }
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("cancelled-deletes: a cancelled round deletes round-progress.md (review fix, 2026-09-27)", async () => {
    // Review blocker (2026-09-27): the cancelled and ordinary-failed
    // terminal branches of executeImplementationRun returned without
    // deleting round-progress.md — a round cancelled mid-flight, after
    // appending ticks, left them behind to keep merging into the displayed
    // percentage until some later round happened to overwrite the file.
    const { folderPath } = makeImplTaskFolder(`impl-activity-rp-cancel-${Math.floor(Math.random() * 1e9)}`);
    const roundProgressPath = path.join(folderPath, "round-progress.md");

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const controllable = controllableImplementationRun();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
    ];

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );
      await controllable.invoked;

      // Written only AFTER the provider has been invoked, so only the
      // cancelled-path cleanup (not the round-start delete) can be
      // responsible for its absence below.
      fs.writeFileSync(roundProgressPath, "- [x] Do the thing.\n", "utf8");

      controllable.resolveWith({
        status: "cancelled",
        filesChanged: ["src/a.ts"],
      });

      await dispatchPromise;

      assert.equal(
        fs.existsSync(roundProgressPath),
        false,
        "a cancelled round must delete its in-round bookkeeping file — it never earned its ticks"
      );
    } finally {
      for (const p of patches.reverse()) { p.restore(); }
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });

  void it("failed-deletes: an ordinary failed round deletes round-progress.md (review fix, 2026-09-27)", async () => {
    // Same review blocker as the cancelled case above, for the "failed"
    // outcome branch (provider error, not a watchdog timeout).
    const { folderPath } = makeImplTaskFolder(`impl-activity-rp-fail-${Math.floor(Math.random() * 1e9)}`);
    const roundProgressPath = path.join(folderPath, "round-progress.md");

    const provider = new StatusTreeProvider();
    initNotificationRouter(provider);
    const fsBridge = installFsBridge();
    const wsStub = installWorkspaceFoldersStub();
    const warnStub = installProceedAnywayStub();
    const tabGroupsStub = installTabGroupsStub();
    const controllable = controllableImplementationRun();
    const patches = [
      ...installImplementationPatches(),
      patch(runnerRegistryModule, "runImplementationForModel", controllable.fn),
    ];

    try {
      const context = makeExtensionContext();
      const dispatchPromise = runImplementationWithAI(
        vscode.Uri.file(REAL_ROOT),
        context,
        { taskFolderPath: folderPath }
      );
      await controllable.invoked;

      fs.writeFileSync(roundProgressPath, "- [x] Do the thing.\n", "utf8");

      controllable.resolveWith({
        status: "failed",
        filesChanged: [],
        errorMessage: "stub provider failure",
      });

      await dispatchPromise;

      assert.equal(
        fs.existsSync(roundProgressPath),
        false,
        "an ordinary failed round must delete its in-round bookkeeping file — it never earned its ticks"
      );
    } finally {
      for (const p of patches.reverse()) { p.restore(); }
      tabGroupsStub.restore();
      warnStub.restore();
      wsStub.restore();
      fsBridge.restore();
      provider.dispose();
      deactivateNotificationRouter();
    }
  });
});
