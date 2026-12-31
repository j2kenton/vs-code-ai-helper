/**
 * Lines a round added and removed, split by kind of file, for its run file only (nothing gates on it).
 *
 * The working tree is snapshotted before and after the round as a git tree, through a temporary index and a
 * temporary objects folder, so the repository's own index and objects are never written.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { isMachineMaintainedArtifactPathV1 } from "./implReviewFileSelection";
import { changedFileKindV1 } from "./reviewScopeGapV1";

const SNAPSHOT_TIMEOUT_MS_V1 = 5_000;
const HEADING_V1 = "Lines changed (working tree, before and after this round):";
const NOT_COUNTED_PREFIX_V1 = "Lines changed: not counted (";

export interface LineTotalsV1 {
  readonly added: number;
  readonly removed: number;
}

export type RoundLineCountV1 =
  | {
      readonly counted: true;
      readonly production: LineTotalsV1;
      readonly tests: LineTotalsV1;
      readonly docs: LineTotalsV1;
      readonly binaryFiles: number;
    }
  | { readonly counted: false; readonly reason: string };

export interface RoundLineCountInputV1 {
  readonly workspaceRoot: string;
  /** The task's folder; it and the task root that holds it are left out of the counts. */
  readonly taskFolderPath: string;
  /** Test seams. */
  readonly timeoutMs?: number;
  readonly gitCommand?: string;
}

export interface RoundLineCountHandleV1 {
  finish(): Promise<RoundLineCountV1>;
  /** Remove the temporary folder without counting. */
  dispose(): Promise<void>;
}

class NotCountedV1 extends Error {}

interface SnapshotContextV1 {
  readonly gitCommand: string;
  readonly timeoutMs: number;
  readonly tempDir: string;
  readonly repositoryRoot: string;
  readonly indexPath: string;
  readonly objectsPath: string;
}

function gitEnvV1(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) {
    delete env[name];
  }
  return { ...env, GIT_OPTIONAL_LOCKS: "0", ...extra };
}

function runGitV1(
  context: Pick<SnapshotContextV1, "gitCommand" | "timeoutMs">,
  cwd: string,
  args: readonly string[],
  deadline: number,
  env: NodeJS.ProcessEnv = gitEnvV1({})
): Promise<string> {
  const timedOut = (): NotCountedV1 => new NotCountedV1(`git timed out after ${context.timeoutMs / 1000} seconds`);
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(timedOut());
  return new Promise((resolve, reject) => {
    execFile(
      context.gitCommand,
      [...args],
      {
        cwd,
        env,
        encoding: "utf8",
        timeout: remaining,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const failure = error as NodeJS.ErrnoException | null;
        if (failure?.code === "ENOENT") {
          reject(new NotCountedV1("git is not available"));
        } else if (failure && /not a git repository/i.test(stderr)) {
          reject(new NotCountedV1("not a git repository"));
        } else if (Date.now() >= deadline - 10) {
          // Even on exit 0: Node drops the output when its timer fires as git exits, which would read as no change.
          reject(timedOut());
        } else if (failure) {
          reject(new NotCountedV1(stderr.trim().split("\n")[0] || failure.message));
        } else {
          resolve(stdout);
        }
      }
    );
  });
}

function oneLineReasonV1(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
  return (text || "unknown error").slice(0, 160);
}

async function realPathV1(target: string): Promise<string> {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/** `child` relative to `parent` with forward slashes; `undefined` when it is not inside it. */
function relativeInsideV1(parent: string, child: string): string | undefined {
  const relative = path.relative(parent, child);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  return relative.replace(/\\/g, "/");
}

/** New objects go to the temporary folder; the repository's own are only read. */
function temporaryObjectsEnvV1(context: SnapshotContextV1): NodeJS.ProcessEnv {
  return {
    GIT_OBJECT_DIRECTORY: path.join(context.tempDir, "objects"),
    // Git splits this variable on the path delimiter unless the entry is quoted.
    GIT_ALTERNATE_OBJECT_DIRECTORIES: context.objectsPath.includes(path.delimiter)
      ? JSON.stringify(context.objectsPath)
      : context.objectsPath,
  };
}

async function snapshotTreeV1(context: SnapshotContextV1, name: string, deadline: number): Promise<string> {
  const indexCopy = path.join(context.tempDir, `index-${name}`);
  try {
    const original = await fs.stat(context.indexPath, { bigint: true });
    await fs.copyFile(context.indexPath, indexCopy);
    // Git re-reads a file whose mtime is not older than the index's, so the copy must never look newer.
    const mtime = new Date(Number(original.mtimeNs / 1_000_000n));
    await fs.utimes(indexCopy, mtime, mtime);
  } catch (error) {
    // No index yet: git starts the copy from an empty one.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const env = gitEnvV1({ GIT_INDEX_FILE: indexCopy, ...temporaryObjectsEnvV1(context) });
  const leaveRepositoryAlone = [
    "-c", "core.fsmonitor=false",
    "-c", "core.splitIndex=false",
    "-c", `core.hooksPath=${path.join(context.tempDir, "hooks")}`,
  ];
  await runGitV1(context, context.repositoryRoot, [...leaveRepositoryAlone, "add", "-A"], deadline, env);
  const tree = (
    await runGitV1(context, context.repositoryRoot, [...leaveRepositoryAlone, "write-tree"], deadline, env)
  ).trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new NotCountedV1("git gave an unexpected answer");
  return tree;
}

interface ExclusionsV1 {
  /** Repository-relative; "" when the workspace is the repository root. */
  readonly workspace: string;
  /** Repository-relative folders left out entirely. */
  readonly folders: readonly string[];
}

function countNumstatV1(output: string, exclusions: ExclusionsV1): RoundLineCountV1 {
  const totals = {
    production: { added: 0, removed: 0 },
    test: { added: 0, removed: 0 },
    docs: { added: 0, removed: 0 },
  };
  let binaryFiles = 0;
  for (const record of output.split("\0")) {
    if (record === "") continue;
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(record);
    if (!match) throw new NotCountedV1("git gave an unexpected answer");
    const [, added, removed, file] = match as unknown as [string, string, string, string];
    if (exclusions.folders.some((folder) => file === folder || file.startsWith(`${folder}/`))) continue;
    const prefix = exclusions.workspace === "" ? "" : `${exclusions.workspace}/`;
    const classified = prefix !== "" && file.startsWith(prefix) ? file.slice(prefix.length) : file;
    if (classified.split("/").includes(".ensemble") || isMachineMaintainedArtifactPathV1(classified)) continue;
    const kind = changedFileKindV1(classified);
    if (kind === "generated") continue;
    if (added === "-" || removed === "-") {
      binaryFiles += 1;
      continue;
    }
    totals[kind].added += Number(added);
    totals[kind].removed += Number(removed);
  }
  return { counted: true, production: totals.production, tests: totals.test, docs: totals.docs, binaryFiles };
}

async function removeTempDirV1(tempDir: string | undefined): Promise<void> {
  if (tempDir === undefined) return;
  await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3 }).catch((error) => {
    console.warn("Could not remove the line-count temporary folder:", error);
  });
}

async function prepareSnapshotsV1(
  input: RoundLineCountInputV1,
  tempDir: string,
  deadline: number
): Promise<{ context: SnapshotContextV1; exclusions: ExclusionsV1; before: string }> {
  const git = { gitCommand: input.gitCommand ?? "git", timeoutMs: input.timeoutMs ?? SNAPSHOT_TIMEOUT_MS_V1 };
  const ask = async (cwd: string, args: readonly string[]): Promise<string> => {
    const answer = (await runGitV1(git, cwd, args, deadline)).replace(/\r?\n$/, "");
    if (answer === "") throw new NotCountedV1("git gave no answer");
    return answer;
  };
  const repositoryRoot = path.resolve(await ask(input.workspaceRoot, ["rev-parse", "--show-toplevel"]));
  const context: SnapshotContextV1 = {
    ...git,
    tempDir,
    repositoryRoot,
    indexPath: path.resolve(repositoryRoot, await ask(repositoryRoot, ["rev-parse", "--git-path", "index"])),
    objectsPath: path.resolve(repositoryRoot, await ask(repositoryRoot, ["rev-parse", "--git-path", "objects"])),
  };
  await fs.mkdir(path.join(tempDir, "objects"));
  await fs.mkdir(path.join(tempDir, "hooks"));

  const realRepositoryRoot = await realPathV1(repositoryRoot);
  const workspace = relativeInsideV1(realRepositoryRoot, await realPathV1(input.workspaceRoot)) ?? "";
  const taskFolder = await realPathV1(input.taskFolderPath);
  const folders = [relativeInsideV1(realRepositoryRoot, taskFolder)];
  const taskRoot = relativeInsideV1(realRepositoryRoot, path.dirname(taskFolder));
  // A task folder placed directly in the workspace must not take the whole workspace out of the counts.
  if (taskRoot !== undefined && taskRoot !== workspace && !workspace.startsWith(`${taskRoot}/`)) {
    folders.push(taskRoot);
  }
  const exclusions: ExclusionsV1 = {
    workspace,
    folders: folders.filter((folder): folder is string => folder !== undefined && folder !== ""),
  };

  return { context, exclusions, before: await snapshotTreeV1(context, "before", deadline) };
}

/** Snapshot the working tree as it is now. Neither this nor the handle ever throws. */
export async function beginRoundLineCountV1(input: RoundLineCountInputV1): Promise<RoundLineCountHandleV1> {
  const timeoutMs = input.timeoutMs ?? SNAPSHOT_TIMEOUT_MS_V1;
  let tempDir: string | undefined;
  let prepared: Awaited<ReturnType<typeof prepareSnapshotsV1>> | undefined;
  let failure: RoundLineCountV1 | undefined;
  try {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "ensemble-line-count-"));
    prepared = await prepareSnapshotsV1(input, tempDir, Date.now() + timeoutMs);
  } catch (error) {
    failure = { counted: false, reason: oneLineReasonV1(error) };
    await removeTempDirV1(tempDir);
  }
  let finished: Promise<RoundLineCountV1> | undefined;
  const count = async (): Promise<RoundLineCountV1> => {
    if (!prepared) return failure ?? { counted: false, reason: "no starting snapshot" };
    try {
      const deadline = Date.now() + timeoutMs;
      const after = await snapshotTreeV1(prepared.context, "after", deadline);
      const output = await runGitV1(
        prepared.context,
        prepared.context.repositoryRoot,
        ["diff-tree", "-r", "--no-renames", "--numstat", "-z", prepared.before, after],
        deadline,
        gitEnvV1(temporaryObjectsEnvV1(prepared.context))
      );
      return countNumstatV1(output, prepared.exclusions);
    } catch (error) {
      return { counted: false, reason: oneLineReasonV1(error) };
    } finally {
      await removeTempDirV1(tempDir);
    }
  };
  return {
    finish: () => (finished ??= count()),
    dispose: () => removeTempDirV1(tempDir),
  };
}

/** Run a round and count the lines it changed. An error from the round passes through unchanged. */
export async function withRoundLineCountV1<T>(
  input: RoundLineCountInputV1,
  run: () => PromiseLike<T>
): Promise<{ result: T; lines: RoundLineCountV1 }> {
  const handle = await beginRoundLineCountV1(input);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    await handle.dispose();
    throw error;
  }
  return { result, lines: await handle.finish() };
}

/** The run-file block, without the blank lines every writer puts before and after it. */
export function formatRoundLineCountV1(count: RoundLineCountV1): string {
  if (!count.counted) {
    return `${NOT_COUNTED_PREFIX_V1}${count.reason.replace(/\s+/g, " ")})`;
  }
  const totals = (label: string, value: LineTotalsV1): string => `- ${label}: +${value.added} -${value.removed}`;
  const lines = [HEADING_V1, totals("Production code", count.production), totals("Tests", count.tests)];
  if (count.docs.added > 0 || count.docs.removed > 0) lines.push(totals("Docs", count.docs));
  if (count.binaryFiles > 0) lines.push(`- Binary files: ${count.binaryFiles} (no line count)`);
  return lines.join("\n");
}

/** The index of the first line after the run file's file list (or its stand-in); `undefined` without one. */
function afterFileListV1(lines: readonly string[]): number | undefined {
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trimEnd();
    if (line.startsWith("Changed files: ") || line === "_no files changed_") return index + 1;
    if (line === "Files changed:") {
      let end = index + 1;
      while (end < lines.length && lines[end]!.trim() !== "") end += 1;
      return end;
    }
  }
  return undefined;
}

/**
 * Read back the block `formatRoundLineCountV1` wrote. Only the paragraph directly after the file list is looked
 * at, so "Lines changed" text in a model's own account is never taken for the count.
 */
export function parseRoundLineCountV1(text: string): RoundLineCountV1 | undefined {
  const lines = text.split(/\r?\n/);
  let index = afterFileListV1(lines);
  if (index === undefined) return undefined;
  while (index < lines.length && lines[index]!.trim() === "") index += 1;
  const first = lines[index]?.trimEnd();
  if (first === undefined) return undefined;
  if (first.startsWith(NOT_COUNTED_PREFIX_V1) && first.endsWith(")")) {
    return { counted: false, reason: first.slice(NOT_COUNTED_PREFIX_V1.length, -1) };
  }
  if (first !== HEADING_V1) return undefined;
  const totals = new Map<string, LineTotalsV1>();
  let binaryFiles = 0;
  for (index += 1; index < lines.length && lines[index]!.trim() !== ""; index += 1) {
    const counted = /^- (Production code|Tests|Docs): \+(\d+) -(\d+)$/.exec(lines[index]!.trimEnd());
    if (counted) totals.set(counted[1]!, { added: Number(counted[2]), removed: Number(counted[3]) });
    const binary = /^- Binary files: (\d+) /.exec(lines[index]!);
    if (binary) binaryFiles = Number(binary[1]);
  }
  const production = totals.get("Production code");
  const tests = totals.get("Tests");
  if (!production || !tests) return undefined;
  return { counted: true, production, tests, docs: totals.get("Docs") ?? { added: 0, removed: 0 }, binaryFiles };
}
