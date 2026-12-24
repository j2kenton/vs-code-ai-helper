/**
 * bugs5 Step 16: the plain-words failure line for a Publish Checks run that did not pass.
 *
 * It names what failed (the failing tests per package, or the failing checks when no test was
 * recognised) and points at the fix round. It does not suggest Publish Anyway: that stays
 * reachable from Commit & Push, as an alternative that is not recommended.
 */
import type { FailingTestSummaryV1 } from "./failingTestsV1";
import { extractFailingTestsV1, FAILING_TEST_INDEX_MARKER_V1, splitFailingTestIndexV1 } from "./failingTestsV1";
import { classifyEnvironmentCheckFailureV1, showsOrdinaryTestFailureV1 } from "./environmentCheckFailureV1";
import { FILES_CHANGED_DURING_CHECKS_ADVICE_V1, type PublishChecksOutcomeV1 } from "./publishChecksOutcomeV1";

export const PUBLISH_CHECKS_FIX_ACTION_LABEL_V1 = "Fix Linting & Code Errors";

/** Both a fresh result (with `failingTests`) and the persisted `lintPayload` (output only) fit. */
interface FailedCheckV1 {
  readonly command: string;
  readonly output?: string;
  readonly failingTests?: FailingTestSummaryV1;
}

const INDEX_FILE_LINE_RE = /^- (\S+\.(?:[cm]?[jt]sx?)): /;

/**
 * The persisted payload drops `failingTests` but keeps the failing-test index at the top of each
 * check's stored output; read the total and the per-file lines back from it.
 */
function failingTestsOfV1(check: FailedCheckV1): FailingTestSummaryV1 | undefined {
  if (check.failingTests !== undefined) {
    return check.failingTests;
  }
  const { index } = splitFailingTestIndexV1(check.output ?? "");
  if (index === "") {
    return undefined;
  }
  const total = Number(new RegExp(`^${FAILING_TEST_INDEX_MARKER_V1.replace("(", "\\(")}(\\d+)\\)`).exec(index)?.[1]);
  const tests = index
    .split(/\r?\n/)
    .filter((line) => line.startsWith("- ") && !line.startsWith("- …"))
    .map((line) => {
      const file = INDEX_FILE_LINE_RE.exec(line)?.[1];
      return { ...(file !== undefined ? { file } : {}), title: line.slice(2) };
    });
  return { total: Number.isFinite(total) && total >= tests.length ? total : tests.length, tests };
}

/** `packages/<name>/...` names its package; any other test file belongs to the root project. */
function packageLabelForTestFileV1(file: string | undefined): string | undefined {
  if (file === undefined) {
    return undefined;
  }
  const match = /(?:^|[\\/])packages[\\/]([^\\/]+)[\\/]/.exec(file.replace(/^\.[\\/]/, ""));
  return match ? match[1] : "unit tests";
}

/** A short, owner-readable name for a check command ("pnpm run lint" becomes "lint"). */
function shortCheckNameV1(command: string): string {
  const trimmed = command.trim();
  const stripped = trimmed.replace(/^(?:pnpm|npm|yarn)\s+(?:--[^\s]+\s+(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:run\s+)?/, "");
  return stripped.length > 0 ? stripped : trimmed;
}

/** Failing-test counts per package for one failed check, in first-seen order. */
function countFailingTestsByPackageV1(check: FailedCheckV1): Map<string, number> {
  const counts = new Map<string, number>();
  const summary = failingTestsOfV1(check);
  if (summary === undefined || summary.total <= 0) {
    return counts;
  }
  for (const test of summary.tests) {
    const label = packageLabelForTestFileV1(test.file) ?? shortCheckNameV1(check.command);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const listed = summary.tests.length;
  if (summary.total > listed) {
    const label = shortCheckNameV1(check.command);
    counts.set(label, (counts.get(label) ?? 0) + (summary.total - listed));
  }
  return counts;
}

/**
 * "Publish Checks failed: 6 tests (5 in unit tests, 1 in ensemble-core). Recommended: Back to
 * Implementation." Checks that failed without a recognised failing test are named after the tests,
 * for example "Publish Checks failed: lint, check-types."
 */
export function describePublishChecksFailureV1(
  lintPayload: { readonly failedChecks?: readonly FailedCheckV1[] } | undefined,
  options?: { readonly recommendation?: boolean }
): string {
  const failed = lintPayload?.failedChecks ?? [];
  const perPackage = new Map<string, number>();
  const otherChecks: string[] = [];
  for (const check of failed) {
    const counts = countFailingTestsByPackageV1(check);
    if (counts.size === 0) {
      const name = shortCheckNameV1(check.command);
      if (!otherChecks.includes(name)) {
        otherChecks.push(name);
      }
      continue;
    }
    for (const [label, count] of counts) {
      perPackage.set(label, (perPackage.get(label) ?? 0) + count);
    }
  }
  const parts: string[] = [];
  const testTotal = [...perPackage.values()].reduce((sum, count) => sum + count, 0);
  if (testTotal > 0) {
    const breakdown = [...perPackage.entries()].map(([label, count]) => `${count} in ${label}`).join(", ");
    parts.push(`${testTotal} ${testTotal === 1 ? "test" : "tests"} (${breakdown})`);
  }
  if (otherChecks.length > 0) {
    parts.push(otherChecks.join(", "));
  }
  const what = parts.length > 0 ? `: ${parts.join("; ")}` : "";
  let recommendation = "";
  if (options?.recommendation !== false && failed.length > 0) {
    const plan = planPublishChecksFixV1(failed);
    const label =
      plan.recommended === "fix"
        ? PUBLISH_CHECKS_FIX_ACTION_LABEL_V1
        : plan.recommended === "runChecks"
          ? "Run Publish Checks"
          : "Back to Implementation";
    recommendation = ` Recommended: ${label}.`;
  }
  return `Publish Checks failed${what}.${recommendation}`;
}

export type FailedCheckKindV1 = "test" | "lintOrType" | "other";

// eslint-disable-next-line no-control-regex
const ANSI_CODES_RE_V1 = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const ESLINT_SUMMARY_LINE_RE_V1 = /^\s*✖\s+\d+\s+problems?\s+\((\d+)\s+errors?,\s*\d+\s+warnings?\)/;

function outputLinesV1(check: FailedCheckV1): string[] {
  return (check.output ?? "").replace(ANSI_CODES_RE_V1, "").split(/\r?\n/);
}

/** True for a command that only lints or type-checks; an aggregate such as `verify` is not one. */
function isLintOrTypeCommandV1(command: string): boolean {
  if (/&&|\|\||;/.test(command)) return false;
  return /\blint\b|\beslint\b|check[-_:]?types?\b|type[-_]?check|\btsc\b/i.test(shortCheckNameV1(command));
}

function failingSummaryV1(check: FailedCheckV1): FailingTestSummaryV1 {
  return (
    failingTestsOfV1(check) ??
    extractFailingTestsV1(outputLinesV1(check).filter((line) => !ESLINT_SUMMARY_LINE_RE_V1.test(line)).join("\n"))
  );
}

/**
 * v1 fixes item 5: what kind of failure one failed check is, decided from what failed rather than
 * from words such as "ESLint" appearing anywhere in the output. The first matching rule wins.
 */
export function classifyFailedCheckV1(check: FailedCheckV1): FailedCheckKindV1 {
  if (failingSummaryV1(check).tests.length > 0) {
    return "test";
  }
  const lines = outputLinesV1(check);
  const lintError = lines.some((line) => Number(ESLINT_SUMMARY_LINE_RE_V1.exec(line)?.[1] ?? 0) > 0);
  if (lintError || lines.some((line) => /\berror TS\d{3,5}:/.test(line)) || isLintOrTypeCommandV1(check.command)) {
    return "lintOrType";
  }
  const withoutSummaries = lines.filter((line) => !ESLINT_SUMMARY_LINE_RE_V1.test(line)).join("\n");
  return showsOrdinaryTestFailureV1(withoutSummaries) ? "test" : "other";
}

export interface PublishChecksFixPlanV1 {
  readonly kind: FailedCheckKindV1 | "environment";
  readonly recommended: "fix" | "backToImplementation" | "runChecks";
  /** The `runLintingFixes` option's name; absent when a fix round is not offered. */
  readonly fixLabel?: string;
}

/** The name the fix option gets when only tests fail. */
export function fixFailingTestsLabelV1(count: number): string {
  if (count <= 0) return "Fix the failing tests";
  return count === 1 ? "Fix the 1 failing test" : `Fix the ${count} failing tests`;
}

/** v1 fixes items 4 and 5: the one rule every Publish card takes its recommendation and fix option from. */
export function planPublishChecksFixV1(failedChecks: readonly FailedCheckV1[]): PublishChecksFixPlanV1 {
  const classified = failedChecks.map((check) => ({ check, kind: classifyFailedCheckV1(check) }));
  if (classified.some((entry) => entry.kind === "lintOrType")) {
    return { kind: "lintOrType", recommended: "fix", fixLabel: PUBLISH_CHECKS_FIX_ACTION_LABEL_V1 };
  }
  const environment = classifyEnvironmentCheckFailureV1(
    failedChecks.map((check) => ({ command: check.command, output: check.output ?? "" }))
  );
  if (environment !== undefined) {
    return { kind: "environment", recommended: "runChecks" };
  }
  const testChecks = classified.filter((entry) => entry.kind === "test").map((entry) => failingSummaryV1(entry.check));
  if (testChecks.length > 0) {
    const counted = testChecks.every((summary) => summary.tests.length > 0);
    const total = testChecks.reduce((sum, summary) => sum + summary.total, 0);
    return { kind: "test", recommended: "backToImplementation", fixLabel: fixFailingTestsLabelV1(counted ? total : 0) };
  }
  return { kind: "other", recommended: "backToImplementation" };
}

/**
 * v1 fixes item 4: what failed, in plain words, for the main failure card. Names up to five failing
 * tests, says lint warnings do not block, and keeps checks that passed on a retry apart.
 */
export function describePublishChecksFailureDetailV1(result: {
  readonly failedChecks?: readonly FailedCheckV1[];
  readonly retriedPasses?: readonly { readonly command: string }[];
  readonly summary?: string;
  readonly issueCount?: number;
}): string {
  const failed = result.failedChecks ?? [];
  const tests: { readonly file?: string; readonly title: string }[] = [];
  let testTotal = 0;
  const others: string[] = [];
  let unnamedTests = false;
  for (const check of failed) {
    const summary = failingSummaryV1(check);
    if (summary.tests.length > 0) {
      tests.push(...summary.tests);
      testTotal += summary.total;
      continue;
    }
    if (classifyFailedCheckV1(check) === "test") unnamedTests = true;
    others.push(shortCheckNameV1(check.command));
  }
  const parts: string[] = [];
  if (testTotal > 0) {
    const named = tests.slice(0, 5).map((test) => `- ${test.file ? `${test.file}: ` : ""}${test.title}`);
    if (testTotal > named.length) named.push(`- and ${testTotal - named.length} more`);
    parts.push(`${testTotal} ${testTotal === 1 ? "test fails" : "tests fail"}:\n${named.join("\n")}`);
  }
  if (others.length > 0) {
    parts.push(
      `${others.length} ${testTotal > 0 ? "other " : ""}${others.length === 1 ? "check" : "checks"} failed: ` +
        `${others.join(", ")}.` +
        (unnamedTests ? " Tests failed, but the output does not name them." : "")
    );
  }
  const diagnostics = (result.issueCount ?? failed.length) - failed.length;
  if (diagnostics > 0) {
    parts.push(`${diagnostics} editor ${diagnostics === 1 ? "diagnostic remains" : "diagnostics remain"}.`);
  }
  // What the run's summary says beyond the count (unrun checks, unconfigured scripts) is kept.
  const extra = (result.summary ?? "")
    .replace(/\d+ completion check\(s\) failed(?:; \d+ editor diagnostic\(s\) remain)?\.?/, "")
    .replace(/\s*\(\d+ check\(s\) required a retry[^)]*\)/, "")
    .trim();
  if (extra.length > 0) {
    parts.push(extra);
  }
  const lintErrorCounts = failed.flatMap((check) =>
    outputLinesV1(check).flatMap((line) => {
      const match = ESLINT_SUMMARY_LINE_RE_V1.exec(line);
      return match ? [Number(match[1])] : [];
    })
  );
  if (lintErrorCounts.length > 0 && lintErrorCounts.every((errors) => errors === 0)) {
    parts.push("Lint warnings do not block: lint reported 0 errors.");
  }
  const retried = result.retriedPasses ?? [];
  if (retried.length > 0) {
    parts.push(
      `For information only: ${retried.map((entry) => shortCheckNameV1(entry.command)).join(", ")} ` +
        "passed on a retry and is not part of this failure."
    );
  }
  return parts.join("\n");
}

function clockV1(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Why Fix Linting & Code Errors has no saved checks report to work from, in plain words. "Have not
 * run yet" is said only when no run has happened at all; once a run has happened, the line says
 * what became of it.
 */
export function describeNoUsableChecksResultV1(record: PublishChecksOutcomeV1 | undefined): string {
  if (record === undefined) {
    return "Publish Checks have not run yet. Run them first.";
  }
  const earlier =
    record.outcome === "cancelled" || record.outcome === "interrupted" || record.outcome === "running"
      ? record.lastCompleted
      : undefined;
  const earlierNote =
    earlier === undefined
      ? ""
      : `, and the earlier run (${earlier.outcome} at ${clockV1(earlier.at)}) has no report saved for this code`;
  switch (record.outcome) {
    case "running":
      return `Publish Checks are still running (started ${clockV1(record.at)}). Fix Linting & Code Errors works from their result, so wait for them to finish.`;
    case "cancelled":
      return `The last Publish Checks run was cancelled at ${clockV1(record.at)} (${record.cause})${earlierNote}. Run Publish Checks again.`;
    case "interrupted":
      return `The last Publish Checks run was interrupted at ${clockV1(record.at)} before it finished${earlierNote}. Run Publish Checks again.`;
    case "failed":
      return `Publish Checks failed at ${clockV1(record.at)}, but the failure report is no longer saved for this task. Run Publish Checks again.`;
    case "passed":
      return `Publish Checks passed at ${clockV1(record.at)}, so there is nothing to fix.`;
  }
}

/**
 * bugs5 Step 17: why the Publish review cannot start when the freshness stamp is missing but a
 * run record exists. "Have not been run yet" is the caller's wording for NO record only; here the run
 * happened, and the line says what became of it, including the files that changed while it ran.
 * `undefined` when there is no record (the caller keeps its "never ran" wording).
 */
export function describeChecksNotCountedForReviewV1(record: PublishChecksOutcomeV1 | undefined): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  const again = "Run Publish Checks again before requesting a Publish review.";
  switch (record.outcome) {
    case "passed": {
      const changed = record.changedDuringRun ?? [];
      if (changed.length > 0) {
        const shown = changed.slice(0, 5).join(", ");
        const more = changed.length > 5 ? ` and ${changed.length - 5} more` : "";
        return (
          `Publish Checks passed at ${clockV1(record.at)}, but these files changed while they ran: ${shown}${more}. ` +
          `The pass does not cover the change. ${FILES_CHANGED_DURING_CHECKS_ADVICE_V1}`
        );
      }
      return (
        `Publish Checks passed at ${clockV1(record.at)}, but the run could not be tied to one unchanged commit and tree ` +
        `(the commit or the files moved while it ran), so the pass does not count. ${again}`
      );
    }
    case "failed":
      return `Publish Checks failed at ${clockV1(record.at)}, so there is no passing run to review. Fix what failed, then run the checks again.`;
    case "running":
      return `Publish Checks are still running (started ${clockV1(record.at)}). The Publish review can start once they pass.`;
    case "cancelled":
      return `The last Publish Checks run was cancelled at ${clockV1(record.at)} (${record.cause}) and no earlier pass is recorded for this code. ${again}`;
    case "interrupted":
      return `The last Publish Checks run was interrupted at ${clockV1(record.at)} before it finished and no earlier pass is recorded for this code. ${again}`;
  }
}
