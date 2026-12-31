/**
 * The Audit tree: what it lists, what a click opens, and when it refreshes. It must never write.
 */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vscode from "vscode";
import {
  AuditCommitContentProviderV1,
  auditCommitUriV1,
  AuditNodeV1,
  AuditRefreshSchedulerV1,
  AuditTreeProviderV1,
} from "../views/auditView";
import { readAuditCommitPageV1 } from "../utils/taskAuditV1";
import type { TaskWithProgress } from "../state/taskInventory";

const fsTarget = vscode.workspace.fs as unknown as Record<string, unknown>;
const wsTarget = vscode.workspace as unknown as Record<string, unknown>;
let originalReadFile: unknown;
let originalFolders: unknown;
before(() => {
  originalReadFile = fsTarget.readFile;
  originalFolders = wsTarget.workspaceFolders;
  fsTarget.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
});
after(() => {
  fsTarget.readFile = originalReadFile;
  wsTarget.workspaceFolders = originalFolders;
});

function makeWorkspace(): { workspace: string; sha: string; tasks: TaskWithProgress[] } {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-audit-view-"));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: workspace,
      encoding: "utf8",
    });
  git("init", "--quiet");
  fs.writeFileSync(path.join(workspace, ".gitignore"), ".ensemble/\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "start");
  const baseline = git("rev-parse", "HEAD").trim();
  fs.mkdirSync(path.join(workspace, "src"));
  fs.writeFileSync(path.join(workspace, "src", "a.ts"), "a\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "add a");
  const sha = git("rev-parse", "HEAD").trim();

  const task = (folderName: string, createdAt: string): TaskWithProgress => {
    const taskFolderPath = path.join(workspace, ".ensemble", folderName);
    fs.mkdirSync(path.join(taskFolderPath, "runs"), { recursive: true });
    fs.writeFileSync(path.join(taskFolderPath, "task.md"), "# Task\n");
    fs.writeFileSync(path.join(taskFolderPath, ".impl-baseline-commit"), `${baseline}\n`);
    fs.writeFileSync(
      path.join(taskFolderPath, "runs", "001-claude-cli-impl.md"),
      "# Implementation Run\n\nRound ID: r\n\nFiles changed:\n- src/a.ts\n- src/gone.ts\n"
    );
    return {
      taskFolderPath,
      folderName,
      canonicalId: taskFolderPath,
      sourceScopeKey: "test",
      workspaceFolder: vscode.Uri.file(workspace),
      progress: {
        taskFolder: folderName,
        currentStage: "impl",
        status: "active",
        createdAt,
        updatedAt: createdAt,
        roundLedger: [
          {
            roundId: "r",
            attemptIds: [],
            stage: "impl",
            mode: "apply-review",
            state: "completed",
            startedAt: createdAt,
            outcome: { filesChanged: ["src/a.ts", "src/gone.ts"] },
          },
        ],
      },
    } as TaskWithProgress;
  };
  return {
    workspace,
    sha,
    tasks: [task("2026-12-01_task_1", "2026-12-01T00:00:00.000Z"), task("2026-12-02_task_1", "2026-12-02T00:00:00.000Z")],
  };
}

async function walk(provider: AuditTreeProviderV1, node?: AuditNodeV1): Promise<AuditNodeV1[]> {
  const children = await provider.getChildren(node);
  const all: AuditNodeV1[] = [];
  for (const child of children) {
    provider.getTreeItem(child);
    all.push(child, ...(child.children ? await walk(provider, child) : []));
  }
  return all;
}

function snapshot(folder: string): [string, number, number][] {
  return (fs.readdirSync(folder, { recursive: true }) as string[])
    .sort()
    .map((name) => {
      const stat = fs.statSync(path.join(folder, name));
      return [name, stat.size, stat.mtimeMs];
    });
}

const target = (node: AuditNodeV1): string | undefined =>
  (node.command?.arguments?.[0] as vscode.Uri | undefined)?.fsPath;

void describe("AuditTreeProviderV1", () => {
  void it("lists tasks newest first with the current one opened, and a plain row with none", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => tasks[0]!.canonicalId });
    const roots = await provider.getChildren();
    assert.deepEqual(
      roots.map((node) => [node.label, node.expanded]),
      [
        ["2026-12-02_task_1", false],
        ["2026-12-01_task_1", true],
      ]
    );
    assert.match(roots[1]!.description!, /^current/);
    const groups = await provider.getChildren(roots[0]);
    assert.deepEqual(
      groups.map((node) => node.label),
      ["Rounds", "Commits that touch this task's files", "Records", "Other run files"]
    );

    const empty = new AuditTreeProviderV1({ getTasks: () => [] }, { get: () => undefined });
    assert.deepEqual(
      (await empty.getChildren()).map((node) => [node.label, node.children]),
      [["No tasks yet", undefined]]
    );
  });

  void it("has the right click targets, none for a deleted file, and writes nothing", async () => {
    const { workspace, sha, tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks.slice(0, 1) }, { get: () => undefined });
    const taskFolder = tasks[0]!.taskFolderPath;
    const beforeRead = snapshot(taskFolder);
    const nodes = await walk(provider);
    assert.deepEqual(snapshot(taskFolder), beforeRead);

    const find = (label: string): AuditNodeV1 => nodes.find((node) => node.label === label)!;
    // The stage leads the row's description, so rounds of one kind can be told apart.
    assert.match(find("Apply Review: completed").description!, /^Implementation · /);
    assert.equal(target(find("001-claude-cli-impl.md")), path.join(taskFolder, "runs", "001-claude-cli-impl.md"));
    assert.equal(target(find("src/a.ts")), path.join(workspace, "src", "a.ts"));
    assert.equal(find("src/gone.ts").command, undefined);
    assert.equal(find("src/gone.ts").description, "no longer exists");
    assert.equal(target(find("task.md")), path.join(taskFolder, "task.md"));
    assert.equal(find("runs").command?.command, "revealInExplorer");
    assert.ok(find("What isn't recorded"));
    assert.ok(find("No separate diff is kept for each round."));
    const commit = find("add a");
    assert.equal(commit.command?.command, "vscode.open");
    assert.match((commit.command.arguments![0] as vscode.Uri).query, new RegExp(sha));
    assert.match(commit.tooltip!, new RegExp(`git show ${sha}`));
  });
});

void describe("AuditCommitContentProviderV1", () => {
  void it("shows a commit of an open folder's repository, and refuses anything else", async () => {
    const { workspace, sha } = makeWorkspace();
    wsTarget.workspaceFolders = [{ uri: vscode.Uri.file(workspace), name: "root", index: 0 }];
    const provider = new AuditCommitContentProviderV1();
    const page = await provider.provideTextDocumentContent(auditCommitUriV1(workspace, sha));
    assert.match(page, /add a/);
    assert.match(page, /\+a/);
    for (const bad of [sha.slice(0, 12), "HEAD", "--all"]) {
      assert.match(
        await provider.provideTextDocumentContent(auditCommitUriV1(workspace, bad)),
        /Only a full commit ID/
      );
    }
    const elsewhere = makeWorkspace();
    assert.match(
      await provider.provideTextDocumentContent(auditCommitUriV1(elsewhere.workspace, elsewhere.sha)),
      /isn't part of an open workspace folder/
    );
  });

  void it("cuts a long page and says how to see the rest", async () => {
    const { workspace, sha } = makeWorkspace();
    const page = await readAuditCommitPageV1(workspace, sha, 50);
    assert.match(page, new RegExp(`\\[Cut at 0 KB\\. To see the rest, run: git show ${sha}\\]`));
  });
});

void describe("AuditRefreshSchedulerV1", () => {
  const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  void it("does not refresh while hidden, refreshes once when shown, and ignores activity-only updates", async () => {
    let refreshes = 0;
    const scheduler = new AuditRefreshSchedulerV1(() => {
      refreshes += 1;
    });
    scheduler.request();
    scheduler.requestForOperation({ persistenceRelevant: true });
    assert.equal(refreshes, 0);
    scheduler.setVisible(true);
    scheduler.setVisible(true);
    assert.equal(refreshes, 1);
    scheduler.requestForOperation({ persistenceRelevant: false });
    await sleep(600);
    assert.equal(refreshes, 1);
    scheduler.requestForOperation({ persistenceRelevant: true });
    assert.equal(refreshes, 2);
    scheduler.request();
    scheduler.request();
    assert.equal(refreshes, 2, "at most twice a second");
    await sleep(600);
    assert.equal(refreshes, 3);
    scheduler.request();
    scheduler.setVisible(false);
    await sleep(600);
    assert.equal(refreshes, 3);
    scheduler.dispose();
  });
});
