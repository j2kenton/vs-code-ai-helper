/**
 * f10 item 1: git's push error in plain words, with the next step.
 *
 * Pure: no vscode, no I/O. The push runs with `LC_ALL=C`, so git's own text is in English.
 */

export type PushFailureKindV1 =
  | "remoteAhead"
  | "upstreamNameMismatch"
  | "authRefused"
  | "network"
  | "remoteRule"
  | "other";

export interface PushFailureTextV1 {
  readonly kind: PushFailureKindV1;
  /** Why the push did not happen, with no closing full stop. */
  readonly reason: string;
  /** What the owner does next, as a full sentence. */
  readonly nextStep: string;
}

export interface PushFailureInputV1 {
  readonly errorText: string;
  readonly remoteName: string;
  readonly remoteUrl?: string;
  /** The branch on the remote that was pushed to. */
  readonly branch: string;
}

export const PULL_THEN_PUSH_STEP_V1 = "choose Sync Changes in Source Control (or pull, then push).";

/** Remove any user name or token carried in a URL. */
export function redactUrlCredentialsV1(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s'"]*@/gi, "$1")
    .replace(/(^|[\s'"])[\w.+%-]+(?::[^\s'"@/]+)?@([\w.-]+:[\w~./-]+\.git\b)/g, "$1$2");
}

/** "GitHub" for a remote on github.com, else the remote's own name. */
export function describeRemoteHostV1(remoteName: string, remoteUrl: string | undefined): string {
  const url = remoteUrl?.trim() ?? "";
  const host = url.includes("://")
    ? /^[a-z][a-z0-9+.-]*:\/\/(?:[^/]*@)?([^/:]+)/i.exec(url)?.[1]
    : /^(?:[^/@]+@)?([^/:]+):/.exec(url)?.[1];
  return host && /^(?:[\w-]+\.)?github\.com$/i.test(host) ? "GitHub" : remoteName;
}

/** Git's own first error line: the first `error:`, `fatal:` or rejected-ref line, else its first line. */
function firstGitErrorLineV1(errorText: string): string {
  const lines = errorText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^git \w+ failed with code/.test(line) && !/^To /.test(line));
  return (
    lines.find((line) => /^(?:remote: )?(?:error|fatal):|^! \[/i.test(line)) ??
    lines[0] ??
    errorText.trim()
  );
}

export function describePushFailureV1(input: PushFailureInputV1): PushFailureTextV1 {
  const text = input.errorText;
  const host = describeRemoteHostV1(input.remoteName, input.remoteUrl);
  const result = (kind: PushFailureKindV1, reason: string, nextStep: string): PushFailureTextV1 => ({
    kind,
    reason: redactUrlCredentialsV1(reason),
    nextStep: redactUrlCredentialsV1(nextStep),
  });

  // A server-side rule says "[remote rejected]"; a branch that is merely behind says "[rejected]".
  if (/protected branch|protected ref|repository rule violations|hook declined|push declined|\bGH0\d\d\b/i.test(text)) {
    return result(
      "remoteRule",
      `a rule on ${host} refused the push`,
      "Check the branch protection or push rules, or push to another branch and open a pull request."
    );
  }
  if (/fetch first|non-fast-forward|tip of your current branch is behind|remote contains work that you do/i.test(text)) {
    return result(
      "remoteAhead",
      `${host} has newer commits on ${input.branch}`,
      `${PULL_THEN_PUSH_STEP_V1[0]!.toUpperCase()}${PULL_THEN_PUSH_STEP_V1.slice(1)} ` +
        "Ensemble doesn't merge or rebase by itself."
    );
  }
  if (/upstream branch of your current branch does not match/i.test(text)) {
    return result(
      "upstreamNameMismatch",
      "this branch's upstream has a different name, so a plain push doesn't say where to go",
      `Push it yourself with: git push ${input.remoteName} HEAD:${input.branch}`
    );
  }
  if (
    /authentication failed|permission denied|permission to .+ denied|could not read (?:username|password)|terminal prompts disabled|access denied|invalid username or password|repository not found|returned error: 40[13]/i.test(
      text
    )
  ) {
    return result(
      "authRefused",
      `${host} refused the sign-in or permission`,
      "Sign in again and check you have write access, then push from Source Control."
    );
  }
  if (
    /could not resolve host|connection timed out|operation timed out|connection refused|connection reset|failed to connect|couldn't connect|network is unreachable|no route to host|remote end hung up|early EOF|SSL_ERROR|SSL certificate/i.test(
      text
    )
  ) {
    return result(
      "network",
      `${host} couldn't be reached over the network`,
      "Check the connection, then push from Source Control."
    );
  }
  return result("other", firstGitErrorLineV1(text), "Fix that, then push from Source Control.");
}

/** "main has 1 commit on this machine that isn't on GitHub yet." */
export function describeUnpushedCommitsV1(input: {
  readonly count: number;
  readonly branch: string;
  readonly remoteName: string;
  readonly remoteUrl?: string;
}): string {
  const host = describeRemoteHostV1(input.remoteName, input.remoteUrl);
  const commits = input.count === 1 ? "1 commit" : `${input.count} commits`;
  const verb = input.count === 1 ? "isn't" : "aren't";
  return `${input.branch} has ${commits} on this machine that ${verb} on ${host} yet.`;
}
