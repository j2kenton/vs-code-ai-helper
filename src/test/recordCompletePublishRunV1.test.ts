import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import type { CompletionLintResult } from "../utils/completionLint";
import { resolveHeadCommitSha } from "../utils/gitRepoInfo";
import { readLastPublishPassV1 } from "../utils/lastPublishPassV1";
import {
  checkPublishChecksReuseEligibilityV1,
  readPublishChecksFreshnessStampV1,
} from "../utils/publishChecksFreshness";
import { readPublishChecksOutcomeV1 } from "../utils/publishChecksOutcomeV1";
import {
  beginCompletePublishRunV1,
  recordCompletePublishRunV1,
} from "../utils/recordCompletePublishRunV1";
import { safeRemoveDir } from "./testFsUtils";

function git(cwd: string, command: string): string {
  return childProcess.execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

interface Fixture {
  readonly root: string;
  readonly taskFolder: string;
  readonly uri: vscode.Uri;
}

async function withRepo(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-record-run-"));
  try {
    git(root, "init");
    git(root, "config user.name 'Test User'");
    git(root, "config user.email 'test@example.com'");
    fs.writeFileSync(path.join(root, "file.ts"), "export const a = 1;\n", "utf8");
    git(root, "add -A");
    git(root, "commit -m init");
    const taskFolder = path.join(root, ".ensemble", "2026-12-29_record");
    fs.mkdirSync(taskFolder, { recursive: true });
    await run({ root, taskFolder, uri: vscode.Uri.file(taskFolder) });
  } finally {
    safeRemoveDir(root);
  }
}

function result(root: string, passed: boolean): CompletionLintResult {
  return {
    runAt: new Date().toISOString(),
    passed,
    summary: passed ? "No issues." : "1 check failed.",
    issueCount: passed ? 0 : 1,
    failedChecks: passed ? [] : [{ command: "npm run test", exitCode: 1, output: "1 failing" }],
    missingScripts: [],
    commandsRun: ["npm run test"],
    verifiedFolder: root,
  };
}

async function eligible(fixture: Fixture): Promise<boolean> {
  return (
    await checkPublishChecksReuseEligibilityV1(fixture.uri, fixture.root, await resolveHeadCommitSha(fixture.root))
  ).eligible;
}

async function recordPass(fixture: Fixture): Promise<void> {
  const start = await beginCompletePublishRunV1(fixture.root);
  await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true));
}

void describe("recording a complete Publish Checks run", () => {
  void it("a pass records the outcome, its duration, the stamp and the last pass", async () => {
    await withRepo(async (fixture) => {
      const start = await beginCompletePublishRunV1(fixture.root);
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true), { durationMs: 4000 });
      const outcome = readPublishChecksOutcomeV1(fixture.taskFolder);
      assert.equal(outcome?.outcome, "passed");
      assert.equal(outcome?.outcome === "passed" ? outcome.durationMs : undefined, 4000);
      const stamp = await readPublishChecksFreshnessStampV1(fixture.uri);
      assert.equal(stamp?.treeFingerprint, start.snapshot?.fingerprint);
      assert.ok(readLastPublishPassV1(fixture.taskFolder));
      assert.equal(await eligible(fixture), true);
    });
  });

  void it("a failure records the failed commands and removes the stamp, so reuse is blocked after a pass", async () => {
    await withRepo(async (fixture) => {
      await recordPass(fixture);
      const start = await beginCompletePublishRunV1(fixture.root);
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, false));
      const outcome = readPublishChecksOutcomeV1(fixture.taskFolder);
      assert.deepEqual(outcome?.outcome === "failed" ? outcome.failedCommands : undefined, ["npm run test"]);
      assert.equal(await readPublishChecksFreshnessStampV1(fixture.uri), undefined);
      assert.equal(await eligible(fixture), false);
    });
  });

  void it("a failure inside a review keeps the stamp and still blocks reuse", async () => {
    await withRepo(async (fixture) => {
      await recordPass(fixture);
      const before = await readPublishChecksFreshnessStampV1(fixture.uri);
      const start = await beginCompletePublishRunV1(fixture.root);
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, false), { keepReport: true });
      assert.equal((await readPublishChecksFreshnessStampV1(fixture.uri))?.runId, before?.runId);
      assert.equal(await eligible(fixture), false);
    });
  });

  void it("files changed during the run are named and no stamp is written", async () => {
    await withRepo(async (fixture) => {
      const start = await beginCompletePublishRunV1(fixture.root);
      fs.writeFileSync(path.join(fixture.root, "file.ts"), "export const a = 2;\n", "utf8");
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true));
      const outcome = readPublishChecksOutcomeV1(fixture.taskFolder);
      assert.deepEqual(outcome?.outcome === "passed" ? outcome.changedDuringRun : undefined, ["file.ts"]);
      assert.equal(await readPublishChecksFreshnessStampV1(fixture.uri), undefined);
      assert.equal(readLastPublishPassV1(fixture.taskFolder), undefined);
    });
  });

  void it("a cancel that lands while the report is rewritten still leaves a stamp", async () => {
    await withRepo(async (fixture) => {
      const token = { isCancellationRequested: false };
      const start = await beginCompletePublishRunV1(fixture.root);
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true), {
        token: token as vscode.CancellationToken,
        beforeStamp: () => {
          token.isCancellationRequested = true;
          return Promise.resolve();
        },
      });
      assert.ok(await readPublishChecksFreshnessStampV1(fixture.uri));
    });
  });

  void it("a cancelled run, a failed-first partial and an unproven pass record nothing", async () => {
    await withRepo(async (fixture) => {
      const start = await beginCompletePublishRunV1(fixture.root);
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true), {
        token: { isCancellationRequested: true } as vscode.CancellationToken,
      });
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, false), { failedFirst: true });
      await recordCompletePublishRunV1(fixture.uri, start, result(fixture.root, true), { recordPass: false });
      assert.equal(readPublishChecksOutcomeV1(fixture.taskFolder), undefined);
      assert.equal(await readPublishChecksFreshnessStampV1(fixture.uri), undefined);
      assert.equal(readLastPublishPassV1(fixture.taskFolder), undefined);
    });
  });
});
