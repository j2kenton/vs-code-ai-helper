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
  AuditGitPlacesV1,
  AUDIT_AFTER_COMPLETION_V1,
  AUDIT_COMMITS_TOOLTIP_V1,
  AUDIT_MAX_COMMITS_V1,
  AUDIT_NOT_RECORDED_V1,
  AuditCommitsV1,
  AuditRoundFileRefV1,
  AuditRoundV1,
  collectTaskAuditV1,
  readAuditCommitPageV1,
  TaskAuditV1,
} from "../utils/taskAuditV1";
import { PaneFilterV1, toggledChoicesV1 } from "./paneFilterMenuV1";
import { notificationTaskDisplayNameV1 } from "../utils/notificationTaskContextV1";
import { MAX_ROUND_LEDGER_ENTRIES, STAGE_DISPLAY_NAMES, TASK_STATUSES, TaskStage } from "../types/taskProgress";

export const AUDIT_VIEW_ID = "vs-code-ai-helper.auditView";
export const AUDIT_COMMIT_SCHEME_V1 = "ensemble-audit-commit";
const AUDIT_REFRESH_INTERVAL_MS_V1 = 500;
/** How many tasks are read at once when many are open or searched. */
const AUDIT_READS_AT_ONCE_V1 = 4;
/** How long a search waits for every row to be read, and the quiet spell that says they all are. */
const AUDIT_FIND_WAIT_MS_V1 = 10_000;
const AUDIT_QUIET_MS_V1 = 250;
/** Memento key. The hidden statuses are kept, so a status added later is shown. */
export const AUDIT_HIDDEN_STATUSES_KEY_V1 = "ensemble.auditHiddenTaskStatuses";

/**
 * Row icons. None may be an icon that a command uses, or a row looks like a button
 * (`auditViewV1.test.ts` checks this against package.json).
 */
export const AUDIT_ICONS_V1 = {
  currentTask: "circle-filled",
  task: "circle-outline",
  rounds: "layers",
  round: "pulse",
  runFile: "output",
  review: "markdown",
  commit: "git-commit",
  records: "database",
  file: "file",
  // Not "folder": VS Code gives that icon no width when it lines up a row's neighbours, so files shift left.
  folder: "folder-library",
  missing: "circle-slash",
  info: "info",
  problem: "error",
  question: "question",
  line: "dash",
} as const;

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

const RUN_FILE_LABELS_V1: Record<AuditRoundFileRefV1["role"], string> = {
  "run file": "Full record of this round",
  "earlier attempt": "Earlier attempt",
  "earlier version": "Earlier version of the record",
};

const openCommandV1 = (target: string): vscode.Command => ({
  command: "vscode.open",
  title: "Open",
  arguments: [vscode.Uri.file(target)],
});

const statusOfV1 = (task: TaskWithProgress): string => task.progress.status ?? "active";
const statusLabelV1 = (status: string): string => status.charAt(0).toUpperCase() + status.slice(1);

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

const countV1 = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const blockersTextV1 = (blockers: number | undefined): string | undefined =>
  blockers === undefined ? undefined : blockers === 0 ? "no blockers" : countV1(blockers, "blocker");

const joinV1 = (parts: readonly (string | undefined)[], separator: string): string =>
  parts.filter((part): part is string => part !== undefined && part !== "").join(separator);

/** Announced or running: its files and lines aren't missing, there are none yet. */
const isLiveRoundV1 = (round: AuditRoundV1): boolean => round.state === "open" || round.state === "scheduled";

const roundStateV1 = (round: AuditRoundV1): string => (round.state === "open" ? "in progress" : round.state);

/** The round's name, with the stage it ran at when the name alone doesn't say it. */
function roundNameV1(round: AuditRoundV1): string {
  const name = round.label.slice(0, round.label.lastIndexOf(`: ${round.state}`));
  if (round.stage === undefined) return name;
  const stage = STAGE_DISPLAY_NAMES[round.stage];
  if (round.kind === "review") return round.stage === "publish" ? "Publish Review" : stage;
  // The ledger keeps both under one mode, and neither builds anything (see `describeRoundActionV1`).
  if (round.kind === "implementation" && round.stage === "publish") return "Publish Checks or fixes";
  return name === stage ? name : `${name} (${stage.replace(" (Plan)", ", Plan")})`;
}

/** What the round was and how it ended: "High-Level Code Review: 9/10", "Implementation", "Implementation: cancelled". */
function roundTitleV1(round: AuditRoundV1): string {
  if (round.state !== "completed") return `${roundNameV1(round)}: ${roundStateV1(round)}`;
  if (round.kind !== "review") return roundNameV1(round);
  return `${roundNameV1(round)}: ${round.score === undefined ? round.state : `${round.score}/10`}`;
}

/** Everything else that is known about a round, for its tooltip and for the rows inside it. */
function roundDetailsV1(round: AuditRoundV1): readonly (readonly [name: string, value: string])[] {
  const details: (readonly [string, string | undefined])[] = [
    ["Outcome", round.outcomeText],
    ["Model", round.model],
    ["Time taken", round.durationMs === undefined ? undefined : durationTextV1(round.durationMs)],
    ["Lines changed", isLiveRoundV1(round) ? undefined : round.linesText?.replace(/^lines /, "")],
  ];
  return details.filter((detail): detail is readonly [string, string] => detail[1] !== undefined);
}

function roundNodeV1(parentId: string, round: AuditRoundV1): AuditNodeV1 {
  const title = roundTitleV1(round);
  // A row says how the round turned out and when; the rest is one step away, inside it and in its tooltip.
  const result =
    round.kind === "review"
      ? joinV1(
          [
            round.score !== undefined && !title.endsWith("/10") ? `${round.score}/10` : undefined,
            blockersTextV1(round.blockers),
            round.filesText,
          ],
          ", "
        )
      : isLiveRoundV1(round)
        ? undefined
        : round.filesText?.replace(/^(\d+ files?)$/, "$1 changed");
  const description = joinV1([result, round.startedAt === undefined ? undefined : timeTextV1(round.startedAt)], " · ");
  const details = roundDetailsV1(round);
  const tooltip = joinV1(
    [
      title,
      description,
      `Status: ${roundStateV1(round)}`,
      ...details.map(([name, value]) => `${name}: ${value}`),
      round.rejectionReason === undefined ? undefined : `Rejected: ${round.rejectionReason}`,
    ],
    "\n"
  );
  const children = (): Promise<AuditNodeV1[]> => {
    const nodes: AuditNodeV1[] = [];
    if (round.rejectionReason !== undefined) {
      nodes.push({ label: `Rejected: ${round.rejectionReason}`, tooltip: round.rejectionReason, icon: AUDIT_ICONS_V1.problem });
    }
    for (const [name, value] of details) {
      nodes.push({ label: name, description: value, tooltip: `${name}: ${value}`, icon: AUDIT_ICONS_V1.line });
    }
    for (const changed of round.files) {
      nodes.push(
        changed.exists
          ? { label: changed.file, icon: AUDIT_ICONS_V1.file, command: openCommandV1(changed.path) }
          : { label: changed.file, description: "no longer exists", icon: AUDIT_ICONS_V1.missing }
      );
    }
    if (round.reviewFile) {
      nodes.push({
        label: "This stage's latest review",
        description: round.reviewFile.name,
        icon: AUDIT_ICONS_V1.review,
        command: openCommandV1(round.reviewFile.path),
      });
    }
    for (const file of round.runFiles) {
      nodes.push({
        label: RUN_FILE_LABELS_V1[file.role],
        description: joinV1([file.name, file.role === "run file" ? undefined : file.model, file.note], " · "),
        icon: AUDIT_ICONS_V1.runFile,
        command: openCommandV1(file.path),
      });
    }
    if (round.runFiles.length === 0) nodes.push({ label: "No full record found", icon: AUDIT_ICONS_V1.info });
    return Promise.resolve(nodes);
  };
  return {
    id: `${parentId}/${round.key}`,
    label: title,
    description,
    tooltip,
    icon: AUDIT_ICONS_V1.round,
    children,
  };
}

/** A score given to the plan says nothing about the code, so it says so. */
const lastReviewTextV1 = (stage: TaskStage | undefined, score: number): string =>
  `last review ${score}/10${stage?.startsWith("plan") ? " (plan)" : ""}`;

/** "6 rounds, last review 9/10, 1 commit" */
function taskSummaryV1(audit: TaskAuditV1): string {
  const { rounds } = audit;
  const reviewed = rounds.find((round) => round.kind === "review" && round.score !== undefined);
  // A full ledger drops its oldest rounds.
  const isFull = rounds.filter((round) => round.source === "ledger").length >= MAX_ROUND_LEDGER_ENTRIES;
  const { commits, more, explanation } = audit.commits;
  return joinV1(
    [
      rounds.length === 0 ? "No rounds recorded" : `${isFull ? "at least " : ""}${countV1(rounds.length, "round")}`,
      reviewed && lastReviewTextV1(reviewed.stage, reviewed.score!),
      explanation !== undefined
        ? undefined
        : more
          ? `more than ${commits.length} commits`
          : commits.length === 0
            ? "no commits"
            : countV1(commits.length, "commit"),
    ],
    ", "
  );
}

/** The last score in the task's own ledger, which is already in memory: a closed task's files are never read. */
function lastLedgerReviewTextV1(task: TaskWithProgress): string | undefined {
  const scored = (task.progress.roundLedger ?? []).filter(
    (row) => row.mode === "review" && row.outcome?.score !== undefined
  );
  const last = scored.reduce<(typeof scored)[number] | undefined>(
    (latest, row) => (latest === undefined || row.startedAt >= latest.startedAt ? row : latest),
    undefined
  );
  return last && lastReviewTextV1(last.stage, last.outcome!.score!);
}

function commitNodesV1(commits: AuditCommitsV1): AuditNodeV1[] {
  if (commits.explanation !== undefined) return [{ label: commits.explanation, icon: AUDIT_ICONS_V1.info }];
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
    icon: AUDIT_ICONS_V1.commit,
    ...(root === undefined
      ? {}
      : { command: { command: "vscode.open", title: "Open", arguments: [auditCommitUriV1(root, commit.sha)] } }),
  }));
  if (nodes.length === 0) nodes.push({ label: "No commits touch this task's files", icon: AUDIT_ICONS_V1.info });
  if (commits.more) nodes.push({ label: `Only the newest ${AUDIT_MAX_COMMITS_V1} are shown; there are more`, icon: AUDIT_ICONS_V1.info });
  return nodes;
}

const otherRunFileNodesV1 = (files: TaskAuditV1["otherRunFiles"]): AuditNodeV1[] =>
  files.map((file) => ({
    label: file.name,
    ...(file.note !== undefined ? { description: file.note } : {}),
    icon: file.note !== undefined ? AUDIT_ICONS_V1.problem : AUDIT_ICONS_V1.file,
    command: openCommandV1(file.path),
  }));

function recordNodesV1(audit: TaskAuditV1): AuditNodeV1[] {
  const nodes: AuditNodeV1[] = audit.records.map((record) => ({
    label: record.name,
    description: record.holds,
    icon: record.folder ? AUDIT_ICONS_V1.folder : AUDIT_ICONS_V1.file,
    command: record.folder
      ? { command: "revealInExplorer", title: "Show in Explorer", arguments: [vscode.Uri.file(record.path)] }
      : openCommandV1(record.path),
  }));
  if (audit.otherRunFiles.length > 0) {
    nodes.push({
      label: "Other run files",
      description: "not matched to a round",
      icon: AUDIT_ICONS_V1.folder,
      children: () => Promise.resolve(otherRunFileNodesV1(audit.otherRunFiles)),
    });
  }
  nodes.push({
    label: "What isn't recorded",
    icon: AUDIT_ICONS_V1.question,
    children: () =>
      Promise.resolve(AUDIT_NOT_RECORDED_V1.map((line) => ({ label: line, tooltip: line, icon: AUDIT_ICONS_V1.line }))),
  });
  return nodes;
}

/** Lower case, and one kind of slash, so that a path copied on Windows is found. */
const searchableV1 = (text: string): string => text.toLowerCase().replace(/\\/g, "/");

/** Every word must appear, in any order and any case, as in the other panes. */
function hasEveryWordV1(words: readonly string[], ...texts: readonly (string | undefined)[]): boolean {
  const text = searchableV1(texts.filter(Boolean).join("\n"));
  return words.every((word) => text.includes(word));
}

/** How a task's rows are shown. */
interface AuditTaskViewV1 {
  readonly id: string;
  /** Open every section, not only Rounds. */
  readonly sectionsOpen: boolean;
  /** The find box is in use: rounds are open too, and records that every task has are left out. */
  readonly isFinding?: boolean;
  /** Set when a search keeps only some of the task's rows. */
  readonly search?: { readonly words: readonly string[]; readonly taskText: string };
}

/** The name as the row shows it, the folder id, and the status, because the row shows that too. */
const taskTextV1 = (task: TaskWithProgress): string =>
  joinV1(
    [
      notificationTaskDisplayNameV1(task.progress.displayName, task.folderName),
      task.folderName,
      statusLabelV1(statusOfV1(task)),
    ],
    "\n"
  );

/** The parts of a task a search looks through; a round found only by what is inside it is opened. */
function searchRowsV1(
  audit: TaskAuditV1,
  view: AuditTaskViewV1
): { rounds: AuditNodeV1[]; commits: AuditCommitsV1; otherRunFiles: TaskAuditV1["otherRunFiles"] } {
  const roundNodes = audit.rounds.map((round) => roundNodeV1(`${view.id}/rounds`, round));
  if (view.isFinding) {
    const rounds = roundNodes.map((node) => ({ ...node, expanded: true }));
    return { rounds, commits: audit.commits, otherRunFiles: audit.otherRunFiles };
  }
  if (!view.search) return { rounds: roundNodes, commits: audit.commits, otherRunFiles: audit.otherRunFiles };
  const { words, taskText } = view.search;
  const rounds = roundNodes.flatMap((node, index) => {
    const round = audit.rounds[index]!;
    const row = [taskText, node.label, node.description];
    if (hasEveryWordV1(words, ...row)) return [node];
    const inside = [
      ...roundDetailsV1(round).map(([, value]) => value),
      round.rejectionReason,
      ...round.runFiles.flatMap((file) => [file.name, file.model]),
      ...round.files.map((file) => file.file),
    ];
    return hasEveryWordV1(words, ...row, ...inside) ? [{ ...node, expanded: true }] : [];
  });
  const commits = audit.commits.commits.filter((commit) => hasEveryWordV1(words, taskText, commit.subject, commit.sha));
  return {
    rounds,
    commits: { commits, more: false, repositoryRoot: audit.commits.repositoryRoot },
    otherRunFiles: audit.otherRunFiles.filter((file) => hasEveryWordV1(words, taskText, file.name)),
  };
}

function taskDetailNodesV1(audit: TaskAuditV1 | undefined, view: AuditTaskViewV1): AuditNodeV1[] {
  if (!audit) return [{ label: "This task's records could not be read", icon: AUDIT_ICONS_V1.problem }];
  const { rounds, commits, otherRunFiles } = searchRowsV1(audit, view);
  const group = (key: string, label: string, nodes: AuditNodeV1[], extra: Partial<AuditNodeV1> = {}): AuditNodeV1 => ({
    id: `${view.id}/${key}`,
    label,
    expanded: view.sectionsOpen,
    children: () => Promise.resolve(nodes),
    ...extra,
  });
  const groups: (AuditNodeV1 | false)[] = [
    // Counts of a task that a search has cut down would be misread as the task's own.
    !view.search && { label: taskSummaryV1(audit), icon: AUDIT_ICONS_V1.info },
    (!view.search || rounds.length > 0) &&
      group(
        "rounds",
        "Rounds",
        rounds.length > 0 ? rounds : [{ label: "No rounds recorded", icon: AUDIT_ICONS_V1.info }],
        { expanded: true, icon: AUDIT_ICONS_V1.rounds, description: "newest first" }
      ),
    (!view.search || commits.commits.length > 0) &&
      group("commits", "Commits", commitNodesV1(commits), {
        description: "that touch this task's files",
        tooltip: AUDIT_COMMITS_TOOLTIP_V1,
        icon: AUDIT_ICONS_V1.commit,
      }),
    // Every task has the same records, so a search doesn't look through them, only through the run files.
    !view.search &&
      !view.isFinding &&
      group("raw", "Raw files", recordNodesV1(audit), {
        description: "the plan, reviews, chat and logs",
        icon: AUDIT_ICONS_V1.records,
      }),
    (view.search !== undefined || view.isFinding === true) &&
      otherRunFiles.length > 0 &&
      group("other", "Other run files", otherRunFileNodesV1(otherRunFiles), { icon: AUDIT_ICONS_V1.folder }),
  ];
  return groups.filter((node): node is AuditNodeV1 => node !== false);
}

export class AuditTreeProviderV1 implements vscode.TreeDataProvider<AuditNodeV1>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<AuditNodeV1 | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private readonly _onDidLoad = new vscode.EventEmitter<void>();
  /** Fires when the task list has been worked out, so the line above it can be updated. */
  readonly onDidLoad = this._onDidLoad.event;

  private hiddenStatuses: ReadonlySet<string>;
  /** What the filter menu needs (paneFilterMenuV1.ts). */
  readonly filterMenu: PaneFilterV1 = {
    isShown: (status) => !this.hiddenStatuses.has(status),
    isNarrowed: () => this.hiddenStatuses.size > 0,
    toggle: (status) => {
      const shown = TASK_STATUSES.filter((each) => !this.hiddenStatuses.has(each));
      return this.showStatuses(toggledChoicesV1(shown, status, TASK_STATUSES));
    },
  };
  /** Session-only, as in the other panes. */
  private searchQuery = "";
  private allExpanded = false;
  /** Tasks opened because they became current, as in Tasks, and what makes each a new row then. */
  private readonly openedAsCurrent = new Map<string, number>();
  private lastCurrent: string | undefined;
  /** Rows the user opened or closed, by ID. VS Code forgets this for a row that a search or filter takes away. */
  private readonly toggled = new Map<string, boolean>();
  // VS Code remembers whether a row is open by its ID, so new IDs are what make it use the state given here.
  private epoch = 0;
  /**
   * As in Tasks, a search leaves every row's open state alone. Only a task cut down to its matching rows is a new
   * row, opened to show them; this names that search's rows.
   */
  private searchCount = 0;
  private searchCollapsed = false;
  /** Whether the search cut down, and so opened, every task it found: there is nothing left to expand. */
  private searchOpenedAll = false;
  /** Set while the find box searches the list: which search this is. See `setFinding`. */
  private finding: number | undefined;
  private findCount = 0;
  private counts: { readonly matched: number; readonly total: number } | undefined;
  private loads = 0;
  private places = new AuditGitPlacesV1();
  private reading = 0;
  /** Calls of `getChildren` that haven't returned, and when the last one did. */
  private loading = 0;
  private lastLoaded = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly inventory: AuditInventoryV1,
    private readonly currentTask: { get(): string | undefined },
    private readonly state?: vscode.Memento
  ) {
    const saved = state?.get<unknown>(AUDIT_HIDDEN_STATUSES_KEY_V1);
    this.hiddenStatuses = new Set(Array.isArray(saved) ? TASK_STATUSES.filter((status) => saved.includes(status)) : []);
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }

  isAllExpanded(): boolean {
    return this.finding !== undefined || this.allExpanded || (this.searchQuery !== "" && this.searchOpenedAll);
  }

  /** Opens every task and its sections, or closes every task. A round's own files stay closed. */
  setAllExpanded(expanded: boolean): void {
    this.finding = undefined;
    this.allExpanded = expanded;
    this.openedAsCurrent.clear();
    this.searchCollapsed = !expanded;
    this.searchOpenedAll = false;
    this.toggled.clear();
    this.epoch += 1;
    this.refresh();
  }

  /** Called when the user opens or closes a row. */
  notifyToggled(node: AuditNodeV1, expanded: boolean): void {
    if (node.id !== undefined) this.toggled.set(node.id, expanded);
  }

  getSearchQuery(): string {
    return this.searchQuery;
  }

  isFinding(): boolean {
    return this.finding !== undefined;
  }

  /**
   * VS Code's find box sees only the labels of rows that are loaded, so while it is in use every row down to a
   * round's files is open, and a row's grey text is part of its label. The rows have IDs of their own then, so
   * the user's own open and closed rows come back as they were.
   */
  setFinding(on: boolean): void {
    if (on === this.isFinding()) return;
    this.searchQuery = "";
    this.searchOpenedAll = false;
    this.finding = on ? (this.findCount += 1) : undefined;
    this.refresh();
  }

  setSearchQuery(query: string): void {
    this.finding = undefined;
    this.searchQuery = query.trim();
    this.searchCount += 1;
    this.searchCollapsed = false;
    this.searchOpenedAll = false;
    this.counts = undefined;
    this.refresh();
  }

  async chooseStatusFilter(): Promise<void> {
    const tasks = this.inventory.getTasks();
    const picked = await vscode.window.showQuickPick(
      TASK_STATUSES.map((status) => {
        const count = tasks.filter((task) => statusOfV1(task) === status).length;
        return {
          label: statusLabelV1(status),
          description: `${count} task${count === 1 ? "" : "s"}`,
          picked: !this.hiddenStatuses.has(status),
          status,
        };
      }),
      { canPickMany: true, title: "Filter audit by task status", placeHolder: "Select the task statuses to show" }
    );
    if (!picked) return;
    // Nothing chosen means everything, as in Notifications and Chat With AI.
    await this.showStatuses(new Set(picked.length === 0 ? TASK_STATUSES : picked.map((item) => item.status)));
  }

  async resetStatusFilter(): Promise<void> {
    await this.showStatuses(new Set(TASK_STATUSES));
  }

  private async showStatuses(shown: ReadonlySet<string>): Promise<void> {
    this.hiddenStatuses = new Set(TASK_STATUSES.filter((status) => !shown.has(status)));
    this.refresh();
    await this.state?.update(AUDIT_HIDDEN_STATUSES_KEY_V1, [...this.hiddenStatuses]);
  }

  /** The line above the list, so that a search or filter never looks like missing tasks. */
  getBanner(): string | undefined {
    const statuses =
      this.hiddenStatuses.size === 0
        ? undefined
        : TASK_STATUSES.filter((status) => !this.hiddenStatuses.has(status)).map(statusLabelV1).join(", ");
    if (this.isFinding()) {
      const opened = "Every row is open to be searched. Clear Audit Search, above, puts them back.";
      return statuses === undefined ? opened : `${opened} Showing: ${statuses}.`;
    }
    if (!this.searchQuery && statuses === undefined) return undefined;
    const on = this.searchQuery
      ? `Search: '${this.searchQuery}'${statuses === undefined ? "" : ` in ${statuses}`}`
      : `Showing: ${statuses}`;
    return this.counts ? `${on} — ${this.counts.matched} of ${this.counts.total} tasks` : `${on}…`;
  }

  getTreeItem(node: AuditNodeV1): vscode.TreeItem {
    const state = !node.children
      ? vscode.TreeItemCollapsibleState.None
      : ((node.id === undefined ? undefined : this.toggled.get(node.id)) ?? node.expanded)
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
    const isOneText = this.isFinding() && !!node.description;
    const item = new vscode.TreeItem(isOneText ? `${node.label} · ${node.description}` : node.label, state);
    if (node.id !== undefined) item.id = node.id;
    if (node.description !== undefined && !isOneText) item.description = node.description;
    if (node.tooltip !== undefined) item.tooltip = node.tooltip;
    if (node.icon !== undefined) item.iconPath = new vscode.ThemeIcon(node.icon);
    if (node.command !== undefined) item.command = node.command;
    return item;
  }

  async getChildren(node?: AuditNodeV1): Promise<AuditNodeV1[]> {
    this.loading += 1;
    try {
      return await this.readChildren(node);
    } finally {
      this.loading -= 1;
      this.lastLoaded = Date.now();
    }
  }

  /** Resolves once VS Code has asked for every open row and got it, or after `limitMs`. */
  async whenLoaded(limitMs = AUDIT_FIND_WAIT_MS_V1): Promise<void> {
    const start = Date.now();
    this.lastLoaded = start;
    // VS Code asks for a row's inside only after it has the row, so a short quiet spell is what "done" looks like.
    while (this.loading > 0 || Date.now() - this.lastLoaded < AUDIT_QUIET_MS_V1) {
      if (Date.now() - start > limitMs) return;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
  }

  private async readChildren(node?: AuditNodeV1): Promise<AuditNodeV1[]> {
    if (node) return [...((await node.children?.()) ?? [])];
    this.places = new AuditGitPlacesV1();
    const load = ++this.loads;
    const all = [...this.inventory.getTasks()].sort(
      (a, b) =>
        (b.progress.createdAt ?? "").localeCompare(a.progress.createdAt ?? "") ||
        b.folderName.localeCompare(a.folderName, undefined, { numeric: true })
    );
    const tasks = all.filter((task) => !this.hiddenStatuses.has(statusOfV1(task)));
    const current = this.currentTask.get();
    if (current !== this.lastCurrent) {
      this.lastCurrent = current;
      if (current !== undefined && !this.isTaskOpen(current)) this.openedAsCurrent.set(current, load);
    }
    const query = this.searchQuery;
    const words = searchableV1(query).split(/\s+/).filter((word) => word.length > 0);
    const found = query
      ? (await Promise.all(tasks.map((task) => this.searchedTaskNode(task, words)))).filter(
          (result): result is { node: AuditNodeV1; isCut: boolean } => result !== undefined
        )
      : [];
    const nodes = query ? found.map((result) => result.node) : tasks.map((task) => this.taskNode(task));
    // A slower, older load must not put its count over a newer one's.
    if (load === this.loads) {
      this.counts = { matched: nodes.length, total: query ? tasks.length : all.length };
      this.searchOpenedAll = found.length > 0 && found.every((result) => result.isCut) && !this.searchCollapsed;
      this._onDidLoad.fire();
    }
    if (nodes.length > 0) return nodes;
    if (all.length === 0) return [{ label: "No tasks yet", icon: AUDIT_ICONS_V1.info }];
    if (tasks.length === 0) {
      return [
        {
          label: "No matching tasks",
          description: "Click to show every status.",
          icon: AUDIT_ICONS_V1.info,
          command: { command: "vs-code-ai-helper.resetAuditStatusFilter", title: "Reset Audit Status Filter" },
        },
      ];
    }
    return [
      {
        label: `Nothing matches '${query}'`,
        description: "Click to clear the search.",
        icon: AUDIT_ICONS_V1.info,
        command: { command: "vs-code-ai-helper.clearAuditSearch", title: "Clear Audit Search" },
      },
    ];
  }

  dispose(): void {
    this._onDidChangeTreeData.dispose();
    this._onDidLoad.dispose();
  }

  private taskRowId(canonicalId: string): string {
    const opened = this.openedAsCurrent.get(canonicalId);
    return `audit:${canonicalId}${opened === undefined ? "" : `:current${opened}`}${this.epoch > 0 ? `:${this.epoch}` : ""}`;
  }

  private isTaskOpen(canonicalId: string): boolean {
    return (
      this.toggled.get(this.taskRowId(canonicalId)) ?? (this.allExpanded || this.openedAsCurrent.has(canonicalId))
    );
  }

  private taskNode(
    task: TaskWithProgress,
    found?: { readonly audit: TaskAuditV1; readonly search: AuditTaskViewV1["search"] }
  ): AuditNodeV1 {
    const isCurrent = task.canonicalId === this.currentTask.get();
    const isFinding = this.isFinding();
    const id =
      this.taskRowId(task.canonicalId) +
      (found ? `:found${this.searchCount}` : isFinding ? `:find${this.finding}` : "");
    const view: AuditTaskViewV1 = {
      id,
      sectionsOpen: this.allExpanded || found !== undefined || isFinding,
      isFinding,
      ...(found ? { search: found.search } : {}),
    };
    const description = joinV1(
      [isCurrent ? "current" : undefined, statusLabelV1(statusOfV1(task)), lastLedgerReviewTextV1(task)],
      " · "
    );
    return {
      id,
      label: notificationTaskDisplayNameV1(task.progress.displayName, task.folderName),
      description,
      tooltip: joinV1([task.progress.displayName, description, `Folder: ${task.folderName}`], "\n"),
      icon: isCurrent ? AUDIT_ICONS_V1.currentTask : AUDIT_ICONS_V1.task,
      expanded: found ? !this.searchCollapsed : isFinding || this.isTaskOpen(task.canonicalId),
      // A task's details are read only when it is opened, unless the search has already read them.
      children: async () => taskDetailNodesV1(found ? found.audit : await this.readTask(task), view),
    };
  }

  /** A task found by its own name keeps all its rows; otherwise only the rows that match are kept. */
  private async searchedTaskNode(
    task: TaskWithProgress,
    words: readonly string[]
  ): Promise<{ node: AuditNodeV1; isCut: boolean } | undefined> {
    const taskText = taskTextV1(task);
    if (hasEveryWordV1(words, taskText)) return { node: this.taskNode(task), isCut: false };
    const audit = await this.readTask(task);
    if (!audit) return undefined;
    const search = { words, taskText };
    const rows = searchRowsV1(audit, { id: "", sectionsOpen: true, search });
    if (rows.rounds.length + rows.commits.commits.length + rows.otherRunFiles.length === 0) return undefined;
    return { node: this.taskNode(task, { audit, search }), isCut: true };
  }

  private async readTask(task: TaskWithProgress): Promise<TaskAuditV1 | undefined> {
    if (this.reading >= AUDIT_READS_AT_ONCE_V1) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.reading += 1;
    try {
      return await collectTaskAuditV1({
        taskFolderPath: task.taskFolderPath,
        progress: task.progress,
        workspaceRoot:
          task.workspaceFolder?.fsPath ??
          task.progress.ownership?.workspaceRoot ??
          path.dirname(path.dirname(task.taskFolderPath)),
        places: this.places,
      });
    } catch (error) {
      console.warn("Could not read the task's records:", error);
      return undefined;
    } finally {
      // A waiting read takes this one's place, so the count changes only when nothing waits.
      const next = this.waiting.shift();
      if (next) next();
      else this.reading -= 1;
    }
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
