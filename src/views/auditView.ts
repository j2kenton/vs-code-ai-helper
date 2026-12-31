/**
 * The Audit tab: a plain list of each task's rounds, the commits that touch their files, and links to the
 * records that already exist. It only reads.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import type { TaskWithProgress } from "../state/taskInventory";
import {
  AUDIT_AFTER_COMPLETION_V1,
  AUDIT_COMMITS_LABEL_V1,
  AUDIT_COMMITS_TOOLTIP_V1,
  AUDIT_MAX_COMMITS_V1,
  AUDIT_NOT_RECORDED_V1,
  AuditCommitsV1,
  AuditRoundV1,
  collectTaskAuditV1,
  readAuditCommitPageV1,
  TaskAuditV1,
} from "../utils/taskAuditV1";
import { STAGE_DISPLAY_NAMES } from "../types/taskProgress";

export const AUDIT_VIEW_ID = "vs-code-ai-helper.auditView";
export const AUDIT_COMMIT_SCHEME_V1 = "ensemble-audit-commit";
const AUDIT_REFRESH_INTERVAL_MS_V1 = 500;

export interface AuditNodeV1 {
  readonly id?: string;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly icon?: string;
  readonly command?: vscode.Command;
  readonly expanded?: boolean;
  readonly children?: () => Promise<readonly AuditNodeV1[]>;
}

interface AuditInventoryV1 {
  getTasks(): readonly TaskWithProgress[];
}

const openCommandV1 = (target: string): vscode.Command => ({
  command: "vscode.open",
  title: "Open",
  arguments: [vscode.Uri.file(target)],
});

const timeTextV1 = (at: number): string => {
  const date = new Date(at);
  const two = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ` +
    `${two(date.getHours())}:${two(date.getMinutes())}`
  );
};

function durationTextV1(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function auditCommitUriV1(repositoryRoot: string, sha: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: AUDIT_COMMIT_SCHEME_V1,
    path: `/${sha.slice(0, 10)}.diff`,
    query: JSON.stringify({ sha, repository: repositoryRoot }),
  });
}

function roundNodeV1(parentId: string, round: AuditRoundV1): AuditNodeV1 {
  const score = round.score === undefined ? undefined : `${round.score}/10`;
  const blockers = round.blockers === undefined ? undefined : `${round.blockers} blockers`;
  const stage = round.stage === undefined ? undefined : STAGE_DISPLAY_NAMES[round.stage];
  const description = [
    // Without the stage, a task's review rows all read alike.
    stage !== undefined && !round.label.startsWith(`${stage}:`) ? stage : undefined,
    round.startedAt === undefined ? undefined : timeTextV1(round.startedAt),
    round.durationMs === undefined ? undefined : durationTextV1(round.durationMs),
    round.model,
    round.filesText,
    round.linesText,
    score,
    blockers,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
  const tooltip = [
    round.label,
    description,
    round.outcomeText,
    round.rejectionReason === undefined ? undefined : `Rejected: ${round.rejectionReason}`,
  ]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n");
  const children = (): Promise<AuditNodeV1[]> => {
    const nodes: AuditNodeV1[] = round.runFiles.map((file) => ({
      label: file.name,
      description: [file.role, file.role === "run file" ? undefined : file.model, file.note]
        .filter(Boolean)
        .join(" · "),
      icon: "output",
      command: openCommandV1(file.path),
    }));
    if (nodes.length === 0) nodes.push({ label: "No run file found", icon: "info" });
    if (round.rejectionReason !== undefined) {
      nodes.push({ label: `Rejected: ${round.rejectionReason}`, tooltip: round.rejectionReason, icon: "warning" });
    }
    if (round.reviewFile) {
      nodes.push({
        label: round.reviewFile.name,
        description: "the stage's latest review",
        icon: "checklist",
        command: openCommandV1(round.reviewFile.path),
      });
    }
    for (const changed of round.files) {
      nodes.push(
        changed.exists
          ? { label: changed.file, icon: "file", command: openCommandV1(changed.path) }
          : { label: changed.file, description: "no longer exists", icon: "circle-slash" }
      );
    }
    return Promise.resolve(nodes);
  };
  return {
    id: `${parentId}/${round.key}`,
    label: round.label,
    description,
    tooltip,
    icon: "history",
    children,
  };
}

function commitNodesV1(commits: AuditCommitsV1): AuditNodeV1[] {
  if (commits.explanation !== undefined) return [{ label: commits.explanation, icon: "info" }];
  const root = commits.repositoryRoot;
  const nodes: AuditNodeV1[] = commits.commits.map((commit) => ({
    label: commit.subject || commit.sha.slice(0, 10),
    description: [
      commit.sha.slice(0, 8),
      timeTextV1(commit.committedAt),
      commit.afterCompletion ? AUDIT_AFTER_COMPLETION_V1 : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    tooltip: [
      commit.subject,
      commit.afterCompletion
        ? "Made after the task was completed: it may be this task's own commit or a later, unrelated one."
        : undefined,
      `If the page is cut at 1 MB, see the whole commit with: git show ${commit.sha}`,
    ]
      .filter(Boolean)
      .join("\n"),
    icon: "git-commit",
    ...(root === undefined
      ? {}
      : { command: { command: "vscode.open", title: "Open", arguments: [auditCommitUriV1(root, commit.sha)] } }),
  }));
  if (nodes.length === 0) nodes.push({ label: "No commits touch this task's files", icon: "info" });
  if (commits.more) nodes.push({ label: `Only the newest ${AUDIT_MAX_COMMITS_V1} are shown; there are more`, icon: "info" });
  return nodes;
}

function recordNodesV1(audit: TaskAuditV1): AuditNodeV1[] {
  const nodes: AuditNodeV1[] = audit.records.map((record) => ({
    label: record.name,
    description: record.holds,
    icon: record.folder ? "folder" : "file",
    command: record.folder
      ? { command: "revealInExplorer", title: "Show in Explorer", arguments: [vscode.Uri.file(record.path)] }
      : openCommandV1(record.path),
  }));
  nodes.push({
    label: "What isn't recorded",
    icon: "question",
    children: () =>
      Promise.resolve(AUDIT_NOT_RECORDED_V1.map((line) => ({ label: line, tooltip: line, icon: "dash" }))),
  });
  return nodes;
}

/** A task's details are read only when it is opened. */
async function taskDetailNodesV1(id: string, task: TaskWithProgress): Promise<AuditNodeV1[]> {
  const workspaceRoot =
    task.workspaceFolder?.fsPath ??
    task.progress.ownership?.workspaceRoot ??
    path.dirname(path.dirname(task.taskFolderPath));
  let audit: TaskAuditV1;
  try {
    audit = await collectTaskAuditV1({ taskFolderPath: task.taskFolderPath, progress: task.progress, workspaceRoot });
  } catch (error) {
    console.warn("Could not read the task's records:", error);
    return [{ label: "This task's records could not be read", icon: "warning" }];
  }
  const group = (key: string, label: string, nodes: AuditNodeV1[], extra: Partial<AuditNodeV1> = {}): AuditNodeV1 => ({
    id: `${id}/${key}`,
    label,
    children: () => Promise.resolve(nodes),
    ...extra,
  });
  return [
    group(
      "rounds",
      "Rounds",
      audit.rounds.length > 0
        ? audit.rounds.map((round) => roundNodeV1(`${id}/rounds`, round))
        : [{ label: "No rounds recorded", icon: "info" }],
      { expanded: true, icon: "history" }
    ),
    group("commits", AUDIT_COMMITS_LABEL_V1, commitNodesV1(audit.commits), {
      tooltip: AUDIT_COMMITS_TOOLTIP_V1,
      icon: "git-commit",
    }),
    group("records", "Records", recordNodesV1(audit), { icon: "files" }),
    group(
      "other",
      "Other run files",
      audit.otherRunFiles.length > 0
        ? audit.otherRunFiles.map((file) => ({
            label: file.name,
            ...(file.note !== undefined ? { description: file.note } : {}),
            icon: file.note !== undefined ? "warning" : "file",
            command: openCommandV1(file.path),
          }))
        : [{ label: "None", icon: "info" }],
      { icon: "folder" }
    ),
  ];
}

export class AuditTreeProviderV1 implements vscode.TreeDataProvider<AuditNodeV1>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<AuditNodeV1 | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(
    private readonly inventory: AuditInventoryV1,
    private readonly currentTask: { get(): string | undefined }
  ) {}

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  getTreeItem(node: AuditNodeV1): vscode.TreeItem {
    const state = !node.children
      ? vscode.TreeItemCollapsibleState.None
      : node.expanded
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
    const item = new vscode.TreeItem(node.label, state);
    if (node.id !== undefined) item.id = node.id;
    if (node.description !== undefined) item.description = node.description;
    if (node.tooltip !== undefined) item.tooltip = node.tooltip;
    if (node.icon !== undefined) item.iconPath = new vscode.ThemeIcon(node.icon);
    if (node.command !== undefined) item.command = node.command;
    return item;
  }

  async getChildren(node?: AuditNodeV1): Promise<AuditNodeV1[]> {
    if (node) return [...((await node.children?.()) ?? [])];
    const tasks = [...this.inventory.getTasks()].sort(
      (a, b) =>
        (b.progress.createdAt ?? "").localeCompare(a.progress.createdAt ?? "") ||
        b.folderName.localeCompare(a.folderName, undefined, { numeric: true })
    );
    if (tasks.length === 0) return [{ label: "No tasks yet", icon: "info" }];
    const current = this.currentTask.get();
    return tasks.map((task) => {
      const isCurrent = task.canonicalId === current;
      // The suffix makes a newly current task a new row, so it opens.
      const id = `audit:${task.canonicalId}${isCurrent ? ":current" : ""}`;
      return {
        id,
        label: task.progress.displayName ?? task.folderName,
        description: isCurrent ? `current · ${task.folderName}` : task.folderName,
        icon: isCurrent ? "arrow-right" : "tasklist",
        expanded: isCurrent,
        children: () => taskDetailNodesV1(id, task),
      };
    });
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}

/** Refresh at most twice a second, only while the tab is visible, and once when it becomes visible. */
export class AuditRefreshSchedulerV1 implements vscode.Disposable {
  private visible = false;
  private lastRefresh = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly refresh: () => void) {}

  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.clearTimer();
    if (visible) this.fire();
  }

  request(): void {
    if (!this.visible || this.timer !== undefined) return;
    const wait = this.lastRefresh + AUDIT_REFRESH_INTERVAL_MS_V1 - Date.now();
    if (wait <= 0) {
      this.fire();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.fire();
    }, wait);
  }

  /** Activity-only updates change nothing the tab reads. */
  requestForOperation(event: { readonly persistenceRelevant: boolean }): void {
    if (event.persistenceRelevant) this.request();
  }

  dispose(): void {
    this.clearTimer();
  }

  private fire(): void {
    this.lastRefresh = Date.now();
    this.refresh();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

async function repositoryOfOpenFolderV1(repository: string): Promise<boolean> {
  const real = async (target: string): Promise<string> => {
    const resolved = await fs.realpath(target).catch(() => path.resolve(target));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const wanted = await real(repository);
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const top = await new Promise<string | undefined>((resolve) => {
      execFile(
        "git",
        ["rev-parse", "--show-toplevel"],
        { cwd: folder.uri.fsPath, encoding: "utf8", windowsHide: true },
        (error, stdout) => resolve(error ? undefined : stdout.trim())
      );
    });
    if (top !== undefined && (await real(top)) === wanted) return true;
  }
  return false;
}

/** The read-only commit page: only a full commit ID, only a repository of an open workspace folder. */
export class AuditCommitContentProviderV1 implements vscode.TextDocumentContentProvider {
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    let request: { sha?: unknown; repository?: unknown };
    try {
      request = JSON.parse(uri.query) as typeof request;
    } catch {
      return "This page's address could not be read.";
    }
    const { sha, repository } = request;
    if (typeof sha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      return "Only a full commit ID can be shown.";
    }
    if (typeof repository !== "string" || !(await repositoryOfOpenFolderV1(repository))) {
      return "That repository isn't part of an open workspace folder.";
    }
    try {
      return await readAuditCommitPageV1(repository, sha);
    } catch (error) {
      return `Git couldn't show this commit: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}
