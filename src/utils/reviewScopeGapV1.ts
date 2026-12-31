/**
 * bugs5 Step 27 (item 15): compare what a review is shown with what the task actually changed, and say so when
 * files are missing. A review that scored 8/10 on 40 of 88 changed files used to read as a review of the task.
 *
 * Pure: no `vscode`, no I/O. `reviewActions.ts` gathers the inputs (round ledger rows, the working tree's
 * changes against HEAD) and appends the section this module formats to the review's context pack.
 */

import { isMachineMaintainedArtifactPathV1 } from "./implReviewFileSelection";

export interface ReviewScopeGapInputV1 {
  /** Every ledger row's `filesChanged`, workspace-relative. */
  readonly ledgerFiles: readonly string[];
  /** Working-tree changes against HEAD (modified, added, untracked), workspace-relative. */
  readonly workingTreeFiles: readonly string[];
  /** The review's scope (`implReviewFiles`), workspace-relative. */
  readonly scopeFiles: readonly string[];
  /** Paths held back on purpose (an incomplete round's quarantine); never reported as missing. */
  readonly quarantinedFiles?: readonly string[];
  /**
   * Paths other open tasks claim (their tracked scope, quarantine or ledger). A working-tree change that one of
   * them claims is not this task's, unless this task's own ledger or scope also names it.
   */
  readonly otherTaskFiles?: readonly string[];
  /**
   * Workspace-relative folders that hold task records, not code (the configured task root, which is not always
   * `.ensemble`). Nothing under them is part of the change set.
   */
  readonly taskRecordFolders?: readonly string[];
}

export interface ReviewScopeGapV1 {
  readonly changeSet: readonly string[];
  readonly missing: readonly string[];
  readonly reviewedCount: number;
  readonly changedCount: number;
  readonly productionChangedCount: number;
  readonly productionReviewedCount: number;
  readonly missingProduction: readonly string[];
}

function normalizeRelV1(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isTaskMetadataV1(file: string): boolean {
  return file === ".ensemble" || file.startsWith(".ensemble/");
}

/** Test, fixture and snapshot paths, anywhere in the repo. */
const TEST_PATH_RE_V1 = /(^|\/)(test|tests|__tests__|__mocks__|fixtures|__fixtures__|test-fixtures|__snapshots__)\//i;
const TEST_FILE_RE_V1 = /\.(test|spec|e2e)\.[cm]?[jt]sx?$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$|\.snap$/i;
/**
 * PR #15 review item 6: folder names that mean docs, build output or end-to-end tests only at the top of the repo
 * or of a workspace package (`docs/`, `apps/web/e2e/`, `packages/core/build/`). Deeper down, as in `src/docs/`,
 * `src/build/`, `src/coverage/` or `lib/e2e/`, they are ordinary source folders and their files count as production.
 */
const WORKSPACE_ROOT_PREFIX_V1 = String.raw`(?:(?:apps|packages|libs|services|modules|projects|workspaces)\/[^/]+\/)?`;
const ROOT_TEST_PATH_RE_V1 = new RegExp(String.raw`^${WORKSPACE_ROOT_PREFIX_V1}(?:e2e)\/`, "i");
/** Documentation: prose files anywhere, and `docs/` folders at a repo or package root. */
const DOC_PATH_RE_V1 = new RegExp(String.raw`^${WORKSPACE_ROOT_PREFIX_V1}(?:docs?|documentation)\/`, "i");
const DOC_FILE_RE_V1 = /\.(md|mdx|markdown|rst|adoc|txt)$|(^|\/)(LICENSE|LICENCE|NOTICE|CHANGELOG|AUTHORS)(\.[^/]*)?$/i;
/** Generated output: build folders at a repo or package root, generated folders anywhere, bundles and source maps. */
const ROOT_GENERATED_PATH_RE_V1 = new RegExp(String.raw`^${WORKSPACE_ROOT_PREFIX_V1}(?:dist|build|out|coverage)\/`, "i");
const GENERATED_PATH_RE_V1 = /(^|\/)(\.next|node_modules|generated|__generated__)\//i;
const GENERATED_FILE_RE_V1 = /\.(min\.[cm]?js|map)$|\.generated\.[a-z]+$/i;

/**
 * Production code: any changed file that is not a test, fixture, doc or generated file, anywhere in the repo
 * (1.19.8 report item 6). Earlier only paths under `src/` or `packages/` counted, so in a monorepo with `apps/*`
 * and `amplify/` every file read as non-production and the card said "0 of 0 production files". Lockfiles and
 * other machine-maintained artifacts never reach the change set (see `computeReviewScopeGapV1`).
 */
export function isProductionSourceFileV1(file: string): boolean {
  return normalizeRelV1(file).length > 0 && changedFileKindV1(file) === "production";
}

export type ChangedFileKindV1 = "generated" | "test" | "docs" | "production";

/** `generated` is checked first, so a committed `dist/**` test file is not counted as a test. */
export function changedFileKindV1(file: string): ChangedFileKindV1 {
  const rel = normalizeRelV1(file);
  if (GENERATED_PATH_RE_V1.test(rel) || ROOT_GENERATED_PATH_RE_V1.test(rel) || GENERATED_FILE_RE_V1.test(rel)) {
    return "generated";
  }
  if (TEST_PATH_RE_V1.test(rel) || ROOT_TEST_PATH_RE_V1.test(rel) || TEST_FILE_RE_V1.test(rel)) return "test";
  if (DOC_PATH_RE_V1.test(rel) || DOC_FILE_RE_V1.test(rel)) return "docs";
  return "production";
}

/** The task's change set (ledger plus working tree, `.ensemble/` left out) against the review's scope. */
export function computeReviewScopeGapV1(input: ReviewScopeGapInputV1): ReviewScopeGapV1 {
  const quarantined = new Set((input.quarantinedFiles ?? []).map(normalizeRelV1));
  const changeSet = new Set<string>();
  const ownLedger = new Set(input.ledgerFiles.map(normalizeRelV1));
  const scope = new Set(input.scopeFiles.map(normalizeRelV1));
  const claimedElsewhere = new Set((input.otherTaskFiles ?? []).map(normalizeRelV1));
  const recordFolders = (input.taskRecordFolders ?? [])
    .map((folder) => normalizeRelV1(folder).replace(/\/+$/, ""))
    .filter((folder) => folder.length > 0 && folder !== "." && !folder.startsWith(".."));
  const addToChangeSet = (file: string, fromWorkingTree: boolean): void => {
    const rel = normalizeRelV1(file);
    if (
      rel.length === 0 ||
      isTaskMetadataV1(rel) ||
      // Lockfiles, minified bundles and the like never enter a review's scope (`updateImplReviewFiles`
      // drops them), so counting them as changed would report them as missing forever.
      isMachineMaintainedArtifactPathV1(rel) ||
      quarantined.has(rel) ||
      recordFolders.some((folder) => rel === folder || rel.startsWith(`${folder}/`))
    ) {
      return;
    }
    if (fromWorkingTree && claimedElsewhere.has(rel) && !ownLedger.has(rel) && !scope.has(rel)) {
      return;
    }
    changeSet.add(rel);
  };
  input.ledgerFiles.forEach((file) => addToChangeSet(file, false));
  input.workingTreeFiles.forEach((file) => addToChangeSet(file, true));
  const changed = [...changeSet].sort();
  const missing = changed.filter((file) => !scope.has(file));
  const production = changed.filter(isProductionSourceFileV1);
  const missingProduction = missing.filter(isProductionSourceFileV1);
  return {
    changeSet: changed,
    missing,
    reviewedCount: changed.length - missing.length,
    changedCount: changed.length,
    productionChangedCount: production.length,
    productionReviewedCount: production.length - missingProduction.length,
    missingProduction,
  };
}

/**
 * "Reviewed 40 of 88 changed files (25 of 88 production files)". When the change set has no production files the
 * production count is left out rather than shown as "0 of 0" (1.19.8 report item 6).
 */
export function describeReviewedCountV1(gap: ReviewScopeGapV1): string {
  const base = `Reviewed ${gap.reviewedCount} of ${gap.changedCount} changed files`;
  if (gap.productionChangedCount === 0) return base;
  return `${base} (${gap.productionReviewedCount} of ${gap.productionChangedCount} production files)`;
}

/** How a review was given the changed files; each file is in exactly one group. */
export interface ReviewCoverageCountsV1 {
  readonly changed: number;
  readonly notListed: number;
  readonly droppedForSize: number;
  readonly inPart: number;
  readonly full: number;
}

/**
 * Put each changed file in the first group that applies: not in the review's list, contents dropped for size,
 * contents given in part, given in full. `undefined` when every changed file was given in full.
 */
export function countReviewCoverageV1(
  changedFiles: readonly string[],
  notInList: readonly string[],
  droppedForSize: readonly string[],
  givenInPart: readonly string[] = []
): ReviewCoverageCountsV1 | undefined {
  const changed = new Set(changedFiles.map(normalizeRelV1));
  const unlisted = new Set(notInList.map(normalizeRelV1));
  const dropped = new Set(droppedForSize.map(normalizeRelV1));
  const partial = new Set(givenInPart.map(normalizeRelV1));
  const counts = { notListed: 0, droppedForSize: 0, inPart: 0, full: 0 };
  for (const file of changed) {
    if (unlisted.has(file)) counts.notListed += 1;
    else if (dropped.has(file)) counts.droppedForSize += 1;
    else if (partial.has(file)) counts.inPart += 1;
    else counts.full += 1;
  }
  return counts.full === changed.size ? undefined : { changed: changed.size, ...counts };
}

/**
 * `countReviewCoverageV1` for a built review pack. A file named with only a "too large" note had none
 * of its content given, so it counts with the files dropped for size, not as given in part.
 */
export function countPackReviewCoverageV1(
  changedFiles: readonly string[],
  missingFromList: readonly string[],
  pack: {
    readonly withheldRelPaths: readonly string[];
    readonly omittedRelPaths: readonly string[];
    readonly noteOnlyRelPaths: readonly string[];
    readonly partialRelPaths: readonly string[];
  }
): ReviewCoverageCountsV1 | undefined {
  return countReviewCoverageV1(
    changedFiles,
    [...missingFromList, ...pack.withheldRelPaths],
    [...pack.omittedRelPaths, ...pack.noteOnlyRelPaths],
    pack.partialRelPaths
  );
}

/**
 * "given 4 of 36 changed files in full; 21 more were listed for it to open itself; 11 were not in its list".
 * `canOpenFiles` is undefined until the review has completed. It says what Ensemble gave the reviewer, never
 * what the reviewer read.
 */
export function formatReviewCoverageV1(counts: ReviewCoverageCountsV1, canOpenFiles?: boolean): string {
  const was = (count: number): string => (count === 1 ? "was" : "were");
  const { changed, notListed, droppedForSize, inPart, full } = counts;
  const clauses = [`given ${full} of ${changed} changed files in full`];
  if (inPart > 0) clauses.push(`${inPart} more in part`);
  if (canOpenFiles === false) {
    const notShown = droppedForSize + notListed;
    if (notShown > 0) {
      const why = [
        ...(droppedForSize > 0 ? [`${droppedForSize} dropped for size`] : []),
        ...(notListed > 0 ? [`${notListed} not in its list`] : []),
      ];
      clauses.push(`the other ${notShown} ${was(notShown)} not shown to it (${why.join(", ")})`);
    }
  } else if (canOpenFiles === true) {
    if (droppedForSize > 0) {
      clauses.push(`${droppedForSize} more ${was(droppedForSize)} listed for it to open itself`);
    }
    if (notListed > 0) clauses.push(`${notListed} ${was(notListed)} not in its list`);
  } else {
    if (droppedForSize > 0) clauses.push(`${droppedForSize} dropped for size`);
    if (notListed > 0) clauses.push(`${notListed} not in its list`);
  }
  return clauses.join("; ");
}

const COVERAGE_CLAUSE_V1 = [
  String.raw`\d+ more in part`,
  String.raw`\d+ more (?:was|were) listed for it to open itself`,
  String.raw`\d+ (?:was|were) not in its list`,
  String.raw`the other \d+ (?:was|were) not shown to it \([^)]*\)`,
  String.raw`\d+ dropped for size`,
  String.raw`\d+ not in its list`,
].join("|");
const COVERAGE_LINE_RE_V1 = new RegExp(
  String.raw`\bgiven (\d+) of (\d+) changed files in full(?:; (?:${COVERAGE_CLAUSE_V1}))*`,
  "i"
);

/** Read back a line `formatReviewCoverageV1` wrote. */
export function parseReviewCoverageLineV1(
  text: string
): { readonly full: number; readonly changed: number; readonly line: string } | undefined {
  const match = COVERAGE_LINE_RE_V1.exec(text);
  return match ? { full: Number(match[1]), changed: Number(match[2]), line: match[0] } : undefined;
}

const MAX_LISTED_MISSING_V1 = 120;

/**
 * The context-pack section for a partial scope; empty when nothing is missing, so a review whose scope matches
 * the change set shows nothing new.
 */
export function formatMissingFilesSectionV1(gap: ReviewScopeGapV1): string {
  if (gap.missing.length === 0) {
    return "";
  }
  // Production files first: they are the ones a reviewer most needs to know it has not seen.
  const ordered = [...gap.missingProduction, ...gap.missing.filter((file) => !isProductionSourceFileV1(file))];
  const listed = ordered.slice(0, MAX_LISTED_MISSING_V1).map((file) => `- ${file}`);
  const more = ordered.length - listed.length;
  return (
    "## Changed files not in this review's scope\n\n" +
    `${describeReviewedCountV1(gap)}. The ${gap.missing.length} files below changed in this task but are not part ` +
    "of the scope you were given. State in your verdict that the review covers only part of the change, and do " +
    "not treat the absence of findings in them as a pass.\n\n" +
    listed.join("\n") +
    (more > 0 ? `\n- … and ${more} more` : "") +
    "\n\n"
  );
}

/**
 * One plain chat line for when the tracked set was used because the round history could not confirm a
 * complete list. `undefined` when nothing is missing.
 */
export function describeTrackedScopeFallbackLineV1(trackedCount: number, gap: ReviewScopeGapV1): string | undefined {
  if (gap.missing.length === 0) {
    return undefined;
  }
  return (
    `Review scope: using the ${trackedCount} files already tracked; the round history couldn't confirm a complete list. ` +
    `${gap.missing.length} changed files are not included.`
  );
}
