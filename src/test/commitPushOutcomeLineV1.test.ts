/**
 * f10 item 1: Commit & Push always ends with one chat line saying whether the commit reached the
 * remote, and Complete Task mentions commits that are still only on this machine.
 */
import * as assert from "node:assert/strict";
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { executeCommitPushV1, COMMIT_PUSH_ACTION_KEY_V1 } from "../actions/rows/commitPushRowV1";
import { LifecycleExecutionContextV1 } from "../actions/taskActionRegistryV1";
import { mentionUnpushedCommitsV1 } from "../commands/markTaskDone";
import { TaskInventory } from "../state/taskInventory";
import { allocateHex128IdV1 } from "../types/actionCorrelationV1";
import { countUnpushedCommitsV1 } from "../utils/gitRepoInfo";
import { deactivateNotificationRouter, initNotificationRouter } from "../utils/notificationRouter";
import { OperationEndedLineTrackerV1 } from "../utils/operationEndedLineV1";
import { describePushFailureV1, redactUrlCredentialsV1 } from "../utils/pushFailureTextV1";
import { ResolvedTaskContext } from "../utils/resolveTaskContext";
import { taskOperations } from "../utils/taskOperations";
import { resetTerminalLinesV1 } from "../utils/terminalLineEmitterV1";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

type Stub = (...args: never[]) => unknown;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const flow = require("../commands/commitAndPushTask") as Record<string, Stub>;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const chatStore = require("../utils/chatHistoryStore") as Record<string, Stub>;

function git(cwd: string, ...args: string[]): string {
  return cp.execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
}

function identify(repo: string): void {
  git(repo, "config", "user.email", "test@example.invalid");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "core.autocrlf", "false");
}

function commitFile(repo: string, name: string): void {
  fs.writeFileSync(path.join(repo, name), `${name}\n`);
  git(repo, "add", "--", name);
  git(repo, "commit", "-m", `add ${name}`);
}

const roots: string[] = [];
const restores: (() => void)[] = [];

afterEach(() => {
  while (restores.length) restores.pop()!();
  while (roots.length) safeRemoveDir(roots.pop()!);
  resetTerminalLinesV1();
});

/** A clone of a bare remote, with a task folder that git ignores. */
function makeRepo(): { root: string; remote: string; repo: string; taskFolderPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-push-line-"));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const repo = path.join(root, "repo");
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", remote, repo);
  identify(repo);
  git(repo, "checkout", "-B", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), "plans/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "initial");
  git(repo, "push", "-u", "origin", "main");
  const taskFolderPath = path.join(repo, "plans", "task_1");
  fs.mkdirSync(taskFolderPath, { recursive: true });
  fs.writeFileSync(path.join(taskFolderPath, "task.md"), "# t");
  return { root, remote, repo, taskFolderPath };
}

/** Another clone pushes one commit, so the remote is ahead of `repo`. */
function pushFromElsewhere(root: string, remote: string): void {
  const other = path.join(root, "other");
  git(root, "clone", remote, other);
  identify(other);
  commitFile(other, "release.txt");
  git(other, "push");
}

function captureChat(): string[] {
  const lines: string[] = [];
  const original = chatStore.appendChatMessageV1!;
  chatStore.appendChatMessageV1 = ((_folder: string, message: { text: string }) => {
    lines.push(message.text);
    return Promise.resolve();
  }) as unknown as Stub;
  restores.push(() => {
    chatStore.appendChatMessageV1 = original;
  });
  return lines;
}

function patch(name: string, replacement: (...args: unknown[]) => unknown): void {
  const original = flow[name]!;
  flow[name] = replacement as unknown as Stub;
  restores.push(() => {
    flow[name] = original;
  });
}

/** Everything up to the commit is stubbed; staging commits for real and the push is the real one. */
function stubFlowUpToPush(repo: string, fileName: string): void {
  fs.writeFileSync(path.join(repo, fileName), "work\n");
  patch("runCommitPushCompletionChecksV1", () => Promise.resolve({ ok: true }));
  patch("resolveCommitPushStagingScopeV1", () => Promise.resolve({ kind: "resolved", repoRoot: repo, scope: {} }));
  patch("confirmCommitPushScopeV1", () =>
    Promise.resolve({
      kind: "confirmed",
      scope: { scopedFiles: [fileName], includeTaskFolder: false, runArtifactPaths: [] },
      gitReadiness: {
        ok: true,
        repoRoot: repo,
        currentBranch: "main",
        pushDestination: "origin/main",
        hasUpstream: true,
      },
    })
  );
  patch("saveCommitPushDocumentsV1", () => Promise.resolve({ kind: "saved" }));
  patch("generateCommitPushPrDescriptionV1", () => Promise.resolve({ kind: "generated", scopedFiles: [fileName] }));
  patch("reviewCommitPushMessageV1", () => Promise.resolve({ kind: "reviewed", message: "work" }));
  patch("stageAndCommitCommitPushV1", () => {
    git(repo, "add", "--", fileName);
    git(repo, "commit", "-m", "work");
    return Promise.resolve({ kind: "committed" });
  });
}

function contextFor(taskFolderPath: string): LifecycleExecutionContextV1 {
  const resolvedTask = {
    taskRef: { canonicalId: taskFolderPath, taskFolderPath },
    canonicalId: taskFolderPath,
    taskFolderPath,
    folderName: "task_1",
    sourceScopeKey: "test",
    workspaceFolder: undefined,
    progress: {
      taskFolder: "task_1",
      currentStage: "publish",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ownership: fixtureOwnershipFor(taskFolderPath),
    },
  } as unknown as ResolvedTaskContext;
  return {
    actionKey: COMMIT_PUSH_ACTION_KEY_V1,
    operationId: allocateHex128IdV1(),
    taskBindingId: "test-task-binding",
    chatDocumentId: "test-chat-doc",
    validatedInput: { taskFolderPath },
    services: { inventory: {} as TaskInventory, resolvedTask },
  };
}

/** Runs the row with a chat trace watching, and returns every line the chat would get. */
async function runWithTrace(taskFolderPath: string): Promise<{ lines: string[]; trace: string[] }> {
  const lines = captureChat();
  const trace: string[] = [];
  const tracker = new OperationEndedLineTrackerV1();
  const sub = taskOperations.onDidEnd((operation) => {
    if (operation.label !== "Commit and Push") return;
    tracker.register(operation);
    const line = tracker.ended(operation);
    if (line !== undefined) trace.push(line);
  });
  initNotificationRouter({ addEntry: () => undefined });
  try {
    await executeCommitPushV1(contextFor(taskFolderPath));
  } finally {
    sub.dispose();
    deactivateNotificationRouter();
  }
  return { lines, trace };
}

void describe("Commit & Push ending line (f10 item 1)", () => {
  void it("a normal push ends with one 'Pushed' line naming the commit and destination", async () => {
    const { repo, taskFolderPath } = makeRepo();
    stubFlowUpToPush(repo, "a.txt");
    const { lines, trace } = await runWithTrace(taskFolderPath);
    const commit = git(repo, "rev-parse", "--short", "HEAD").trim();
    assert.deepEqual(lines, [`Pushed ${commit} to origin/main.`]);
    assert.deepEqual(trace, []);
  });

  void it("a remote with a newer commit keeps the local commit and says it was not pushed", async () => {
    const { root, remote, repo, taskFolderPath } = makeRepo();
    pushFromElsewhere(root, remote);
    stubFlowUpToPush(repo, "a.txt");
    const { lines, trace } = await runWithTrace(taskFolderPath);
    const commit = git(repo, "rev-parse", "--short", "HEAD").trim();
    assert.deepEqual(lines, [
      `Committed ${commit} on this machine, but **not pushed**: origin has newer commits on main. ` +
        "Next: Choose Sync Changes in Source Control (or pull, then push). Ensemble doesn't merge or rebase by itself.",
    ]);
    assert.deepEqual(trace, []);
    assert.equal(git(repo, "log", "-1", "--format=%s").trim(), "work");
  });

  void it("nothing to commit says so, and names unpushed commits when there are any", async () => {
    const { repo, taskFolderPath } = makeRepo();
    patch("runCommitPushCompletionChecksV1", () => Promise.resolve({ ok: true }));
    patch("resolveCommitPushStagingScopeV1", () => Promise.resolve({ kind: "noChanges" }));
    const clean = await runWithTrace(taskFolderPath);
    assert.deepEqual(clean.lines, ["Nothing to commit, so nothing was pushed."]);
    assert.deepEqual(clean.trace, []);

    commitFile(repo, "b.txt");
    restores.pop()!();
    const ahead = await runWithTrace(taskFolderPath);
    assert.deepEqual(ahead.lines, [
      "Nothing to commit, so nothing was pushed. main has 1 commit on this machine that isn't on origin yet. " +
        "Next: choose Sync Changes in Source Control (or pull, then push).",
    ]);
  });

  void it("a late cancel does not hide a finished push", async () => {
    const { repo, taskFolderPath } = makeRepo();
    stubFlowUpToPush(repo, "a.txt");
    const realPush = flow.pushCommitPushV1 as unknown as (...args: unknown[]) => Promise<unknown>;
    patch("pushCommitPushV1", async (...args) => {
      const pushed = await realPush(...args);
      for (const operation of taskOperations.getTaskOperations(taskFolderPath)) {
        taskOperations.cancelOperation(operation.id);
      }
      return pushed;
    });
    const { lines, trace } = await runWithTrace(taskFolderPath);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^Pushed [0-9a-f]+ to origin\/main\.$/);
    assert.deepEqual(trace, []);
  });

  void it("an unexpected error after the commit says the commit was made and not pushed", async () => {
    const { repo, taskFolderPath } = makeRepo();
    stubFlowUpToPush(repo, "a.txt");
    patch("pushCommitPushV1", () => Promise.reject(new Error("boom")));
    const lines = captureChat();
    await assert.rejects(executeCommitPushV1(contextFor(taskFolderPath)), /boom/);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /was made on this machine but was \*\*not pushed\*\*/);
  });

  void it("an unexpected error before the commit says nothing was committed", async () => {
    const { taskFolderPath } = makeRepo();
    patch("runCommitPushCompletionChecksV1", () => Promise.reject(new Error("boom")));
    const lines = captureChat();
    await assert.rejects(executeCommitPushV1(contextFor(taskFolderPath)), /boom/);
    assert.deepEqual(lines, ["Commit and push failed unexpectedly. Nothing was committed or pushed."]);
  });

  void it("a decline keeps the 'nothing was committed' text, once", async () => {
    const { taskFolderPath } = makeRepo();
    patch("runCommitPushCompletionChecksV1", () => Promise.resolve({ ok: false, reason: "userCancelled" }));
    const { lines, trace } = await runWithTrace(taskFolderPath);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /Nothing was committed or pushed/);
    assert.deepEqual(trace, []);
  });

  void it("adds no line when the commit-message step has put a question in the chat", async () => {
    const { repo, taskFolderPath } = makeRepo();
    stubFlowUpToPush(repo, "a.txt");
    patch("reviewCommitPushMessageV1", () =>
      Promise.resolve({ kind: "questionsPosted", interactionId: "i", correlation: {} })
    );
    const { lines, trace } = await runWithTrace(taskFolderPath);
    assert.deepEqual(lines, []);
    assert.deepEqual(trace, []);
  });
});

void describe("describePushFailureV1 (f10 item 1)", () => {
  const describeFor = (errorText: string, remoteUrl = "https://github.com/o/r.git") =>
    describePushFailureV1({ errorText, remoteName: "origin", remoteUrl, branch: "main" });

  void it("says GitHub only for a github.com remote", () => {
    const behind = " ! [rejected]        main -> main (non-fast-forward)";
    assert.equal(describeFor(behind).reason, "GitHub has newer commits on main");
    assert.equal(describeFor(behind, "git@github.com:o/r.git").reason, "GitHub has newer commits on main");
    assert.equal(describeFor(behind, "https://github.example.com/o/r.git").reason, "origin has newer commits on main");
  });

  void it("classifies each known failure", () => {
    const cases: [string, string][] = [
      ["! [rejected] main -> main (fetch first)", "remoteAhead"],
      ["Updates were rejected because the tip of your current branch is behind", "remoteAhead"],
      ["fatal: The upstream branch of your current branch does not match\nthe name", "upstreamNameMismatch"],
      ["fatal: Authentication failed for 'https://github.com/o/r.git/'", "authRefused"],
      ["git@github.com: Permission denied (publickey).", "authRefused"],
      ["fatal: unable to access 'https://x/': Could not resolve host: x", "network"],
      ["! [remote rejected] main -> main (protected branch hook declined)", "remoteRule"],
      ["something new", "other"],
    ];
    for (const [text, kind] of cases) {
      assert.equal(describeFor(text).kind, kind, text);
      assert.ok(describeFor(text).nextStep.length > 0);
    }
  });

  void it("returns git's own first error line for anything else", () => {
    assert.equal(
      describeFor("git push failed with code 1\nTo host\nerror: src refspec nope does not match any\nhint: x").reason,
      "error: src refspec nope does not match any"
    );
  });

  void it("removes user names and tokens from URLs", () => {
    assert.equal(redactUrlCredentialsV1("https://user:ghp_secret@github.com/o/r.git"), "https://github.com/o/r.git");
    assert.equal(redactUrlCredentialsV1("to git@github.com:o/r.git now"), "to github.com:o/r.git now");
    const failure = describeFor("fatal: bad thing at https://x-access-token:ghp_secret@github.com/o/r.git");
    assert.doesNotMatch(failure.reason, /ghp_secret|x-access-token/);
  });
});

void describe("Complete Task mentions unpushed commits (f10 item 1)", () => {
  void it("posts one line with unpushed commits, none without them, none with no upstream", async () => {
    const { repo, taskFolderPath } = makeRepo();
    const lines = captureChat();
    await mentionUnpushedCommitsV1(taskFolderPath);
    assert.deepEqual(lines, []);

    commitFile(repo, "c.txt");
    await mentionUnpushedCommitsV1(taskFolderPath);
    assert.deepEqual(lines, ["main has 1 commit on this machine that isn't on origin yet."]);

    git(repo, "branch", "--unset-upstream");
    assert.equal(await countUnpushedCommitsV1(taskFolderPath), undefined);
    await mentionUnpushedCommitsV1(taskFolderPath);
    assert.equal(lines.length, 1);
  });
});
