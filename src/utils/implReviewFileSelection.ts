/**
 * Pure, VS-Code-free helpers for selecting and capping file contents for
 * implementation reviews. Isolated so they can be unit-tested without a
 * VS Code host environment.
 */

/** Per-file and total content caps applied when embedding files in an
 * implementation-review context pack.
 *
 * IMPL_REVIEW_MAX_TOTAL_CHARS is the only size guard on the automated
 * implementation-review prompt (reviewActions.ts does not additionally run
 * it through checkAndConfirmPromptSize), so it can't grow unbounded — but at
 * 60000 a task touching two dozen files reliably drops most of them (each
 * omitted file is still listed by name, never silently dropped, but a
 * reviewer working from the pack alone still misses their content). Raised
 * to 150000 chars (~35-40k tokens), comfortably inside modern model context
 * windows, to make that the uncommon case rather than the common one.
 *
 * Lowered to 100000 (2026-08-06, live dogfooding failure): the model context
 * window is NOT the binding constraint — the chat-transaction store is.
 * Every coordinator-driven action's validated input (which embeds the fully
 * rendered prompt) must persist inside
 * MAX_INPUT_SNAPSHOT_CANONICAL_BYTES_V1 = 262,144 bytes
 * (types/chatInteractionTransactionV1.ts) or the whole run dies BEFORE any
 * provider is reached, as an opaque-looking
 * `chatTransaction.chatTransactionRejected` failure. Measured composition of
 * a real impl-high re-review prompt that hit this: review template + scoring
 * rubric ≈ 11K, plan ≈ 29K, plan-final ≈ 20K, previous review ≈ 10K, the
 * pack's non-content sections (task description etc.) ≈ 45K, JSON-string
 * escaping overhead ≈ 4.5% — leaving roughly 120-135K for embedded file
 * contents before the cap. At 150000 this section alone could bust it;
 * 100000 (~25k tokens) keeps the worst observed composition ≈ 20K+ under
 * the limit while still embedding a dozen files' capped contents. */
export const IMPL_REVIEW_MAX_CHARS_PER_FILE = 8000;
/**
 * Lowered 100000 -> 60000 (2026-08-25, second live rejection). The 100000
 * figure was anchored to a *measured* non-content composition of ~115K
 * (template + rubric + plan + implementation + previous review + the pack's
 * non-content sections). That measurement has been outgrown: workflow 10's
 * `task.md` alone reached 59,473 bytes, and its review was rejected twice with
 * `inputSnapshot exceeds the 262144-byte canonical limit`.
 *
 * The real figure is derivable from the rejection itself — the transaction
 * exceeded 262,144 with a 100000 content cap in force, so
 *   non_content x 1.045 > 262144 - (100000 x 1.045)
 *   non_content          > 150,855
 * against the 115,000 assumed. 60000 restores a real margin at the observed
 * composition rather than a nominal one.
 *
 * Lowered 60000 -> 30000 (2026-08-26, third live rejection — workflow 11's own
 * impl-high review, run 027). Same shape as the previous two: the constant did
 * not drift, the non-content side grew past it again. What moved this time was
 * `impl-summary.md`, from 1,320 bytes to 44,140 in a single round, on top of a
 * 73,859-byte `plan.md` and a 109,493-byte context pack. Nothing measures that
 * sum, so nothing noticed.
 *
 * Derived from the rejection, as before — a 60000 cap was in force, so
 *   non_content x 1.045 > 262144 - (60000 x 1.045)
 *   non_content         > 190,855
 * against the 150,855 floor the previous lowering was anchored to. Note this
 * is a LOWER bound, not a measurement: the true figure is whatever the failed
 * prompt actually weighed, which nothing retains. 30000 is chosen to leave
 * margin for that uncertainty, not because 55000 would fail the arithmetic.
 *
 * Lowered 30000 -> 15000 (2026-08-27 23:49, fourth live rejection — workflow
 * 11 again, run 089). Nothing grew anomalously this time; everything grew
 * normally and the sum crossed the line again. Measured composition at the
 * rejection: context pack 92,449 (of which `task.md` alone is 55,678),
 * `plan.md` 73,859, `impl-summary.md` 48,418, template 8,804, non-goals
 * ~3,400 — 226,930 before `{{verifiedChecks}}` and `{{ownerDecisions}}`.
 *
 * Derived as before: a 30000 cap was in force, so
 *   non_content > 262144/1.045 - 30000 = 220,855
 * The lowering sheds exactly 15,000, which clears the limit only if the
 * overshoot was under that. This is a THIN margin, chosen deliberately with
 * the owner ("if it buys us a day that should be enough") over a larger cut
 * that would gut review coverage further. Expect it to hold days, not weeks:
 * `impl-summary.md` grows every round, so this recurs on a schedule.
 *
 * Note the review-quality cost is now material. 15,000 characters across 30+
 * changed files means most arrive as a name plus a token excerpt. A reviewer
 * working from the pack alone can no longer meaningfully read the diff, and a
 * shallow or hedged review is the expected symptom — not a model failure.
 *
 * TEMPORARY — delete this constant, do not re-tune it. It is the fourth guess
 * at a number that is not knowable in advance, and the interval between
 * guesses has collapsed from three weeks to a single day. The fix is item 9 of
 * workflow 11
 * (`.ensemble/2026-08-24_task_1`): measure the assembled input against the
 * canonical limit BEFORE dispatch and shed content until it fits. When that
 * lands, the budget for embedded file contents is a computed remainder and
 * this constant has no reason to exist — remove it and its guard test rather
 * than leaving a second, weaker limit in the path. Until then it is the only
 * thing standing between a growing task and an undiagnosable
 * `chatTransaction.chatTransactionRejected`.
 */
export const IMPL_REVIEW_MAX_TOTAL_CHARS = 15000;

/**
 * Workflow findings round 8, item 1 (fixes 1 and 5): the flat 8 KB
 * `IMPL_REVIEW_MAX_CHARS_PER_FILE` head-sample treats a 400-line file and a
 * 3,500-line file identically. At 163 KB (a real field capture:
 * `cliAgentRunner.ts`), that 8 KB excerpt is 5% of the file — not a summary,
 * a sample the reviewer was explicitly told not to trust, and the only
 * correct action (open the file natively) then hit its own per-read ceiling
 * on the same round.
 *
 * Measured 2026-08-21 rather than assumed: a single-file review scope of
 * 183 KB was read and comprehended cleanly by both `kimi-code/k3@max` and
 * `gpt-5.6-sol@high` — verified by checking the round's output against the
 * source, not by trusting its score. So the per-read ceiling is NOT the
 * binding constraint and no read-budget allowance change is justified; the
 * excerpt quality fixed here is. The 2026-08-20 failure that prompted this
 * had a ten-file, ~670 KB scope, so aggregate scope remains the untested
 * candidate. (A first probe asking for an export list proved nothing — the
 * reviewer answered it by grepping. A pattern-matchable question does not
 * measure reading.)
 *
 * A file at or under this many characters is inlined whole. Any file over it
 * never gets a head-slice (raised from the old flat 8000 only made the
 * head-slice bigger, not honest — see the round-8 implementation review that
 * flagged the raised-cap head-slice itself as the defect): it instead goes
 * through `applyContentCapsWithRegionsV1`, which tries a git-diff-derived
 * changed-region excerpt first (see `computeChangedLineRangesForFileV1` in
 * contextPack.ts) and falls back to `buildOversizedFilePagingStanzaV1`'s
 * deterministic paging-window stanza only when no diff baseline exists at
 * all (not a git repo, brand-new untracked file, git unavailable).
 */
export const IMPL_REVIEW_TRUNCATED_FILE_MAX_CHARS = 16000;

/** Deterministic paging-window granularity for an oversized file's stanza. */
export const IMPL_REVIEW_PAGING_WINDOW_LINES = 400;

/** Lines of surrounding context added on each side of a git-diff-derived
 * changed line range before it is excerpted, so the reviewer sees the
 * function/block a change sits in rather than a bare, disconnected hunk. */
export const IMPL_REVIEW_CHANGED_REGION_CONTEXT_LINES = 20;

/** Floor on the per-file budget a changed-region excerpt is allocated, even
 * when many oversized files share one review round — an excerpt below this
 * is not worth showing over the ranges-bearing stanza naming the same
 * regions for native reading. */
export const IMPL_REVIEW_MIN_CHANGED_REGION_EXCERPT_CHARS = 3000;

/** Cap on how many individual windows a stanza lists by name before
 * collapsing the rest into a single "+N more" note — keeps a pathological
 * multi-megabyte file's stanza itself bounded. */
export const IMPL_REVIEW_MAX_PAGING_WINDOWS_LISTED = 25;

/**
 * A resumed implementation review is auto-advance eligible only when the
 * refreshed context was built from established task-owned scope. This keeps
 * the original open-editor fallback question from poisoning the resumed run.
 */
export function applyResumedReviewScopeRoutingV1(variables: Record<string, string>, input: {
  readonly isPlanReview: boolean;
  readonly trackedScopeApplied: boolean;
}): boolean {
  const usesTrackedScope = !input.isPlanReview && input.trackedScopeApplied;
  if (usesTrackedScope) delete variables["reviewScopeFallback"];
  return usesTrackedScope;
}

/**
 * Machine-maintained artifacts whose CONTENTS are never embedded in a review
 * context pack (they stay listed by name, explicitly labeled as omitted).
 *
 * Two reasons, both from a live dogfooding failure (2026-08-06): (1) budget —
 * implReviewFiles is written verbatim from an implementation run's changed
 * files, and a run that regenerates this repo's workflow-safety inventories
 * adds up to ~10 large generated JSON files, each burning
 * IMPL_REVIEW_MAX_CHARS_PER_FILE of the total budget on an unreadable 8K
 * head-slice of a 50-400KB machine-written file, crowding out (or, before
 * the total cap above was anchored to the transaction limit, overflowing)
 * the actual source changes; (2) authority — these files are verified by
 * their own generators/verifiers (`pnpm run package`'s workflow-safety
 * chain, lockfile integrity checks), not by AI review, so a reviewer filing
 * blockers against a truncated fragment of one is noise by construction.
 *
 * `workflow-inventories/` is this extension's own dogfooding convention
 * (generated baseline/live/route/consumer JSON); the lockfile and
 * minified/sourcemap patterns are universal.
 */
const MACHINE_MAINTAINED_ARTIFACT_PATTERNS_V1: readonly RegExp[] = [
  /^workflow-inventories\//,
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|go\.sum)$/,
  /\.(min\.js|min\.css|js\.map|css\.map)$/,
];

/** Whether a workspace-relative path is a machine-maintained artifact whose
 * contents should be omitted (not a reviewable source file). Accepts either
 * slash style. */
export function isMachineMaintainedArtifactPathV1(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  return MACHINE_MAINTAINED_ARTIFACT_PATTERNS_V1.some((pattern) => pattern.test(normalized));
}

/**
 * Deterministically map a changed source file to its associated test file,
 * per this repo's convention: every test lives flat in `src/test/`, named
 * after the source file's basename regardless of which subdirectory under
 * `src/` the source file lives in (e.g. `src/commands/chatWithStage.ts` and
 * `src/utils/chatWithStage.ts` would both map to `src/test/chatWithStage.test.ts`).
 * Returns `undefined` for paths outside `src/`, paths already inside
 * `src/test/`, and non-TypeScript files — callers should only pull in the
 * mapped path if it exists on disk and isn't already tracked.
 */
export function mapSourceToTestPath(relPath: string): string | undefined {
  const normalized = relPath.replace(/\\/g, "/");
  if (!normalized.startsWith("src/") || normalized.startsWith("src/test/")) {
    return undefined;
  }
  const match = /\/([^/]+)\.tsx?$/.exec(`/${normalized}`);
  if (!match) return undefined;
  return `src/test/${match[1]}.test.ts`;
}

export interface ImplReviewFileResult {
  relPath: string;
  /**
   * Capped file content.
   * - `string`    — content present (possibly truncated).
   * - `undefined` — file is missing on disk and was not open in an editor.
   * - `null`      — file was omitted because the total char budget was
   *                 already exhausted before this file was reached.
   */
  content: string | undefined | null;
  /** true when the content was trimmed to respect the per-file or total cap. */
  truncated: boolean;
}

/**
 * Apply per-file and total size caps to a list of pre-read file inputs.
 *
 * Files whose content is `undefined` (missing on disk) are always included
 * in the output with `content: undefined` and do not consume any of the
 * total budget. A file that doesn't fully fit inside the *remaining* total
 * budget (after the per-file cap is applied) is omitted whole — `content:
 * null` — rather than showing a partial, silently-cut slice. This keeps
 * "not present" (omitted, listed by name) and "not shown" (per-file cap
 * truncation, clearly labeled) distinguishable to a reader working from the
 * pack alone; a mid-file cut that just stops before the part a reviewer
 * needed (e.g. a function defined later in the file) would otherwise look
 * like a complete-but-short file instead of a known gap.
 */
export function applyContentCaps(
  files: ReadonlyArray<{ relPath: string; content: string | undefined }>,
  maxCharsPerFile = IMPL_REVIEW_MAX_CHARS_PER_FILE,
  maxTotalChars = IMPL_REVIEW_MAX_TOTAL_CHARS
): ImplReviewFileResult[] {
  const results: ImplReviewFileResult[] = [];
  let totalChars = 0;
  let capReached = false;

  for (const { relPath, content } of files) {
    if (content === undefined) {
      // Missing on disk — always report, never consumes the total budget.
      results.push({ relPath, content: undefined, truncated: false });
      continue;
    }

    if (capReached) {
      // Total budget already exhausted — mark as omitted.
      results.push({ relPath, content: null, truncated: false });
      continue;
    }

    let text = content;
    let truncated = false;

    if (text.length > maxCharsPerFile) {
      text = text.slice(0, maxCharsPerFile);
      truncated = true;
    }

    const remaining = maxTotalChars - totalChars;
    if (text.length > remaining) {
      // Doesn't fully fit in what's left of the total budget — drop the
      // whole file (explicit omission) instead of cutting its tail.
      results.push({ relPath, content: null, truncated: false });
      capReached = true;
      continue;
    }

    totalChars += text.length;
    if (totalChars >= maxTotalChars) {
      capReached = true;
    }

    results.push({ relPath, content: text, truncated });
  }

  return results;
}

/**
 * Result shape for `applyContentCapsWithPagingV1`. Extends
 * {@link ImplReviewFileResult} with a flag distinguishing a real (possibly
 * truncated) file excerpt from a paging-window stanza standing in for one —
 * a caller must never render `isOversizedStanza: true` content inside a
 * "here is the file" code block, since it never contains a single byte of
 * the file itself.
 */
export interface ImplReviewFileResultV2 extends ImplReviewFileResult {
  /** true when `content` is a paging-window stanza (see
   * `buildOversizedFilePagingStanzaV1`), not the file's real text. */
  isOversizedStanza: boolean;
}

/**
 * Deterministic "read this file yourself, in these windows" stanza for a
 * file too large to usefully excerpt (workflow findings round 8, item 1, fix
 * 5). Used only when no diff baseline exists to compute changed regions from
 * (see `ImplReviewContentKind`'s "no-baseline-stanza" case), so this always
 * names line-range windows rather than mislabeling them "changed regions" —
 * the distinction the finding calls out explicitly.
 */
export function buildOversizedFilePagingStanzaV1(relPath: string, content: string): string {
  const byteSize = Buffer.byteLength(content, "utf8");
  const lines = content.split("\n");
  const totalLines = lines.length;
  const windowCount = Math.max(1, Math.ceil(totalLines / IMPL_REVIEW_PAGING_WINDOW_LINES));
  const listedCount = Math.min(windowCount, IMPL_REVIEW_MAX_PAGING_WINDOWS_LISTED);
  const windows: string[] = [];
  for (let i = 0; i < listedCount; i++) {
    const start = i * IMPL_REVIEW_PAGING_WINDOW_LINES + 1;
    const end = Math.min(totalLines, (i + 1) * IMPL_REVIEW_PAGING_WINDOW_LINES);
    windows.push(`lines ${start}-${end}`);
  }
  const remainingWindows = windowCount - listedCount;
  const remainingNote =
    remainingWindows > 0
      ? ` (+${remainingWindows} more window(s) of ~${IMPL_REVIEW_PAGING_WINDOW_LINES} lines each, continuing past line ${
          listedCount * IMPL_REVIEW_PAGING_WINDOW_LINES
        })`
      : "";
  return (
    `${relPath} is ${byteSize.toLocaleString("en-US")} bytes (${totalLines} lines) — too large to usefully ` +
    "excerpt here, and no commit-diff baseline is available for this round to target specific line ranges " +
    `from. The windows below are deterministic paging windows, not a diff-derived excerpt — read the file ` +
    `natively in these windows instead: ${windows.join(", ")}${remainingNote}. Paging through a large file ` +
    "across several reads is expected and budgeted for on this stage."
  );
}

/** A 1-indexed, inclusive line range. */
export interface LineRange {
  start: number;
  end: number;
}

/**
 * Parse a unified diff's hunk headers (`@@ -a,b +c,d @@`) into the new-side
 * (post-change) line ranges they cover. Pure — takes diff text, not a git
 * invocation, so it is testable without a repository. A pure deletion hunk
 * (`d` is `0`, nothing added on the new side) still yields a single-line
 * marker at the insertion point so the surrounding context expansion in
 * `mergeAndExpandLineRangesV1` has something to anchor to — a deletion is
 * still a change a reviewer needs to see the context of.
 */
export function parseUnifiedDiffHunkRangesV1(diffText: string): LineRange[] {
  const ranges: LineRange[] = [];
  const hunkHeaderRe = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  let match: RegExpExecArray | null;
  while ((match = hunkHeaderRe.exec(diffText)) !== null) {
    const start = Number.parseInt(match[1]!, 10);
    const lineCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
    if (lineCount === 0) {
      const anchor = Math.max(1, start);
      ranges.push({ start: anchor, end: anchor });
      continue;
    }
    ranges.push({ start, end: start + lineCount - 1 });
  }
  return ranges;
}

/**
 * Expand each range by `contextLines` on both sides (clamped to
 * `[1, totalLines]`), then merge any that now overlap or touch. Sorted by
 * start line. Pure.
 */
export function mergeAndExpandLineRangesV1(
  ranges: ReadonlyArray<LineRange>,
  contextLines: number,
  totalLines: number
): LineRange[] {
  if (ranges.length === 0) {
    return [];
  }
  const expanded = ranges
    .map((r) => ({
      start: Math.max(1, r.start - contextLines),
      end: Math.min(Math.max(totalLines, 1), r.end + contextLines),
    }))
    .sort((a, b) => a.start - b.start);

  const merged: LineRange[] = [];
  for (const r of expanded) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + 1) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * Extract the given (already expanded/merged) line ranges from `content` as
 * a bounded excerpt, each region preceded by a `--- lines N-M ---` header so
 * the reviewer knows exactly which part of the file they're looking at.
 * Regions are added in order until `maxChars` would be exceeded; if a region
 * doesn't fit, extraction stops there and `truncated` is `true` — callers
 * must treat a truncated result as "doesn't fit the budget" and fall back to
 * a stanza rather than showing a partial excerpt that silently drops later
 * changed regions.
 */
export function extractLineRangesExcerptV1(
  content: string,
  ranges: ReadonlyArray<LineRange>,
  maxChars: number
): { excerpt: string; usedRanges: LineRange[]; truncated: boolean } {
  const lines = content.split("\n");
  const parts: string[] = [];
  const usedRanges: LineRange[] = [];
  let total = 0;
  let truncated = false;

  for (const range of ranges) {
    const header = `--- lines ${range.start}-${range.end} ---`;
    const body = lines.slice(range.start - 1, range.end).join("\n");
    const block = `${header}\n${body}\n`;
    if (total + block.length > maxChars) {
      truncated = true;
      break;
    }
    parts.push(block);
    usedRanges.push(range);
    total += block.length;
  }

  return { excerpt: parts.join("\n"), usedRanges, truncated };
}

/**
 * Ranges-bearing stanza for a file whose changed regions (from a real git
 * diff baseline) were computed but still don't fit the per-file excerpt
 * budget — plan Part 2's "emit an oversized-file stanza (path, byte size,
 * changed-region line ranges) when a file's changed regions still exceed its
 * budget". Unlike `buildOversizedFilePagingStanzaV1`, the ranges named here
 * ARE the real diff-derived changed regions, so this is the only stanza
 * allowed to use the words "changed regions".
 */
export function buildChangedRegionsStanzaV1(
  relPath: string,
  content: string,
  ranges: ReadonlyArray<LineRange>
): string {
  const byteSize = Buffer.byteLength(content, "utf8");
  const rangeList = ranges.map((r) => `lines ${r.start}-${r.end}`).join(", ");
  return (
    `${relPath} is ${byteSize.toLocaleString("en-US")} bytes; its changed regions (computed from a git diff ` +
    `baseline) are too large to embed within this review's per-file budget. Read the file natively, focusing ` +
    `on these changed regions: ${rangeList}. Paging through a large file across several reads is expected and ` +
    "budgeted for on this stage."
  );
}

/** Every way `applyContentCapsWithRegionsV1` can represent a file's content:
 *  - `whole`                    — the file's real, complete text.
 *  - `changed-regions-excerpt`  — a real excerpt: the file's actual text at
 *    the diff-derived changed line ranges (plus context), fits the budget.
 *  - `changed-regions-stanza`   — changed regions were computed but don't fit
 *    the budget even as an excerpt; a stanza names the real ranges instead.
 *  - `no-baseline-stanza`       — no diff baseline was available at all; a
 *    stanza names deterministic paging windows instead.
 */
export type ImplReviewContentKind =
  | "whole"
  | "changed-regions-excerpt"
  | "changed-regions-stanza"
  | "no-baseline-stanza";

/**
 * Result shape for `applyContentCapsWithRegionsV1`. Extends
 * {@link ImplReviewFileResult} with `contentKind` and the legacy
 * `isOversizedStanza` flag (true for either stanza kind — both carry zero
 * bytes of the file's real text, so a caller must never render one inside a
 * "here is the file" code block the way it would `whole` or
 * `changed-regions-excerpt` content).
 */
export interface ImplReviewFileResultV2 extends ImplReviewFileResult {
  isOversizedStanza: boolean;
}

export interface ImplReviewFileResultV3 extends ImplReviewFileResultV2 {
  contentKind: ImplReviewContentKind;
}

/** Input to `applyContentCapsWithRegionsV1`: a file's content plus, when a
 * git diff baseline was available for it (see `computeChangedLineRangesForFileV1`
 * in contextPack.ts), the raw (unexpanded) 1-indexed changed line ranges. */
export interface ImplReviewFileInputV3 {
  relPath: string;
  content: string | undefined;
  changedRanges?: LineRange[];
}

/**
 * `applyContentCaps`, extended with git-diff-derived changed-region excerpts
 * and paging stanzas (workflow findings round 8, item 1, fixes 1/2/5). A
 * file at or under `inlineWholeMaxChars` is inlined whole. A file over it:
 *  - with changed ranges available, gets those ranges (expanded with
 *    surrounding context, merged) excerpted, sized against a per-file budget
 *    shared dynamically across every over-budget file in this call so the
 *    total still respects `maxTotalChars`; if the excerpt still doesn't fit,
 *    a stanza names the real changed-region ranges instead;
 *  - with no changed ranges available (no git baseline), falls back to
 *    `buildOversizedFilePagingStanzaV1`'s deterministic paging-window stanza.
 * No file over the threshold is ever shown as a head-slice — every over-
 * threshold file is either a real changed-region excerpt or an honest stanza
 * directing a native read, never a silent truncation mislabeled as content.
 */
export function applyContentCapsWithRegionsV1(
  files: ReadonlyArray<ImplReviewFileInputV3>,
  options?: {
    inlineWholeMaxChars?: number;
    maxTotalChars?: number;
    contextLines?: number;
  }
): ImplReviewFileResultV3[] {
  const inlineWholeMaxChars = options?.inlineWholeMaxChars ?? IMPL_REVIEW_TRUNCATED_FILE_MAX_CHARS;
  const maxTotalChars = options?.maxTotalChars ?? IMPL_REVIEW_MAX_TOTAL_CHARS;
  const contextLines = options?.contextLines ?? IMPL_REVIEW_CHANGED_REGION_CONTEXT_LINES;

  const overBudgetCount = files.filter(
    (f) => f.content !== undefined && f.content.length > inlineWholeMaxChars
  ).length;
  const perFileExcerptBudget = Math.max(
    IMPL_REVIEW_MIN_CHANGED_REGION_EXCERPT_CHARS,
    Math.floor(maxTotalChars / Math.max(1, overBudgetCount))
  );

  const kinds: ImplReviewContentKind[] = [];
  const substituted = files.map((f) => {
    if (f.content === undefined || f.content.length <= inlineWholeMaxChars) {
      kinds.push("whole");
      return { relPath: f.relPath, content: f.content };
    }

    if (f.changedRanges && f.changedRanges.length > 0) {
      const totalLines = f.content.split("\n").length;
      const expanded = mergeAndExpandLineRangesV1(f.changedRanges, contextLines, totalLines);
      const { excerpt, truncated } = extractLineRangesExcerptV1(f.content, expanded, perFileExcerptBudget);
      if (!truncated && excerpt.length > 0) {
        kinds.push("changed-regions-excerpt");
        return { relPath: f.relPath, content: excerpt };
      }
      kinds.push("changed-regions-stanza");
      return { relPath: f.relPath, content: buildChangedRegionsStanzaV1(f.relPath, f.content, expanded) };
    }

    kinds.push("no-baseline-stanza");
    return { relPath: f.relPath, content: buildOversizedFilePagingStanzaV1(f.relPath, f.content) };
  });

  const capped = applyContentCaps(substituted, Number.MAX_SAFE_INTEGER, maxTotalChars);
  return capped.map((r, i) => ({
    ...r,
    contentKind: kinds[i]!,
    isOversizedStanza: kinds[i] === "changed-regions-stanza" || kinds[i] === "no-baseline-stanza",
  }));
}

/**
 * @deprecated Legacy entry point kept for callers with no diff baseline to
 * offer (equivalent to calling `applyContentCapsWithRegionsV1` with
 * `changedRanges: undefined` for every file — every over-threshold file
 * takes the `no-baseline-stanza` path). `contextPack.ts` calls
 * `applyContentCapsWithRegionsV1` directly with real changed ranges where a
 * git baseline is available.
 */
export function applyContentCapsWithPagingV1(
  files: ReadonlyArray<{ relPath: string; content: string | undefined }>,
  options?: {
    truncatedFileMaxChars?: number;
    maxTotalChars?: number;
  }
): ImplReviewFileResultV2[] {
  return applyContentCapsWithRegionsV1(
    files.map((f) => ({ relPath: f.relPath, content: f.content })),
    {
      inlineWholeMaxChars: options?.truncatedFileMaxChars,
      maxTotalChars: options?.maxTotalChars,
    }
  );
}

/**
 * Once a task has an approved plan, the plan is the contract and the review
 * needs the task description only for its requirements — not the whole
 * accumulated task.md, which on a long task (55 KB+ observed) crowds out the
 * evidence the review exists to read and, with the plan itself also in the
 * prompt, is the largest single duplicate in the input.
 *
 * Characters, not bytes: the same unit as `IMPL_REVIEW_MAX_TOTAL_CHARS`.
 */
export const REVIEW_TASK_DESCRIPTION_MAX_CHARS_V1 = 12000;

/**
 * Bound `taskContent` for a review's context pack. Unchanged when the task
 * has no plan yet or the text already fits; otherwise the head (cut at a line
 * boundary) plus a note saying exactly how much was left out and where the
 * rest lives, so the reviewer never mistakes the excerpt for the whole.
 */
export function boundTaskDescriptionForReviewV1(
  taskContent: string,
  planExists: boolean,
  maxChars: number = REVIEW_TASK_DESCRIPTION_MAX_CHARS_V1
): string {
  if (!planExists || taskContent.length <= maxChars) {
    return taskContent;
  }
  const headRaw = taskContent.slice(0, maxChars);
  const lastNewline = headRaw.lastIndexOf("\n");
  // Cut at a line boundary unless that would throw away most of the budget.
  const head = lastNewline > maxChars / 2 ? headRaw.slice(0, lastNewline) : headRaw;
  const omitted = taskContent.length - head.length;
  return (
    `${head.trimEnd()}\n\n` +
    `_Task description bounded for review: ${head.length} of ${taskContent.length} characters shown ` +
    `(${omitted} omitted). The approved plan carries the requirements in full; the complete text is in task.md._`
  );
}

/**
 * The real remedy for a review input that cannot fit, replacing the old
 * "Consider splitting the task": names the largest inputs, biggest first,
 * with what to do about each one that the user can actually act on.
 * `driverBytes` is every input the abort record lists.
 */
export function describeOversizedInputRemedyV1(
  driverBytes: Readonly<Record<string, number>>,
  limitBytes: number,
  assembledBytes: number
): string {
  const remedies: Readonly<Record<string, string>> = {
    "task.md": "shorten task.md (move finished detail out of it; once a plan exists the review only gets its first part)",
    "plan.md": "trim plan.md (fold completed parts into a summary)",
    "plan-final.md": "trim plan-final.md (completed items can be summarised)",
    "previous review": "clear or shorten the previous review file",
    "tracked file content (context pack)": "review fewer files in one round (commit finished work so it leaves the changed-file set)",
  };
  const ranked = Object.entries(driverBytes)
    .filter(([, bytes]) => bytes > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);
  const over = Math.max(0, assembledBytes - limitBytes);
  const overKb = Math.ceil(over / 1024);
  const parts = ranked.map(([name, bytes]) => {
    const kb = Math.round(bytes / 1024);
    return `${name} (${kb} KB) — ${remedies[name] ?? `shorten or remove it`}`;
  });
  return (
    `To fit, cut at least ${overKb} KB. Largest inputs: ${parts.join("; ")}. ` +
    "The full list with sizes is in the oversized-input record in this task's runs folder."
  );
}

/**
 * Whether a published review should reset the task's shared changed-file set
 * (`TaskProgress.implReviewFiles`). The set feeds BOTH implementation review
 * stages AND the Publish review, which runs LAST: only a clean review of the
 * Publish stage may clear it — otherwise a clean high- or low-level review
 * would wipe the set before the Publish review ever uses it (RC1 item 5
 * fixed the impl-high/impl-low ordering; RC3 item 10 extends the same rule
 * to Publish, since RC1's fix cleared after impl-low-review, one stage too
 * early for Publish to ever see a tracked set).
 *
 * "Clean" means zero blockers of ANY classification, not just the
 * task-fixable subset — a Publish review with a remaining environmental or
 * review-confidence blocker still needs the same files available if the
 * task is reopened at Publish, so `totalBlockerCount` (the review's full
 * `blockerCount`, not `taskFixableCount`) is what callers must pass.
 *
 * A Publish verdict scoped to open editors (`reviewScope === "open-editors"`,
 * carried from `handleReviewRoutingOutcome`'s own `reviewScope` option — see
 * `REVIEW_SCOPE_FALLBACK_VARIABLE`) never clears it either: that verdict says
 * nothing about the task's tracked changes as a whole, including when it is
 * reached by resuming a legacy interaction whose persisted input snapshot was
 * open-editor scoped (2026-09-30 review, completion blocker) — clearing the
 * set on that verdict would discard the task's real change record on the
 * strength of a review that never looked at it.
 */
export function shouldClearImplReviewFilesAfterReviewV1(
  targetStage: string,
  totalBlockerCount: number,
  reviewScope?: "open-editors" | "tracked"
): boolean {
  return targetStage === "publish" && totalBlockerCount === 0 && reviewScope !== "open-editors";
}

/**
 * Minimal shape this module needs from a `RoundLedgerEntryV1` row — kept
 * local (rather than importing the full type from taskProgress.ts) so this
 * stays a pure, VS-Code-free module callers can unit test without pulling in
 * the whole progress type graph.
 */
export interface ImplReviewLedgerRowV1 {
  roundId: string;
  /**
   * The stage the round ran against. Optional only because legacy rows may
   * lack it — a code-mode row with no (or an unrecognised) stage is uncertain
   * provenance, never assumed to be code-bearing or plan-writing.
   */
  stage?: string;
  /**
   * Which impl-review stage an `impl`-stage round was dispatched from. Kept
   * for diagnostics only: a row under the literal `impl` stage is code-bearing
   * whatever its `originatingReviewStage`.
   */
  originatingReviewStage?: string;
  /** Provider attempts the round made; empty on a round that never called one. */
  attemptIds?: readonly string[];
  mode: "implementation" | "apply-review" | "continuation" | "review";
  state: "scheduled" | "open" | "completed" | "rejected" | "cancelled" | "failed" | "quota-blocked" | "dropped" | "interrupted";
  outcome?: {
    filesChanged?: readonly string[];
    filesChangedUnknown?: boolean;
    /** Snapshot paths the round did not claim; never task-owned review scope. */
    unattributedFiles?: readonly string[];
  };
}

/** Dispatch modes that CAN edit code (a `review` row never does). */
const CODE_EDITING_LEDGER_MODES = new Set(["implementation", "apply-review", "continuation"]);
/**
 * Stages whose rounds write plans and task text, never project code. A
 * plan-writing or plan-revising round carries a legacy `implementation` /
 * `apply-review` mode purely because those are the dispatch modes it was
 * built from — it is not code-editing history.
 */
const NON_CODE_LEDGER_STAGES = new Set(["desc", "plan", "plan-high-review", "plan-low-review"]);
/** Stages whose rounds edit project code (an impl-review stage's Apply Review included). */
const CODE_LEDGER_STAGES = new Set(["impl", "impl-high-review", "impl-low-review", "publish"]);
const LIVE_LEDGER_STATES = new Set(["scheduled", "open"]);

/**
 * True when a ledger row is code-bearing: a code-editing mode at a code stage.
 * The shared eligibility rule for every review-scope consumer (fresh, manual,
 * resumed, Fast Forward code review, and Publish scope). A row at a plan stage
 * is never code-bearing whatever its legacy mode; a row under the literal
 * `impl` stage stays code-bearing whatever its `originatingReviewStage`.
 * Rows with a missing or unknown stage are NOT classified here — see
 * {@link hasUncertainLedgerProvenanceV1}.
 */
export function isCodeBearingLedgerRowV1(row: Pick<ImplReviewLedgerRowV1, "mode" | "stage">): boolean {
  return (
    CODE_EDITING_LEDGER_MODES.has(row.mode) &&
    row.stage !== undefined &&
    CODE_LEDGER_STAGES.has(row.stage)
  );
}

/**
 * True when a code-editing-mode row has a missing or unrecognised stage — a
 * legacy row whose provenance cannot show whether it wrote code or a plan.
 * Reconstruction must refuse rather than guess.
 */
export function hasUncertainLedgerProvenanceV1(row: Pick<ImplReviewLedgerRowV1, "mode" | "stage">): boolean {
  return (
    CODE_EDITING_LEDGER_MODES.has(row.mode) &&
    (row.stage === undefined ||
      !(CODE_LEDGER_STAGES.has(row.stage) || NON_CODE_LEDGER_STAGES.has(row.stage)))
  );
}

function describeLedgerRowV1(row: ImplReviewLedgerRowV1): string {
  return `round ${row.roundId} (stage ${row.stage ?? "unrecorded"}, mode ${row.mode})`;
}

/** A round dropped before it called a provider: it cannot have edited anything. */
function neverRanLedgerRowV1(row: ImplReviewLedgerRowV1): boolean {
  return (
    row.state === "dropped" &&
    row.attemptIds?.length === 0 &&
    row.outcome?.filesChanged === undefined &&
    row.outcome?.filesChangedUnknown !== true
  );
}

/** A workspace-relative path that is safe to put into review scope. */
function isSafeReviewPathV1(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  return normalized.length > 0 && !normalized.startsWith("/") && !/^[A-Za-z]:\//.test(normalized) &&
    normalized.split("/").every((part) => part !== ".." && part !== ".");
}

/**
 * Files that completed code-bearing rounds changed but none of them claimed, so
 * they are outside review scope. Most-recent round first.
 */
export function listUnattributedRoundFilesV1(
  ledger: readonly ImplReviewLedgerRowV1[] | undefined
): string[] {
  const rows = (ledger ?? []).filter((row) => row.state === "completed" && isCodeBearingLedgerRowV1(row));
  const claimed = new Set<string>();
  const unclaimed: string[] = [];
  for (const row of [...rows].reverse()) {
    const unattributed = new Set(row.outcome?.unattributedFiles ?? []);
    for (const file of row.outcome?.filesChanged ?? []) {
      if (!unattributed.has(file)) claimed.add(file);
    }
    unclaimed.push(...unattributed);
  }
  return [...new Set(unclaimed)].filter(
    (file) => !claimed.has(file) && isSafeReviewPathV1(file) && !isMachineMaintainedArtifactPathV1(file)
  );
}

/** RC3 item 10 (Step 6): result of trying to rebuild `implReviewFiles` from
 * `TaskProgress.roundLedger` alone, without reading the working tree. */
export type ImplReviewLedgerRebuildResultV1 =
  | { established: true; files: string[] }
  | { established: false; reason: string };

/**
 * Rebuild the task's changed-file set from the union of every
 * implementation-mode round's `outcome.filesChanged`, when the ledger can
 * PROVE it has seen every implementation round's edits. See RC3 item 10's
 * plan for the full rationale; summarized:
 *
 *  - the ledger is capped at `maxEntries` (its oldest TERMINAL rows evicted
 *    first, with no truncation record) — once the cap was reached, the
 *    ledger cannot prove completeness, so it is never trusted;
 *  - at least one implementation-mode row must exist;
 *  - every implementation-mode row must be terminal (not `scheduled`/`open`)
 *    — a live row's edits are not yet recorded here at all;
 *  - every implementation-mode row must carry a KNOWN change list —
 *    `outcome.filesChanged` present as an array and `filesChangedUnknown`
 *    not true (an empty array is a known "no changes" result).
 *
 * `review` rows are ignored entirely, whatever their state. Only `completed`
 * implementation rows contribute paths: terminal failure, cancellation,
 * interruption and rejected-summary rows are quarantined evidence, not
 * accepted review scope. The union is
 * order-preserving-deduplicated (first occurrence wins), most-recent round
 * first, matching `updateImplReviewFiles`'s own ordering convention.
 */
export function resolveLedgerImplReviewFilesV1(
  ledger: readonly ImplReviewLedgerRowV1[] | undefined,
  maxEntries: number
): ImplReviewLedgerRebuildResultV1 {
  const rows = ledger ?? [];
  if (rows.length >= maxEntries) {
    return {
      established: false,
      reason: `ledger skipped: at retention cap (${rows.length} of ${maxEntries} rows — the ledger cannot prove nothing was evicted). ` +
        "Run an Implementation round so its change list is recorded again, or restore the task's tracked review files",
    };
  }

  // A code-editing-mode row whose stage is missing or unrecognised may or may
  // not have written code: refuse rather than guess either way.
  const uncertain = rows.find(hasUncertainLedgerProvenanceV1);
  if (uncertain) {
    return {
      established: false,
      reason:
        `ledger skipped: ${describeLedgerRowV1(uncertain)} is ${uncertain.state} with no recorded stage ` +
        "(legacy row) — the ledger cannot tell whether it edited code. " +
        "Run the review again after an Implementation round, which records its stage",
    };
  }

  const implRows = rows.filter((row) => isCodeBearingLedgerRowV1(row) && !neverRanLedgerRowV1(row));
  if (implRows.length === 0) {
    return {
      established: false,
      reason:
        "ledger skipped: no implementation-mode rounds recorded" +
        (rows.some((row) => CODE_EDITING_LEDGER_MODES.has(row.mode) && !neverRanLedgerRowV1(row))
          ? " at an implementation or review stage (the recorded implementation-mode rows are plan-stage rounds, which edit no code)"
          : "") +
        " — run an Implementation round so the ledger records a change list",
    };
  }

  for (const row of implRows) {
    if (LIVE_LEDGER_STATES.has(row.state)) {
      return {
        established: false,
        reason:
          `ledger skipped: ${describeLedgerRowV1(row)} is still ${row.state} — its edits are not recorded yet; ` +
          "wait for it to finish, then run the review again",
      };
    }
    if (row.outcome?.filesChangedUnknown === true || !Array.isArray(row.outcome?.filesChanged)) {
      return {
        established: false,
        reason:
          `ledger skipped: ${describeLedgerRowV1(row)} (${row.state}) has no change list — ` +
          "the ledger cannot prove which files it edited. Run an Implementation round again so a change " +
          "list is recorded",
      };
    }
  }

  const seen = new Set<string>();
  const files: string[] = [];
  // Most-recent round first, mirroring updateImplReviewFiles's convention —
  // `implRows` is in ledger (chronological, oldest-first) order, so reverse.
  for (const row of [...implRows].reverse()) {
    if (row.state !== "completed") continue;
    // Concurrent owner edits and other unattributed workspace changes sit in
    // the observed change list but were never claimed by the round's report:
    // they must not re-enter review scope through the ledger.
    const unattributed = new Set(row.outcome!.unattributedFiles ?? []);
    for (const file of row.outcome!.filesChanged!) {
      if (unattributed.has(file)) continue;
      if (!seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    }
  }
  return { established: true, files };
}

/** Resolve review scope without consulting open editors. A complete ledger is
 * authoritative and supplements any previously tracked paths; otherwise an
 * existing tracked set remains usable, while missing/empty scope is
 * explicitly unavailable. */
export function resolveImplementationReviewScopeV1(
  currentFiles: readonly string[] | undefined,
  ledger: readonly ImplReviewLedgerRowV1[] | undefined,
  maxEntries: number
):
  | { kind: "established"; files: string[]; ledgerFiles: string[]; source: "ledger" | "tracked"; reason?: string; omittedPaths?: number }
  | { kind: "unavailable"; reason: string } {
  const tracked = [...(currentFiles ?? [])];
  const ledgerResult = resolveLedgerImplReviewFilesV1(ledger, maxEntries);
  if (!ledgerResult.established) {
    return tracked.length > 0
      ? { kind: "established", files: tracked, ledgerFiles: [], source: "tracked", reason: ledgerResult.reason }
      : { kind: "unavailable", reason: ledgerResult.reason };
  }
  const safeLedgerFiles = ledgerResult.files.filter(isSafeReviewPathV1);
  const files = [...new Set([...safeLedgerFiles, ...tracked])];
  return {
    kind: "established",
    files,
    ledgerFiles: safeLedgerFiles,
    source: "ledger",
    ...(ledgerResult.files.length !== safeLedgerFiles.length
      ? { omittedPaths: ledgerResult.files.length - safeLedgerFiles.length }
      : {}),
  };
}

/**
 * Whether an implementation review would run on zero files. `trackedFileCount`
 * is the length of `implReviewFiles` (undefined when the task has no tracked
 * set, i.e. the pack fell back to open editors); the fallback counts what the
 * pack actually embedded or listed as omitted.
 */
export function isImplReviewOnZeroFilesV1(input: {
  trackedFileCount: number | undefined;
  embeddedContentBytes: number;
  omittedFileCount: number;
}): boolean {
  return input.trackedFileCount !== undefined
    ? input.trackedFileCount === 0
    : input.embeddedContentBytes === 0 && input.omittedFileCount === 0;
}
