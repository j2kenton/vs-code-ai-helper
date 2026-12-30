/**
 * The last Publish Checks run that passed, kept apart from the freshness stamp and the outcome record
 * (a later failure removes or replaces both), so "what has changed since they last passed" can still
 * be said.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type * as vscode from "vscode";

import { resolveHeadCommitSha, runGitCommand } from "./gitRepoInfo";
import {
  computeCommandIdentityV1,
  computePublishScopeId,
  computeTreeFingerprintSnapshotV1,
  diffTreeFingerprintSnapshotsV1,
  isFingerprintExcludedPathV1,
  readPublishChecksFreshnessStampV1,
  writeFileAtomicV1,
  type TreeFingerprintSnapshotV1,
} from "./publishChecksFreshness";

export const PUBLISH_CHECKS_LAST_PASS_FILENAME_V1 = "publish-checks-last-pass-v1.json";
export const LAST_PASS_MAX_PATH_RECORDS_V1 = 2000;
const NAMED_CHANGED_FILES_V1 = 5;

export interface LastPublishPassV1 {
  readonly version: 1;
  readonly at: string;
  readonly commitSha: string;
  readonly scopeId: string;
  readonly commandIdentity?: string;
  readonly treeFingerprint: string;
  /** Content records of the paths that differed from `commitSha` (`null`: deleted). Absent when there were too many. */
  readonly pathRecords?: Readonly<Record<string, string | null>>;
}

function lastPassPathV1(taskFolderPath: string): string {
  return path.join(taskFolderPath, PUBLISH_CHECKS_LAST_PASS_FILENAME_V1);
}

/** The commit's content records in the fingerprint's own `mode:blob` form, or undefined when it can't be read. */
async function commitContentRecordsV1(scopeFolder: string, commitSha: string): Promise<Map<string, string> | undefined> {
  try {
    const { stdout } = await runGitCommand(scopeFolder, "ls-tree", ["-r", "-z", commitSha]);
    const records = new Map<string, string>();
    for (const entry of stdout.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) {
        continue;
      }
      const [mode, , sha] = entry.slice(0, tab).split(" ");
      const relPath = entry.slice(tab + 1);
      if (!isFingerprintExcludedPathV1(relPath)) {
        records.set(relPath, `${mode}:${sha}`);
      }
    }
    return records;
  } catch {
    return undefined;
  }
}

/** Record a passing run. Never throws: the record only feeds a sentence. */
export async function writeLastPublishPassV1(
  taskFolderPath: string,
  pass: {
    readonly scopeFolder: string;
    readonly at: string;
    readonly commitSha: string;
    readonly commandsRun: readonly string[] | undefined;
    readonly snapshot: TreeFingerprintSnapshotV1;
  }
): Promise<void> {
  try {
    const committed = await commitContentRecordsV1(pass.scopeFolder, pass.commitSha);
    const differing = committed
      ? diffTreeFingerprintSnapshotsV1({ fingerprint: "", records: committed }, pass.snapshot)
      : undefined;
    const commandIdentity = computeCommandIdentityV1(pass.commandsRun);
    const record: LastPublishPassV1 = {
      version: 1,
      at: pass.at,
      commitSha: pass.commitSha,
      scopeId: computePublishScopeId(pass.scopeFolder),
      ...(commandIdentity !== undefined ? { commandIdentity } : {}),
      treeFingerprint: pass.snapshot.fingerprint,
      ...(differing !== undefined && differing.length <= LAST_PASS_MAX_PATH_RECORDS_V1
        ? {
            pathRecords: Object.fromEntries(
              differing.map((relPath) => [relPath, pass.snapshot.records.get(relPath) ?? null])
            ),
          }
        : {}),
    };
    await writeFileAtomicV1(lastPassPathV1(taskFolderPath), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    console.warn("[lastPublishPass] Could not record the passing run", error);
  }
}

export function readLastPublishPassV1(taskFolderPath: string): LastPublishPassV1 | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(lastPassPathV1(taskFolderPath), "utf8")) as Partial<LastPublishPassV1>;
    if (
      parsed.version !== 1 ||
      typeof parsed.at !== "string" ||
      typeof parsed.commitSha !== "string" ||
      typeof parsed.scopeId !== "string" ||
      typeof parsed.treeFingerprint !== "string"
    ) {
      return undefined;
    }
    return parsed as LastPublishPassV1;
  } catch {
    return undefined;
  }
}

/** `at HH:MM` in local time, with the date when that wasn't today. */
function describePassMomentV1(at: string, now: Date): string {
  const time = new Date(at);
  if (Number.isNaN(time.getTime())) {
    return "at an unrecorded time";
  }
  const clock = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
  if (time.toDateString() === now.toDateString()) {
    return `at ${clock}`;
  }
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][time.getMonth()];
  const year = time.getFullYear() === now.getFullYear() ? "" : ` ${time.getFullYear()}`;
  return `on ${time.getDate()} ${month}${year} at ${clock}`;
}

/** One sentence: when the checks last passed and what has changed since. */
export async function describeSinceLastPublishPassV1(
  taskFolderUri: vscode.Uri,
  scopeFolder: string,
  now: () => Date = () => new Date()
): Promise<string> {
  const record = readLastPublishPassV1(taskFolderUri.fsPath);
  const at = record?.at ?? (await readPublishChecksFreshnessStampV1(taskFolderUri).catch(() => undefined))?.completedAt;
  if (at === undefined) {
    return "No passing Publish Checks run is recorded for this task.";
  }
  const lead = `The checks last passed ${describePassMomentV1(at, now())}`;
  const unlisted = `${lead}; what has changed since can't be listed.`;
  if (record === undefined || record.scopeId !== computePublishScopeId(scopeFolder)) {
    return unlisted;
  }
  const current = await computeTreeFingerprintSnapshotV1(scopeFolder);
  if (current === undefined) {
    return unlisted;
  }
  const noContentChange = async (): Promise<string> =>
    (await resolveHeadCommitSha(scopeFolder)) === record.commitSha
      ? `${lead}; nothing has changed since.`
      : `${lead}; the commit has changed since, but no file contents have.`;
  if (current.fingerprint === record.treeFingerprint) {
    return noContentChange();
  }
  const committed = await commitContentRecordsV1(scopeFolder, record.commitSha);
  if (committed === undefined || record.pathRecords === undefined) {
    return unlisted;
  }
  for (const [relPath, content] of Object.entries(record.pathRecords)) {
    if (content === null) {
      committed.delete(relPath);
    } else {
      committed.set(relPath, content);
    }
  }
  const changed = diffTreeFingerprintSnapshotsV1({ fingerprint: "", records: committed }, current);
  if (changed.length === 0) {
    return noContentChange();
  }
  const named = changed.slice(0, NAMED_CHANGED_FILES_V1).map((file) => `\`${file}\``).join(", ");
  const more = changed.length > NAMED_CHANGED_FILES_V1 ? ` and ${changed.length - NAMED_CHANGED_FILES_V1} more` : "";
  const count = changed.length === 1 ? "1 file has" : `${changed.length} files have`;
  return `${lead}; ${count} changed since: ${named}${more}.`;
}
