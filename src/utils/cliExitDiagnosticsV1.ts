/**
 * 1.19.8 report item 10, part 2: when a CLI Implementation round fails, its run log keeps the
 * process's exit code (or signal) and the last lines of stderr and stdout, with known provider
 * advisory lines marked as such, so the real cause can be found afterwards. Information only:
 * nothing reads these fields to decide anything.
 *
 * Pure: no vscode, no fs.
 */

/** Known advisory lines a provider prints on a working sign-in (Claude Code's sign-in end warning). */
export const PROVIDER_ADVISORY_LINE_PATTERNS_V1: readonly RegExp[] = [
  /\bthis sign[\s-]*in can end at any time\b/i,
  /^\s*renewing it does not move that date\.?\s*$/i,
  /^\s*run `?claude auth login`? now, or use `?claude setup-token`? for unattended jobs\.?\s*$/i,
];

export function isProviderAdvisoryLineV1(line: string): boolean {
  return PROVIDER_ADVISORY_LINE_PATTERNS_V1.some((pattern) => pattern.test(line));
}

/** How many trailing lines of each stream are kept, and how long one kept line may be. */
export const CLI_EXIT_TAIL_LINES_V1 = 20;
export const CLI_EXIT_TAIL_LINE_MAX_CHARS_V1 = 400;

export interface CliExitDiagnosticsV1 {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Last non-empty stderr lines, oldest first; advisory lines start with "[advisory] ". */
  readonly stderrTail: readonly string[];
  /** Last non-empty stdout lines, oldest first; advisory lines start with "[advisory] ". */
  readonly stdoutTail: readonly string[];
}

function tailLinesV1(text: string, maxLines: number): string[] {
  if (!text) {
    return [];
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  return lines.slice(-maxLines).map((line) => {
    const clipped =
      line.length > CLI_EXIT_TAIL_LINE_MAX_CHARS_V1 ? `${line.slice(0, CLI_EXIT_TAIL_LINE_MAX_CHARS_V1)}…` : line;
    return isProviderAdvisoryLineV1(line) ? `[advisory] ${clipped}` : clipped;
  });
}

export function buildCliExitDiagnosticsV1(
  exitCode: number | null,
  signal: string | null | undefined,
  stderr: string,
  stdout: string,
  maxLines: number = CLI_EXIT_TAIL_LINES_V1
): CliExitDiagnosticsV1 {
  return {
    exitCode,
    signal: signal ?? null,
    stderrTail: tailLinesV1(stderr, maxLines),
    stdoutTail: tailLinesV1(stdout, maxLines),
  };
}

function fencedV1(lines: readonly string[]): string {
  // A fence longer than any backtick run in the text, so a tail line cannot close it.
  const longestRun = Math.max(2, ...lines.map((line) => Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length))));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}\n${lines.join("\n")}\n${fence}`;
}

/** The run log's "## Process exit" section for a failed CLI round. */
export function formatCliExitDiagnosticsSectionV1(diagnostics: CliExitDiagnosticsV1): string {
  const parts = [
    "## Process exit",
    "",
    `Exit code: ${diagnostics.exitCode ?? "none"}`,
    `Signal: ${diagnostics.signal ?? "none"}`,
    "",
    diagnostics.stderrTail.length > 0
      ? `Last ${diagnostics.stderrTail.length} stderr line(s):\n\n${fencedV1(diagnostics.stderrTail)}`
      : "stderr: (empty)",
    "",
    diagnostics.stdoutTail.length > 0
      ? `Last ${diagnostics.stdoutTail.length} stdout line(s):\n\n${fencedV1(diagnostics.stdoutTail)}`
      : "stdout: (empty)",
  ];
  if ([...diagnostics.stderrTail, ...diagnostics.stdoutTail].some((line) => line.startsWith("[advisory] "))) {
    parts.push("", "Lines marked [advisory] are provider notices, not the failure's cause.");
  }
  return parts.join("\n");
}
