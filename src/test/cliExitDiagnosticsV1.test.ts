/**
 * 1.19.8 report item 10, part 2: a failed CLI Implementation round's run log keeps the exit code
 * (or signal) and the last stderr and stdout lines, with provider advisory lines marked.
 */
import * as assert from "node:assert/strict";
// See cliRetryEvidence.test.ts for why child_process is required this way.
import cp = require("child_process");
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import { execCliAgent, __testOnly } from "../runners/cliAgentRunner";
import { CliProviderDefinition, getCliProvider } from "../runners/providers";
import {
  buildCliExitDiagnosticsV1,
  CLI_EXIT_TAIL_LINE_MAX_CHARS_V1,
  formatCliExitDiagnosticsSectionV1,
} from "../utils/cliExitDiagnosticsV1";

const WARNING =
  "Warning: this sign-in can end at any time from now until 2026-12-11. Renewing it does not move that date.";

void describe("CLI exit diagnostics for the Implementation run log (1.19.8 item 10, part 2)", () => {
  void it("keeps the exit code, the signal and the last lines of each stream, marking advisory lines", () => {
    const diagnostics = buildCliExitDiagnosticsV1(1, null, `${WARNING}\n\nAPI Error: 500\n`, "partial output\n");
    assert.equal(diagnostics.exitCode, 1);
    assert.equal(diagnostics.signal, null);
    assert.deepEqual(diagnostics.stderrTail, [`[advisory] ${WARNING}`, "API Error: 500"]);
    assert.deepEqual(diagnostics.stdoutTail, ["partial output"]);

    const section = formatCliExitDiagnosticsSectionV1(diagnostics);
    assert.match(section, /^## Process exit\n\nExit code: 1\nSignal: none\n/);
    assert.match(section, /Last 2 stderr line\(s\):/);
    assert.match(section, /API Error: 500/);
    assert.match(section, /Lines marked \[advisory\] are provider notices, not the failure's cause\./);
  });

  void it("keeps only the last lines, clips long lines, and says when a stream was empty", () => {
    const stderr = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
    const long = "x".repeat(CLI_EXIT_TAIL_LINE_MAX_CHARS_V1 + 50);
    const diagnostics = buildCliExitDiagnosticsV1(null, "SIGTERM", stderr, long);
    assert.equal(diagnostics.stderrTail.length, 20);
    assert.equal(diagnostics.stderrTail[0], "line 11");
    assert.equal(diagnostics.stderrTail[19], "line 30");
    assert.equal(diagnostics.stdoutTail[0]?.length, CLI_EXIT_TAIL_LINE_MAX_CHARS_V1 + 1);

    const section = formatCliExitDiagnosticsSectionV1(buildCliExitDiagnosticsV1(null, "SIGTERM", "", ""));
    assert.match(section, /Exit code: none\nSignal: SIGTERM/);
    assert.match(section, /stderr: \(empty\)/);
    assert.match(section, /stdout: \(empty\)/);
    assert.doesNotMatch(section, /\[advisory\]/);
  });

  void it("fences the tails so a backtick run in the output cannot close the block", () => {
    const section = formatCliExitDiagnosticsSectionV1(buildCliExitDiagnosticsV1(2, null, "bad ``` fence", ""));
    assert.match(section, /````\nbad ``` fence\n````/);
  });

  void it("carries the diagnostics onto a failed Implementation result and never onto a completed one", () => {
    const codex = getCliProvider("codex-cli");
    assert.ok(codex);
    const diagnostics = buildCliExitDiagnosticsV1(1, null, "API Error: 500", "");
    const failed = __testOnly.toCliImplementationRunResult(
      codex,
      { status: "failed", output: "", errorMessage: "Codex CLI failed", exitDiagnosticsV1: diagnostics },
      [],
      false
    );
    assert.deepEqual(failed.exitDiagnosticsV1, diagnostics);
    const completed = __testOnly.toCliImplementationRunResult(codex, { status: "completed", output: "done" }, ["a.ts"], false);
    assert.equal(completed.exitDiagnosticsV1, undefined);
  });
});

void describe("execCliAgent records exit diagnostics on a failed exit (1.19.8 item 10, part 2)", () => {
  const fakeDef = (): CliProviderDefinition => ({
    id: "opencode-cli",
    label: "Exit Diagnostics Test CLI",
    command: `exit-diagnostics-test-cli-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    installHint: "n/a",
    loginHint: "n/a",
    authErrorMarkers: [],
    signInLabel: "Sign in",
    models: [],
    usesLastMessageFile: false,
    textModeResponseContractV1: "repurposed-interactive-flow",
    buildArgs(): string[] {
      return ["run"];
    },
  });

  const fakeToken = (): vscode.CancellationToken => ({
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose(): void {} }),
  });

  function installFakeSpawn(t: import("node:test").TestContext): { child: EventEmitter } {
    const handle: { child: EventEmitter } = { child: undefined as unknown as EventEmitter };
    t.mock.method(cp, "spawn", (command: string) => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        pid?: number;
        kill: () => void;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = undefined;
      child.kill = () => {};
      if (command === "where.exe" || command === "which") {
        process.nextTick(() => child.emit("close", 0));
      } else {
        handle.child = child;
      }
      return child;
    });
    return handle;
  }

  const runOnce = async (
    t: import("node:test").TestContext,
    drive: (child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }) => void
  ): Promise<Awaited<ReturnType<typeof execCliAgent>>> => {
    const handle = installFakeSpawn(t);
    const resultPromise = execCliAgent({
      def: fakeDef(),
      mode: "text",
      model: undefined,
      prompt: "prompt",
      cwd: process.cwd(),
      token: fakeToken(),
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(handle.child, "the main provider spawn must have been invoked");
    drive(handle.child as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter });
    return resultPromise;
  };

  void it("a non-zero exit keeps its code and both stream tails, the advisory marked", async (t) => {
    const result = await runOnce(t, (child) => {
      child.stderr.emit("data", Buffer.from(`${WARNING}\nAPI Error: 500\n`));
      child.stdout.emit("data", Buffer.from("working\n"));
      child.emit("close", 1, null);
    });
    assert.equal(result.status, "failed");
    assert.equal(result.exitDiagnosticsV1?.exitCode, 1);
    assert.equal(result.exitDiagnosticsV1?.signal, null);
    assert.deepEqual(result.exitDiagnosticsV1?.stderrTail, [`[advisory] ${WARNING}`, "API Error: 500"]);
    assert.deepEqual(result.exitDiagnosticsV1?.stdoutTail, ["working"]);
  });

  void it("a successful exit records no diagnostics", async (t) => {
    const result = await runOnce(t, (child) => {
      child.stderr.emit("data", Buffer.from(`${WARNING}\n`));
      child.stdout.emit("data", Buffer.from("all done\n"));
      child.emit("close", 0, null);
    });
    assert.equal(result.status, "completed");
    assert.equal(result.exitDiagnosticsV1, undefined);
  });
});
