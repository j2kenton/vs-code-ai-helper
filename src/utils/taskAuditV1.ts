/**
 * What the Audit tab shows for a task: its rounds, the commits that touch their files, and the records that
 * already exist. Everything here only reads.
 */

import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as vscode from "vscode";
import { CHAT_HISTORY_FILENAME } from "./chatHistoryConstants";
import { completedRoundAttributionV1 } from "./completedRoundAttributionV1";
import { parseRoundLineCountV1, RoundLineCountV1 } from "./roundLineCountV1";
import { readTaskImplementationBaselineShaV1 } from "./taskImplementationBaselineV1";
import {
  IMPLEMENTATION_FILENAME,
  LEGACY_IMPLEMENTATION_FILENAME,
  LOW_LEVEL_PLAN_FILENAME,
  MAX_ROUND_LEDGER_ENTRIES,
  PLAN_FILENAME,
  RoundLedgerEntryV1,
  RUNS_DIRNAME,
  STAGE_ARTIFACT_FILENAMES,
  STAGE_DISPLAY_NAMES,
  TASK_FILENAME,
  TASK_PROGRESS_FILENAME,
  TaskProgress,
  TaskStage,
} from "../types/taskProgress";

export const AUDIT_COMPLETION_GRACE_MS_V1 = 10 * 60 * 1000;
export const AUDIT_MAX_COMMITS_V1 = 100;
export const AUDIT_MAX_RUN_FILE_BYTES_V1 = 2 * 1024 * 1024;
export const AUDIT_MAX_COMMIT_PAGE_BYTES_V1 = 1024 * 1024;
export const AUDIT_COMMITS_LABEL_V1 = "Commits that touch this task's files";
export const AUDIT_COMMITS_TOOLTIP_V1 =
  "Worked out from git on the current branch. Another task's commit can appear if it touched the same files, " +
  "and commits more than ten minutes after completion aren't listed.";
export const AUDIT_AFTER_COMPLETION_V1 = "after the task was completed";

export interface AuditFileRefV1 {
  readonly name: string;
  readonly path: string;
}

export interface AuditRoundFileRefV1 extends AuditFileRefV1 {
  readonly role: "run file" | "earlier attempt" | "earlier version";
  readonly model?: string;
  readonly note?: string;
}

export interface AuditChangedFileV1 {
  readonly file: string;
  readonly path: string;
  readonly exists: boolean;
}

export interface AuditRoundV1 {
  readonly key: string;
  readonly source: "ledger" | "fix" | "resumed";
  /** "Apply Review: completed" */
  readonly label: string;
  readonly stage?: TaskStage;
  readonly kind: string;
  readonly state: string;
  readonly startedAt?: number;
  readonly durationMs?: number;
  readonly model?: string;
  readonly files: readonly AuditChangedFileV1[];
  /** "3 files", "files changed: unknown", or nothing for a review that changed none. */
  readonly filesText?: string;
  /** "+12 -3, tests +40 -0" or "lines not recorded"; nothing for a review. */
  readonly linesText?: string;
  readonly lines?: RoundLineCountV1;
  readonly score?: number;
  readonly blockers?: number;
  readonly rejectionReason?: string;
  readonly outcomeText?: string;
  readonly runFiles: readonly AuditRoundFileRefV1[];
  readonly reviewFile?: AuditFileRefV1;
}

export interface AuditCommitV1 {
  readonly sha: string;
  readonly committedAt: number;
  readonly subject: string;
  readonly afterCompletion: boolean;
}

export interface AuditCommitsV1 {
  readonly commits: readonly AuditCommitV1[];
  readonly more: boolean;
  /** Set when there is no starting commit or git can't answer. */
  readonly explanation?: string;
  readonly repositoryRoot?: string;
}

export interface AuditRecordV1 extends AuditFileRefV1 {
  readonly holds: string;
  readonly folder: boolean;
}

export interface TaskAuditV1 {
  readonly rounds: readonly AuditRoundV1[];
  readonly otherRunFiles: readonly (AuditFileRefV1 & { readonly note?: string })[];
  readonly commits: AuditCommitsV1;
  readonly records: readonly AuditRecordV1[];
}

export interface TaskAuditInputV1 {
  readonly taskFolderPath: string;
  readonly progress: TaskProgress;
  readonly workspaceRoot: string;
  /** Shared by tasks read together, so that they ask git once where they are. */
  readonly places?: AuditGitPlacesV1;
}

interface ParsedRunFileV1 {
  readonly heading: string;
  readonly ids: readonly string[];
  readonly operationId?: string;
  readonly model?: string;
  readonly hasOutcome: boolean;
  readonly outcome?: string;
  readonly result?: string;
  readonly files?: readonly string[];
  readonly lines?: RoundLineCountV1;
  readonly capturedAt?: number;
}

interface RunFileV1 extends AuditFileRefV1 {
  readonly number: number;
  readonly mtimeMs: number;
  readonly parsed?: ParsedRunFileV1;
  /** Why it was not read. */
  readonly note?: string;
}

const NO_FILES_V1 = new Set(["_none recorded_", "_no files changed_", "none reported"]);

/** Both file-list shapes: one `- ` line per file, or a fix round's comma-separated line. */
export function parseRunFileListV1(text: string): string[] | undefined {
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trimEnd();
    if (line.startsWith("Changed files: ")) {
      const rest = line.slice("Changed files: ".length).trim();
      return NO_FILES_V1.has(rest) ? [] : rest.split(", ").map((file) => file.trim()).filter(Boolean);
    }
    if (line === "_no files changed_") return [];
    if (line === "Files changed:") {
      const files: string[] = [];
      for (let next = index + 1; next < lines.length && lines[next]!.trim() !== ""; next += 1) {
        const item = lines[next]!.trimEnd();
        if (item.startsWith("- ") && !NO_FILES_V1.has(item.slice(2))) files.push(item.slice(2));
      }
      return files;
    }
  }
  return undefined;
}

export function parseRunFileV1(text: string): ParsedRunFileV1 {
  const content = text.replace(/\r\n/g, "\n");
  const heading = /^# (.+)$/m.exec(content)?.[1]?.trim() ?? "";
  // Below the file list is the model's own account, which may quote another round's lines.
  const header = content.split("\nFiles changed:\n")[0]!;
  const ids = [...header.matchAll(/^(?:Round ID|Prompt Round ID|Review round): (\S+)\s*$/gm)].map((m) => m[1]!);
  const operationId = /^(?:- )?Operation: (\S+?)\.?(?:\s|$)/m.exec(header)?.[1];
  const model =
    /^Provider: (.+)$/m.exec(header)?.[1]?.trim() ??
    /^Dispatch started with (.+?)\.?$/m.exec(header)?.[1]?.trim();
  const terminalAt = content.indexOf("\n## Terminal outcome\n");
  const isFix = heading === "Fix Linting & Code Errors";
  // A fix that called no model has no "Terminal outcome" section: the whole file is its outcome.
  const body = isFix && terminalAt >= 0 ? content.slice(terminalAt) : content;
  const outcome = isFix ? /^Outcome: (.+)$/m.exec(body)?.[1]?.trim() : undefined;
  const captured = /^Captured: (\S+)/m.exec(content)?.[1];
  const capturedAt = captured === undefined ? NaN : Date.parse(captured);
  return {
    heading,
    ids,
    ...(operationId !== undefined ? { operationId } : {}),
    ...(model !== undefined ? { model } : {}),
    hasOutcome: terminalAt >= 0 || outcome !== undefined,
    ...(outcome !== undefined ? { outcome } : {}),
    result: /^Result: (.+)$/m.exec(content)?.[1]?.trim(),
    files: parseRunFileListV1(body),
    lines: parseRoundLineCountV1(body),
    ...(Number.isNaN(capturedAt) ? {} : { capturedAt }),
  };
}

const runFileCacheV1 = new Map<string, { size: number; mtimeMs: number; parsed: ParsedRunFileV1 }>();

async function readRunFilesV1(taskFolderPath: string): Promise<RunFileV1[]> {
  const runs = path.join(taskFolderPath, RUNS_DIRNAME);
  let names: string[];
  try {
    names = await fs.readdir(runs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    return [{ name: RUNS_DIRNAME, path: runs, number: 0, mtimeMs: 0, note: "could not be read" }];
  }
  const files: RunFileV1[] = [];
  for (const name of names.sort()) {
    const filePath = path.join(runs, name);
    const numbered = /^(\d+)-.*\.md$/.exec(name);
    const base = { name, path: filePath, number: numbered ? Number(numbered[1]) : 0 };
    try {
      const stat = await fs.stat(filePath);
      // Only NNN-*.md files are records of a round; the rest are listed, never parsed.
      if (!numbered) {
        files.push({ ...base, mtimeMs: stat.mtimeMs });
      } else if (stat.size > AUDIT_MAX_RUN_FILE_BYTES_V1) {
        files.push({ ...base, mtimeMs: stat.mtimeMs, note: "over 2 MB, not read" });
      } else {
        let cached = runFileCacheV1.get(filePath);
        if (!cached || cached.size !== stat.size || cached.mtimeMs !== stat.mtimeMs) {
          cached = { size: stat.size, mtimeMs: stat.mtimeMs, parsed: parseRunFileV1(await fs.readFile(filePath, "utf8")) };
          runFileCacheV1.set(filePath, cached);
        }
        files.push({ ...base, mtimeMs: stat.mtimeMs, parsed: cached.parsed });
      }
    } catch {
      files.push({ ...base, mtimeMs: 0, note: "could not be read" });
    }
  }
  return files;
}

async function pathExistsV1(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function changedFilesV1(workspaceRoot: string, files: readonly string[]): Promise<AuditChangedFileV1[]> {
  return Promise.all(
    files.map(async (file) => {
      const absolute = path.resolve(workspaceRoot, file);
      const relative = path.relative(workspaceRoot, absolute);
      const inside = !relative.startsWith("..") && !path.isAbsolute(relative);
      return {
        file: inside ? relative.replace(/\\/g, "/") : file,
        path: absolute,
        exists: await pathExistsV1(absolute),
      };
    })
  );
}

const countTextV1 = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;

function filesTextV1(count: number, state: string): string {
  return /^(cancelled|interrupted)/.test(state)
    ? `${countTextV1(count)}, may include earlier changes`
    : countTextV1(count);
}

export function describeAuditLinesV1(lines: RoundLineCountV1 | undefined): string {
  if (!lines) return "lines not recorded";
  if (!lines.counted) return `lines not counted (${lines.reason})`;
  const totals = (value: { added: number; removed: number }): string => `+${value.added} -${value.removed}`;
  return (
    `code ${totals(lines.production)}, tests ${totals(lines.tests)}` +
    (lines.docs.added > 0 || lines.docs.removed > 0 ? `, docs ${totals(lines.docs)}` : "") +
    (lines.binaryFiles > 0 ? `, ${lines.binaryFiles} binary` : "")
  );
}

const KIND_LABELS_V1: Record<string, string> = {
  implementation: "Implementation",
  "apply-review": "Apply Review",
  continuation: "Continuation",
  review: "Review",
};

const RESUMED_LABELS_V1: Record<string, string> = {
  "applyReviewEdit.v1": "Resumed Apply Review",
  "implementation.v1": "Resumed Implementation",
  "lint.v1": "Resumed Linting Fix",
};

const fileRefV1 = (
  file: RunFileV1,
  role: AuditRoundFileRefV1["role"]
): AuditRoundFileRefV1 => ({
  name: file.name,
  path: file.path,
  role,
  ...(file.parsed?.model !== undefined ? { model: file.parsed.model } : {}),
  ...(file.note !== undefined ? { note: file.note } : {}),
});

const isPreviousVersionV1 = (file: RunFileV1): boolean => file.name.endsWith("_prev.md");

/** The newest current file leads; `X_prev.md` is an earlier version, any other match an earlier attempt. */
function roundFileRefsV1(files: readonly RunFileV1[], primary: RunFileV1 | undefined): AuditRoundFileRefV1[] {
  const rest = files.filter((file) => file !== primary).sort((a, b) => b.number - a.number);
  return [
    ...(primary ? [fileRefV1(primary, "run file")] : []),
    ...rest.map((file) => fileRefV1(file, isPreviousVersionV1(file) ? "earlier version" : "earlier attempt")),
  ];
}

function ledgerModelV1(
  input: TaskAuditInputV1,
  row: RoundLedgerEntryV1,
  primary: RunFileV1 | undefined
): string | undefined {
  if (primary?.parsed?.model !== undefined) return primary.parsed.model;
  if (!row.attemptIds?.length) return undefined;
  const recorded = completedRoundAttributionV1(input.progress, row.stage, row.attemptIds);
  if (!recorded) return undefined;
  return recorded.providerLabel ? `${recorded.providerLabel} (${recorded.modelId})` : recorded.modelId;
}

async function ledgerRoundV1(
  input: TaskAuditInputV1,
  row: RoundLedgerEntryV1,
  matched: readonly RunFileV1[]
): Promise<AuditRoundV1> {
  const current = matched.filter((file) => !isPreviousVersionV1(file));
  const primary = [...(current.length > 0 ? current : matched)].sort((a, b) => b.number - a.number)[0];
  const isReview = row.mode === "review";
  const listed = row.outcome?.filesChanged;
  const files = await changedFilesV1(input.workspaceRoot, listed ?? []);
  let filesText: string | undefined;
  if (row.outcome?.filesChangedUnknown && !listed?.length) {
    filesText = "files changed: unknown";
  } else if (listed && (!isReview || listed.length > 0)) {
    filesText = filesTextV1(listed.length, row.state);
  } else if (!listed && !isReview) {
    filesText = "files changed: not recorded";
  }
  const startedAt = Date.parse(row.startedAt);
  const endedAt = row.endedAt === undefined ? NaN : Date.parse(row.endedAt);
  const blockers =
    row.outcome?.reviewerBlockers === undefined && row.outcome?.mechanicalBlockers === undefined
      ? undefined
      : (row.outcome.reviewerBlockers ?? 0) + (row.outcome.mechanicalBlockers ?? 0);
  const artifact = isReview ? STAGE_ARTIFACT_FILENAMES[row.stage] : undefined;
  const artifactPath = artifact ? path.join(input.taskFolderPath, artifact) : undefined;
  const model = ledgerModelV1(input, row, primary);
  const lines = isReview ? undefined : primary?.parsed?.lines;
  return {
    key: row.roundId,
    source: "ledger",
    // The ledger records writing the plan as an implementation round.
    label: `${row.stage === "plan" && row.mode === "implementation" ? "Plan" : (KIND_LABELS_V1[row.mode] ?? row.mode)}: ${row.state}`,
    stage: row.stage,
    kind: row.mode,
    state: row.state,
    ...(Number.isNaN(startedAt) ? {} : { startedAt }),
    ...(Number.isNaN(startedAt) || Number.isNaN(endedAt) ? {} : { durationMs: endedAt - startedAt }),
    ...(model !== undefined ? { model } : {}),
    files,
    ...(filesText !== undefined ? { filesText } : {}),
    ...(isReview ? {} : { linesText: describeAuditLinesV1(lines) }),
    ...(lines !== undefined ? { lines } : {}),
    ...(row.outcome?.score !== undefined ? { score: row.outcome.score } : {}),
    ...(blockers !== undefined ? { blockers } : {}),
    ...(row.outcome?.rejectionReason !== undefined ? { rejectionReason: row.outcome.rejectionReason } : {}),
    runFiles: roundFileRefsV1(matched, primary),
    ...(artifact && artifactPath && (await pathExistsV1(artifactPath))
      ? { reviewFile: { name: artifact, path: artifactPath } }
      : {}),
  };
}

/** A round with no ledger row: a fix (every model it tried) or a resumed round. */
async function fileRoundV1(
  input: TaskAuditInputV1,
  source: "fix" | "resumed",
  group: readonly RunFileV1[]
): Promise<AuditRoundV1> {
  const newestFirst = [...group].sort((a, b) => b.number - a.number);
  const current = newestFirst.filter((file) => !isPreviousVersionV1(file));
  const primary = current.find((file) => file.parsed?.hasOutcome) ?? current[0] ?? newestFirst[0]!;
  const parsed = primary.parsed!;
  let state: string;
  let kind: string;
  let label: string;
  if (source === "fix") {
    state = parsed.outcome?.split(":")[0]?.trim() || "no outcome recorded";
    kind = "fix";
    label = `Fix Linting & Code Errors: ${state}`;
  } else {
    const actionKey = parsed.heading.replace(/^Resumed /, "").replace(/ run$/, "");
    state = parsed.result ?? "no outcome recorded";
    kind = "resumed";
    label = `${RESUMED_LABELS_V1[actionKey] ?? `Resumed ${actionKey}`}: ${state}`;
  }
  const files = await changedFilesV1(input.workspaceRoot, parsed.files ?? []);
  const captured = group.map((file) => file.parsed?.capturedAt).filter((at): at is number => at !== undefined);
  const startedAt = captured.length > 0 ? Math.min(...captured) : primary.mtimeMs;
  return {
    key: primary.name,
    source,
    label,
    kind,
    state,
    startedAt,
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    files,
    filesText: parsed.files ? filesTextV1(files.length, state) : "files changed: not recorded",
    linesText: describeAuditLinesV1(parsed.lines),
    ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}),
    ...(parsed.outcome !== undefined ? { outcomeText: parsed.outcome } : {}),
    runFiles: roundFileRefsV1(group, primary),
  };
}

async function collectRoundsV1(
  input: TaskAuditInputV1,
  runFiles: readonly RunFileV1[]
): Promise<{ rounds: AuditRoundV1[]; unmatched: RunFileV1[] }> {
  const rows = input.progress.roundLedger ?? [];
  const byRow = new Map<RoundLedgerEntryV1, RunFileV1[]>();
  const fileRounds = new Map<string, { source: "fix" | "resumed"; files: RunFileV1[] }>();
  const addToGroup = (key: string, source: "fix" | "resumed", file: RunFileV1): void => {
    const group = fileRounds.get(key) ?? { source, files: [] };
    group.files.push(file);
    fileRounds.set(key, group);
  };
  const rowFor = (parsed: ParsedRunFileV1): RoundLedgerEntryV1 | undefined => {
    const matches = (row: RoundLedgerEntryV1, id: string): boolean =>
      row.roundId === id || row.attemptIds?.includes(id) === true || row.operationId === id;
    // The round's own identity first; an operation can span more than one round.
    for (const id of [...parsed.ids, ...(parsed.operationId !== undefined ? [parsed.operationId] : [])]) {
      const row = rows.find((candidate) => matches(candidate, id));
      if (row) return row;
    }
    return undefined;
  };

  // `X_prev.md` follows `X.md`, whatever its own text can be matched on.
  const current = runFiles.filter((file) => !isPreviousVersionV1(file));
  const previous = runFiles.filter(isPreviousVersionV1);
  const placed = new Map<string, RunFileV1[]>();
  const unmatched: RunFileV1[] = [];
  for (const file of current) {
    const parsed = file.parsed;
    if (!parsed) {
      unmatched.push(file);
      continue;
    }
    if (parsed.heading === "Fix Linting & Code Errors") {
      const key = parsed.operationId !== undefined ? `fix:${parsed.operationId}` : `fix-file:${file.name}`;
      addToGroup(key, "fix", file);
      placed.set(file.name, fileRounds.get(key)!.files);
      continue;
    }
    const row = rowFor(parsed);
    if (row) {
      const files = byRow.get(row) ?? [];
      files.push(file);
      byRow.set(row, files);
      placed.set(file.name, files);
    } else if (/^Resumed .+ run$/.test(parsed.heading)) {
      addToGroup(`resumed:${file.name}`, "resumed", file);
      placed.set(file.name, fileRounds.get(`resumed:${file.name}`)!.files);
    } else {
      unmatched.push(file);
    }
  }
  for (const file of previous) {
    const group = placed.get(file.name.replace(/_prev\.md$/, ".md"));
    const row = !group && file.parsed ? rowFor(file.parsed) : undefined;
    if (group) group.push(file);
    else if (row) byRow.set(row, [...(byRow.get(row) ?? []), file]);
    else unmatched.push(file);
  }

  const rounds = [
    ...(await Promise.all(rows.map((row) => ledgerRoundV1(input, row, byRow.get(row) ?? [])))),
    ...(await Promise.all([...fileRounds.values()].map((group) => fileRoundV1(input, group.source, group.files)))),
  ];
  rounds.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return { rounds, unmatched };
}

function gitV1(cwd: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 15_000,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
  });
}

interface AuditGitPlaceV1 {
  readonly repositoryRoot: string;
  readonly prefix: string;
  readonly head: string;
}

/** Where each workspace folder sits in its repository, and its HEAD; asked again after a second. */
export class AuditGitPlacesV1 {
  private readonly places = new Map<string, { at: number; place: Promise<AuditGitPlaceV1> }>();

  get(workspaceRoot: string): Promise<AuditGitPlaceV1> {
    const known = this.places.get(workspaceRoot);
    if (known && Date.now() - known.at < 1000) return known.place;
    const place = gitV1(workspaceRoot, ["rev-parse", "--show-toplevel", "--show-prefix", "HEAD"]).then((text) => {
      const [repositoryRoot = "", prefix = "", head = ""] = text.split(/\r?\n/);
      return { repositoryRoot, prefix, head };
    });
    this.places.set(workspaceRoot, { at: Date.now(), place });
    return place;
  }
}

/** Between two fixed commits the answer never changes, so an open tab runs `git log` only when HEAD moves. */
const commitsCacheV1 = new Map<string, AuditCommitsV1>();
const COMMITS_CACHE_SIZE_V1 = 500;

export async function collectAuditCommitsV1(
  input: TaskAuditInputV1,
  rounds: readonly AuditRoundV1[]
): Promise<AuditCommitsV1> {
  const explain = (explanation: string): AuditCommitsV1 => ({ commits: [], more: false, explanation });
  let baseline: string | undefined;
  try {
    baseline = await readTaskImplementationBaselineShaV1(vscode.Uri.file(input.taskFolderPath));
  } catch {
    baseline = undefined;
  }
  if (baseline === undefined || !/^[0-9a-f]{7,64}$/.test(baseline)) {
    return explain("No starting commit was recorded for this task, so commits can't be listed");
  }
  const taskFiles = new Set(
    rounds
      .filter((round) => !/^(cancelled|interrupted)/.test(round.state))
      .flatMap((round) => round.files.map((file) => file.file))
  );
  const completedAt =
    input.progress.status === "completed" && input.progress.completedAt !== undefined
      ? Date.parse(input.progress.completedAt)
      : NaN;
  let place: AuditGitPlaceV1;
  let cacheKey: string;
  let log: string;
  try {
    place = await (input.places ?? new AuditGitPlacesV1()).get(input.workspaceRoot);
    cacheKey = JSON.stringify([place, baseline, completedAt, [...taskFiles].sort()]);
    const cached = commitsCacheV1.get(cacheKey);
    if (cached) return cached;
    log = await gitV1(input.workspaceRoot, [
      "-c",
      "core.quotePath=false",
      "log",
      "--no-show-signature",
      "--no-renames",
      "--name-only",
      "--format=%x1e%H%x1f%ct%x1f%s",
      `${baseline}..${place.head}`,
      "--",
    ]);
  } catch {
    return explain("Git couldn't list the commits since this task started");
  }
  const { repositoryRoot, prefix } = place;
  const commits: AuditCommitV1[] = [];
  for (const record of log.split("\x1e")) {
    const [header, ...names] = record.split("\n");
    const [sha, seconds, subject] = (header ?? "").split("\x1f");
    if (!sha || !seconds) continue;
    const committedAt = Number(seconds) * 1000;
    if (!Number.isNaN(completedAt) && committedAt > completedAt + AUDIT_COMPLETION_GRACE_MS_V1) continue;
    const touches = names.some(
      (name) => name.startsWith(prefix) && taskFiles.has(name.slice(prefix.length))
    );
    if (!touches) continue;
    commits.push({
      sha,
      committedAt,
      subject: subject ?? "",
      afterCompletion: !Number.isNaN(completedAt) && committedAt > completedAt,
    });
  }
  const found: AuditCommitsV1 = {
    commits: commits.slice(0, AUDIT_MAX_COMMITS_V1),
    more: commits.length > AUDIT_MAX_COMMITS_V1,
    repositoryRoot,
  };
  commitsCacheV1.set(cacheKey, found);
  if (commitsCacheV1.size > COMMITS_CACHE_SIZE_V1) commitsCacheV1.delete(commitsCacheV1.keys().next().value!);
  return found;
}

/** `git show` for one commit, cut at `limit` bytes. The options stop git settings from running other programs. */
export function readAuditCommitPageV1(
  repositoryRoot: string,
  sha: string,
  limit: number = AUDIT_MAX_COMMIT_PAGE_BYTES_V1
): Promise<string> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    return Promise.reject(new Error("Not a full commit ID"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      ["show", "--stat", "--patch", "--no-textconv", "--no-ext-diff", "--no-show-signature", "--no-color", sha, "--"],
      { cwd: repositoryRoot, windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }
    );
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    let errors = "";
    child.stdout.on("data", (chunk: Buffer) => {
      if (cut) return;
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) {
        cut = true;
        child.kill();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errors = (errors + chunk.toString("utf8")).slice(0, 2000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (cut) {
        const text = Buffer.concat(chunks).subarray(0, limit).toString("utf8");
        resolve(`${text}\n\n[Cut at ${Math.round(limit / 1024)} KB. To see the rest, run: git show ${sha}]\n`);
      } else if (code === 0) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      } else {
        reject(new Error(errors.trim() || `git show ended with code ${String(code)}`));
      }
    });
  });
}

const RECORDS_V1: readonly { name: string; holds: string; folder?: boolean }[] = [
  { name: TASK_FILENAME, holds: "what was asked for" },
  { name: PLAN_FILENAME, holds: "the plan" },
  { name: LOW_LEVEL_PLAN_FILENAME, holds: "the low-level plan" },
  { name: IMPLEMENTATION_FILENAME, holds: "the plan of record and its checklist" },
  { name: LEGACY_IMPLEMENTATION_FILENAME, holds: "the plan of record (older name)" },
  ...(["plan-high-review", "plan-low-review", "impl-high-review", "impl-low-review", "publish"] as const).map(
    (stage) => ({ name: STAGE_ARTIFACT_FILENAMES[stage]!, holds: `the latest ${STAGE_DISPLAY_NAMES[stage]}` })
  ),
  { name: "impl-summary.md", holds: "the implementer's latest summary" },
  { name: CHAT_HISTORY_FILENAME, holds: "the task's chat" },
  { name: TASK_PROGRESS_FILENAME, holds: "stage, round ledger and review scores" },
  { name: RUNS_DIRNAME, holds: "one file for each round, with its prompts", folder: true },
  { name: "round-git-state-v1", holds: "git index and stash snapshots taken around rounds", folder: true },
];

export const AUDIT_NOT_RECORDED_V1: readonly string[] = [
  "No separate diff is kept for each round.",
  `Only the newest ${MAX_ROUND_LEDGER_ENTRIES} rounds are kept in the ledger, though older run files stay.`,
  "Fix rounds appear only in runs/.",
  "A cancelled or interrupted round's file list may include earlier changes.",
  "The task's commits aren't recorded, so they are worked out from git.",
  "Run files from before this version have no line counts.",
];

async function collectRecordsV1(taskFolderPath: string): Promise<AuditRecordV1[]> {
  const records: AuditRecordV1[] = [];
  for (const { name, holds, folder } of RECORDS_V1) {
    const target = path.join(taskFolderPath, name);
    if (await pathExistsV1(target)) records.push({ name, path: target, holds, folder: folder === true });
  }
  return records;
}

export async function collectTaskAuditV1(input: TaskAuditInputV1): Promise<TaskAuditV1> {
  const { rounds, unmatched } = await collectRoundsV1(input, await readRunFilesV1(input.taskFolderPath));
  return {
    rounds,
    otherRunFiles: unmatched
      .sort((a, b) => b.number - a.number || a.name.localeCompare(b.name))
      .map((file) => ({ name: file.name, path: file.path, ...(file.note !== undefined ? { note: file.note } : {}) })),
    commits: await collectAuditCommitsV1(input, rounds),
    records: await collectRecordsV1(input.taskFolderPath),
  };
}
