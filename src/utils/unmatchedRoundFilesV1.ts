/**
 * The sentence a completed round's ended line carries when it changed files and
 * none of them could be tied to its own report, so they never reach a review.
 */
import { isMachineMaintainedArtifactPathV1 } from "./implReviewFileSelection";
import type { ReportedFilesChangedV1 } from "./implementationArtifactResolver";

/** The changed files worth counting, when every one of them went unmatched; else 0. */
function unmatchedCountV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined
): number {
  const unmatched = new Set(unattributedFiles ?? []);
  const counted = (filesChanged ?? []).filter((file) => !isMachineMaintainedArtifactPathV1(file));
  return counted.every((file) => unmatched.has(file)) ? counted.length : 0;
}

function headlineV1(count: number): string {
  return `none of the ${count} changed file(s) could be matched to the round's report`;
}

/** Built from the ledger's own lists, when the report itself is not to hand. */
export function describeUnmatchedRoundFilesFromLedgerV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined
): string | undefined {
  const count = unmatchedCountV1(filesChanged, unattributedFiles);
  return count === 0 ? undefined : headlineV1(count);
}

export function describeUnmatchedRoundFilesV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined,
  reported: ReportedFilesChangedV1 | undefined
): string | undefined {
  const count = unmatchedCountV1(filesChanged, unattributedFiles);
  if (count === 0) {
    return undefined;
  }
  const namesNothing = !reported || (reported.paths.length === 0 && !reported.laterPaths);
  const reason = !namesNothing
    ? "the files it names are not among those that changed"
    : reported?.labels
      ? `its \`## Files Changed\` bullets are labels instead of paths (${reported.labels
          .slice(0, 3)
          .map((label) => `\`${label}\``)
          .join(", ")})`
      : "it has no readable `## Files Changed` section";
  return `${headlineV1(count)}: ${reason}`;
}
