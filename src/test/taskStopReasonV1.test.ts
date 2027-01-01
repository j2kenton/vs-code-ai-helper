import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { DiagnosisRoundV1 } from "../utils/diagnosisRoundHistoryV1";
import { buildDiagnosisRoundHistoryV1 } from "../utils/diagnosisRoundHistoryV1";
import {
  describeImplementationSummaryShapeIssue,
  describeIncompleteImplementationRoundV1,
} from "../utils/implementationArtifactResolver";
import { degenerateReviewRejectionReason } from "../utils/reviewRouting";
import {
  buildStopReasonV1,
  classifyFailureTextV1,
  describeStageChainV1,
  formatResetTimeV1,
  formatStageChainV1,
  type StageChainFactsV1,
  type StopReasonInputsV1,
} from "../utils/taskStopReasonV1";

const NOW = Date.parse("2026-11-05T09:00:00.000Z");
const round = (extra: Partial<DiagnosisRoundV1> = {}): DiagnosisRoundV1 => ({
  roundId: "r",
  stage: "impl",
  mode: "implementation",
  startedAt: "2026-11-05T08:00:00.000Z",
  state: "failed",
  attemptIds: [],
  dispatch: [],
  source: "ledger",
  ...extra,
});

const stop = (extra: Partial<StopReasonInputsV1>): ReturnType<typeof buildStopReasonV1> =>
  buildStopReasonV1({
    now: NOW,
    timeZone: "UTC",
    rounds: [],
    running: false,
    blockingCardTitles: [],
    chains: [],
    ...extra,
  });

const failed = (rejectionReason: string): ReturnType<typeof buildStopReasonV1> => stop({ rounds: [round({ rejectionReason })] });

const chain = (fallbackOn: boolean): StageChainFactsV1 =>
  describeStageChainV1({
    stage: "impl",
    effective: {
      source: "stage",
      primary: "codex-cli:gpt",
      backups: ["claude-cli:opus"],
      strategy: fallbackOn ? "switch-to-backup" : "never-switch",
    },
    disabledBackups: [],
    isProviderEnabled: () => true,
  });

void describe("why a task stopped", () => {
  void it("reads a usage limit with its reset time, even when the reply mentions signing in", () => {
    const result = stop({
      rounds: [round({ state: "quota-blocked", rejectionReason: "429 usage limit reached; sign in to see your plan" })],
      quotaPark: { modelId: "codex-cli:gpt", observedAt: "2026-11-05T08:01:00.000Z", resetAt: "2026-11-05T09:27:00.000Z" },
    });
    assert.strictEqual(result.category, "usage limit");
    assert.match(result.lines.join("\n"), /09:27 UTC \(still ahead\)/);
  });

  void it("reads a time limit that begins with 'hit a usage limit' as a timeout", () => {
    assert.strictEqual(classifyFailureTextV1("Claude Code hit a usage limit: stopped at the wall-clock limit"), "timeout");
    assert.strictEqual(classifyFailureTextV1("timed out after 60 minutes"), "timeout");
  });

  void it("reads a sign-in failure, and says it never switches model", () => {
    const result = failed("Not logged in. Please sign in.");
    assert.strictEqual(result.category, "sign-in");
    assert.match(result.lines.join("\n"), /never switches model/);
  });

  void it("reads a limited model followed by a backup that could not sign in as sign-in", () => {
    const result = failed(
      "Claude Code CLI hit a usage limit: You've hit your 5-hour limit. Backup Copilot auto was tried and failed: " +
        "401 Unauthorized. Claude Code CLI's limit resets at 11:00; run it again after that. " +
        "Sign in to Copilot again, then rerun this stage."
    );
    assert.strictEqual(result.category, "sign-in");
  });

  void it("reads a finished round with nothing queued, and a lost round", () => {
    assert.strictEqual(stop({ rounds: [round({ state: "completed" })] }).category, "finished with nothing queued");
    const lost = round({ state: "interrupted" });
    assert.strictEqual(stop({ rounds: [lost, lost] }).category, "lost round");
    assert.match(stop({ rounds: [lost, lost] }).lines.join("\n"), /2 rounds in a row were lost/);
  });

  void it("doesn't read a leftover closed late as a lost round", () => {
    const { rounds } = buildDiagnosisRoundHistoryV1({
      ledger: [
        { roundId: "left", stage: "impl", mode: "implementation", startedAt: "2026-11-05T06:00:00.000Z", state: "interrupted", endedAt: "2026-11-05T08:30:00.000Z", attemptIds: [] },
        { roundId: "done", stage: "impl", mode: "implementation", startedAt: "2026-11-05T07:00:00.000Z", state: "completed", attemptIds: [] },
      ],
      currentStage: "impl",
    });
    assert.strictEqual(stop({ rounds }).category, "finished with nothing queued");
  });

  void it("takes the later-started failure over a row closed after it", () => {
    const { rounds } = buildDiagnosisRoundHistoryV1({
      ledger: [
        { roundId: "a", stage: "impl", mode: "implementation", startedAt: "2026-11-05T06:00:00.000Z", state: "completed", endedAt: "2026-11-05T08:59:00.000Z", attemptIds: [] },
        { roundId: "b", stage: "impl", mode: "implementation", startedAt: "2026-11-05T07:00:00.000Z", state: "failed", endedAt: "2026-11-05T07:05:00.000Z", attemptIds: [], outcome: { rejectionReason: "HTTP 402" } },
      ],
      currentStage: "impl",
    });
    assert.strictEqual(stop({ rounds }).category, "payment");
  });

  void it("says a plan fix with no ledger row has no recorded outcome", () => {
    const result = stop({
      rounds: [
        round({ state: "completed" }),
        round({
          state: undefined,
          source: "dispatchOnly",
          startedAt: "2026-11-05T08:30:00.000Z",
          dispatch: [{ fileName: "f", capturedAt: "2026-11-05T08:30:00.000Z", stage: "plan", modelId: "claude-cli:opus" }],
        }),
      ],
    });
    assert.strictEqual(result.category, "outcome not recorded");
    assert.match(result.lines.join("\n"), /claude-cli:opus[\s\S]*the round before/);
  });

  void it("never reads a dead or unrecorded round as the one before it", () => {
    const rounds = [round({ state: "completed" }), round({ state: "open", startedAt: "2026-11-05T08:30:00.000Z" })];
    assert.strictEqual(stop({ rounds, died: true }).category, "lost round");
    assert.strictEqual(stop({ rounds }).category, "outcome not recorded");
    const earlierQuota = { modelId: "m", observedAt: "2026-11-05T08:10:00.000Z" };
    assert.strictEqual(
      stop({ rounds: [round({ state: "completed" })], quotaPark: earlierQuota }).category,
      "finished with nothing queued"
    );
  });

  void it("says the watchdog's pause reason disagrees with a finished round", () => {
    const result = stop({ rounds: [round({ state: "completed" })], pausedReason: "Watchdog: this task's last round ended without finishing" });
    assert.match(result.lines.join("\n"), /disagree/);
    assert.deepStrictEqual(result.layers.map((l) => l.layer), ["Ensemble"]);
  });

  void it("names a layer with its evidence for each kind", () => {
    const layers = (extra: Partial<StopReasonInputsV1>): string[] => stop({ rounds: [round()], ...extra }).layers.map((l) => l.layer);
    assert.deepStrictEqual(layers({ rounds: [round({ rejectionReason: "HTTP 402" })] }), ["Provider"]);
    assert.deepStrictEqual(
      layers({ rounds: [round({ state: "rejected", rejectionReason: "the final response is missing `## Verification`" })] }),
      ["Model"]
    );
    assert.deepStrictEqual(layers({ recordMismatches: ["a recommended option is disabled"] }), ["Ensemble"]);
    assert.deepStrictEqual(layers({ ownerGone: true }), ["The machine"]);
    assert.deepStrictEqual(layers({ failedCheckCommand: "pnpm run lint" }), ["The repo"]);
    assert.deepStrictEqual(layers({ repeatedBlockers: ["same thing"] }), ["The plan"]);
    assert.deepStrictEqual(layers({ rounds: [round({ state: "cancelled" })] }), ["The user"]);
  });

  void it("names the usage limit first and the unticked fallback box second", () => {
    const result = stop({ rounds: [round({ rejectionReason: "usage limit" })], chains: [chain(false)] });
    assert.deepStrictEqual(result.layers.map((l) => l.layer), ["Provider", "The user"]);
  });

  void it("names the Model layer for each rejection the validators really write", () => {
    const rejections = [
      describeImplementationSummaryShapeIssue(""),
      describeImplementationSummaryShapeIssue("## Files Changed\n- a.ts"),
      describeImplementationSummaryShapeIssue("done", { roundChangedFiles: true }),
      describeIncompleteImplementationRoundV1("")?.reason,
      describeIncompleteImplementationRoundV1("I looked around.")?.reason,
      describeIncompleteImplementationRoundV1("I'll pick this up when it completes.")?.reason,
      degenerateReviewRejectionReason({ rejectDegenerateReviews: true, score: null, stage: "impl-high-review", attemptId: "a" })!,
      // Recorded by earlier versions, and still in task records.
      "the final response is missing the plan's implementation checklist, echoed with updated checkbox state",
      "the final response declares `<!-- ensemble:no-checklist-change -->` (nothing to tick) but also reports a plan-item completion",
    ];
    for (const reason of rejections) {
      assert.ok(reason, "the validator gave a reason");
      for (const state of ["rejected", "failed"] as const) {
        const result = stop({ rounds: [round({ state, rejectionReason: reason })] });
        assert.deepStrictEqual(result.layers.map((l) => l.layer), ["Model"], reason);
        assert.strictEqual(result.layerUnknown, undefined);
      }
    }
    const quota = failed("Antigravity CLI hit a usage limit: quota reached. (response may be truncated)");
    assert.deepStrictEqual(quota.layers.map((l) => l.layer), ["Provider"]);
  });

  void it("says a task with a bare pause was paused by you, before anything else", () => {
    const result = stop({ status: "paused", rounds: [round({ state: "completed" })] });
    assert.strictEqual(result.category, "owner decision");
    assert.match(result.lines[0]!, /paused: you paused it, or starting another task did.*'Resume Task'/);
    assert.deepStrictEqual(result.layers.map((l) => l.layer), ["The user"]);
    assert.strictEqual(stop({ status: "paused" }).category, "owner decision");
  });

  void it("keeps a failure as the reason when the task was paused after it", () => {
    const limit = stop({ status: "paused", rounds: [round({ rejectionReason: "usage limit" })] });
    assert.strictEqual(limit.category, "usage limit");
    assert.deepStrictEqual(limit.layers.map((l) => l.layer), ["Provider", "The user"]);
    const odd = stop({ status: "paused", rounds: [round({ rejectionReason: "something odd happened" })] });
    assert.match(odd.layerUnknown!, /^unknown/);
  });

  void it("doesn't blame you for a pause the workflow recorded a reason for", () => {
    const rounds = [round({ state: "completed" })];
    for (const extra of [
      { pausedReason: "No configured provider is available" },
      { escalation: { stage: "impl" as const, reason: "plateau", kind: "plateau" } },
    ]) {
      const result = stop({ status: "paused", rounds, ...extra });
      assert.doesNotMatch(result.lines.join("\n"), /you paused it/);
      assert.ok(!result.layers.some((l) => l.layer === "The user"));
    }
  });

  void it("says unknown, and what would settle it, when nothing points to a layer", () => {
    assert.match(failed("something odd happened").layerUnknown!, /^unknown.*settle/);
    const timeout = stop({ rounds: [round({ rejectionReason: "wall-clock limit", filesChanged: ["a.ts"] })] });
    assert.match(timeout.layerUnknown!, /slow model or too much work/);
  });
});

void describe("stage chains and reset times", () => {
  void it("says the backup won't run when the box is unticked", () => {
    assert.match(formatStageChainV1(chain(false)), /backup will not take over, because Fall back to backup models is off/);
    assert.doesNotMatch(formatStageChainV1(chain(true)), /will not take over/);
  });

  void it("gives a reset time in the caller's zone and says whether it passed", () => {
    assert.match(formatResetTimeV1("2026-11-05T09:27:00.000Z", NOW, "Asia/Jerusalem"), /11:27.*still ahead/);
    assert.match(formatResetTimeV1("2026-11-05T08:00:00.000Z", NOW, "UTC"), /has passed/);
  });
});
