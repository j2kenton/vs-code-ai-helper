/**
 * v1 fixes items 4 and 5: what kind of failure a check is, and what every Publish card therefore
 * recommends and calls the fix option.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { planInterruptedRecoveryV1 } from "../utils/interruptedRecoveryPlanV1";
import {
  classifyFailedCheckV1,
  describePublishChecksFailureDetailV1,
  describePublishChecksFailureV1,
  planPublishChecksFixV1,
} from "../utils/publishChecksFailureNoticeV1";

const WARNINGS_ONLY = "✖ 1368 problems (0 errors, 1368 warnings)\n  0 errors and 1340 warnings potentially fixable.";
const REAL_LINT = [
  "/ws/src/a.ts",
  "  3:7  error  'x' is assigned a value but never used  @typescript-eslint/no-unused-vars",
  "",
  "✖ 1 problem (1 error, 0 warnings)",
].join("\n");

function failingTestOutput(extra: string, titles: readonly string[] = ["adds two numbers"]): string {
  return [
    extra,
    ...titles.map((title) => `  ✖ ${title} (1.2ms)`),
    `ℹ tests ${titles.length}`,
    "ℹ pass 0",
    `ℹ fail ${titles.length}`,
    "",
    "✖ failing tests:",
    "",
    ...titles.flatMap((title) => [
      "test at out/test/sum.test.js:3:5",
      `✖ ${title} (1.2ms)`,
      "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal",
      "",
    ]),
  ].join("\n");
}

const TEST_FAILURE = { command: "pnpm run test", output: failingTestOutput("ESLint rule loaded") };
const LINT_FAILURE = { command: "pnpm run lint", output: REAL_LINT };

void describe("classifyFailedCheckV1", () => {
  void it("a failing assertion in output that mentions ESLint is a test failure", () => {
    const output = failingTestOutput(`ESLint ran\n${WARNINGS_ONLY}`);
    assert.equal(classifyFailedCheckV1({ command: "pnpm run verify", output }), "test");
  });

  void it("a real lint failure is lint, alone and inside verify", () => {
    assert.equal(classifyFailedCheckV1(LINT_FAILURE), "lintOrType");
    assert.equal(classifyFailedCheckV1({ command: "pnpm run verify", output: REAL_LINT }), "lintOrType");
  });

  void it("a real type failure is a type failure", () => {
    assert.equal(
      classifyFailedCheckV1({ command: "pnpm run verify", output: "src/a.ts(1,1): error TS2322: Type mismatch." }),
      "lintOrType"
    );
  });

  void it("warnings only followed by a different failing step is not lint", () => {
    assert.equal(
      classifyFailedCheckV1({ command: "pnpm run verify", output: `${WARNINGS_ONLY}\nbuild step exited with code 1` }),
      "other"
    );
  });

  void it("a passing test that logs spawn ENOENT plus one failing assertion is a test failure", () => {
    const check = { command: "pnpm run test", output: failingTestOutput("✔ probes\n  Error: spawn x ENOENT") };
    assert.equal(classifyFailedCheckV1(check), "test");
    assert.equal(planPublishChecksFixV1([check]).kind, "test");
  });
});

void describe("the Publish failure cards", () => {
  const three = {
    command: "pnpm run verify",
    output: failingTestOutput(WARNINGS_ONLY, ["names the task", "keeps the order", "counts fields"]),
  };

  void it("chat1's 11:35 state: names the 3 failing tests, says lint is clean, offers to fix the 3", () => {
    const text = describePublishChecksFailureDetailV1({
      failedChecks: [three],
      retriedPasses: [{ command: "[apps/mobile] pnpm run test" }],
      issueCount: 1,
    });
    assert.match(text, /^3 tests fail:/);
    for (const title of ["names the task", "keeps the order", "counts fields"]) assert.ok(text.includes(title), title);
    assert.match(text, /Lint warnings do not block: lint reported 0 errors\./);
    assert.match(text, /\nFor information only: \[apps\/mobile\] pnpm run test passed on a retry/);
    assert.deepEqual(planPublishChecksFixV1([three]), {
      kind: "test",
      recommended: "backToImplementation",
      fixLabel: "Fix the 3 failing tests",
    });
  });

  void it("names at most five tests and counts the rest", () => {
    const titles = ["a1", "a2", "a3", "a4", "a5", "a6", "a7"];
    const text = describePublishChecksFailureDetailV1({
      failedChecks: [{ command: "pnpm run test", output: failingTestOutput("", titles) }],
    });
    assert.match(text, /- and 2 more/);
  });

  void it("Fast Forward and Next Stage sentence: a test-only failure and a lint failure", () => {
    assert.match(describePublishChecksFailureV1({ failedChecks: [TEST_FAILURE] }), /Recommended: Back to Implementation\./);
    assert.match(describePublishChecksFailureV1({ failedChecks: [LINT_FAILURE] }), /Recommended: Fix Linting & Code Errors\./);
  });

  void it("Fast Forward and Next Stage both post the card from the shared helper", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../../src/commands/reviewActions.ts"), "utf8");
    assert.equal(source.match(/await offerPublishChecksFailureCardV1\(/g)?.length, 2);
  });

  void it("the interrupted-run card: a test-only failure and a lint failure", () => {
    const input = { label: "Run Implementation", atPublish: true, checksState: "failed" as const };
    const tests = planInterruptedRecoveryV1({ ...input, failure: planPublishChecksFixV1([TEST_FAILURE]) });
    assert.equal(tests.primary?.label, "Back to Implementation");
    assert.deepEqual(tests.primary?.extraArgs, { stage: "impl" });
    assert.ok(tests.alternatives.some((action) => action.label === "Fix the 1 failing test"));
    const lint = planInterruptedRecoveryV1({ ...input, failure: planPublishChecksFixV1([LINT_FAILURE]) });
    assert.equal(lint.primary?.label, "Fix Linting & Code Errors");
  });

  void it("an unrecognised failure offers no fix round, a missing tool recommends running the checks", () => {
    assert.deepEqual(planPublishChecksFixV1([{ command: "pnpm run build", output: "boom" }]), {
      kind: "other",
      recommended: "backToImplementation",
    });
    assert.deepEqual(planPublishChecksFixV1([{ command: "pnpm run test", output: "Error: spawn docker ENOENT" }]), {
      kind: "environment",
      recommended: "runChecks",
    });
  });
});
