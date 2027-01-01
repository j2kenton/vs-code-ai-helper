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
  AUDIT_HIDDEN_STATUSES_KEY_V1,
  AUDIT_ICONS_V1,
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
        ["Task 1 (2026-12-02)", false],
        ["Task 1 (2026-12-01)", true],
      ]
    );
    assert.deepEqual(
      roots.map((node) => node.description),
      ["Active", "current · Active"]
    );
    assert.equal(roots[1]!.tooltip, "current · Active\nFolder: 2026-12-01_task_1");
    const groups = await provider.getChildren(roots[0]);
    assert.deepEqual(
      groups.map((node) => node.label),
      ["1 round, 1 commit", "Rounds", "Commits", "Raw files"]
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
    assert.match(find("Apply Review (Implementation)").description!, /^2 files changed · 2026-12-0\d \d\d:\d\d$/);
    assert.equal(find("Full record of this round").description, "001-claude-cli-impl.md");
    assert.equal(target(find("Full record of this round")), path.join(taskFolder, "runs", "001-claude-cli-impl.md"));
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

void describe("AuditTreeProviderV1 — plain rows", () => {
  void it("says how each round turned out, and keeps the other details inside it and in its tooltip", async () => {
    const { tasks } = makeWorkspace();
    const task = tasks[0]!;
    const at = (hour: number, minute = 0): string => new Date(2026, 11, 1, hour, minute).toISOString();
    const review = (roundId: string, hour: number, state: string, outcome: object): object => ({
      roundId,
      attemptIds: [],
      stage: "impl-high-review",
      mode: "review",
      state,
      startedAt: at(hour),
      endedAt: at(hour, 7),
      outcome,
    });
    (task.progress as { roundLedger: unknown[] }).roundLedger.push(
      review("first", 9, "completed", { score: 6, reviewerBlockers: 1, mechanicalBlockers: 1 }),
      review("second", 11, "completed", { score: 9, reviewerBlockers: 0 }),
      review("third", 12, "cancelled", {})
    );
    fs.writeFileSync(
      path.join(task.taskFolderPath, "runs", "002-codex-cli-impl-high-review.md"),
      "# Review Run\n\nRound ID: second\nProvider: Codex (some-model)\n"
    );
    const provider = new AuditTreeProviderV1({ getTasks: () => [task] }, { get: () => undefined });
    const [root] = await provider.getChildren();
    assert.equal(root!.description, "Active · last review 9/10", "known without reading the task's files");
    const [summary, rounds] = await provider.getChildren(root);
    assert.equal(summary!.label, "4 rounds, last review 9/10, 1 commit");
    const rows = (await provider.getChildren(rounds)).filter((node) => !node.label.startsWith("Apply Review"));
    assert.deepEqual(
      rows.map((node) => [node.label, node.description]),
      [
        ["High-Level Code Review: cancelled", "2026-12-01 12:00"],
        ["High-Level Code Review: 9/10", "no blockers · 2026-12-01 11:00"],
        ["High-Level Code Review: 6/10", "2 blockers · 2026-12-01 09:00"],
      ]
    );
    const inside = await provider.getChildren(rows[1]);
    assert.deepEqual(
      inside.map((node) => [node.label, node.description]),
      [
        ["Model", "Codex (some-model)"],
        ["Time taken", "7 min"],
        ["Full record of this round", "002-codex-cli-impl-high-review.md"],
      ]
    );
    assert.match(rows[1]!.tooltip!, /Status: completed\nModel: Codex \(some-model\)\nTime taken: 7 min/);

    // A detail that is only inside the round is found, and shown; the names of the details are not searched.
    provider.setSearchQuery("some-model");
    const [found] = await provider.getChildren();
    const [foundRounds] = await provider.getChildren(found);
    assert.deepEqual(
      (await provider.getChildren(foundRounds)).map((node) => [node.label, node.expanded]),
      [["High-Level Code Review: 9/10", true]]
    );
    provider.setSearchQuery("time taken");
    assert.match((await provider.getChildren())[0]!.label, /^Nothing matches/);
  });

  void it("names the stage a round ran at, says what is still running, and marks a plan's score", async () => {
    const { tasks } = makeWorkspace();
    const task = tasks[0]!;
    const round = (roundId: string, minute: number, stage: string, mode: string, state: string, outcome?: object): object => ({
      roundId,
      attemptIds: [],
      stage,
      mode,
      state,
      startedAt: new Date(2026, 11, 1, 10, minute).toISOString(),
      ...(outcome ? { outcome } : {}),
    });
    (task.progress as { roundLedger: unknown[] }).roundLedger = [
      round("a", 0, "plan", "implementation", "completed", { filesChanged: ["plan.md"] }),
      round("b", 1, "plan-low-review", "review", "completed", { score: 7, reviewerBlockers: 0 }),
      round("b2", 2, "plan-low-review", "apply-review", "completed", { filesChanged: ["plan.md"] }),
      round("c", 3, "impl", "implementation", "failed", {}),
      round("d", 4, "impl-low-review", "apply-review", "completed", { filesChanged: ["src/a.ts"] }),
      round("e", 5, "publish", "implementation", "completed", {}),
      round("f", 6, "publish", "review", "cancelled", {}),
      round("g", 7, "impl-high-review", "apply-review", "open"),
    ];
    const provider = new AuditTreeProviderV1({ getTasks: () => [task] }, { get: () => undefined });
    const [root] = await provider.getChildren();
    assert.equal(root!.description, "Active · last review 7/10 (plan)");
    const [summary, rounds] = await provider.getChildren(root);
    assert.match(summary!.label, /^8 rounds, last review 7\/10 \(plan\), /);
    assert.deepEqual(
      (await provider.getChildren(rounds)).map((node) => [node.label, node.description!.replace(/2026.*/, "at")]),
      [
        ["Apply Review (High-Level Code Review): in progress", "at"],
        ["Publish Review: cancelled", "at"],
        ["Publish Checks or fixes", "files changed: not recorded · at"],
        ["Apply Review (Low-Level Code Review)", "1 file changed · at"],
        ["Implementation: failed", "files changed: not recorded · at"],
        ["Apply Review (Low-Level Review, Plan)", "1 file changed · at"],
        ["Low-Level Review (Plan): 7/10", "no blockers · at"],
        ["Plan", "1 file changed · at"],
      ]
    );
  });

  void it("says inside a fix round how it ended", async () => {
    const { tasks } = makeWorkspace();
    fs.writeFileSync(
      path.join(tasks[0]!.taskFolderPath, "runs", "002-fix.md"),
      "# Fix Linting & Code Errors\n\nOutcome: failed: checks still fail\nChanged files: none reported\n"
    );
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks.slice(0, 1) }, { get: () => undefined });
    provider.setSearchQuery("still fail");
    const [rounds] = await provider.getChildren((await provider.getChildren())[0]);
    const [fix] = await provider.getChildren(rounds);
    assert.deepEqual([fix!.label, fix!.expanded], ["Fix Linting & Code Errors: failed", true]);
    const [outcome] = await provider.getChildren(fix);
    assert.deepEqual([outcome!.label, outcome!.description], ["Outcome", "failed: checks still fail"]);
  });

  void it("finds a task by the status its row shows, and only by that", async () => {
    const { tasks } = makeWorkspace();
    (tasks[1]!.progress as { status: string }).status = "paused";
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    provider.setSearchQuery("paused");
    assert.deepEqual((await provider.getChildren()).map((node) => node.label), ["Task 1 (2026-12-02)"]);
    provider.setSearchQuery("completed");
    assert.match((await provider.getChildren())[0]!.label, /^Nothing matches/);
  });

  void it("doesn't call a full ledger's rounds all of them, or a task without a ledger new", async () => {
    const { tasks } = makeWorkspace();
    const task = tasks[0]!;
    const progress = task.progress as { roundLedger: object[] };
    const first = progress.roundLedger[0]!;
    const provider = new AuditTreeProviderV1({ getTasks: () => [task] }, { get: () => undefined });
    const summary = async (): Promise<string> =>
      (await provider.getChildren((await provider.getChildren())[0]))[0]!.label;
    progress.roundLedger = Array.from({ length: 200 }, (_, index) => ({ ...first, roundId: `r${index}` }));
    assert.match(await summary(), /^at least 200 rounds, /);
    progress.roundLedger = [];
    assert.match(await summary(), /^No rounds recorded, /);
  });

  void it("keeps run files that belong to no round under Raw files", async () => {
    const { tasks } = makeWorkspace();
    fs.writeFileSync(path.join(tasks[0]!.taskFolderPath, "runs", "notes.txt"), "x");
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks.slice(0, 1) }, { get: () => undefined });
    const sections = await provider.getChildren((await provider.getChildren())[0]);
    const raw = await provider.getChildren(sections.find((node) => node.label === "Raw files"));
    const other = await provider.getChildren(raw.find((node) => node.label === "Other run files"));
    assert.equal(target(other[0]!), path.join(tasks[0]!.taskFolderPath, "runs", "notes.txt"));
  });
});

void describe("AuditTreeProviderV1 — Expand All and Collapse All", () => {
  const open = (nodes: readonly AuditNodeV1[]): boolean[] => nodes.map((node) => node.expanded === true);

  void it("opens every task and its sections, then closes every task, as new rows each time", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => tasks[0]!.canonicalId });
    assert.equal(provider.isAllExpanded(), false);
    const before = await provider.getChildren();
    assert.deepEqual(open(before), [false, true]);

    provider.setAllExpanded(true);
    assert.equal(provider.isAllExpanded(), true);
    const expanded = await provider.getChildren();
    assert.deepEqual(open(expanded), [true, true]);
    const sections = await provider.getChildren(expanded[0]);
    assert.deepEqual(open(sections), [false, true, true, true], "the first row is the summary");
    assert.deepEqual(open(await provider.getChildren(sections[1])), [false], "a round's own files stay closed");
    // VS Code keeps a row's open state by its ID.
    assert.notEqual(expanded[0]!.id, before[0]!.id);
    assert.deepEqual((await provider.getChildren()).map((node) => node.id), expanded.map((node) => node.id));

    provider.setAllExpanded(false);
    assert.equal(provider.isAllExpanded(), false);
    const collapsed = await provider.getChildren();
    assert.deepEqual(open(collapsed), [false, false]);
    assert.notEqual(collapsed[0]!.id, expanded[0]!.id);
  });

  void it("finds a task that was never named by its name as shown and by its folder id", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    for (const query of ["Task 1 (2026-12-01)", "2026-12-01_task_1"]) {
      provider.setSearchQuery(query);
      assert.deepEqual((await provider.getChildren()).map((node) => node.label), ["Task 1 (2026-12-01)"]);
    }
  });

  void it("keeps what the user opened or closed through a search, until Expand All or Collapse All", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    const states = async (): Promise<unknown[]> =>
      (await provider.getChildren()).map((node) => provider.getTreeItem(node).collapsibleState);
    const { Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
    provider.notifyToggled((await provider.getChildren())[0]!, true);
    provider.setSearchQuery("2026-12-01");
    assert.deepEqual(await states(), [Collapsed]);
    provider.setSearchQuery("");
    assert.deepEqual(await states(), [Expanded, Collapsed]);
    provider.setAllExpanded(true);
    provider.notifyToggled((await provider.getChildren())[1]!, false);
    assert.deepEqual(await states(), [Expanded, Collapsed]);
    provider.setAllExpanded(false);
    assert.deepEqual(await states(), [Collapsed, Collapsed]);
  });

  void it("opens a task that becomes current and leaves the one before it as it was", async () => {
    const { tasks } = makeWorkspace();
    let current = tasks[0]!.canonicalId;
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => current });
    const before = await provider.getChildren();
    current = tasks[1]!.canonicalId;
    const after = await provider.getChildren();
    assert.equal(after[1]!.id, before[1]!.id);
    assert.doesNotMatch(after[1]!.description!, /current/);
    assert.notEqual(after[0]!.id, before[0]!.id);
    assert.equal(after[0]!.expanded, true);
  });

  void it("does the same after Collapse All, without touching a task that is already open", async () => {
    const { tasks } = makeWorkspace();
    let current = tasks[0]!.canonicalId;
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => current });
    await provider.getChildren();
    provider.setAllExpanded(false);
    const closed = await provider.getChildren();
    assert.deepEqual(open(closed), [false, false], "the current task closes too");
    provider.notifyToggled(closed[0]!, true);
    current = tasks[1]!.canonicalId;
    const byHand = await provider.getChildren();
    assert.equal(byHand[0]!.id, closed[0]!.id, "the same row, so what is open inside it stays");
    assert.deepEqual(open(byHand), [true, false]);
    current = tasks[0]!.canonicalId;
    assert.deepEqual(open(await provider.getChildren()), [true, true]);
  });
});

void describe("AuditTreeProviderV1 — search and status filter", () => {
  const labels = (nodes: readonly AuditNodeV1[]): string[] => nodes.map((node) => node.label);
  const make = (): { provider: AuditTreeProviderV1; tasks: TaskWithProgress[]; sha: string; saved: Map<string, unknown> } => {
    const { tasks, sha } = makeWorkspace();
    (tasks[1]!.progress as { status: string }).status = "completed";
    fs.writeFileSync(path.join(tasks[1]!.taskFolderPath, "runs", "notes-only-here.txt"), "x");
    const saved = new Map<string, unknown>();
    const memento = {
      get: (key: string) => saved.get(key),
      update: (key: string, value: unknown) => Promise.resolve(void saved.set(key, value)),
      keys: () => [...saved.keys()],
    } as unknown as vscode.Memento;
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined }, memento);
    return { provider, tasks, sha, saved };
  };

  void it("keeps only the rows that match, opened, and says how many tasks matched", async () => {
    const { provider, sha, saved } = make();
    let loads = 0;
    provider.onDidLoad(() => {
      loads += 1;
    });
    provider.setSearchQuery("  NOTES-only  ");
    assert.equal(provider.getBanner(), "Search: 'NOTES-only'…");
    const found = await provider.getChildren();
    assert.equal(loads, 1);
    assert.deepEqual(labels(found), ["Task 1 (2026-12-02)"]);
    assert.equal(found[0]!.expanded, true);
    assert.equal(provider.getBanner(), "Search: 'NOTES-only' — 1 of 2 tasks");
    const sections = await provider.getChildren(found[0]);
    assert.deepEqual(labels(sections), ["Other run files"]);
    assert.deepEqual(labels(await provider.getChildren(sections[0])), ["notes-only-here.txt"]);

    // A commit, by its ID.
    provider.setSearchQuery(sha.slice(0, 12));
    const byCommit = await provider.getChildren();
    assert.equal(byCommit.length, 2);
    const commitSections = await provider.getChildren(byCommit[0]);
    assert.deepEqual(labels(commitSections), ["Commits"]);
    assert.deepEqual(labels(await provider.getChildren(commitSections[0])), ["add a"]);
    assert.equal(saved.size, 0, "a search is never saved");
  });

  void it("opens a round found by a changed file, but not one found by its own row", async () => {
    const { provider } = make();
    const rounds = async (query: string): Promise<AuditNodeV1[]> => {
      provider.setSearchQuery(query);
      const sections = await provider.getChildren((await provider.getChildren())[0]);
      return provider.getChildren(sections.find((node) => node.label === "Rounds"));
    };
    assert.deepEqual((await rounds("gone.ts")).map((node) => [node.label, node.expanded]), [["Apply Review (Implementation)", true]]);
    assert.deepEqual((await rounds("changed apply")).map((node) => [node.label, node.expanded]), [
      ["Apply Review (Implementation)", undefined],
    ]);
    // The words can be split between the task's name and the round.
    assert.equal((await rounds("2026-12-02 gone.ts")).length, 1);
    assert.equal((await provider.getChildren()).length, 1);
  });

  void it("shows a task found by its name whole, and offers to clear a search with no match", async () => {
    const { provider } = make();
    provider.setSearchQuery("task_1 2026-12-01");
    const found = await provider.getChildren();
    assert.deepEqual(found.map((node) => [node.label, node.expanded]), [["Task 1 (2026-12-01)", false]]);
    assert.equal((await provider.getChildren(found[0])).length, 4);

    provider.setSearchQuery("no such thing");
    const none = await provider.getChildren();
    assert.deepEqual(labels(none), ["Nothing matches 'no such thing'"]);
    assert.equal(none[0]!.command?.command, "vs-code-ai-helper.clearAuditSearch");
    assert.equal(provider.getBanner(), "Search: 'no such thing' — 0 of 2 tasks");
    provider.setSearchQuery("");
    assert.equal(provider.getBanner(), undefined);
    assert.equal((await provider.getChildren()).length, 2);
  });

  void it("leaves open rows alone during a search, as Tasks does, and opens what it cut down to matches", async () => {
    const { provider } = make();
    const rows = async (): Promise<(string | boolean | undefined)[][]> =>
      (await provider.getChildren()).map((node) => [node.id, node.expanded]);
    const plain = await rows();
    provider.setSearchQuery("task_1");
    assert.deepEqual(await rows(), plain, "a task found by name is the same row, so VS Code keeps it as it was");
    assert.equal(provider.isAllExpanded(), false);
    provider.notifyToggled((await provider.getChildren())[0]!, true);
    provider.setSearchQuery("2026-12-02");
    assert.deepEqual((await rows()).map((row) => row[1]), [true]);
    assert.equal(provider.isAllExpanded(), false, "its sections can still be expanded");
    provider.notifyToggled((await provider.getChildren())[0]!, false);
    provider.setSearchQuery("gone.ts");
    const found = await rows();
    assert.deepEqual(found.map((row) => row[1]), [true, true]);
    assert.notEqual(found[0]![0], plain[0]![0]);
    assert.equal(provider.isAllExpanded(), true, "the search has opened every task it found");
    assert.deepEqual(await rows(), found, "a refresh keeps the rows");
    provider.setSearchQuery("");
    assert.deepEqual(await rows(), plain);

    provider.setAllExpanded(true);
    provider.setSearchQuery("2026-12-01");
    assert.deepEqual((await rows()).map((row) => row[1]), [true], "Expand All carries into a search");
    assert.equal(provider.isAllExpanded(), true);
    provider.setSearchQuery("gone.ts");
    provider.setAllExpanded(false);
    assert.deepEqual((await rows()).map((row) => row[1]), [false, false]);
    assert.equal(provider.isAllExpanded(), false);
    provider.setSearchQuery("src/a.ts");
    assert.deepEqual((await rows()).map((row) => row[1]), [true, true], "a new search shows what it found");
  });

  void it("finds a path written with backslashes", async () => {
    const { provider } = make();
    provider.setSearchQuery("src\\gone.ts");
    assert.equal((await provider.getChildren()).length, 2);
  });

  void it("finishes a search of many tasks, reading at most four at once", async () => {
    const { tasks } = makeWorkspace();
    const many = Array.from({ length: 11 }, (_, index) => ({ ...tasks[0]!, canonicalId: `task-${index}` }));
    const readFile = fsTarget.readFile as (uri: vscode.Uri) => Promise<Uint8Array>;
    let reading = 0;
    let most = 0;
    fsTarget.readFile = async (uri: vscode.Uri): Promise<Uint8Array> => {
      reading += 1;
      most = Math.max(most, reading);
      await new Promise((resolve) => setTimeout(resolve, 20));
      reading -= 1;
      return readFile(uri);
    };
    try {
      const provider = new AuditTreeProviderV1({ getTasks: () => many }, { get: () => undefined });
      provider.setSearchQuery("gone.ts");
      assert.equal((await provider.getChildren()).length, 11);
      assert.equal(most, 4);
    } finally {
      fsTarget.readFile = readFile;
    }
  });

  void it("filters by task status, remembers it, and treats nothing chosen as everything", async () => {
    const { provider, tasks, saved } = make();
    const queue = (statuses: readonly string[]): void =>
      (vscode.window as unknown as { _queueQuickPickResult(result: unknown): void })._queueQuickPickResult(
        statuses.map((status) => ({ status }))
      );
    queue(["completed", "archived"]);
    await provider.chooseStatusFilter();
    assert.deepEqual(labels(await provider.getChildren()), ["Task 1 (2026-12-02)"]);
    assert.equal(provider.getBanner(), "Showing: Completed, Archived — 1 of 2 tasks");
    assert.deepEqual(saved.get(AUDIT_HIDDEN_STATUSES_KEY_V1), ["creating", "active", "paused"]);

    const memento = { get: (key: string) => saved.get(key), update: () => Promise.resolve() } as unknown as vscode.Memento;
    const reopened = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined }, memento);
    assert.deepEqual(labels(await reopened.getChildren()), ["Task 1 (2026-12-02)"]);

    provider.setSearchQuery("gone.ts");
    await provider.getChildren();
    assert.equal(provider.getBanner(), "Search: 'gone.ts' in Completed, Archived — 1 of 1 tasks");
    provider.setSearchQuery("");

    queue(["paused"]);
    await provider.chooseStatusFilter();
    const none = await provider.getChildren();
    assert.equal(none[0]!.command?.command, "vs-code-ai-helper.resetAuditStatusFilter");
    await provider.resetStatusFilter();
    assert.equal((await provider.getChildren()).length, 2);

    queue([]);
    await provider.chooseStatusFilter();
    assert.equal((await provider.getChildren()).length, 2);
    assert.equal(provider.getBanner(), undefined);
  });
});

void describe("AuditTreeProviderV1 — while the find box searches it", () => {
  void it("opens every row down to a round's files, with a row's grey text in its label, and puts the rows back", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    const states = async (): Promise<[string | undefined, number | undefined][]> =>
      (await provider.getChildren()).map((node) => {
        const item = provider.getTreeItem(node);
        return [item.id, item.collapsibleState];
      });
    const [opened] = await provider.getChildren();
    provider.notifyToggled(opened!, true);
    const before = await states();

    provider.setFinding(true);
    const rows = await walk(provider);
    const items = rows.map((node) => provider.getTreeItem(node));
    assert.ok(items.every((item) => item.collapsibleState !== vscode.TreeItemCollapsibleState.Collapsed));
    const text = items.map((item) => item.label as string);
    for (const part of ["src/a.ts", "src/gone.ts · no longer exists", "add a · "]) {
      assert.ok(text.some((label) => label.startsWith(part)), part);
    }
    assert.ok(!rows.some((node) => node.label === "Raw files"), "every task has the same ones");
    assert.equal(provider.isAllExpanded(), true);
    assert.match(provider.getBanner()!, /^Every row is open/);
    assert.ok(!before.some(([id]) => items.some((item) => item.id === id)), "the user's own rows are left alone");

    provider.setSearchQuery("");
    assert.deepEqual([provider.isFinding(), provider.getBanner()], [false, undefined]);
    assert.deepEqual(await states(), before);
  });

  void it("ends with Collapse All, and drops a search that was on", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    provider.setSearchQuery("nothing has this");
    provider.setFinding(true);
    assert.equal(provider.getSearchQuery(), "");
    assert.equal((await provider.getChildren()).length, 2);
    provider.setAllExpanded(false);
    assert.equal(provider.isFinding(), false);
  });

  void it("says when every row it was asked for is in", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    provider.setFinding(true);
    const reading = walk(provider);
    let isRead = false;
    void reading.then(() => (isRead = true));
    await provider.whenLoaded();
    assert.equal(isRead, true);
    let release = (): void => undefined;
    const stuck = provider.getChildren({ label: "slow", children: () => new Promise((resolve) => (release = () => resolve([]))) });
    await provider.whenLoaded(100);
    release();
    await stuck;
  });

  void it("the filter menu hides one status at a time, and unticking the last shows every status", async () => {
    const { tasks } = makeWorkspace();
    const provider = new AuditTreeProviderV1({ getTasks: () => tasks }, { get: () => undefined });
    const menu = provider.filterMenu;
    assert.equal(menu.isNarrowed(), false);
    for (const status of ["creating", "active", "paused", "archived"]) await menu.toggle(status);
    assert.deepEqual([menu.isShown("completed"), menu.isShown("active"), menu.isNarrowed()], [true, false, true]);
    await menu.toggle("completed");
    assert.deepEqual([menu.isShown("active"), menu.isNarrowed()], [true, false]);
  });
});

void describe("Audit — package.json", () => {
  interface Entry {
    command: string;
    submenu?: string;
    when?: string;
    group?: string;
    icon?: string;
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")) as {
    contributes: { commands: Entry[]; submenus: { id: string; icon?: string }[]; menus: Record<string, Entry[]> };
  };
  const find = (entries: Entry[], id: string): Entry =>
    entries.find((entry) => (entry.command ?? entry.submenu) === `vs-code-ai-helper.${id}`)!;
  const titleBar = manifest.contributes.menus["view/title"]!;

  void it("has the Tasks icons in the Tasks order, with one place for Expand All and Collapse All", () => {
    const pairs = [
      ["paneFilterMenu.audit", "paneFilterMenu.tasks"],
      ["paneFilterMenu.audit.narrowed", "paneFilterMenu.tasks.narrowed"],
      ["expandAllAudit", "expandAllTasks"],
      ["collapseAllAudit", "collapseAllTasks"],
      ["findInAudit", "findInTasks"],
      ["clearAuditSearch", "clearTasksSearch"],
    ] as const;
    const order = (id: string): number => Number(/@(\d+)$/.exec(find(titleBar, id).group!)![1]);
    for (const [audit, tasks] of pairs) {
      const icon = (id: string): string | undefined =>
        (find(manifest.contributes.commands, id) ?? manifest.contributes.submenus.find((menu) => menu.id === `vs-code-ai-helper.${id}`))?.icon;
      assert.ok(icon(audit));
      assert.equal(icon(audit), icon(tasks));
      assert.match(find(titleBar, audit).when!, /^view == vs-code-ai-helper\.auditView/);
    }
    const sortedBy = (side: 0 | 1): number[] => pairs.map((pair) => order(pair[side]));
    for (const side of [0, 1] as const) assert.deepEqual(sortedBy(side), [...sortedBy(side)].sort((a, b) => a - b));
    assert.equal(order("expandAllAudit"), order("collapseAllAudit"));
    assert.match(find(titleBar, "expandAllAudit").when!, /&& !vs-code-ai-helper\.auditAllExpanded$/);
    assert.match(find(titleBar, "collapseAllAudit").when!, /&& vs-code-ai-helper\.auditAllExpanded$/);
  });

  void it("uses no command's icon on a row", () => {
    const commandIcons = new Set(manifest.contributes.commands.map((entry) => /^\$\((.+)\)$/.exec(entry.icon ?? "")?.[1]));
    assert.deepEqual(
      Object.values(AUDIT_ICONS_V1).filter((icon) => commandIcons.has(icon)),
      []
    );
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
