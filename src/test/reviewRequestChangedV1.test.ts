import * as assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { TaskProgress } from "../types/taskProgress";
import { describeReviewedCountV1 } from "../utils/reviewScopeGapV1";
import {
  formatReviewScopeLogV1,
  lastAcceptedReviewTimesV1,
  readReviewScopeLogCountV1,
  reviewRequestChangedV1,
} from "../utils/reviewRequestChangedV1";

const STAGE = "impl-high-review";
const REVIEW = "impl-high-review.md";
const MINUTE = 60_000;

function makeTask(): { folder: string; write: (name: string, text: string, atMs: number) => void; now: number } {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-review-changed-"));
  const now = Date.now();
  const write = (name: string, text: string, atMs: number): void => {
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, "utf8");
    fs.utimesSync(file, new Date(atMs), new Date(atMs));
  };
  write("task.md", "task", now - 60 * MINUTE);
  write("plan.md", "plan", now - 60 * MINUTE);
  return { folder, write, now };
}

function progressFor(now: number, extra: Partial<TaskProgress> = {}): TaskProgress {
  return {
    implReviewFiles: ["a.ts", "b.ts"],
    reviewScoreHistory: [
      { stage: STAGE, score: 9, attemptId: "r1", at: new Date(now - 10 * MINUTE).toISOString(), blockerCount: 0, taskFixableCount: 0 },
    ],
    ...extra,
  } as unknown as TaskProgress;
}

const changed = (folder: string, progress: TaskProgress | undefined) =>
  reviewRequestChangedV1({
    taskFolderPath: folder,
    reviewFilename: REVIEW,
    stage: STAGE,
    progress,
    workspaceRoot: folder,
    isImplementationReview: true,
  });

void describe("what changed besides the workspace", () => {
  void it("gives no reason with no history entry, or with nothing changed", async () => {
    const task = makeTask();
    assert.equal(await changed(task.folder, progressFor(task.now, { reviewScoreHistory: [] })), undefined);
    assert.equal(await changed(task.folder, progressFor(task.now)), undefined);
  });

  void it("names an owner tick or exclusion, and a recorded test run", async () => {
    const task = makeTask();
    const at = new Date(task.now).toISOString();
    const decided = await changed(task.folder, progressFor(task.now, { planItemOwnerDecisions: [{ at }] } as never));
    assert.match(decided!.reason, /settled a plan item/);
    assert.equal(decided!.newCountedReport, false);
    const ran = await changed(task.folder, progressFor(task.now, { planItemOwnerTestRuns: [{ at }] } as never));
    assert.match(ran!.reason, /recorded a test run/);
  });

  void it("names an accepted partial scope for this stage only", async () => {
    const task = makeTask();
    const accept = (stage: string) =>
      task.write(
        "review-scope-accepted-v1.json",
        JSON.stringify({ stage, hash: "h", missingCount: 2, acceptedAt: new Date(task.now).toISOString() }),
        task.now
      );
    accept("impl-low-review");
    assert.equal(await changed(task.folder, progressFor(task.now)), undefined);
    accept(STAGE);
    assert.match((await changed(task.folder, progressFor(task.now)))!.reason, /accepted a partial scope/);
  });

  void it("counts a new test report only when the gate would accept it", async () => {
    const task = makeTask();
    task.write("a.ts", "export {};\n", task.now);
    const sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(task.folder, "a.ts"))).digest("hex");
    const withReport = (hash: string) =>
      progressFor(task.now, {
        planItemEvidence: [
          {
            testReports: [
              {
                at: new Date(task.now).toISOString(),
                roundId: "e1",
                testIdentity: "a.test.ts",
                command: "node --test a.test.ts",
                passed: 3,
                failed: 0,
                sourceState: "post-edit source state",
                sourceFiles: ["a.ts"],
                sourceFileStates: [{ path: "a.ts", sha256: hash }],
              },
            ],
          },
        ],
      } as never);
    const found = await changed(task.folder, withReport(sha256));
    assert.match(found!.reason, /passing test report/);
    assert.equal(found!.newCountedReport, true);
    assert.equal(await changed(task.folder, withReport("0".repeat(64))), undefined);
  });

  void it("names an edited task.md or plan.md by file time when there is no inputs record", async () => {
    const task = makeTask();
    task.write("task.md", "edited", task.now);
    assert.match((await changed(task.folder, progressFor(task.now)))!.reason, /task\.md changed/);
    task.write("task.md", "task", task.now - 60 * MINUTE);
    task.write("plan.md", "edited", task.now);
    assert.match((await changed(task.folder, progressFor(task.now)))!.reason, /the plan changed/);
  });

  void it("uses the inputs record when it belongs to the last accepted review", async () => {
    const task = makeTask();
    const digest = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
    task.write(
      "review-inputs-v1.json",
      JSON.stringify({ [REVIEW]: { recordedAtMs: task.now - 11 * MINUTE, digests: { "task.md": digest("task") } } }),
      task.now - 11 * MINUTE
    );
    task.write("task.md", "task", task.now);
    assert.equal(await changed(task.folder, progressFor(task.now)), undefined, "a newer time with the same text is no change");
    task.write("task.md", "edited", task.now);
    assert.match((await changed(task.folder, progressFor(task.now)))!.reason, /task\.md changed/);
  });

  void it("names a longer file list, reading both 'Source:' forms and skipping other scope logs", async () => {
    const forms = [
      formatReviewScopeLogV1({ source: "ledger", safePaths: 1, tracked: 1 }),
      formatReviewScopeLogV1({ source: "tracked", tracked: 1, reason: "ledger is partial" }),
    ];
    for (const text of forms) {
      assert.equal(readReviewScopeLogCountV1(text), 1);
      const task = makeTask();
      const gap = { reviewedCount: 40, changedCount: 77, productionChangedCount: 0, productionReviewedCount: 0, missing: [] };
      task.write(`runs/001-impl-review-scope-rebuild-${STAGE}.md`, text, task.now - 11 * MINUTE);
      task.write(
        `runs/002-impl-review-scope-rebuild-${STAGE}.md`,
        `${describeReviewedCountV1(gap as never)}; 37 changed file(s) are not in this review's scope.`,
        task.now - 11 * MINUTE
      );
      assert.match((await changed(task.folder, progressFor(task.now)))!.reason, /file list grew from 1 to 2/);
      assert.equal(await changed(task.folder, progressFor(task.now, { implReviewFiles: ["a.ts"] })), undefined);
    }
    assert.equal(readReviewScopeLogCountV1("Scope unavailable: nothing"), undefined);
  });

  void it("takes an automatic review's start from its own record and log, not the earlier ledger row", async () => {
    const task = makeTask();
    task.write("review-inputs-v1.json", JSON.stringify({ [REVIEW]: { recordedAtMs: task.now - 11 * MINUTE, digests: {} } }), task.now);
    const progress = progressFor(task.now, {
      roundLedger: [{ attemptIds: ["r1"], startedAt: new Date(task.now - 30 * MINUTE).toISOString() }],
    } as never);
    const times = await lastAcceptedReviewTimesV1(task.folder, REVIEW, STAGE, progress);
    assert.equal(times!.startedAtMs, task.now - 11 * MINUTE);
  });
});
