/**
 * The one recorder for a complete Publish Checks run started outside Run Publish Checks (a fix
 * round, the Publish review, Commit & Push), so a pass they prove is reused instead of re-run.
 */
import * as crypto from "node:crypto";
import type * as vscode from "vscode";

import type { CompletionLintResult } from "./completionLint";
import { clearFailedPublishRunSnapshotV1 } from "./failedPublishRunV1";
import { clearFailingBaselineV1 } from "./failingBaselineV1";
import { resolveHeadCommitSha } from "./gitRepoInfo";
import { writeLastPublishPassV1 } from "./lastPublishPassV1";
import {
  computePublishScopeId,
  computeTreeFingerprintSnapshotV1,
  diffTreeFingerprintSnapshotsV1,
  invalidatePublishChecksFreshnessStampOnDiskV1,
  withCommandIdentityV1,
  writePublishChecksFreshnessStampV1,
  type TreeFingerprintSnapshotV1,
} from "./publishChecksFreshness";
import { recordPublishChecksOutcomeV1 } from "./publishChecksOutcomeV1";

export interface CompletePublishRunStartV1 {
  readonly scopeFolder: string;
  readonly headSha: string | undefined;
  readonly snapshot: TreeFingerprintSnapshotV1 | undefined;
  readonly startedAtMs: number;
}

/** Call just before the checks start. */
export async function beginCompletePublishRunV1(scopeFolder: string): Promise<CompletePublishRunStartV1> {
  const headSha = await resolveHeadCommitSha(scopeFolder);
  const snapshot = await computeTreeFingerprintSnapshotV1(scopeFolder);
  return { scopeFolder, headSha, snapshot, startedAtMs: Date.now() };
}

export interface RecordCompletePublishRunOptionsV1 {
  readonly token?: vscode.CancellationToken;
  /** Only the previously failing checks ran: not a complete run, so nothing is recorded. */
  readonly failedFirst?: boolean;
  /** The complete run's own duration; measured from the start record when absent. */
  readonly durationMs?: number;
  /** False when an earlier failing check was not re-run: a pass is then neither recorded nor stamped. */
  readonly recordPass?: boolean;
  /** False records the outcome only (a resumed review keeps its stamp and run id). */
  readonly stamp?: boolean;
  /** The Publish review: a run that fails or changes files leaves the report and its stamp alone. */
  readonly keepReport?: boolean;
  /** Runs just before a stamp is written. */
  readonly beforeStamp?: () => Promise<unknown>;
}

/** Record how a complete run ended. Never throws. */
export async function recordCompletePublishRunV1(
  taskFolderUri: vscode.Uri,
  start: CompletePublishRunStartV1,
  result: CompletionLintResult,
  options: RecordCompletePublishRunOptionsV1 = {}
): Promise<void> {
  // A result that does not say which commands ran proves nothing about any run.
  if (options.token?.isCancellationRequested || options.failedFirst || result.commandsRun === undefined) {
    return;
  }
  try {
    const passed = Boolean(result.passedModuloKnownFlakes ?? result.passed);
    if (passed && options.recordPass === false) {
      return;
    }
    const at = new Date();
    const durationMs = options.durationMs ?? at.getTime() - start.startedAtMs;
    const duration = durationMs > 0 ? { durationMs } : {};
    const keep = { keepReport: options.keepReport };
    if (!passed) {
      await recordPublishChecksOutcomeV1(
        taskFolderUri,
        {
          outcome: "failed",
          at: at.toISOString(),
          failedCommands: (result.failedChecks ?? []).map((check) => check.command),
          ...duration,
        },
        keep
      );
      return;
    }
    const verifiedFolder = result.verifiedFolder ?? start.scopeFolder;
    const afterSha = await resolveHeadCommitSha(verifiedFolder);
    const after = await computeTreeFingerprintSnapshotV1(verifiedFolder);
    const sameScope = computePublishScopeId(start.scopeFolder) === computePublishScopeId(verifiedFolder);
    const changedDuringRun =
      sameScope && start.snapshot && after && start.snapshot.fingerprint !== after.fingerprint
        ? diffTreeFingerprintSnapshotsV1(start.snapshot, after)
        : [];
    await recordPublishChecksOutcomeV1(
      taskFolderUri,
      {
        outcome: "passed",
        at: at.toISOString(),
        ...duration,
        ...(changedDuringRun.length > 0 ? { changedDuringRun } : {}),
      },
      keep
    );
    if (result.passed && (result.failedChecks?.length ?? 0) === 0) {
      await clearFailedPublishRunSnapshotV1(taskFolderUri.fsPath).catch(() => undefined);
      await clearFailingBaselineV1(taskFolderUri.fsPath).catch(() => undefined);
    }
    if (options.stamp === false) {
      return;
    }
    const unchanged =
      sameScope &&
      start.headSha !== undefined &&
      start.headSha === afterSha &&
      start.snapshot !== undefined &&
      start.snapshot.fingerprint === after?.fingerprint;
    if (!unchanged || !afterSha || !after) {
      if (!options.keepReport) {
        await invalidatePublishChecksFreshnessStampOnDiskV1(taskFolderUri);
      }
      return;
    }
    // No cancellation check from here: beforeStamp removes the old stamp, and the run has already passed.
    await options.beforeStamp?.();
    const completedAt = new Date().toISOString();
    await writePublishChecksFreshnessStampV1(taskFolderUri, {
      formatVersion: 1,
      runId: crypto.randomUUID(),
      verifiedCommitSha: afterSha,
      completedAt,
      scopeId: computePublishScopeId(verifiedFolder),
      treeFingerprint: after.fingerprint,
      ...withCommandIdentityV1(result.commandsRun),
    });
    await writeLastPublishPassV1(taskFolderUri.fsPath, {
      scopeFolder: verifiedFolder,
      at: completedAt,
      commitSha: afterSha,
      commandsRun: result.commandsRun,
      snapshot: after,
    });
  } catch (error) {
    console.warn("[recordCompletePublishRun] Could not record the Publish Checks run", error);
  }
}
