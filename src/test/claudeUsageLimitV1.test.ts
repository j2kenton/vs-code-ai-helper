/**
 * Claude Code's "You've hit your … limit" must read as a usage limit, and its
 * model warning must never stand in for the real reason.
 */
import * as assert from "node:assert/strict";
// See cliRetryEvidence.test.ts for why child_process is required this way.
import cp = require("child_process");
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { __testOnly, execCliAgent } from "../runners/cliAgentRunner";
import { getCliProvider } from "../runners/providers";
import { classifyFailure, parseQuotaResetV1 } from "../utils/quota";

const { toFriendlyError } = __testOnly;

const claude = getCliProvider("claude-cli")!;
const editMode = { ...claude, structuredEventStream: undefined };
const WARNING = '[claude-code:unrecognized_model] {"model":"claude-sonnet-5-6","query_source":"sdk"}';
const LIMIT = "You've hit your 5-hour limit · resets 1pm (Asia/Jerusalem)";

const fail = (def: typeof claude, stderr: string, stdout: string, code = 1) =>
  toFriendlyError(def, "claude-sonnet-5-6", code, stderr, stdout);
const kind = (friendly: ReturnType<typeof fail>) =>
  classifyFailure({ errorMessage: friendly.message, structuredQuotaSignal: friendly.quotaSignal }).failureKind;

void describe("Claude Code usage limits", () => {
  void it("replays the recorded round as a quota failure that resets at 1pm in Jerusalem", () => {
    const friendly = fail(editMode, `${WARNING}\n`, `${LIMIT}\n`);
    assert.equal(kind(friendly), "quota");
    assert.equal(friendly.authFailure, false);
    assert.ok(!friendly.message.includes("unrecognized_model"));
    assert.match(friendly.message, /5-hour usage limit is used up; it resets 1pm \(Asia\/Jerusalem\)/);
    // 06:00 UTC is 08:00 in Jerusalem (UTC+2 in December), so 1pm is 11:00 UTC.
    assert.equal(parseQuotaResetV1(friendly.message, new Date("2026-12-23T06:00:00.000Z")), "2026-12-23T11:00:00.000Z");
  });

  void it("reads a text-mode error event's result, a weekly limit and a curly apostrophe", () => {
    const event = JSON.stringify({ type: "result", subtype: "success", is_error: true, result: LIMIT });
    assert.equal(kind(fail(claude, WARNING, event)), "quota");
    const weekly = fail(editMode, "", "You’ve hit your weekly limit");
    assert.equal(kind(weekly), "quota");
    assert.match(weekly.message, /weekly usage limit is used up; check the provider/);
  });

  void it("ignores the words earlier in the output when the final message is something else", () => {
    const friendly = fail(editMode, "", `src/a.ts: "${LIMIT}"\n${LIMIT}\nError: the build failed`);
    assert.equal(friendly.quotaSignal, false);
    assert.equal(kind(friendly), "generic");
  });
});

void describe("the unrecognized_model warning", () => {
  void it("gives way to any other error", () => {
    for (const friendly of [
      fail(editMode, WARNING, "Error: disk full"),
      fail(editMode, `${WARNING}\nError: disk full`, ""),
      fail(claude, WARNING, JSON.stringify({ type: "result", is_error: true, result: "Error: disk full" })),
    ]) {
      assert.match(friendly.message, /disk full/);
      assert.ok(!friendly.message.includes("unrecognized_model"), friendly.message);
    }
  });

  void it("is shown when it is the only output", () => {
    assert.match(fail(editMode, WARNING, "").message, /unrecognized_model/);
  });

  void it("changes nothing on an exit 0 with normal output", async (t) => {
    let child: EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    t.mock.method(cp, "spawn", (command: string) => {
      const spawned = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        pid: undefined,
        kill: () => {},
      });
      if (command === "where.exe" || command === "which") {
        process.nextTick(() => spawned.emit("close", 0));
      } else {
        child = spawned;
      }
      return spawned;
    });
    const result = execCliAgent({
      def: { ...editMode, buildArgs: () => ["run"] },
      mode: "edit",
      model: undefined,
      prompt: "prompt",
      cwd: process.cwd(),
      token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) },
    });
    await new Promise((resolve) => setImmediate(resolve));
    child!.stderr.emit("data", Buffer.from(`${WARNING}\n`));
    child!.stdout.emit("data", Buffer.from("All done.\n"));
    child!.emit("close", 0, null);
    assert.equal((await result).status, "completed");
  });
});

void describe("Claude Code usage limits classified from the failure text alone", () => {
  const { diagnosticText } = fail(editMode, "", LIMIT);
  const kindOfText = (errorMessage: string) => classifyFailure({ errorMessage }).failureKind;

  void it("reads the runner's diagnostic text with and without Ensemble's lead-ins", () => {
    assert.equal(diagnosticText, `Claude Code CLI failed: ${LIMIT}`);
    for (const text of [
      diagnosticText,
      `cliExit.1: ${diagnosticText}`,
      `invoked, but the request failed - cliExit.1: ${diagnosticText}`,
      `invoked, but the request failed after the response started - cliExit.1: ${diagnosticText}`,
      LIMIT,
      "You’ve hit your 5-hour limit · resets Dec 30, 5pm (Asia/Jerusalem).",
    ]) {
      assert.equal(kindOfText(text), "quota", text);
    }
  });

  void it("reads a weekly limit without a reset time, and invents no time", () => {
    const weekly = "cliExit.1: Claude Code CLI failed: You've hit your weekly limit";
    assert.equal(kindOfText(weekly), "quota");
    assert.equal(parseQuotaResetV1(weekly, new Date("2026-12-24T23:05:00.000Z")), undefined);
  });

  void it("reads 'You've hit your limit' as a whole message, with a reset and saved progress", () => {
    for (const text of [
      "You've hit your limit",
      "You’ve hit your limit · resets 1pm (Asia/Jerusalem)",
      "You've hit your limit · resets Dec 30, 5pm (Asia/Jerusalem) · progress saved",
      "You've hit your limit · progress saved",
      "cliExit.1: Claude Code CLI failed: You've hit your limit",
    ]) {
      assert.equal(kindOfText(text), "quota", text);
    }
    const friendly = fail(editMode, "", "You've hit your limit · resets 1pm (Asia/Jerusalem) · progress saved");
    assert.equal(kind(friendly), "quota");
    assert.match(friendly.message, /Claude Code CLI's usage limit is used up; it resets 1pm \(Asia\/Jerusalem\)\./);
  });

  void it("does not read the unnamed form inside a longer text", () => {
    for (const text of [
      "Claude Code CLI failed: src/a.ts: You've hit your limit",
      "Claude Code CLI failed: You've hit your limit of retries",
    ]) {
      assert.equal(kindOfText(text), "generic", text);
    }
    const friendly = fail(editMode, "", "Error: the build failed\nYou've hit your limit");
    assert.equal(friendly.quotaSignal, false);
    assert.equal(kind(friendly), "generic");
  });

  void it("does not read words that are only quoted or followed by something else", () => {
    for (const text of [
      `Claude Code CLI failed: src/a.ts: "${LIMIT}"`,
      `Claude Code CLI failed: src/a.ts: ${LIMIT}`,
      `${diagnosticText} Error: the build failed`,
      `${diagnosticText.replace(" (Asia/Jerusalem)", "")} Error: the build failed`,
      `invoked, but the request failed - cliExit.3: Antigravity CLI failed: ${LIMIT}`,
      `invoked, but the request failed - cliExit.3: Antigravity CLI failed: error - ${diagnosticText}`,
    ]) {
      assert.equal(kindOfText(text), "generic", text);
    }
  });
});
