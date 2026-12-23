/**
 * 1.19.8 report item 2: a High-Level Code Review states the count from before its own verifications.
 *
 * The reviewer is handed Ensemble's gate count when the round starts and told to report it exactly, so its
 * coverage line and `<!-- progress: N/M -->` marker are the count from BEFORE the round. The verifications the
 * same review names in `## Verified Complete` are recorded only after it ends. On 2026-11-26 a review wrote
 * "Coverage is exactly 60/133 … 34 checked items remain provisional" while recording 31 verifications in the same
 * round, so the task was really at 91/133 with 3 provisional.
 *
 * Once those verifications are recorded, Ensemble rewrites the review's marker to the after-review count and puts
 * one note at the top that names both numbers and the provisional count after the round. The note is replaced,
 * never stacked, if the review is processed again.
 */

/** Marks the note so a later pass replaces it instead of adding a second one. */
export const COVERAGE_AFTER_REVIEW_MARKER_V1 = "<!-- ensemble:coverage-after-review -->";

const PROGRESS_MARKER_RE = /<!--\s*progress\s*:\s*(\d+)\s*\/\s*(\d+)\s*-->/gi;

export interface ReviewCoverageCountsV1 {
  /** Gate count (settled/total) before this review's verifications were recorded. */
  readonly before: { readonly settled: number; readonly total: number };
  /** Gate count after they were recorded. */
  readonly after: { readonly settled: number; readonly total: number };
  /** How many items this review verified. */
  readonly verifiedThisRound: number;
  /** Ticked items still provisional (no reviewer or owner settlement) after the round. */
  readonly provisionalAfter: number;
}

/** The note's text, e.g. "Coverage after this review: 91/133 …". */
export function formatCoverageAfterReviewNoteV1(counts: ReviewCoverageCountsV1): string {
  const { before, after, verifiedThisRound, provisionalAfter } = counts;
  const items = (n: number): string => `${n} item${n === 1 ? "" : "s"}`;
  return (
    `> **Coverage after this review: ${after.settled}/${after.total}.** ` +
    `It was ${before.settled}/${before.total} before this review; this review verified ${items(verifiedThisRound)}. ` +
    `Ticked items still provisional: ${provisionalAfter}. ` +
    `Counts in the review text below are from before its own verifications were recorded.`
  );
}

/**
 * Returns the review with its progress marker set to the after-review count and the note at the top.
 * Returns the content unchanged when nothing was verified this round (the counts already agree).
 */
export function annotateReviewCoverageAfterRoundV1(content: string, counts: ReviewCoverageCountsV1): string {
  if (counts.verifiedThisRound <= 0) {return content;}
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const noteLine = `${COVERAGE_AFTER_REVIEW_MARKER_V1}${eol}${formatCoverageAfterReviewNoteV1(counts)}`;

  // 1. Marker: rewrite the LAST progress marker (the one parseReviewProgress reads), or add one.
  const afterMarker = `<!-- progress: ${counts.after.settled}/${counts.after.total} -->`;
  const markers = [...content.matchAll(PROGRESS_MARKER_RE)];
  let next = content;
  const last = markers.at(-1);
  if (last && last.index !== undefined) {
    next = next.slice(0, last.index) + afterMarker + next.slice(last.index + last[0].length);
  } else {
    next = `${next.replace(/\s*$/, "")}${eol}${eol}${afterMarker}${eol}`;
  }

  // 2. Note: replace an earlier one, else insert after the first heading (or at the top).
  const lines = next.split(/\r?\n/);
  const existing = lines.findIndex((line) => line.trim() === COVERAGE_AFTER_REVIEW_MARKER_V1);
  if (existing >= 0) {
    const noteEnd = existing + 1 < lines.length && lines[existing + 1]!.startsWith("> **Coverage after this review:")
      ? existing + 2
      : existing + 1;
    lines.splice(existing, noteEnd - existing, ...noteLine.split(eol));
    return lines.join(eol);
  }
  const heading = lines.findIndex((line) => /^#\s/.test(line));
  const insertAt = heading >= 0 ? heading + 1 : 0;
  const block = heading >= 0 ? ["", ...noteLine.split(eol)] : [...noteLine.split(eol), ""];
  lines.splice(insertAt, 0, ...block);
  return lines.join(eol);
}
