/**
 * 1.19.8 report item 10: Claude Code's "Warning: this sign-in can end at any time …" advisory, printed on stderr on a
 * working sign-in, was read as an authentication failure, so a failed round was sent to re-login and its backup was
 * held back. The advisory is now never the failure message and never an auth signal on its own.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { __testOnly } from "../runners/cliAgentRunner";
import { getCliProvider } from "../runners/providers";
import { isAuthenticationFailure } from "../utils/quota";

const { toFriendlyError, stripProviderAdvisoryLinesV1 } = __testOnly;

const WARNING =
  "Warning: this sign-in can end at any time from now until 2026-12-11. Renewing it does not move that date. " +
  "Run claude auth login now, or use claude setup-token for unattended jobs.";

function claude(): NonNullable<ReturnType<typeof getCliProvider>> {
  const def = getCliProvider("claude-cli");
  assert.ok(def, "claude-cli provider is registered");
  return def;
}

void describe("Claude Code sign-in advisory (1.19.8 item 10)", () => {
  void it("the warning and then exit 1 with no other output is not an auth failure, and the warning is not the message", () => {
    const friendly = toFriendlyError(claude(), "claude-sonnet-5-5@high", 1, `${WARNING}\n`, "");
    assert.equal(friendly.authFailure, false);
    assert.equal(isAuthenticationFailure(friendly.diagnosticText), false);
    assert.doesNotMatch(friendly.message, /sign-in can end/);
    assert.match(friendly.message, /exit code 1/);
  });

  void it("the warning and then 'API Error: 500' fails with that error, not as auth", () => {
    const friendly = toFriendlyError(claude(), "claude-sonnet-5-5@high", 1, `${WARNING}\nAPI Error: 500 Internal Server Error\n`, "");
    assert.equal(friendly.authFailure, false);
    assert.equal(isAuthenticationFailure(friendly.diagnosticText), false);
    assert.match(friendly.message, /API Error: 500/);
    assert.doesNotMatch(friendly.message, /sign-in can end/);
  });

  void it("'Invalid API key · Please run /login' is still an auth failure", () => {
    const friendly = toFriendlyError(claude(), "claude-sonnet-5-5@high", 1, "Invalid API key · Please run /login\n", "");
    assert.ok(friendly.authFailure || isAuthenticationFailure(friendly.diagnosticText));
  });

  void it("the advisory is stripped whether it comes as one line or split over three", () => {
    assert.equal(stripProviderAdvisoryLinesV1(`${WARNING}\nreal error`), "real error");
    const split = [
      "Warning: this sign-in can end at any time from now until 2026-12-11.",
      "Renewing it does not move that date.",
      "Run claude auth login now, or use claude setup-token for unattended jobs.",
      "API Error: 500",
    ].join("\n");
    assert.equal(stripProviderAdvisoryLinesV1(split), "API Error: 500");
    assert.equal(stripProviderAdvisoryLinesV1("Please sign in again"), "Please sign in again", "other sign-in text is untouched");
  });
});
