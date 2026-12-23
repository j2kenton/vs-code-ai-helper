/**
 * 1.19.8 report item 9: Publish Checks failed only because the machine had no Docker, and every card recommended an
 * AI edit round (Back to Implementation, then Fix Linting & Code Errors again) that cannot fix a missing tool. The
 * likeliest "fix" from such a round is weakening the test script so the step stops running.
 *
 * This recognises a failure whose output shows a missing tool or local service. Pure: no I/O. The card then calls it
 * an environment failure and recommends no AI round. It only fires when EVERY failing check shows such a sign, so a
 * real code failure alongside it is still handled as before.
 */

export interface EnvironmentCheckFailureV1 {
  /** The first line in each failing check's output that shows the missing tool or service. */
  readonly evidence: readonly string[];
}

const ENVIRONMENT_SIGN_PATTERNS_V1: readonly RegExp[] = [
  /\bDOCKER_UNAVAILABLE\b/,
  /\bdocker(?:-compose)?: (?:command )?not found\b/i,
  /\bcommand not found: docker\b/i,
  /Cannot connect to the Docker daemon/i,
  /\bis the docker daemon running\b/i,
  /\b(?:ECONNREFUSED|connection refused)\b[^\n]*\b(?:127\.0\.0\.1|localhost|::1|0\.0\.0\.0)\b/i,
  /\b(?:127\.0\.0\.1|localhost|::1)(?::\d+)?\b[^\n]*\b(?:ECONNREFUSED|connection refused)\b/i,
  /\bspawn [\w./-]+ ENOENT\b/,
];

/** The first line of `output` showing a missing tool or local service, or undefined. */
export function findEnvironmentSignV1(output: string): string | undefined {
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length > 0 && ENVIRONMENT_SIGN_PATTERNS_V1.some((pattern) => pattern.test(line))) {
      return line.length > 200 ? `${line.slice(0, 199)}…` : line;
    }
  }
  return undefined;
}

/**
 * An environment failure when every failing check's output shows a missing tool or local service; otherwise
 * undefined (no failing checks, or at least one failure without such a sign).
 */
export function classifyEnvironmentCheckFailureV1(
  failedChecks: readonly { readonly command: string; readonly output: string }[]
): EnvironmentCheckFailureV1 | undefined {
  if (failedChecks.length === 0) {return undefined;}
  const evidence: string[] = [];
  for (const check of failedChecks) {
    const sign = findEnvironmentSignV1(check.output);
    if (sign === undefined) {return undefined;}
    evidence.push(sign);
  }
  return { evidence: [...new Set(evidence)] };
}

/** The card's notice for an environment failure. Names the evidence and the owner's next steps. */
export function describeEnvironmentCheckFailureV1(failure: EnvironmentCheckFailureV1, summary: string): string {
  return (
    `Publish checks found issues: ${summary} This looks like an environment failure, not a code problem: ` +
    `${failure.evidence.map((line) => `"${line}"`).join("; ")}. An AI edit round cannot install a missing tool or ` +
    "start a local service, so none is recommended. Run the checks on a machine that has it (then Run Publish " +
    "Checks here), or record the failure and its reason when you choose Publish Anyway."
  );
}
