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
});
