/** 1.19.8 report item 9: recognise a Publish Checks failure caused by a missing tool or local service. */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyEnvironmentCheckFailureV1, findEnvironmentSignV1 } from "../utils/environmentCheckFailureV1";

void describe("environment check failures (1.19.8 item 9)", () => {
  void it("recognises missing Docker and refused local services", () => {
    for (const line of [
      "FAIL DOCKER_UNAVAILABLE",
      "sh: 1: docker: not found",
      "bash: docker: command not found",
      "zsh: command not found: docker",
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      "Error: connect ECONNREFUSED 127.0.0.1:5432",
      "could not connect to server: Connection refused (localhost:6379)",
      "Error: spawn docker ENOENT",
    ]) {
      assert.ok(findEnvironmentSignV1(`some output\n${line}\nmore`), line);
    }
  });

  void it("is an environment failure only when every failing check shows a sign", () => {
    const docker = { command: "npm run test", output: "715 passed\nFAIL DOCKER_UNAVAILABLE" };
    const realFailure = { command: "npm run test", output: "✖ resumes after retry\n  AssertionError: expected true" };
    assert.deepEqual(classifyEnvironmentCheckFailureV1([docker])?.evidence, ["FAIL DOCKER_UNAVAILABLE"]);
    assert.equal(classifyEnvironmentCheckFailureV1([docker, realFailure]), undefined);
    assert.equal(classifyEnvironmentCheckFailureV1([realFailure]), undefined);
    assert.equal(classifyEnvironmentCheckFailureV1([]), undefined);
  });

  void it("a remote connection refusal is not treated as a local service", () => {
    assert.equal(findEnvironmentSignV1("Error: connect ECONNREFUSED 10.2.3.4:443"), undefined);
  });

  void it("PR #15 review item 2: a missing-tool line beside an ordinary test failure is not an environment failure", () => {
    const passingTestLogsEnoent = {
      command: "npm run test",
      output: [
        "Error: spawn git ENOENT",
        "    at ChildProcess._handle.onexit (node:internal/child_process:285:19)",
        " ✓ src/git.test.ts (4 tests)",
        " FAIL src/parser.test.ts > parses dates",
        "AssertionError: expected '2026-12-11' to equal '2026-12-12'",
        " Tests  1 failed | 41 passed (42)",
      ].join("\n"),
    };
    assert.equal(classifyEnvironmentCheckFailureV1([passingTestLogsEnoent]), undefined);
    for (const failureLine of [
      "not ok 3 - parses dates",
      "  Expected: 5",
      "3 failing",
      "src/index.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      " × parses dates",
    ]) {
      assert.equal(
        classifyEnvironmentCheckFailureV1([{ command: "npm test", output: `spawn docker ENOENT\n${failureLine}` }]),
        undefined,
        failureLine
      );
    }
  });

  void it("PR #15 review item 2: a missing tool with every test passing is still an environment failure", () => {
    const dockerOnly = {
      command: "npm run test",
      output: [
        " Test Files  124 passed (124)",
        "      Tests  715 passed | 0 failed (715)",
        "FAIL DOCKER_UNAVAILABLE",
        "FAIL CLEANUP_FAILED orphan=jester-restore-9ab3d5d1",
      ].join("\n"),
    };
    assert.deepEqual(classifyEnvironmentCheckFailureV1([dockerOnly])?.evidence, ["FAIL DOCKER_UNAVAILABLE"]);
  });

  void it("PR #15 second review item 2: coloured output and Go's '--- FAIL' still count as ordinary failures", () => {
    for (const failureLine of [
      "\u001b[31m1 failed\u001b[39m | 41 passed",
      "\u001b[1mAssertionError\u001b[22m: expected 1 to equal 2",
      "\u001b[31m\u001b[1mFAIL\u001b[22m\u001b[39m src/parser.test.ts > parses dates",
      "--- FAIL: TestParseDates (0.00s)",
    ]) {
      assert.equal(
        classifyEnvironmentCheckFailureV1([{ command: "npm test", output: `spawn docker ENOENT\n${failureLine}` }]),
        undefined,
        JSON.stringify(failureLine)
      );
    }
    // Colour on a passing summary changes nothing: still an environment failure.
    assert.deepEqual(
      classifyEnvironmentCheckFailureV1([{ command: "npm test", output: "\u001b[32m715 passed\u001b[39m\nFAIL DOCKER_UNAVAILABLE" }])?.evidence,
      ["FAIL DOCKER_UNAVAILABLE"]
    );
  });
});

