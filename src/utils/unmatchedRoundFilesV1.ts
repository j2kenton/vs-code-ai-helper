/**
 * The sentence a completed round's ended line carries when it changed files and
 * some or all of them could not be tied to its own report, so they never reach a
 * review.
 */
import { isMachineMaintainedArtifactPathV1 } from "./implReviewFileSelection";
import type { ReportedFilesChangedV1 } from "./implementationArtifactResolver";

/** The changed files worth counting, and how many of them went unmatched. */
function unmatchedCountV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined
): { readonly unmatched: number; readonly total: number } {
  const unmatched = new Set(unattributedFiles ?? []);
  const counted = (filesChanged ?? []).filter((file) => !isMachineMaintainedArtifactPathV1(file));
  return { unmatched: counted.filter((file) => unmatched.has(file)).length, total: counted.length };
}

function headlineV1(count: { readonly unmatched: number; readonly total: number }): string {
  return count.unmatched === count.total
    ? `none of the ${count.total} changed file(s) could be matched to the round's report`
    : `${count.unmatched} of the ${count.total} changed file(s) could not be matched to the round's report`;
}

/** Built from the ledger's own lists, when the report itself is not to hand. */
export function describeUnmatchedRoundFilesFromLedgerV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined
): string | undefined {
  const count = unmatchedCountV1(filesChanged, unattributedFiles);
  return count.unmatched === 0 ? undefined : headlineV1(count);
}

export function describeUnmatchedRoundFilesV1(
  filesChanged: readonly string[] | undefined,
  unattributedFiles: readonly string[] | undefined,
  reported: ReportedFilesChangedV1 | undefined
): string | undefined {
  const count = unmatchedCountV1(filesChanged, unattributedFiles);
  if (count.unmatched === 0) {
    return undefined;
  }
  if (count.unmatched < count.total) {
    return headlineV1(count);
  }
  const namesNothing = !reported || (reported.paths.length === 0 && !reported.laterPaths && !reported.folders);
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
