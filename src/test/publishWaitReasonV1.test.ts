/** v1 fixes item 6: the Publish wait's reason comes from the recorded state of the checks. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { PUBLISH_CHECKS_OUTCOME_FILENAME_V1 } from "../utils/publishChecksOutcomeV1";
import {
  describePublishWaitV1,
  loadPublishCheckStateFactV1,
  planResumeActionV1,
  type ResumeActionFactsV1,
} from "../utils/resumeActionPlanV1";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-publish-wait-"));
after(() => safeRemoveDir(ROOT));

function planFor(name: string, record: Record<string, unknown> | undefined, fresh: boolean) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  if (record) {
    fs.writeFileSync(
      path.join(dir, PUBLISH_CHECKS_OUTCOME_FILENAME_V1),
      JSON.stringify({ at: "2026-12-23T10:00:00.000Z", ...record })
    );
  }
  const plan = planResumeActionV1({
    stage: "publish",
    nextActor: "human",
    publishChecksFresh: fresh,
    publishCheckState: loadPublishCheckStateFactV1(dir, {}, fresh),
    publishActions: [],
    unmet: {},
    providers: {},
  } as unknown as ResumeActionFactsV1);
  assert.equal(plan.kind, "resume-only");
  return plan as { readonly reason: string; readonly publishChecksNeeded?: boolean };
}

void describe("the Publish wait reason", () => {
  const cases: readonly [string, Record<string, unknown> | undefined, boolean, RegExp, boolean][] = [
    ["not-run", undefined, false, /haven't run for this change/, true],
    ["passed-current", { outcome: "passed" }, true, /passed at \d\d:\d\d and still cover/, false],
    ["passed-stale", { outcome: "passed" }, false, /passed at \d\d:\d\d, but the code changed since/, true],
    ["passed-changed-during-run", { outcome: "passed", changedDuringRun: ["a.ts"] }, true, /code changed since/, true],
    ["failed", { outcome: "failed", failedCommands: ["x"] }, false, /failed at \d\d:\d\d/, true],
    ["failed-fresh-stamp", { outcome: "failed", failedCommands: ["x"] }, true, /failed at \d\d:\d\d/, true],
    ["running", { outcome: "running", pid: 1, finishedCommands: [], runningCommands: [] }, false, /still running/, false],
    ["cancelled", { outcome: "cancelled", cause: "you" }, false, /were cancelled/, true],
    ["interrupted", { outcome: "interrupted", finishedCommands: [], unknownCommands: [] }, false, /were interrupted/, true],
  ];
  for (const [name, record, fresh, reason, needed] of cases) {
    void it(name, () => {
      const plan = planFor(name, record, fresh);
      assert.match(plan.reason, reason);
      assert.equal(plan.publishChecksNeeded === true, needed);
      assert.doesNotMatch(plan.reason, /its checks already ran/);
    });
  }

  void it("does not say the checks passed when a failed preflight left no run record", () => {
    const state = loadPublishCheckStateFactV1(
      path.join(ROOT, "preflight-only"),
      { lintPayload: { passed: false, runAt: "2026-12-23T10:00:00.000Z", failedChecks: [] } } as unknown as Parameters<
        typeof loadPublishCheckStateFactV1
      >[1],
      true
    );
    assert.equal(state.state, "failed");
  });

  void it("says a fix round passed since the failed run", () => {
    const dir = path.join(ROOT, "fixed-since");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, PUBLISH_CHECKS_OUTCOME_FILENAME_V1),
      JSON.stringify({ at: "2026-12-23T10:00:00.000Z", outcome: "failed", failedCommands: ["x"] })
    );
    const state = loadPublishCheckStateFactV1(
      dir,
      { lintPayload: { passed: true, runAt: "2026-12-23T10:05:00.000Z", failedChecks: [] } } as unknown as Parameters<
        typeof loadPublishCheckStateFactV1
      >[1],
      false
    );
    assert.match(describePublishWaitV1(state), /failed at \d\d:\d\d: a fix round has passed since/);
  });

  void it("says once that a saved failure failed", () => {
    const dir = path.join(ROOT, "failed-saved");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, PUBLISH_CHECKS_OUTCOME_FILENAME_V1),
      JSON.stringify({ at: "2026-12-23T10:00:00.000Z", outcome: "failed", failedCommands: ["pnpm run lint"] })
    );
    const lintPayload = { failedChecks: [{ command: "pnpm run lint", output: "✖ 1 problem (1 error, 0 warnings)" }] };
    const state = loadPublishCheckStateFactV1(
      dir,
      { lintPayload } as unknown as Parameters<typeof loadPublishCheckStateFactV1>[1],
      false
    );
    const reason = describePublishWaitV1(state);
    assert.match(reason, /Publish Checks failed at \d\d:\d\d: lint\.$/);
    assert.equal(reason.match(/Publish Checks failed/g)?.length, 1, reason);
  });
});
