/**
 * Centralizes all read/write/open paths for the merged Implementation stage.
 * The canonical artifact for new writes is plan-final.md.
 * Legacy implementation.md is only used as a read/materialization fallback.
 */
import * as vscode from "vscode";
import { createHash } from "crypto";
import * as path from "node:path";
import {
  ChecklistChangeProposalV1,
  IMPLEMENTATION_FILENAME,
  IMPLEMENTATION_SUMMARY_FILENAME,
  isPlanReviewStage,
  isReviewStage,
  LEGACY_IMPLEMENTATION_FILENAME,
  PlanRevisionStateV1,
  STAGE_ARTIFACT_FILENAMES,
  TaskStage,
} from "../types/taskProgress";
import { readNonEmptyText, resolveCurrentPlanUri, statIfExists, withPlanFileWriteLockV1 } from "./fileUtils";
import { backupArtifactBeforeWrite, hasPreviousVersion } from "./artifactBackups";
import {
  requirementsForStageActionV1,
  stageActionRequirementMessageV1,
  stageActionsForPreflightV1,
  StageActionIdV1,
  StageArtifactRequirementV1,
} from "./stageArtifactRequirementsV1";
import {
  ChecklistProgressV1,
  collectChecklistItemKeysV1,
  countChecklistProgressV1,
  declaresNoChecklistChangeV1,
  hasImplementationChecklistV1,
  hasPlanItemChecklistClaimV1,
  carryClosedBeforeImplementationMarkersV1,
  markClosedBeforeImplementationV1,
  mergeChecklistProgressV1,
  splitSummaryAtEchoV1,
} from "./implementationChecklist";
import { readTextIfExists } from "./fileUtils";
import {
  findLastHeadingV1,
  headingsV1,
  sectionHasContentV1,
  walkLinesV1,
} from "./markdownStructure";
import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import { patchTaskProgressStrictV1 } from "../services/taskProgressWriterV1";
import { markChecklistChangeProposalAdoptedV1 } from "./taskProgressTransforms";
import { appendChatMessageV1, readChatHistory } from "./chatHistoryStore";
import { withdrawWorkflowDecisionsByKeyV1 } from "./workflowDecisionDispatchV1";
import { normalizePath } from "./taskRoot";
import { writeAtomic } from "../state/writeAtomic";
import { hasControlCharacterV1, normalizeRepositoryRelativePathV1 } from "./roundGitStateV1";
// Deliberately circular with `stageEntryJournalV1.ts` (which imports several
// artifact-resolution helpers from this module) — safe for the same reason
// `stageTransition.ts`'s own circular import with that module is safe (see
// that file's header comment): both sides only call into the other from
// inside function bodies, never at module top level, so Node16/commonjs's
// lazy property access on the whole module object resolves correctly by the
// time either function actually runs.
import { recoverStageEntryJournalIfPresentV1 } from "./stageEntryJournalV1";
import { logChatStatusToNotificationsV1 } from "./chatStatusLogV1";

export interface ResolvedImplementationArtifact {
  /** The URI to use for reading/opening */
  uri: vscode.Uri;
  /** True when plan-final.md was found */
  isCanonical: boolean;
  /** True when falling back to legacy implementation.md */
  isFallback: boolean;
}

/**
 * True when content matches the shape the implementation-run prompts
 * (run-implementation.md / apply-impl-review-code.md) dictate for the
 * implementation summary: a "## Files Changed" section and a
 * "## Verification" section. Used to tell a misdirected summary write —
 * an agent that wrote its final answer to a `plan-final.md`/`implementation.md`
 * file instead of returning it as text — apart from a same-named file that
 * happens to hold real, unrelated project content. Filename and location
 * alone can't make that distinction: a project may legitimately have its own
 * root-level `implementation.md`, so only a content match is treated as the
 * extension's own artifact.
 */
export function looksLikeGeneratedImplementationSummary(content: string): boolean {
  // Defers to the shape gate rather than keeping a second, weaker definition
  // of "has the summary shape". The substring form this replaces matched prose
  // that merely NAMED the headings and matched them inside fenced examples —
  // the same defect fixed three times over in the gate itself while this copy
  // kept it. Stricter is also the right direction here: a project's own
  // root-level file that happens to mention the headings is no longer mistaken
  // for a misdirected artifact and stripped from filesChanged.
  return describeImplementationSummaryShapeIssue(content) === undefined;
}

/**
 * Human-readable reason a completed run's final text does not match the
 * summary contract both implementation prompts mandate
 * (`resources/prompts/run-implementation.md`, `apply-impl-review-code.md`:
 * "a `## Files Changed` section ... a `## Verification` section"), or
 * `undefined` when it does.
 *
 * The same shape predicate already guarded the summary's *location*
 * (cliAgentRunner / copilotImplementationRunner strip a summary misdirected to
 * a repo-root file). Nothing guarded its *content* at the point it was written
 * into the task folder, so a conversational final message — the observed case
 * was "the full unit-test suite is still running in the background ... I'll
 * report the final summary once it completes", i.e. a promise about work still
 * in flight — passed the only check there was (non-empty) and was handed to
 * the next reviewer as the implementation.
 */
export interface ImplementationSummaryExpectationsV1 {
  /**
   * The plan of record's content, when it carries an
   * `<!-- ensemble:implementation-checklist -->` checklist that both
   * implementation prompts require the response to echo back with updated
   * checkbox state. The echo (with retroactive claims) is what advances plan
   * progress (mergeChecklistProgressV1). A response without it is accepted and
   * ticks nothing (RC2 #10): it used to be rejected, which cost a continuation
   * round per miss and looped tasks on their report format.
   *
   * The PLAN's text is needed, not just a "has a checklist" flag: the echo is
   * verified by matching item text against the plan's own items. Accepting any
   * checkbox line instead would be satisfied by `## Verification`, which the
   * prompts explicitly specify as "a short checklist" — so the common,
   * expected shape of a compliant summary would have passed the gate while
   * the merge still found nothing to tick.
   */
  readonly planChecklist?: string;

  /**
   * True when this round actually edited the workspace. A round that changed
   * files but lists none under `## Files Changed` has produced headings
   * without a summary underneath them — reviewable in shape, empty in
   * substance. Left false when the run reported no changes (or could not
   * determine them), where an empty section is honest rather than evasive.
   */
  readonly roundChangedFiles?: boolean;
}

/**
 * True when `response` echoes at least one item that is actually in the plan's
 * checklist.
 *
 * Overlap — not the `<!-- ensemble:implementation-checklist -->` marker — is
 * the condition that matters, because the merge matches items by text: a
 * response that reproduces the list but drops the HTML comment still records
 * progress correctly, so rejecting it would stall a round that did nothing
 * wrong. One matching item is enough; requiring the full list would reject a
 * round over incidental wording drift, and the merge is already tolerant of a
 * partial echo (unmatched plan items simply keep their state).
 */
function echoesPlanChecklist(response: string, planChecklist: string): boolean {
  const planItems = collectChecklistItemKeysV1(planChecklist);
  if (planItems.size === 0) {
    return true;
  }
  for (const key of collectChecklistItemKeysV1(response)) {
    if (planItems.has(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Section presence over one completed response, computed once and shared by
 * both consumers of the summary contract: the shape gate
 * (`describeImplementationSummaryShapeIssue`) and the incomplete-round
 * detector (`describeIncompleteImplementationRoundV1`). Factored so the two
 * can never disagree about what counts as "has a `## Files Changed`" — the
 * scoping and fenced-block rules below have each been fixed several times,
 * and a second re-derivation would inherit none of those fixes.
 */
export interface ImplementationSummarySectionPresenceV1 {
  /** The run-owned region every section lookup was performed over. */
  readonly scope: string;
  readonly filesChangedPresent: boolean;
  readonly filesChangedHasContent: boolean;
  readonly verificationPresent: boolean;
  readonly verificationHasContent: boolean;
  /**
   * True when the response echoes the expected plan checklist (or declares
   * `NO_CHECKLIST_CHANGE_MARKER_V1`). Vacuously true when no checklist echo
   * was expected — callers that care about the distinction must also check
   * `expectations.planChecklist`.
   */
  readonly checklistEchoPresent: boolean;
}

/**
 * Assess `trimmed` (a completed response, already trimmed and non-empty)
 * against the summary contract's section requirements.
 *
 * headingsV1 ignores anything inside a fenced block, so quoted examples are
 * not this response's own sections — and comparing parsed TITLES rejects
 * prose that merely names them ("I could not produce ## Files Changed yet"),
 * which is exactly the shape of the status message the gate exists to catch.
 * When an echo is expected, the response's OWN sections are what must be
 * present — and a checklist may itself contain a phase named `## Files
 * Changed`. Judging the whole response let a reply consisting of nothing but
 * the echoed plan satisfy every heading lookup, promoting exactly the
 * no-summary case the gate exists to reject. Sections are therefore looked
 * up in the run-owned region, which by construction starts at the response's
 * own Files Changed.
 * No fallback to the whole response when an echo is expected. `own` is empty
 * precisely when the response has no summary of its own — either no
 * `## Files Changed` at all, or one that is a plan phase rather than a file
 * list — and falling back put the echoed plan's sections back in view, so an
 * echo-only response satisfied every heading lookup. Empty scope yields no
 * headings, which reports the missing sections: the correct answer.
 */
export function assessImplementationSummarySectionsV1(
  trimmed: string,
  expectations: ImplementationSummaryExpectationsV1 = {}
): ImplementationSummarySectionPresenceV1 {
  const scope =
    expectations.planChecklist !== undefined
      ? splitSummaryAtEchoV1(trimmed).own
      : trimmed;

  const all = headingsV1(scope);
  const filesChanged = findLastHeadingV1(all, "Files Changed");
  const verification = findLastHeadingV1(all, "Verification");

  const checklistEchoPresent =
    expectations.planChecklist === undefined ||
    // Only the echo region counts. Searching the whole response let a
    // `## Verification` box whose text happened to match a plan item satisfy
    // the echo requirement with no echo present at all.
    echoesPlanChecklist(splitSummaryAtEchoV1(trimmed).echo, expectations.planChecklist) ||
    // A round that fixed a review blocker without ticking any checkbox has
    // nothing to echo — the marker is its explicit, reasoned statement of
    // that, and is accepted in place of the echo rather than rejected as a
    // missing one. See NO_CHECKLIST_CHANGE_MARKER_V1's doc comment.
    declaresNoChecklistChangeV1(trimmed) ||
    // A prose-only completion claim (no `- [x]` checkbox echo at all) in the
    // response's own `## Plan Item Checklist` section — the shape round 073
    // of "workflow 3" actually used, and the form `run-implementation.md`
    // now documents as accepted. Checked against `scope` (the `own` region),
    // matching exactly where `mergeChecklistProgressV1` itself reads claims
    // from (workflow 3 continuation, second/seventh items: the gate must not
    // reject a response before the merge can even report it as unmatched).
    hasPlanItemChecklistClaimV1(scope);

  return {
    scope,
    filesChangedPresent: filesChanged !== -1,
    filesChangedHasContent:
      filesChanged !== -1 && sectionHasContentV1(scope, all, filesChanged),
    verificationPresent: verification !== -1,
    verificationHasContent:
      verification !== -1 && sectionHasContentV1(scope, all, verification),
    checklistEchoPresent,
  };
}

export function describeImplementationSummaryShapeIssue(
  content: string,
  expectations: ImplementationSummaryExpectationsV1 = {}
): string | undefined {
  const trimmed = content.trim();
  if (!trimmed) {
    return "the provider returned no final summary text";
  }

  // No longer a rejection (RC2 #10, 2026-09-27). A response that declares
  // `NO_CHECKLIST_CHANGE_MARKER_V1` ("nothing to tick") while also reporting a
  // completion for an item not yet ticked used to be rejected here as
  // self-contradictory. In practice that rejected rounds whose WORK was fine:
  // on 2026-09-26 it rejected four RC1 rounds and two wt-b rounds, on Copilot
  // and on Claude Code alike, each time owing a continuation, dropping the
  // chained follow-up and re-latching the checklist, so a task looped on its
  // report format for hours. The marker is now simply not decisive: the
  // claims go through `mergeChecklistProgressV1` like any others (a claim
  // needs evidence and must name a real plan item to tick anything; a
  // paraphrase lands as "no-match"), and the round's changed files still go
  // to review. `hasContradictoryNoChecklistChangeClaimV1` no longer has a
  // production caller; RC2 #10's remaining work decides whether to surface it
  // as a non-gating note or remove it.

  const sections = assessImplementationSummarySectionsV1(trimmed, expectations);

  // Naming the real cause when the region is empty but the heading is plainly
  // there. `filesChangedIsSummaryBoundary` rejects a `## Files Changed` whose
  // items are checkboxes, because a plan legitimately uses that name as an
  // area heading (create-implementation.md permits "headings by area or
  // phase") and splitting on the name alone promoted echo-only responses. The
  // cost is that a run which checkbox-formats its own file list — against the
  // format run-implementation.md asks for, but an easy habit — gets told its
  // `## Files Changed` is missing while it is right there on screen. That
  // reads as a broken gate rather than a fixable response.
  if (expectations.planChecklist !== undefined && sections.scope.trim().length === 0) {
    if (findLastHeadingV1(headingsV1(trimmed), "Files Changed") !== -1) {
      return (
        "the final response has a `## Files Changed` section, but its entries are " +
        "checkboxes, so it cannot be told apart from a plan phase of the same name — " +
        "list changed files as plain bullets (`- path — what changed`)"
      );
    }
  }

  const missing: string[] = [];
  if (!sections.filesChangedPresent) {
    missing.push("`## Files Changed`");
  } else if (expectations.roundChangedFiles && !sections.filesChangedHasContent) {
    // The round edited the tree, so an empty Files Changed is not a summary of
    // it — this is the "reports on work instead of reporting work" shape,
    // caught structurally rather than by reading the prose.
    missing.push("any files under `## Files Changed`, though this round changed files");
  }
  if (!sections.verificationPresent) {
    missing.push("`## Verification`");
  } else if (expectations.roundChangedFiles && !sections.verificationHasContent) {
    // Same rule as Files Changed, and needed for the same reason: a response
    // truncated immediately after its own `## Verification` heading otherwise
    // satisfied every presence check and was promoted for review.
    missing.push("any content under `## Verification`");
  }
  // No ordering check here any more. It existed to tell the summary's own
  // `## Verification` from the echoed plan's copy, by requiring the former to
  // follow `## Files Changed`. Scoping to the run-owned region subsumes it —
  // the echo is no longer in view at all — so keeping it would be a guard for
  // a condition that can no longer arise.
  // A missing checklist echo is no longer a rejection either (RC2 #10). The
  // echo exists only so a round's completed items get ticked; a round that
  // does not echo simply ticks nothing, and its changed files still go to
  // review (and to the reviewer-verified ticks path). Rejecting it cost a
  // continuation round and a claim wait for no protection: nothing is ticked
  // without a matching, evidenced claim either way.
  if (missing.length === 0) {
    return undefined;
  }
  return `the final response is missing ${missing.join(" and ")}`;
}

/** How a completed-status round was detected as not actually complete. */
export type IncompleteImplementationRoundKindV1 = "roundDeferred" | "roundIncomplete";

/** One detected incomplete round: its classification and a displayable reason. */
export interface IncompleteImplementationRoundV1 {
  readonly kind: IncompleteImplementationRoundKindV1;
  readonly reason: string;
}

/**
 * Phrases a provider uses when it ends its turn intending to resume later —
 * "Waiting for the background test run to finish (scheduled wakeup in ~5
 * min). I'll pick back up automatically when it completes" was the observed
 * case. Nothing in the workflow can deliver that follow-up turn, so a
 * response carrying one of these is a deferral, not a completion.
 */
const DEFERRAL_PHRASES_V1: readonly RegExp[] = [
  /\bwake[- ]?ups?\b/i,
  /\bpick (?:back )?up\b/i,
  /\breport (?:back|the final summary)\b/i,
  /\bcheck back\b/i,
  // "write" joined the verb list for the round-010 shape ("workflow 2",
  // 2026-08-13): "I'll write the final summary when its completion
  // notification arrives" promised the summary itself as future work, and no
  // prior phrase matched it.
  /\bI['’]ll (?:resume|continue|follow up|report|write)\b/i,
  /\bwhen (?:it|they|the .{0,60}?) (?:completes?|finish(?:es)?)\b/i,
  /\bonce (?:it|they|the .{0,60}?) (?:completes?|finish(?:es)?)\b/i,
  // No leading "still": round 010's "is running in the background" carried
  // the identical meaning and slipped past the stricter form.
  /\brunning in the background\b/i,
  // `wait(?:ing)?`, not just `waiting`: wf10 continuation item 17's run 122
  // wrote "I'll pause here and wait for the background test run to
  // complete" — present tense, not the gerund the original pattern required
  // — and slipped past this exact list.
  /\bwait(?:ing)? (?:for|on) the background\b/i,
  // Same round: "the completion notification will resume this task
  // automatically" — a third-person promise of a follow-up turn, distinct
  // from the first-person "I'll resume/continue/…" phrasing above, and the
  // one the model actually used when deferring to a notification it
  // (wrongly) believed would fire.
  /\bcompletion notification will resume\b/i,
];

/**
 * Detect a completed-status implementation round that did not actually finish
 * its turn: the response's own-scope summary omits ALL of `## Files Changed`,
 * `## Verification`, and (when a checklist echo is expected) the echo.
 *
 * This is the DETECTION half of the deferred-round failure (2026-08-13,
 * round 014 of "more workflow bugs"): a provider ended its turn promising to
 * "pick back up when the wakeup fires", the workflow recorded the round
 * `Status: completed`, banked its ten changed files into `implReviewFiles`,
 * replaced the previous good summary with the unusable placeholder, and
 * staled the review — all while the only true statement about the round was
 * that it never finished. A prompt cannot guarantee a model never defers, so
 * the workflow has to notice when one does: a detected round is recorded
 * incomplete, its delta is quarantined (`pendingImplReviewFiles`), and a
 * continuation round is scheduled — never banked and then blamed on a
 * malformed summary.
 *
 * For a response WITHOUT deferral phrasing this stays deliberately NARROWER
 * than the shape gate: one that carries any required section made a
 * (possibly deficient) report and stays on the rejected-summary path; only a
 * response with none of them is treated as a round that never reported at
 * all. Deferral phrasing tightens the rule (Part 1, 2026-08-14): a response
 * that promises future work AND is missing any required section — or whose
 * sections are empty when the round changed files — is a deferred round even
 * when one section is present, because the section it did produce is a
 * partial narration of work it explicitly declares unfinished (round 010 of
 * "workflow 2" narrated a background test wait; a variant with one section
 * present would have slipped onto the rejected-summary path and stranded the
 * task the same way). A complete, well-shaped response with an incidental
 * phrase match ("run the suite and check it completes") has nothing missing
 * and stays accepted. `roundDeferred` and `roundIncomplete` follow the
 * identical recovery path — the split exists so run logs and outcome codes
 * name what actually happened.
 *
 * An EMPTY response is the limiting case of this contract, not an exception
 * to it: it omits every required section, so it is classified
 * `roundIncomplete` here rather than left to the shape gate's
 * "no final summary text" rejection. Routing it to the gate instead let a
 * completed round whose final text was cut short entirely fall back onto the
 * rejected-summary path — which banks its changed files and replaces
 * impl-summary.md with the unusable placeholder — exactly the poisoning this
 * detector exists to prevent.
 */
export function describeIncompleteImplementationRoundV1(
  content: string,
  expectations: ImplementationSummaryExpectationsV1 = {}
): IncompleteImplementationRoundV1 | undefined {
  const trimmed = content.trim();
  if (!trimmed) {
    return {
      kind: "roundIncomplete",
      reason:
        "the provider returned no final response text at all — no `## Files Changed`, " +
        "no `## Verification`, and no checklist echo",
    };
  }
  const sections = assessImplementationSummarySectionsV1(trimmed, expectations);
  const deferral = DEFERRAL_PHRASES_V1.find((phrase) => phrase.test(trimmed));
  if (deferral) {
    // The tightened deferral rule (see the doc comment): any missing section
    // — or an empty one when the round changed files — makes a future-work
    // response a deferred round, even with one section present.
    const missing: string[] = [];
    if (!sections.filesChangedPresent) {
      missing.push("`## Files Changed`");
    } else if (expectations.roundChangedFiles && !sections.filesChangedHasContent) {
      missing.push("any files under `## Files Changed`, though this round changed files");
    }
    if (!sections.verificationPresent) {
      missing.push("`## Verification`");
    } else if (expectations.roundChangedFiles && !sections.verificationHasContent) {
      missing.push("any content under `## Verification`");
    }
    // A missing checklist echo is not counted here (RC2 #10): the shape gate
    // no longer requires it, so a report with both sections and an incidental
    // deferral phrase is accepted rather than sent round as a continuation.
    if (missing.length > 0) {
      const match = deferral.exec(trimmed)?.[0] ?? "";
      return {
        kind: "roundDeferred",
        reason:
          "the provider ended its turn deferring to a follow-up turn the workflow cannot deliver " +
          `("${match}"), and its response is missing ${missing.join(" and ")}`,
      };
    }
    // A complete, well-shaped response with an incidental phrase match:
    // nothing is missing, so it is accepted.
    return undefined;
  }
  if (sections.filesChangedPresent || sections.verificationPresent) {
    return undefined;
  }
  // When an echo is expected and present, the round DID report durable state
  // (the merge can tick boxes from it) — that is a deficient summary, not an
  // unreported round. When no echo is expected, `checklistEchoPresent` is
  // vacuously true and must not veto detection.
  if (expectations.planChecklist !== undefined && sections.checklistEchoPresent) {
    return undefined;
  }
  return {
    kind: "roundIncomplete",
    reason:
      "the provider's final response was cut short — no `## Files Changed`, no `## Verification`, " +
      "and no checklist echo",
  };
}

/**
 * Comparison key for a workspace-relative path reported by a model against
 * one detected by the git snapshot: separators normalized to `/`, a leading
 * `./` dropped, case folded (the snapshot and the report name the same file
 * on the case-insensitive filesystems this extension predominantly runs on,
 * and a false MISMATCH here silently drops a genuinely-changed file from
 * review scope — the worse error).
 */
function reportedPathKeyV1(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

/** The folders and the non-folder names a report gave alongside its paths. */
interface ReportedFolderNamesV1 {
  /** Folders written with their final `/`. */
  readonly folders?: readonly string[];
  /** Paths named only in a description: matched as files, never tried as folders. */
  readonly fileOnly?: readonly string[];
}

/**
 * The snapshot keys the reported names stand for: the exact path first, else a
 * name with no `/` when exactly one changed file has it, else (a path with a `/`
 * that is no changed file) every changed file inside that folder. A folder
 * matches by whole path segments.
 */
function matchReportedToSnapshotV1(
  snapshotFiles: readonly string[],
  reportedFiles: readonly string[],
  names: ReportedFolderNamesV1 = {}
): Set<string> {
  const keys = new Set(snapshotFiles.map(reportedPathKeyV1));
  const byName = new Map<string, string[]>();
  for (const key of keys) {
    const name = key.slice(key.lastIndexOf("/") + 1);
    byName.set(name, [...(byName.get(name) ?? []), key]);
  }
  const matched = new Set<string>();
  const addFolder = (folderKey: string): void => {
    for (const key of keys) {
      if (key.startsWith(`${folderKey}/`)) {
        matched.add(key);
      }
    }
  };
  const fileOnly = new Set((names.fileOnly ?? []).map(reportedPathKeyV1));
  for (const reported of reportedFiles) {
    const key = reportedPathKeyV1(reported);
    if (keys.has(key)) {
      matched.add(key);
    } else if (!key.includes("/")) {
      const named = byName.get(key);
      if (named?.length === 1) {
        matched.add(named[0]!);
      }
    } else if (!fileOnly.has(key)) {
      addFolder(key);
    }
  }
  for (const folder of names.folders ?? []) {
    addFolder(reportedPathKeyV1(folder));
  }
  return matched;
}

/** One `## Files Changed` entry the parser looked at and refused to adopt. */
export interface RejectedReportedFileEntryV1 {
  /** The entry's leading token as written (never the description after it). */
  readonly entry: string;
  /** Plain-words reason the entry was not adopted. */
  readonly reason: string;
}

/**
 * Structured result of {@link parseReportedFilesChangedV1}: the paths the
 * report names in the repository-relative identity change tracking uses, plus
 * every entry that was recognised as a file entry but not adopted, each with
 * a reason. `entryCount` is the number of file-entry bullets looked at, so a
 * caller can tell "the report named nothing" from "nothing it named could be
 * understood".
 */
export interface ReportedFilesChangedV1 {
  readonly paths: string[];
  readonly rejected: RejectedReportedFileEntryV1[];
  readonly entryCount: number;
  /**
   * Further backticked paths named after a bullet's leading token. Kept apart
   * from `paths`: one that matches no changed file is ignored silently.
   */
  readonly laterPaths?: string[];
  /** The bold or italic labels that bullets started with instead of a path. */
  readonly labels?: string[];
  /** Folders the report named (written with a final `/`): every changed file inside one is claimed. */
  readonly folders?: string[];
  /** Members of `laterPaths` named only in a description, which are never tried as folders. */
  readonly fileOnlyPaths?: string[];
}

/** Options for {@link parseReportedFilesChangedV1}. */
export interface ParseReportedFilesChangedOptionsV1 extends ImplementationSummaryExpectationsV1 {
  /**
   * Selected workspace root. Absolute destinations (plain, Markdown link or
   * `file://`) are resolved against it and adopted only when they sit inside
   * it; without a root, absolute destinations are rejected, never guessed.
   */
  readonly workspaceRoot?: string;
}

type ResolvedReportedPathV1 = { readonly path: string } | { readonly reject: string };

const MARKDOWN_ESCAPABLE_V1 = /\\([!-/:-@[-`{-~])/g;
const WINDOWS_DRIVE_PATH_V1 = /^\/?([A-Za-z]):(?:[\\/]|$)/;

/** `:12`, `:12:5` or `#L12`, `#L12-L20`, `#L12C3` — the only annotations adopted. */
function stripLineAnnotationV1(destination: string): string | { readonly reject: string } {
  let out = destination;
  const hash = out.indexOf("#");
  if (hash !== -1) {
    const fragment = out.slice(hash + 1);
    if (!/^L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.test(fragment)) {
      return { reject: "the link destination has a fragment that is not a line annotation" };
    }
    out = out.slice(0, hash);
  }
  if (out.includes("?")) {
    return { reject: "the link destination has a query string" };
  }
  return out.replace(/(?::\d+){1,2}$/, "");
}

function normalizeWindowsDriveForCompareV1(value: string): string {
  const slashed = value.replace(/\\/g, "/").replace(/^\/(?=[A-Za-z]:)/, "");
  return /^[A-Za-z]:/.test(slashed) ? `${slashed[0]!.toLowerCase()}${slashed.slice(1)}` : slashed;
}

/**
 * Resolve an ABSOLUTE destination against the workspace root, purely on
 * strings so a Windows-form destination behaves the same on every host. The
 * drive letter is compared case-insensitively (as are the segments after it —
 * Windows file systems are case-insensitive); POSIX roots compare exactly.
 */
function relativizeAgainstRootV1(absolute: string, workspaceRoot: string | undefined): ResolvedReportedPathV1 {
  if (!workspaceRoot) {
    return { reject: "the path is absolute and no workspace root is known to resolve it against" };
  }
  const target = normalizeWindowsDriveForCompareV1(absolute);
  const root = normalizeWindowsDriveForCompareV1(workspaceRoot).replace(/\/+$/, "");
  const targetIsDrive = /^[A-Za-z]:/.test(target);
  const rootIsDrive = /^[A-Za-z]:/.test(root);
  if (targetIsDrive !== rootIsDrive) {
    return { reject: "the path is outside the selected workspace" };
  }
  const caseFold = (value: string): string => (rootIsDrive ? value.toLowerCase() : value);
  const prefix = `${root}/`;
  if (!caseFold(target).startsWith(caseFold(prefix))) {
    return { reject: "the path is outside the selected workspace" };
  }
  const relative = target.slice(prefix.length);
  const normalized = normalizeRepositoryRelativePathV1(relative);
  return normalized !== undefined
    ? { path: normalized }
    : { reject: "the path does not resolve to a file inside the workspace" };
}

/** `.`, `./` or the workspace root's own absolute path. */
function isWorkspaceRootDestinationV1(destination: string, workspaceRoot: string | undefined): boolean {
  const trimmed = (value: string): string => normalizeWindowsDriveForCompareV1(value).replace(/(?!^)\/+$/, "");
  const target = trimmed(destination);
  if (target === "." || /^(?:\.\/)+\.?$/.test(target)) {
    return true;
  }
  if (!workspaceRoot) {
    return false;
  }
  const root = trimmed(workspaceRoot);
  return /^[A-Za-z]:/.test(root) ? target.toLowerCase() === root.toLowerCase() : target === root;
}

/** A name written with a final `/` is a folder. */
function isFolderTokenV1(token: string): boolean {
  return /[\\/]$/.test(token) && !/[\s()[\]{}<>*]/.test(token);
}

/** A bullet that says what did not change names no folder. */
const NEGATED_ENTRY_V1 = /^(?:\*\*|__|\*|_)?(?:no|none|nothing|not)(?![\w/.-])/i;

/**
 * The backticked names that follow a bullet's leading path before its
 * description begins: only commas, "and" and short parenthesized notes may sit
 * between them.
 */
function namesBeforeDescriptionV1(entry: string): string[] {
  const lead = /^`[^`]+`/.exec(entry)?.[0] ?? LEADING_EMPHASIS_V1.exec(entry)?.[0] ?? /^\S+/.exec(entry)?.[0] ?? "";
  const names: string[] = [];
  if (lead.endsWith(":") || /:(?:\*\*|__|\*|_)$/.test(lead)) {
    return names;
  }
  let rest = entry.slice(lead.length);
  const step = /^(?:\s*(?:,|&|\+|\band\b)|\s*\([^()]*\)|\s*`([^`]+)`)/;
  for (let found = step.exec(rest); found !== null; found = step.exec(rest)) {
    if (found[1] !== undefined) {
      names.push(found[1]);
    }
    rest = rest.slice(found[0].length);
  }
  return names;
}

/**
 * Turn one destination (already unquoted) into the repository-relative
 * identity, or a refusal. `decode` is true for Markdown link and `file://`
 * destinations (percent-encoding and backslash escapes are part of that
 * syntax) and false for plain/backticked paths, where `%` is a literal.
 */
function resolveReportedDestinationV1(
  rawDestination: string,
  options: { readonly decode: boolean; readonly workspaceRoot?: string }
): ResolvedReportedPathV1 {
  let decode = options.decode;
  let destination = rawDestination.trim();
  if (destination.length === 0) {
    return { reject: "the destination is empty" };
  }
  const looksWindows = WINDOWS_DRIVE_PATH_V1.test(destination);
  if (decode && !looksWindows) {
    destination = destination.replace(MARKDOWN_ESCAPABLE_V1, "$1");
  }
  // A scheme is `name://…` or one of the known non-path schemes; a bare
  // `foo.ts:12` is a file with a line annotation, not a URL.
  const scheme =
    /^([A-Za-z][A-Za-z0-9+.-]+):(?=\/\/)/.exec(destination) ??
    /^(file|mailto|data|javascript|vscode|vscode-insiders|command):/i.exec(destination);
  if (scheme) {
    if (scheme[1]!.toLowerCase() !== "file") {
      return { reject: `the destination is a ${scheme[1]!.toLowerCase()}: link, not a local file` };
    }
    destination = destination.slice(scheme[0].length);
    if (destination.startsWith("//")) {
      const authority = /^\/\/([^/]*)/.exec(destination)?.[1] ?? "";
      if (authority !== "" && authority.toLowerCase() !== "localhost") {
        return { reject: "the file:// destination names another host" };
      }
      destination = destination.slice(2 + authority.length);
    }
    decode = true;
  } else if (/^\\\\|^\/\//.test(destination)) {
    return { reject: "the destination is a network path" };
  }
  const stripped = stripLineAnnotationV1(destination);
  if (typeof stripped !== "string") {
    return stripped;
  }
  destination = stripped;
  if (isWorkspaceRootDestinationV1(destination, options.workspaceRoot)) {
    return { reject: "it names the workspace root, which never counts as a folder" };
  }
  if (decode) {
    try {
      destination = decodeURIComponent(destination);
    } catch {
      return { reject: "the destination has invalid percent-encoding" };
    }
  }
  if (destination.trim().length === 0) {
    return { reject: "the destination is empty" };
  }
  if (hasControlCharacterV1(destination)) {
    return { reject: "the destination contains control characters" };
  }
  const slashed = destination.replace(/\\/g, "/");
  if (slashed.split("/").some((part) => part === "..")) {
    return { reject: "the destination uses `..` traversal" };
  }
  if (slashed.startsWith("/") || /^\/?[A-Za-z]:(?:\/|$)/.test(slashed)) {
    return relativizeAgainstRootV1(slashed, options.workspaceRoot);
  }
  const normalized = normalizeRepositoryRelativePathV1(slashed);
  return normalized !== undefined
    ? { path: normalized }
    : { reject: "the destination is not a repository-relative file path" };
}

/** Index just past the `)` that closes the `(` at `open`, honouring nesting; -1 when unclosed. */
function findClosingParenV1(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 1;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

/** Index of the `]` closing the `[` at 0, honouring escapes, nesting and code spans; -1 when unclosed. */
function findClosingBracketV1(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 1;
    } else if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close === -1) {
        return -1;
      }
      i = close;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

type FileEntryParseV1 =
  | { readonly kind: "path"; readonly token: string; readonly candidate: string; readonly decode: boolean }
  | { readonly kind: "rejected"; readonly token: string; readonly reason: string }
  | { readonly kind: "label"; readonly token: string }
  | { readonly kind: "skip" };

const LEADING_EMPHASIS_V1 = /^(\*\*|__|\*|_)(?=\S)(.*?\S)\1(?=$|[\s:;,)—–-]|\.(?:\s|$))/;

function looksLikeFilePathV1(token: string): boolean {
  const bare = token.replace(/(?:#L\d+.*|(?::\d+){1,2})$/, "");
  return !/[\s()[\]{}<>*]/.test(bare) && (bare.includes("/") || /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/.test(bare));
}

/** Split a `## Files Changed` bullet into its leading destination token. */
function parseFileEntryV1(entry: string): FileEntryParseV1 {
  if (entry.startsWith("[")) {
    const close = findClosingBracketV1(entry);
    if (close === -1 || entry[close + 1] !== "(") {
      return { kind: "rejected", token: entry.slice(0, 80), reason: "not a path or a Markdown file link" };
    }
    const end = findClosingParenV1(entry, close + 1);
    if (end === -1) {
      return { kind: "rejected", token: entry.slice(0, 120), reason: "the Markdown link is not closed" };
    }
    const token = entry.slice(0, end);
    // The destination is whatever sits between the link's own parentheses.
    // Literal spaces are accepted (models write them without `<...>`), and
    // an optional trailing "title" is dropped.
    let destination = entry.slice(close + 2, end - 1).trim();
    if (destination.startsWith("<")) {
      const closeAngle = destination.indexOf(">");
      if (closeAngle === -1) {
        return { kind: "rejected", token, reason: "the Markdown link destination is not closed" };
      }
      destination = destination.slice(1, closeAngle);
    } else {
      destination = destination.replace(/\s+(?:"[^"]*"|'[^']*')$/, "");
    }
    // A second destination in the leading part of the entry (before the
    // description separator) makes the entry ambiguous: never pick one.
    const lead = entry.slice(end).split(/\s[—–-]\s|\s*:\s/, 1)[0] ?? "";
    if (/\]\(|`[^`]+`/.test(lead)) {
      return { kind: "rejected", token, reason: "the entry names more than one destination" };
    }
    return { kind: "path", token, candidate: destination, decode: true };
  }
  const backticked = /^`([^`]+)`/.exec(entry);
  let raw = backticked
    ? backticked[1]!
    : (/^\S+/.exec(entry)?.[0] ?? "").replace(/[,:;]+$/, "");
  // A path is checked for first, so `__init__.py` is never read as italics.
  if (!backticked && !looksLikeFilePathV1(raw)) {
    const emphasis = LEADING_EMPHASIS_V1.exec(entry);
    if (emphasis) {
      const inner = emphasis[2]!.replace(/:+$/, "").replace(/^`([^`]+)`$/, "$1");
      if (!looksLikeFilePathV1(inner)) {
        return { kind: "label", token: emphasis[0] };
      }
      raw = inner;
    } else if (/^\*\*(?![*/])/.test(raw)) {
      return { kind: "label", token: raw };
    }
  }
  const candidate = raw.trim();
  if (candidate.length === 0) {
    return { kind: "skip" };
  }
  return { kind: "path", token: candidate, candidate, decode: false };
}

/**
 * The file paths a completed response reports under its own `## Files
 * Changed` section, or `undefined` when the response carries no such section
 * to parse (including an empty/whitespace-only response).
 *
 * Scoped exactly the way the shape gate scopes its section lookups
 * (`assessImplementationSummarySectionsV1`): when a checklist echo is
 * expected, only the run-owned region after the echo is searched, so a plan
 * phase named "Files Changed" inside the echo is never read as the round's
 * file list. Entries are bullets in the mandated `- path — what changed`
 * shape; the path is the leading backticked token when present, otherwise
 * the first whitespace-delimited token. Checkbox bullets are skipped — those
 * are plan items, not file entries.
 *
 * This is the round's SELF-REPORT, parsed so banking can attribute the git
 * snapshot's delta to the round (finding 2): the snapshot spans wall-clock
 * time, not authorship, so edits made by hand in the same workspace while a
 * round runs land in the diff. Round 015 of "more workflow bugs"
 * (2026-08-13) reported exactly 2 changed files while the workflow banked 8
 * — the other 6 were the user's own concurrent Claude Code session.
 */
export function parseReportedFilesChangedV1(
  content: string,
  expectations: ParseReportedFilesChangedOptionsV1 = {}
): ReportedFilesChangedV1 | undefined {
  const trimmed = content.trim();
  if (!trimmed) {
    return undefined;
  }
  const scope =
    expectations.planChecklist !== undefined
      ? splitSummaryAtEchoV1(trimmed).own
      : trimmed;
  const all = headingsV1(scope);
  const index = findLastHeadingV1(all, "Files Changed");
  if (index === -1) {
    return undefined;
  }
  const heading = all[index]!;
  const lines = walkLinesV1(scope);
  // Same boundary rule as sectionHasContentV1: the section runs to the next
  // heading of the same or higher level, so grouping subheadings inside
  // `## Files Changed` keep their bullets in scope.
  let next = lines.length;
  for (let h = index + 1; h < all.length; h++) {
    const candidate = all[h];
    if (candidate && candidate.level <= heading.level) {
      next = candidate.line;
      break;
    }
  }
  const paths: string[] = [];
  const rejected: RejectedReportedFileEntryV1[] = [];
  let entryCount = 0;
  const later: string[] = [];
  const labels: string[] = [];
  const folders: string[] = [];
  const folderEligible: string[] = [];
  const descriptionOnly: string[] = [];
  for (let i = heading.line + 1; i < next; i++) {
    const line = lines[i];
    if (!line || line.fenced) {
      continue;
    }
    const bullet = /^[ \t]*[-*+][ \t]+(.*)$/.exec(line.text);
    if (!bullet) {
      continue;
    }
    const entry = (bullet[1] ?? "").trim();
    // Checkbox bullets are checklist items, never file entries; a
    // parenthesized entry is prose ("(none)", "(no changes)"), not a path.
    if (/^\[[ xX]\]/.test(entry) || entry.startsWith("(")) {
      continue;
    }
    const parsed = parseFileEntryV1(entry);
    if (parsed.kind === "skip") {
      continue;
    }
    entryCount += 1;
    if (parsed.kind === "rejected") {
      rejected.push({ entry: parsed.token, reason: parsed.reason });
      continue;
    }
    const leadingFolder = parsed.kind === "path" && isFolderTokenV1(parsed.candidate);
    // A bullet led by a label or an ordinary word names its folders anywhere in
    // it; one led by a path only before its description begins.
    const wordLed =
      parsed.kind === "label" ||
      (!/^[`[]/.test(entry) && !leadingFolder && !looksLikeFilePathV1(parsed.candidate));
    const negated = wordLed && NEGATED_ENTRY_V1.test(entry);
    const beforeDescription = wordLed ? undefined : new Set(namesBeforeDescriptionV1(entry));
    let usable = 0;
    let rootReason: string | undefined;
    if (!entry.startsWith("[")) {
      const leadingToken = /^`([^`]+)`/.exec(entry)?.[1];
      for (const match of entry.matchAll(/`([^`]+)`/g)) {
        const token = match[1]!;
        const isFolder = isFolderTokenV1(token);
        if (!isFolder && !looksLikeFilePathV1(token)) {
          continue;
        }
        const counts = !negated && (beforeDescription === undefined || token === leadingToken || beforeDescription.has(token));
        if (isFolder && !counts) {
          continue;
        }
        const other = resolveReportedDestinationV1(token, {
          decode: false,
          workspaceRoot: expectations.workspaceRoot,
        });
        if ("reject" in other) {
          if (counts && isWorkspaceRootDestinationV1(token, expectations.workspaceRoot)) {
            rootReason = other.reject;
          }
          continue;
        }
        usable += 1;
        if (isFolder) {
          folders.push(other.path);
        } else {
          later.push(other.path);
          (counts ? folderEligible : descriptionOnly).push(other.path);
        }
      }
    }
    if (parsed.kind === "label") {
      labels.push(parsed.token);
      if (usable === 0) {
        rejected.push({
          entry: parsed.token,
          reason: rootReason ?? "a label, with no file path the report could be matched by",
        });
      }
      continue;
    }
    const resolved = resolveReportedDestinationV1(parsed.candidate, {
      decode: parsed.decode,
      workspaceRoot: expectations.workspaceRoot,
    });
    if ("reject" in resolved) {
      rejected.push({ entry: parsed.token, reason: resolved.reject });
    } else if (leadingFolder) {
      folders.push(resolved.path);
    } else {
      paths.push(resolved.path);
    }
  }
  const unique = (list: readonly string[], seen: Set<string>): string[] =>
    list.filter((path) => {
      const key = reportedPathKeyV1(path);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  const laterPaths = unique(later, new Set(paths.map(reportedPathKeyV1)));
  const namedFolders = unique(folders, new Set());
  const eligibleKeys = new Set([...paths, ...folderEligible].map(reportedPathKeyV1));
  const fileOnlyPaths = unique(descriptionOnly, eligibleKeys);
  return {
    paths,
    rejected,
    entryCount,
    ...(laterPaths.length > 0 ? { laterPaths } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(namedFolders.length > 0 ? { folders: namedFolders } : {}),
    ...(fileOnlyPaths.length > 0 ? { fileOnlyPaths } : {}),
  };
}

/**
 * When a round's report named file entries, NONE could be understood, and the
 * snapshot shows the round changed files, return the plain-words issue that
 * makes the round a report-correction / scope-recovery case instead of a
 * successful hand-off that silently loses every known edit. `undefined` when
 * the report is fine, named nothing at all (the shape gate owns that), or
 * simply named files the round did not change (a legitimate empty
 * intersection).
 */
export function describeUnparsedFilesChangedReportV1(
  reported: ReportedFilesChangedV1 | undefined,
  snapshotFiles: readonly string[]
): string | undefined {
  if (
    reported === undefined ||
    reported.paths.length > 0 ||
    reported.folders !== undefined ||
    reported.rejected.length === 0 ||
    snapshotFiles.length === 0 ||
    // A labelled report is named by the round's ended line instead.
    reported.labels !== undefined ||
    matchReportedToSnapshotV1(snapshotFiles, reported.laterPaths ?? [], { fileOnly: reported.fileOnlyPaths }).size > 0
  ) {
    return undefined;
  }
  const named = reported.rejected
    .slice(0, 5)
    .map((item) => `\`${item.entry}\` (${item.reason})`)
    .join("; ");
  const more = reported.rejected.length > 5 ? `; and ${reported.rejected.length - 5} more` : "";
  return (
    `the report's \`## Files Changed\` entries could not be understood as file paths in this workspace — ${named}${more} — ` +
    `while the round changed ${snapshotFiles.length} file(s), so none of them could be attributed to it`
  );
}

/**
 * The run-log section listing snapshot paths that were not attributed to a
 * round. Its wording follows what is actually known: a report with entries it
 * could not understand is never described as having left the paths out, and a
 * report with no parseable section says so instead of claiming absence.
 */
export function describeUnattributedWorkspaceChangesSectionV1(
  unattributed: readonly string[],
  reported: ReportedFilesChangedV1 | undefined
): string {
  const list = unattributed.map((file) => `- ${file}`).join("\n");
  if (reported !== undefined && reported.rejected.length > 0) {
    const entries = reported.rejected
      .map((item) => `- \`${item.entry}\` — ${item.reason}`)
      .join("\n");
    return (
      "\n\n## Unattributed workspace changes\n\n" +
      "These paths changed in the workspace during this round, but the round's `## Files Changed` " +
      "report contained entries this extension could not understand as file paths in this workspace " +
      "(listed below). The paths were NOT adopted into review scope because none of them could be tied " +
      "to a clearly reported path — they are reported-but-not-understood, not necessarily edits made by hand:\n\n" +
      `${list}\n\nEntries that were not understood:\n\n${entries}`
    );
  }
  if (reported === undefined) {
    return (
      "\n\n## Unattributed workspace changes\n\n" +
      "These paths changed in the workspace during this round, but the round's response has no parseable " +
      "`## Files Changed` section to attribute them from, so they were EXCLUDED from review scope:\n\n" +
      list
    );
  }
  return (
    "\n\n## Unattributed workspace changes\n\n" +
    "These paths changed in the workspace during this round but are not in the " +
    "round's own `## Files Changed` report, so they were EXCLUDED from review scope " +
    "(they are most likely edits made by hand in the same workspace while the round ran):\n\n" +
    list
  );
}

/** Result of {@link attributeImplementationRoundFilesV1}. */
export interface AttributedRoundFilesV1 {
  /** Snapshot-detected paths the round's own report also names — banked. */
  readonly attributed: string[];
  /**
   * Snapshot-detected paths the round's report does NOT name — excluded from
   * banking and surfaced in the run log as unattributed workspace changes.
   */
  readonly unattributed: string[];
  /** Named folders that contain none of the round's changed files. */
  readonly unmatchedFolders?: string[];
}

/**
 * Split a round's git-snapshot delta into the files attributable to the round
 * (also present in its self-reported `## Files Changed` list) and the files
 * that changed in the workspace during the round without the round claiming
 * them (finding 2: concurrent hand edits in the same workspace).
 *
 * `reportedFiles === undefined` means the model-authored response carried no
 * parseable `## Files Changed` section — and NOTHING is attributed: the
 * snapshot delta spans wall-clock time, not authorship, so with no
 * self-report to intersect against there is no evidence tying any snapshot
 * path to the round, and banking the whole delta would re-open the very leak
 * this function exists to close (a malformed-but-not-incomplete response
 * would adopt concurrent hand edits into review scope). Fail closed: every
 * snapshot path is surfaced as unattributed in the run log instead. A
 * runner-synthesized summary (whose `filesChanged` is already authoritative
 * tool-call receipts, copilotImplementationRunner) must NOT be routed
 * through this function — its snapshot is banked as-is at the call site.
 * Reported-only files are dropped silently: a path the model names but the
 * snapshot never saw change was not actually changed. A file edited by hand
 * during a pause AND by the round is legitimately in both sets, so the
 * intersection keeps it.
 */
export function attributeImplementationRoundFilesV1(
  snapshotFiles: readonly string[],
  reportedFiles: readonly string[] | undefined,
  names: ReportedFolderNamesV1 = {}
): AttributedRoundFilesV1 {
  if (reportedFiles === undefined) {
    return { attributed: [], unattributed: [...snapshotFiles] };
  }
  const reported = matchReportedToSnapshotV1(snapshotFiles, reportedFiles, names);
  const attributed: string[] = [];
  const unattributed: string[] = [];
  for (const file of snapshotFiles) {
    (reported.has(reportedPathKeyV1(file)) ? attributed : unattributed).push(file);
  }
  const unmatchedFolders = (names.folders ?? []).filter((folder) => {
    const prefix = `${reportedPathKeyV1(folder)}/`;
    return !snapshotFiles.some((file) => reportedPathKeyV1(file).startsWith(prefix));
  });
  return { attributed, unattributed, ...(unmatchedFolders.length > 0 ? { unmatchedFolders } : {}) };
}

/** Inputs to {@link resolveCompletedRoundAttributionV1}. */
export interface CompletedRoundAttributionInputV1 {
  /** The round's final model-authored (or synthesized) summary text. */
  readonly summary: string;
  /** The frozen plan checklist, when one exists (isolates the echo). */
  readonly planChecklist?: string;
  readonly workspaceRoot: string;
  /** The git snapshot's repository-relative change list for the round. */
  readonly filesChanged: readonly string[];
  readonly summaryIsSynthetic?: boolean;
  readonly filesChangedUnknown?: boolean;
}

/** What a completed Implementation round hands to the ledger and the tracked review scope. */
export interface CompletedRoundAttributionV1 extends AttributedRoundFilesV1 {
  /** Parsed `## Files Changed` report; undefined when synthetic, unknown, or absent. */
  readonly reported: ReportedFilesChangedV1 | undefined;
}

/**
 * The one attribution formula the completed-Implementation hand-off uses (the
 * bank-on-valid-summary path and the post-round bookkeeping both call it, so
 * the run log, the ledger's `outcome.filesChanged` and `implReviewFiles` stay
 * on one path identity — the snapshot's own repository-relative strings).
 * A runner-synthesized summary banks the snapshot as-is (tool-call receipts);
 * a round whose changes are unknown banks the snapshot list untouched too;
 * a model-authored report is intersected with the snapshot.
 */
export function resolveCompletedRoundAttributionV1(
  input: CompletedRoundAttributionInputV1
): CompletedRoundAttributionV1 {
  if (input.summaryIsSynthetic || input.filesChangedUnknown) {
    return { reported: undefined, attributed: [...input.filesChanged], unattributed: [] };
  }
  const reported = parseReportedFilesChangedV1(input.summary, {
    planChecklist: input.planChecklist,
    workspaceRoot: input.workspaceRoot,
  });
  return {
    reported,
    ...attributeImplementationRoundFilesV1(
      input.filesChanged,
      reported && [...reported.paths, ...(reported.laterPaths ?? [])],
      { folders: reported?.folders, fileOnly: reported?.fileOnlyPaths }
    ),
  };
}

/**
 * Marks impl-summary.md as "this round produced no reviewable notes".
 *
 * Refusing to advance is not enough on its own: returning early only suppresses
 * the automated follow-up, while a later manual Review or Fast Forward would
 * still build `{{implementation}}` from whatever was there before — an earlier
 * round's summary describing a tree that no longer exists, or (on a first run)
 * the plan of record via the fallback chain. Stamping the artifact makes every
 * review entry point see the rejection, because they all read it.
 *
 * Mirrors how a superseded review artifact is staled: the previous summary is
 * preserved as the `_prev` backup writeTextFile takes, so nothing is lost.
 */
export const IMPLEMENTATION_SUMMARY_UNUSABLE_MARKER_V1 =
  "<!-- ensemble:implementation-summary-unusable -->";

/**
 * True when impl-summary.md holds the unusable-round stamp above.
 *
 * Anchored to the stamp's own position — the first non-empty line — rather
 * than tested as a substring. A genuine summary can legitimately *mention* the
 * sentinel (a round whose work was adding it would quote it in `## Files
 * Changed`), and a substring test would then reject a summary that had just
 * passed validation, blocking review on the very round that implemented it.
 */
export function isUnusableImplementationSummaryV1(content: string): boolean {
  // Same leading-block rule as the synthetic marker: this stamp is not signed
  // today, but a first-line test would break the instant it were, and the two
  // markers must not drift in how they are recognized.
  return hasLeadingMarker(content, IMPLEMENTATION_SUMMARY_UNUSABLE_MARKER_V1);
}

/**
 * True when a round rejected on how it REPORTED its work (a report-form
 * contradiction, an empty final response) must leave the existing
 * `impl-summary.md` untouched: it is present, non-blank and not itself the
 * unusable stamp. The rejection says nothing about that summary's soundness,
 * so overwriting it with a stub would leave the real notes only in
 * `impl-summary_prev.md`. A summary-only violation is a forbidden edit, not a
 * form rejection, and is never preserved.
 */
export function shouldPreserveUsableImplementationSummaryV1(
  existingSummary: string | undefined,
  summaryOnlyViolation: boolean
): boolean {
  return (
    !summaryOnlyViolation &&
    existingSummary !== undefined &&
    existingSummary.trim().length > 0 &&
    !isUnusableImplementationSummaryV1(existingSummary)
  );
}

/**
 * Marks impl-summary.md as written by the RUNNER rather than by a model
 * answering the implementation prompt.
 *
 * The sealed edit pipeline returns `appliedReceiptIds`/`changedPaths` and no
 * free-text channel at all (`TwoPhaseEditResultV1`), so a round on that path
 * cannot echo the plan checklist back no matter what the prompt asks — the
 * information has nowhere to travel. Plan progress is therefore not being
 * maintained while a task implements this way, and the checklist's counts are
 * frozen rather than current.
 *
 * PROVENANCE ONLY — nothing gates on this marker. The gate reads the durable
 * `checklistProgressUnreliable` flag, which is strictly better: it also covers
 * a rejected round, and it survives the next round overwriting this artifact,
 * whereas reading the marker made the gate trust a checklist again the moment
 * a later model-authored summary replaced it. The marker stays because it
 * makes the artifact self-identifying when diagnosing why a task's flag is
 * set; it is not a second source of truth.
 */
export const IMPLEMENTATION_SUMMARY_SYNTHETIC_MARKER_V1 =
  "<!-- ensemble:implementation-summary-synthetic -->";

/**
 * True when `marker` sits on its own line inside the document's LEADING
 * metadata block — the run of blank lines and HTML comments before any
 * substantive content.
 *
 * Not "is the first non-empty line", which is what both marker predicates
 * originally tested. Every persisted summary is signed by `withAttribution`,
 * which prepends `<!-- Generated by ... -->`, so a first-line test silently
 * stopped recognizing its own marker the moment the artifact was signed. That
 * is the same attribution-ordering trap the checklist marker hit; testing the
 * leading comment block instead makes marker order irrelevant while still
 * refusing to match a mention buried in the body.
 */
function hasLeadingMarker(content: string, marker: string): boolean {
  for (const line of content.split(/\r?\n/)) {
    const text = line.trim();
    if (text.length === 0) {
      continue;
    }
    if (text === marker) {
      return true;
    }
    // Other metadata comments (attribution, generator tags) may precede or
    // follow the marker; real content ends the block.
    if (text.startsWith("<!--") && text.endsWith("-->")) {
      continue;
    }
    return false;
  }
  return false;
}


/**
 * Wrap a runner-synthesized summary so both the marker and the reason travel
 * with it — reviewers read this file as `{{implementation}}`, and a bare
 * "Applied N sealed edit step(s)" with no explanation reads like a model that
 * declined to summarize its work.
 */
export function buildSyntheticImplementationSummaryV1(
  summary: string,
  changedFiles: readonly string[]
): string {
  // Reports what the runner verifiably knows — the applied result and the
  // paths its receipts touched — and nothing it does not. It does NOT claim
  // per-file rationale or tick any checklist item: dressing a runner's line up
  // as a model-authored summary is how an artifact starts asserting more than
  // its source can support.
  return [
    IMPLEMENTATION_SUMMARY_SYNTHETIC_MARKER_V1,
    "",
    summary,
    "",
    "## Files Changed",
    "",
    ...(changedFiles.length > 0
      ? changedFiles.map((file) => `- \`${file}\``)
      : ["- (the runner reported no changed paths)"]),
    "",
    "> Written by the edit runner, not by the implementation model. This",
    "> execution path returns verified edit receipts rather than written notes,",
    "> so there is no per-file rationale and no checklist echo — the plan's",
    "> checkbox state is NOT up to date for this round. Treat its counts as",
    "> stale rather than as an accurate record of remaining work.",
  ].join("\n");
}

/**
 * Appends a deterministic "files changed" fact to a MODEL-AUTHORED summary
 * banked for a round whose real change set was empty.
 *
 * 2026-09-15 post-freeze findings, item 3: a round that correctly changed no
 * files (every remaining plan item was a human gate) must have that recorded
 * as a fact in impl-summary.md — not left to depend on whatever the model
 * happened to write in its own optional `## Files Changed` section, which is
 * free text and not guaranteed to say so accurately or at all. The synthetic
 * (runner-authored) path already states this deterministically via
 * `buildSyntheticImplementationSummaryV1`; this is the model-authored
 * equivalent.
 *
 * Appended as a blockquote, not a `##` heading, so it cannot be picked up by
 * `findLastHeadingV1("Files Changed")` and shift what downstream consumers
 * (attribution parsing, section-presence checks) treat as the round's own
 * Files Changed section — this note is a supplement, never a replacement.
 */
export function withDeterministicZeroFilesChangedNoteV1(summaryText: string): string {
  return `${summaryText}\n\n> **Files changed: none.** This round's real change set was empty; recorded here as a fact rather than left to depend on this summary's own account of it.`;
}

/**
 * Marks the one tail section of impl-summary.md that holds the latest
 * no-change round's note. Everything above it is the substantive summary and is
 * never touched by a no-change round.
 */
export const NO_CHANGE_ROUND_NOTE_MARKER_V1 = "<!-- ensemble:no-change-round-note -->";

/**
 * bugs4 item 12: how a round's report becomes the task's current
 * impl-summary.md. `bankValidImplementationSummaryV1` (reviewActions.ts) wrote
 * every accepted report over the file, so an Apply Review that changed nothing
 * ("nothing to change") replaced the full before-and-after summary the review
 * checks plan items against. The next review then raised "restore the table"
 * as a blocker, the next no-op round restored it, and the score see-sawed.
 *
 * A round that changed no files keeps the substantive summary and appends its
 * own note under {@link NO_CHANGE_ROUND_NOTE_MARKER_V1}. A later no-change round
 * replaces only that tail, so the file does not grow and two consecutive no-op
 * rounds leave the substantive content identical. Headings in the note become
 * bold lines and `ensemble:` markers are dropped, so the note cannot be mistaken
 * for the summary's own `## Files Changed` / `## Verification` sections or for a
 * checklist echo.
 *
 * With no existing summary, or one that is blank or the unusable-round stamp,
 * the round's report is returned unchanged (there is nothing to preserve).
 */
export function mergeNoChangeRoundIntoSummaryV1(existingSummary: string | undefined, roundSummary: string): string {
  if (existingSummary === undefined || existingSummary.trim().length === 0) {
    return roundSummary;
  }
  if (isUnusableImplementationSummaryV1(existingSummary)) {
    return roundSummary;
  }
  const markerIndex = existingSummary.indexOf(NO_CHANGE_ROUND_NOTE_MARKER_V1);
  const base = (markerIndex === -1 ? existingSummary : existingSummary.slice(0, markerIndex)).trimEnd();
  if (base.length === 0) {
    return roundSummary;
  }
  const note = roundSummary
    .replace(/<!--\s*ensemble:[^>]*-->/g, "")
    .replace(/^#{1,6}\s+(.+?)\s*$/gm, "**$1**")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return `${base}\n\n${NO_CHANGE_ROUND_NOTE_MARKER_V1}\n**Latest round changed no files** (the summary above is unchanged):\n\n${note}`;
}

/**
 * The stamp written in place of a round's unusable summary.
 *
 * `roundChangedFiles` defaults to `true` (the common case: the round DID
 * write files, just not a usable summary of them) but must be passed as
 * `false` for the "nothingToFixRoutesToReview" zero-change round that still
 * rejects on summary shape — otherwise this stamp falsely claims edits were
 * kept when the round changed nothing at all.
 *
 * `recoveryLine`, when given, states what will actually happen next (a
 * scheduled continuation, or the exhausted continuation budget) so the stamp
 * is distinguishable from a plain "review paused, waiting on user" state —
 * the round-010 failure ("workflow 2", 2026-08-13) stamped this file and
 * then nothing moved the task forward, and the stamp itself gave no sign
 * anything was supposed to.
 */
export function buildUnusableImplementationSummaryV1(
  reason: string,
  runLogName: string,
  roundChangedFiles = true,
  recoveryLine?: string
): string {
  const roundOutcomeClause = roundChangedFiles
    ? "completed and changed files"
    : "completed without changing any files";
  const editsClause = roundChangedFiles
    ? "Its edits were kept and recorded for review, but there are no usable"
    : "This round changed no files, so there is nothing new recorded for review, and there are no usable";
  return [
    IMPLEMENTATION_SUMMARY_UNUSABLE_MARKER_V1,
    "",
    "# Implementation Summary Unusable",
    "",
    `The last implementation round ${roundOutcomeClause}, but ${reason}.`,
    "",
    editsClause,
    "implementation notes to review against, so review is paused until another",
    `round produces them. The provider's full response is in \`${runLogName}\`.`,
    ...(recoveryLine !== undefined ? ["", recoveryLine] : []),
    "",
    "The previous summary, if any, is preserved alongside this file as",
    "`impl-summary_prev.md`.",
  ].join("\n");
}

/** The plan of record, resolved once, for every consumer that needs it. */
export interface PlanOfRecordV1 {
  /** Durable content — the bytes on disk, never an unsaved editor buffer. */
  readonly text: string | undefined;
  /** True when it carries a real generated checklist (not a quoted marker). */
  readonly hasChecklist: boolean;
  /** Checklist counts, or `undefined` when there is no checklist. */
  readonly counts: ChecklistProgressV1 | undefined;
}

/**
 * Read this task's plan of record and answer, in one place, everything callers
 * need to know about it.
 *
 * This exists because the two questions it answers were being re-derived at
 * every call site, differently each time:
 *
 *  - *"Does it have a checklist?"* — five sites, four of them using a
 *    substring test that says yes for a plan merely quoting the marker.
 *  - *"What is its content?"* — `readTextIfExists` deliberately returns an
 *    open editor's UNSAVED buffer, so a review could see every box ticked and
 *    auto-advance while the durable file still listed outstanding work.
 *    Discarding that buffer then left the persisted stage inconsistent with
 *    its own plan.
 *
 * Each site being re-derived was a fresh chance to get it wrong, and reviews
 * kept finding new ones. Routing them through one resolver makes the next
 * caller correct by construction rather than by remembering.
 */
export async function readPlanOfRecordV1(
  taskFolderUri: vscode.Uri
): Promise<PlanOfRecordV1> {
  const planUri = getCanonicalImplementationUri(taskFolderUri);

  // Durable bytes only. Saving first (rather than reading past the buffer)
  // keeps the user's ticks — they meant them; they just had not saved.
  const open = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.fsPath === planUri.fsPath
  );
  if (open?.isDirty && !(await open.save())) {
    // The save failed (conflict, permissions, read-only). readTextIfExists
    // would hand back the still-dirty buffer, so a completeness check could
    // advance a stage on checkbox state that was never persisted — and lose it
    // when the buffer is discarded. Report no checklist instead: the gate then
    // stands down rather than acting on state that does not exist on disk.
    return { text: undefined, hasChecklist: false, counts: undefined };
  }

  const text = await readTextIfExists(planUri);
  if (!text || !hasImplementationChecklistV1(text)) {
    return { text, hasChecklist: false, counts: undefined };
  }
  return { text, hasChecklist: true, counts: countChecklistProgressV1(text) };
}

/**
 * Display-only counterpart of `readPlanOfRecordV1`, for surfaces that show the
 * checklist percentage (Tasks tree, status bar, chat header).
 *
 * Reads the DURABLE bytes with `workspace.fs.readFile` and nothing else:
 * it never calls `document.save()` and never returns an open editor's
 * unsaved buffer. `readPlanOfRecordV1` saves a dirty `plan-final.md` first
 * because a gate must act on persisted state and keep the user's ticks; a
 * display refresh that fires while a run is ticking boxes has no business
 * saving a document the user is mid-edit in, so the number shown is "what is
 * on disk", exactly what the advance gates would read after their own save.
 * A missing or unreadable file reports no checklist.
 */
export async function readPlanOfRecordForDisplayV1(
  taskFolderUri: vscode.Uri
): Promise<PlanOfRecordV1> {
  const planUri = getCanonicalImplementationUri(taskFolderUri);
  let text: string;
  try {
    text = new TextDecoder("utf-8").decode(await vscode.workspace.fs.readFile(planUri));
  } catch {
    return { text: undefined, hasChecklist: false, counts: undefined };
  }
  if (!text || !hasImplementationChecklistV1(text)) {
    return { text: text || undefined, hasChecklist: false, counts: undefined };
  }
  return { text, hasChecklist: true, counts: countChecklistProgressV1(text) };
}

/**
 * Returns the URI for this task's implementation-run summary
 * (impl-summary.md) — the artifact a completed run writes, kept separate from
 * the plan of record in plan-final.md.
 */
export function getImplementationSummaryUri(
  taskFolderUri: vscode.Uri
): vscode.Uri {
  return vscode.Uri.joinPath(taskFolderUri, IMPLEMENTATION_SUMMARY_FILENAME);
}

/**
 * Authoritative on-disk absolute paths for task artifacts (Step 10 / finding 3).
 * Prompts use these exact paths so agents never write or search outside their
 * bound task folder.
 */
export interface AuthoritativeTaskArtifactPathsV1 {
  readonly taskFolderPath: string;
  readonly planPath: string;
  readonly planFinalPath: string;
  readonly roundProgressPath: string;
  readonly implSummaryPath: string;
  readonly legacyImplementationPath: string;
}

/**
 * Derives authoritative on-disk absolute paths for task artifacts from the bound task folder.
 */
export function resolveAuthoritativeTaskArtifactPathsV1(
  taskFolderUri: vscode.Uri,
  stage?: string
): AuthoritativeTaskArtifactPathsV1 {
  const taskFolderPath = taskFolderUri.fsPath;
  const isPlan = stage ? isPlanReviewStage(stage as TaskStage) || stage === "plan" : false;
  const planPath = path.join(taskFolderPath, STAGE_ARTIFACT_FILENAMES.plan ?? "plan.md");
  const planFinalPath = isPlan ? planPath : getCanonicalImplementationUri(taskFolderUri).fsPath;
  return {
    taskFolderPath,
    planPath,
    planFinalPath,
    roundProgressPath: path.join(taskFolderPath, "round-progress.md"),
    implSummaryPath: getImplementationSummaryUri(taskFolderUri).fsPath,
    legacyImplementationPath: getLegacyImplementationUri(taskFolderUri).fsPath,
  };
}

/**
 * Produces structured task artifact guidance distinguishing files read,
 * files written, and summaries returned for Ensemble to persist.
 */
export function formatAuthoritativeTaskArtifactGuidanceV1(
  paths: AuthoritativeTaskArtifactPathsV1,
  stage?: string
): string {
  const isPlan = stage ? isPlanReviewStage(stage as TaskStage) || stage === "plan" : false;
  const planLabel = isPlan ? "Plan (plan.md)" : "Plan of record (read-only)";
  const planTarget = paths.planFinalPath;
  return [
    "## Authoritative Task Artifact Guidance",
    `- ${planLabel}: ${planTarget}`,
    `- In-round progress (in-round bookkeeping write): ${paths.roundProgressPath}`,
    `- Implementation summary: do NOT write directly to disk; return markdown summary as plain response text, which Ensemble persists to ${paths.implSummaryPath}`,
    `Do not create or edit plan-final.md or implementation.md at the repository root.`,
  ].join("\n");
}

/**
 * The remedy sentence(s) appended after the shared "no usable implementation
 * notes" lead-in at `runReviewForFolder`'s and `buildReviewResumeVariablesV1`'s
 * matching branches, and by the resume planner (`resumeActionPlanV1.ts`) when
 * it refuses to arrange a Review that would be refused for the same reason.
 * Fast Forward's `describeUnusableReviewBlockV1` composes its own sentence
 * around the same `checklistFullySettled` fact, since its lead-in differs.
 */
export function describeUnusableSummaryRemedyV1(
  canRestorePreviousImplSummary: boolean,
  checklistFullySettled: boolean
): string {
  if (canRestorePreviousImplSummary) {
    return checklistFullySettled
      ? "Restore the last usable summary — the plan's checklist is fully settled, so running the " +
          "implementation step again would have nothing left to change."
      : "Restore the last usable summary, or run the implementation step again to produce fresh notes.";
  }
  return checklistFullySettled
    ? "The plan's checklist is fully settled, so running the implementation step again would have " +
        "nothing left to change; this needs a human decision to proceed."
    : "Run the implementation step again to produce them.";
}

/**
 * Whether an unusable-summary refusal should offer "Run Implementation"
 * (`vs-code-ai-helper.resumeAndDispatchImplementation`) instead of, or in
 * addition to considering, "Restore Last Usable Summary" (Part 4 Step 12,
 * item 16). Before this, a refusal with nothing restorable and no live
 * `implRecovery` armed to fix the summary automatically told the user to
 * "run the implementation step again" with no button to do it from — the
 * exact three-refusals-and-no-way-forward deadlock the register recorded
 * (task-progress.json held no live `implRecovery` and nothing was
 * scheduled). Callers build the literal `{ command, title, args }` at their
 * own call site — not returned from here — so the workflow-safety
 * verifier's static `command:\s*["']...["']` scan can see the dispatched
 * command directly in each `NotificationRouter.showWarning` call, matching
 * `describeUnusableReviewBlockV1`'s own established pattern. The plan's own
 * applicability condition names only the live-`implRecovery` exclusion — a
 * fully-settled checklist is NOT a reason to withhold the button, since a
 * human may still want to rerun implementation (for example to have it
 * discover the checklist is stale, or to produce fresh notes for a manual
 * change); that case is left to the caller's remedy TEXT ("needs a human
 * decision to proceed"), not to hiding the action itself.
 */
export function shouldOfferRunImplementationForUnusableSummaryV1(
  hasLiveImplRecovery: boolean
): boolean {
  return !hasLiveImplRecovery;
}

/**
 * The EXACT restorability condition `restoreRejectedImplementationRoundV1`
 * (reviewActions.ts) itself checks before it will do anything — current
 * impl-summary.md is the rejection stamp AND at least one of its own or its
 * stage's review artifact's `_prev` backup exists — rather than the
 * `implRecovery`/`pendingImplReviewFiles` proxy the "Discard Last Round" menu
 * previously gated on (review-narrowed: that proxy tracks a DIFFERENT
 * recovery record and can diverge from whether a `_prev` pair actually
 * exists to restore). Read-only: performs no restore, and never throws — a
 * transient read failure renders as "not restorable" rather than surfacing
 * an error on every tree refresh.
 */
export async function hasRestorableImplRoundV1(
  taskFolderUri: vscode.Uri,
  stage: TaskStage
): Promise<boolean> {
  try {
    const summaryUri = getImplementationSummaryUri(taskFolderUri);
    const currentSummary = await readTextIfExists(summaryUri);
    if (currentSummary === undefined || !isUnusableImplementationSummaryV1(currentSummary)) {
      return false;
    }
    if (await hasPreviousVersion(summaryUri)) {
      return true;
    }
    if (isReviewStage(stage)) {
      const reviewName = STAGE_ARTIFACT_FILENAMES[stage];
      if (reviewName) {
        return hasPreviousVersion(vscode.Uri.joinPath(taskFolderUri, reviewName));
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Whether a tree ROW (not just a refusal notification) should offer "Run
 * Implementation" (`vs-code-ai-helper.resumeAndDispatchImplementation`) —
 * Part 4 Step 12 (item 16). Before this, "Run Implementation" existed only as
 * an action button on a refusal toast the user had to trigger by pressing
 * Review or Fast Forward first; a task stuck in this state had no
 * always-visible way forward from the Tasks panel itself.
 *
 * Shared by both offer sites the plan names — the task row's context menu
 * AND the review stage's own row (`impl-high-review`/`impl-low-review` when
 * current) — since the applicability condition is identical for both: the
 * item's own text is "`impl-summary.md` is the Unusable stamp and no live
 * `implRecovery` exists", nothing else. It deliberately does NOT take
 * `hasRestorableImplRound` as an exclusion: an earlier round added "Restore
 * always takes priority — only one of the two actions is ever shown", which
 * a 2026-09-24 review flagged as narrower than the plan's own applicability
 * condition (which names only the live-`implRecovery` exclusion) — a human
 * may still want to rerun implementation with a restorable backup present
 * (for example to have it discover the checklist is stale, or to produce
 * fresh notes for a manual change), so both actions may show together.
 * `hasLiveImplRecovery` is passed in by the caller, which can read it
 * directly off the in-memory `TaskProgress` it already holds — no second
 * progress read here. Read-only and never throws, matching
 * `hasRestorableImplRoundV1`'s own "not offerable" fallback on a transient
 * read failure.
 */
export async function hasOfferableRunImplementationForUnusableSummaryV1(
  taskFolderUri: vscode.Uri,
  hasLiveImplRecovery: boolean
): Promise<boolean> {
  try {
    const summary = await readTextIfExists(getImplementationSummaryUri(taskFolderUri));
    if (summary === undefined || !isUnusableImplementationSummaryV1(summary)) {
      return false;
    }
    return shouldOfferRunImplementationForUnusableSummaryV1(hasLiveImplRecovery);
  } catch {
    return false;
  }
}

/**
 * Read the content that should fill `{{implementation}}` for an implementation
 * review, newest-artifact-first:
 *
 *   1. impl-summary.md — this task's most recent run summary (current writes).
 *   2. plan-final.md — tasks implemented before the summary split, whose run
 *      summary was written over the plan of record, plus tasks whose plan of
 *      record is all that exists yet.
 *   3. implementation.md — legacy task folders.
 *
 * Read-only by contract: preparing a review prompt must leave every
 * implementation artifact byte-identical, so a review that is cancelled,
 * fails, or returns questions never materializes anything as a side effect.
 */
export async function readImplementationReviewContent(
  taskFolderUri: vscode.Uri
): Promise<string | undefined> {
  for (const uri of [
    getImplementationSummaryUri(taskFolderUri),
    getCanonicalImplementationUri(taskFolderUri),
    getLegacyImplementationUri(taskFolderUri),
  ]) {
    const content = await readNonEmptyText(uri);
    if (content) {
      return content;
    }
  }
  return undefined;
}

/**
 * Returns the canonical URI (plan-final.md) for new writes.
 * All AI generation must write to this path.
 */
export function getCanonicalImplementationUri(
  taskFolderUri: vscode.Uri
): vscode.Uri {
  return vscode.Uri.joinPath(taskFolderUri, IMPLEMENTATION_FILENAME);
}

/**
 * Returns the legacy URI (implementation.md) for fallback reading.
 */
export function getLegacyImplementationUri(
  taskFolderUri: vscode.Uri
): vscode.Uri {
  return vscode.Uri.joinPath(taskFolderUri, LEGACY_IMPLEMENTATION_FILENAME);
}

/**
 * Resolve the best URI to open/read for the Implementation stage:
 * - plan-final.md when present (canonical)
 * - implementation.md when plan-final.md absent (legacy fallback)
 * - canonical plan-final.md URI when neither file exists (create path)
 */
export async function resolveImplementationArtifact(
  taskFolderUri: vscode.Uri
): Promise<ResolvedImplementationArtifact> {
  const canonicalUri = getCanonicalImplementationUri(taskFolderUri);
  const legacyUri = vscode.Uri.joinPath(
    taskFolderUri,
    LEGACY_IMPLEMENTATION_FILENAME
  );

  const canonicalStat = await statIfExists(canonicalUri);
  if (canonicalStat) {
    return { uri: canonicalUri, isCanonical: true, isFallback: false };
  }

  const legacyStat = await statIfExists(legacyUri);
  if (legacyStat) {
    return { uri: legacyUri, isCanonical: false, isFallback: true };
  }

  // Neither exists; return canonical for create path
  return { uri: canonicalUri, isCanonical: false, isFallback: false };
}

/**
 * When a run-implementation or redo-implementation command is invoked and
 * plan-final.md is missing but implementation.md exists, materialize
 * plan-final.md by copying implementation.md. Returns the canonical URI.
 * Throws a user-visible error if neither file exists.
 */
export async function materializeCanonicalIfNeeded(
  taskFolderUri: vscode.Uri
): Promise<vscode.Uri> {
  // Part 2 (item 15 hardening) — proactive recovery: this function's whole
  // job is deciding what `plan-final.md` currently holds (already canonical,
  // or needs materializing from legacy `implementation.md`), so a stale
  // journal left by a crashed "impl" transition must be reconciled first —
  // otherwise an orphaned first-seed file left by that crash reads as
  // already-canonical here and is trusted. Neither production caller of this
  // function holds `withTaskLock`, so this is never reentrant.
  await recoverStageEntryJournalIfPresentV1(taskFolderUri);
  const canonicalUri = getCanonicalImplementationUri(taskFolderUri);
  const legacyUri = vscode.Uri.joinPath(
    taskFolderUri,
    LEGACY_IMPLEMENTATION_FILENAME
  );

  const canonicalStat = await statIfExists(canonicalUri);
  if (canonicalStat) {
    return canonicalUri;
  }

  // Serialized against every other writer of canonicalUri (concurrent calls
  // to this function, and preparePlanPromotion's publish below) via
  // withPlanFileWriteLockV1, with a fresh existence re-check taken inside the
  // lock — not the stale check above — so a queued call that lost a race to
  // create the file does not still overwrite it once its turn comes.
  return withPlanFileWriteLockV1(canonicalUri, async () => {
    if (await statIfExists(canonicalUri)) {
      return canonicalUri;
    }
    const legacyStat = await statIfExists(legacyUri);
    if (legacyStat) {
      // Copy legacy -> canonical
      const content = await vscode.workspace.fs.readFile(legacyUri);
      await backupArtifactBeforeWrite(canonicalUri);
      await vscode.workspace.fs.writeFile(canonicalUri, content);
      return canonicalUri;
    }
    throw new Error(stageActionRequirementMessageV1("runImplementation", 0));
  });
}

/** Whether one {@link StageArtifactRequirementV1} is currently met on disk — the read half of the stage-prerequisite contract; `stageActionRequirementMessageV1` is the text half. */
async function isStageArtifactRequirementSatisfiedV1(
  requirement: StageArtifactRequirementV1,
  taskFolderUri: vscode.Uri
): Promise<boolean> {
  switch (requirement.artifactId) {
    case "plan": {
      const planUri = await resolveCurrentPlanUri(taskFolderUri);
      return (await readNonEmptyText(planUri)) !== undefined;
    }
    case "implementationNotes":
      return (await readImplementationReviewContent(taskFolderUri)) !== undefined;
    case "implementationArtifact": {
      const canonicalContent = await readNonEmptyText(getCanonicalImplementationUri(taskFolderUri));
      if (canonicalContent !== undefined) {
        return true;
      }
      return (await readNonEmptyText(getLegacyImplementationUri(taskFolderUri))) !== undefined;
    }
  }
}

/**
 * The first unmet requirement of a stage action, in the action's declared
 * order, or `undefined` when every requirement is already satisfied.
 * Pre-flight surfaces (task-tree tooltips, enablement checks) use this to
 * warn BEFORE the attempt, reading the exact same requirement records the
 * actual refusal (`stageActionRequirementMessageV1`) uses — so the two
 * cannot say different things about the same missing file.
 */
export async function firstUnmetStageActionRequirementV1(
  actionId: StageActionIdV1,
  taskFolderUri: vscode.Uri
): Promise<StageArtifactRequirementV1 | undefined> {
  for (const requirement of requirementsForStageActionV1(actionId)) {
    if (!(await isStageArtifactRequirementSatisfiedV1(requirement, taskFolderUri))) {
      return requirement;
    }
  }
  return undefined;
}

/**
 * The first unmet requirement across every action a pre-flight surface
 * should warn about for a given stage — e.g. an impl-review stage has both
 * a Review action (needs plan.md + implementation notes) and an Apply
 * Review Edit action (needs plan-final.md specifically), and the two can
 * disagree about what's missing. Walks `stageActionsForPreflightV1`'s
 * ordered action list and returns the first blocking requirement found, so
 * a task-tree tooltip can warn about whichever action the stage's current
 * artifacts would actually refuse — including "impl" (Run Implementation)
 * and the Apply actions, not only the Review actions.
 */
export async function firstUnmetStagePrerequisiteV1(
  stage: TaskStage,
  taskFolderUri: vscode.Uri
): Promise<StageArtifactRequirementV1 | undefined> {
  for (const actionId of stageActionsForPreflightV1(stage)) {
    const unmet = await firstUnmetStageActionRequirementV1(actionId, taskFolderUri);
    if (unmet) {
      return unmet;
    }
  }
  return undefined;
}

/**
 * Computed but not-yet-durably-recorded plan-revision adoption facts,
 * returned by `publish({ deferAdoptionWrite: true })` so a caller that
 * cannot safely write task-progress.json at that moment (running inside an
 * outer transaction's `beforeWrite`) can apply them afterward via
 * {@link applyDeferredPlanRevisionAdoptionV1}.
 */
export interface PlanRevisionAdoptionV1 {
  readonly proposalAt: string;
  readonly stage: TaskStage;
  readonly oldTotal: number | undefined;
  readonly newTotal: number | undefined;
}

/** Result of {@link preparePlanPromotion}. */
export type PlanPromotion =
  | {
      ready: true;
      publish?: (options?: {
        deferAdoptionWrite?: boolean;
        /**
         * Review fix (2026-09-22, completion blocker, second narrowing):
         * called synchronously from INSIDE this function's own per-uri
         * `withPlanFileWriteLockV1` hold, immediately before the write this
         * call is about to perform — with the EXACT RAW BYTES of
         * `canonicalUri` this write is about to replace (`undefined` for a
         * first seed; never called at all when there is nothing to write,
         * i.e. the ordinary "already canonical, not a revision" no-op
         * branch). Deliberately the raw file bytes, freshly re-read here, and
         * NOT `readNonEmptyText`'s trimmed string — a caller restoring these
         * bytes on rollback needs the file back exactly as it was, trailing
         * newline and all, not a normalized copy.
         *
         * A caller that needs a race-free snapshot for its own failure
         * recovery MUST capture it here rather than reading the file itself
         * before calling `publish` — reading beforehand can race a
         * concurrent writer that lands new bytes between that read and this
         * lock actually being acquired, capturing the wrong "prior" state to
         * restore on a later rollback.
         *
         * `nextBytes` is the EXACT bytes this write is about to land — review
         * fix (2026-09-22, completion blocker, third narrowing): a rollback
         * that races a THIRD writer (a checklist merge, a human edit) which
         * acquires this same per-uri lock between this write completing and a
         * later rollback re-acquiring it must not blindly clobber that
         * writer's newer content. A caller's rollback should only restore
         * `priorBytes` when the file on disk still holds exactly `nextBytes`
         * — proof that nothing else has touched it since this write.
         *
         * Part 2 (item 15 hardening): `enterStageV1`'s own `onCommitFailure`
         * (`stageTransition.ts`) does not restore from `priorBytes` directly —
         * it recovers through `recoverStageEntryJournalV1`'s Phase A instead,
         * which re-proves the "did anyone else write since?" check from disk
         * via the journal's `expectedSha256`/`priorArtifact` rather than
         * trusting an in-memory byte buffer across the failure. It DOES use
         * `priorBytes` for one thing, synchronously in this same callback:
         * hashing it into the journal's `priorArtifact` (review fix,
         * 2026-09-23, completion blocker, third narrowing — this used to be
         * hashed by reading `canonicalUri` directly BEFORE `publish()` was
         * even called, which is exactly the race this paragraph's own doc
         * warns against: a concurrent writer landing between that early read
         * and this lock being acquired left the journal holding proof against
         * bytes that were never actually on disk when this write replaced
         * them). `nextBytes` remains unused by `stageTransition.ts` — only the
         * hash computed in `onBeforeArtifactWrite`, below, matters for that
         * purpose.
         */
        onBeforeWrite?: (priorBytes: Uint8Array | undefined, nextBytes: Uint8Array) => void;
        /**
         * Part 2 (item 15 hardening): called synchronously, from the SAME
         * per-uri `withPlanFileWriteLockV1` hold as {@link onBeforeWrite},
         * immediately before the atomic artifact write, with the sha256 hash
         * of the exact bytes about to be written. A caller journaling this
         * transition (`enterStageV1`'s stage-entry journal) uses this to
         * advance the journal to `phase: "publishing"` with `expectedSha256`
         * set BEFORE the write lands, so a crash between this call and the
         * write completing still leaves a journal that can prove, by hash,
         * whether the write landed. Never called when there is nothing to
         * write (the ordinary "already canonical, not a revision" no-op
         * branch) — same as {@link onBeforeWrite}.
         */
        onBeforeArtifactWrite?: (sha256: string) => Promise<void> | void;
      }) => Promise<PlanRevisionAdoptionV1 | undefined>;
    }
  | { ready: false };

/**
 * Prepare (but do not perform) seeding plan-final.md from the current
 * plan.md the first time a task enters the Implementation stage.
 *
 * This is the single source of truth for that promotion. Pre-1.0.0 fixes
 * register, Part 1 (item 15): its only production caller is
 * `enterStageV1`/`prepareStageEntryV1` (`stageTransition.ts`) — every path
 * that can transition a task's stage now goes through that one primitive
 * instead of calling this function (or writing `currentStage` directly)
 * itself, or the task lands on "impl" with no implementation artifact and
 * Generate Checklist/Implement immediately hard-fail via
 * `materializeCanonicalIfNeeded`. Do not call this directly from a new
 * writer — route it through `enterStageV1` so the promotion commits
 * atomically with the stage move.
 *
 * Returns `{ ready: false }` when there is no plan content to promote —
 * callers should abort the transition. Returns `{ ready: true }` with no
 * `publish` when a canonical artifact already exists (nothing to do).
 * Otherwise returns `{ ready: true, publish }`, where `publish` performs the
 * actual backup+write.
 *
 * The write is intentionally split out from this read/check step so callers
 * that gate the transition behind a compare-and-swap (e.g. `advanceStage`'s
 * `publishArtifact` hook) can defer `publish` until that CAS has actually
 * succeeded. Writing eagerly, before the CAS runs, would let a review
 * attempt that loses the race still materialize plan-final.md for a stage
 * transition that never happens.
 */
/**
 * Filename for the plan-revision journal snapshot (2026-08-28 review fix,
 * Part 6 completion blocker: "Step 19 still persists ... instead of ...
 * snapshot plan-final.md to the revert journal and record a journaledPlanRef
 * when revision begins"). A revision-owned copy of `plan-final.md`, distinct
 * from the shared `_prev` backup slot (`artifactBackups.ts`) any other
 * artifact write could otherwise reuse/clobber while the revision is in
 * flight — a single fixed name is safe because `applyPlanRevisionPolicyV1`
 * refuses a second revision while one is already `"revising"`, so at most one
 * of these can ever be meaningful at a time.
 */
export const PLAN_REVISION_JOURNAL_FILENAME = "plan-final.revision-journal.md";

/**
 * Exported (Part 2, item 15 hardening) so {@link recoverStageEntryJournalV1}
 * (`stageEntryJournalV1.ts`) can locate the SAME frozen pre-revision snapshot
 * this module writes via {@link snapshotPlanForRevisionV1} — crash recovery's
 * preferred restore source for a revision re-finalization, ahead of the
 * mutable `_prev` backup slot. No behavior change; this was a private helper
 * with the identical body.
 */
export function getPlanRevisionJournalUri(taskFolderUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(taskFolderUri, PLAN_REVISION_JOURNAL_FILENAME);
}

/**
 * Snapshot the current canonical `plan-final.md` into the revision journal,
 * the moment "Revise the plan" runs — BEFORE `applyPlanRevisionPolicyV1`
 * writes `TaskProgress.planRevision`, so the returned filename can be stored
 * on that same record as `journaledPlanRef`. Returns `undefined` (nothing to
 * journal, not a failure) only when no canonical `plan-final.md` exists yet —
 * the round that raised the proposal necessarily mutated one, so this is
 * expected only in tests/edge cases that skip that precondition.
 */
export async function snapshotPlanForRevisionV1(
  taskFolderUri: vscode.Uri
): Promise<string | undefined> {
  const canonicalUri = getCanonicalImplementationUri(taskFolderUri);
  const content = await readNonEmptyText(canonicalUri);
  if (content === undefined) {
    return undefined;
  }
  await vscode.workspace.fs.writeFile(
    getPlanRevisionJournalUri(taskFolderUri),
    new TextEncoder().encode(content)
  );
  return PLAN_REVISION_JOURNAL_FILENAME;
}

/** Best-effort cleanup of the revision journal once its revision has been
 * durably adopted — never blocks or fails the transition it follows. */
async function deletePlanRevisionJournalBestEffortV1(taskFolderUri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(getPlanRevisionJournalUri(taskFolderUri));
  } catch {
    // Best-effort — a leftover journal file is harmless: the next revision
    // (if any) overwrites this same fixed filename fresh.
  }
}

/**
 * Trace for a plan revision's re-finalization (wf "make the stage chat a
 * record of work" Part 6 / item 7): marks the originating
 * `checklistChangeProposals` entry `"adopted"` — stamping `resolvedAt` and
 * the item-count change onto that SAME durable record, in the SAME
 * `patchTaskProgressStrictV1` transaction as the status flip (2026-08-28
 * review fix, completion blocker: "records the completion in chat rather
 * than the round ledger") — then appends one chat line as a best-effort UX
 * echo of that already-durable fact. Runs AFTER `preparePlanPromotion.publish`'s
 * artifact write has already succeeded, so this never rolls back the
 * artifact write over a failure recording that it landed.
 *
 * Exactly-once / re-entry: when the `patchTaskProgressStrictV1` write itself
 * fails, the proposal is left `"revising"` and the chat line says so
 * explicitly instead of falsely claiming the durable record landed. The
 * journal snapshot (`journaledPlanRef`) is deleted only once adoption
 * actually succeeds, so a retry after a failed write still has its frozen
 * pre-revision source available. Re-entry is NOT left to chance: both
 * production call sites (`reviewActions.ts`'s auto-advance and its manual
 * "Complete Stage & Move On" counterpart) only ever run this once, at the
 * moment the task leaves `plan`/`plan-review` — once the stage has moved to
 * `impl`, neither call recurs for this same transition, so a proposal stuck
 * `"revising"` after 3 failed attempts would otherwise stay stuck forever
 * (2026-08-28 review fix, completion blocker: "permits the stage transition
 * to continue with planRevision and the proposal still in progress" — no
 * code path guaranteed a retry). `retryStuckPlanRevisionAdoptionV1` below is
 * the guaranteed re-entry point: called from the same periodic reconciliation
 * sweep that already self-heals `roundLedger` orphans and owed
 * `implRecovery` continuations (`scheduleTaskResume.ts`), it re-derives
 * `oldTotal`/`newTotal` from disk (the plan-final.md write already landed;
 * only the adoption record did not) and calls this function again — a no-op
 * once the proposal actually reads `"adopted"`.
 *
 * Callers must never invoke this while already holding `withTaskLock` for
 * `taskFolderUri` (e.g. from inside a `patchTaskProgressStrictV1` `beforeWrite`
 * side effect) — `withTaskLock` queues on a single per-tasks-root local
 * mutation queue regardless of which lock file backs it (see its doc
 * comment), so a nested call would await the outer call's own completion,
 * which would itself be waiting on this function to return: a self-deadlock.
 * Worse, even skipping the lock in that position would not help: the outer
 * call's `patched` value is computed from a snapshot of `current` taken
 * BEFORE `beforeWrite` runs, so the outer call's own write — which happens
 * immediately after `beforeWrite` returns — would silently overwrite
 * whatever this function just wrote, clobbering the adoption record with the
 * stale pre-`beforeWrite` `planRevision`/`checklistChangeProposals` (2026-08-28
 * review fix, new completion blocker: "Automated plan-revision advancement
 * deadlocks by reacquiring the non-reentrant task lock from the next-stage
 * beforeWrite callback"). The score-based auto-advance caller
 * (`reviewActions.ts`) therefore never calls this from inside `beforeWrite` —
 * it defers via `publish({ deferAdoptionWrite: true })`, which returns the
 * computed counts instead of writing them, and applies them through
 * `applyDeferredPlanRevisionAdoptionV1` only AFTER the outer stage-transition
 * write has released its lock — a separate, sequential, normally-locked call.
 *
 * The whole body below (retry loop, dedupe read, and echo append) runs under
 * `withPlanFileWriteLockV1`, keyed by a task-scoped SYNTHETIC uri distinct
 * from `canonicalUri` (2026-08-28 review fix, narrowing the completion
 * blocker further: "the read-before-append dedupe is still vulnerable to two
 * concurrent callers both reading no echo and then appending"). Two real
 * callers can race for the SAME task: `applyDeferredPlanRevisionAdoptionV1`
 * (run immediately after a stage transition lands) and
 * `retryStuckPlanRevisionAdoptionV1` (the periodic reconciliation sweep) can
 * both observe a proposal still `"revising"` and both reach this function
 * before either has written anything — without a lock spanning the entire
 * read-adopt-echo sequence, both can independently read "no echo yet" and
 * both append one. A DIFFERENT key than `canonicalUri` is required, not the
 * same one: the immediate (non-deferred) call path already runs this
 * function from INSIDE `withPlanFileWriteLockV1(canonicalUri, ...)`
 * (`preparePlanPromotion`'s `publish` closure) — re-acquiring that same key
 * here would await its own already-in-flight outer task, a self-deadlock
 * identical in kind to the `withTaskLock` reentrancy hazard documented above.
 * The synthetic key still serializes that immediate path against the two
 * deferred/retry callers (which hold no lock when they call this), which is
 * the actual race being closed.
 */
function getPlanRevisionFinalizeLockUri(taskFolderUri: vscode.Uri): vscode.Uri {
  return vscode.Uri.joinPath(taskFolderUri, ".plan-revision-finalize.lock");
}

async function finalizePlanRevisionBestEffortV1(
  taskFolderUri: vscode.Uri,
  planRevision: PlanRevisionStateV1,
  stage: TaskStage,
  oldTotal: number | undefined,
  newTotal: number | undefined
): Promise<void> {
  await withPlanFileWriteLockV1(getPlanRevisionFinalizeLockUri(taskFolderUri), () =>
    finalizePlanRevisionLockedV1(taskFolderUri, planRevision, stage, oldTotal, newTotal)
  );
}

async function finalizePlanRevisionLockedV1(
  taskFolderUri: vscode.Uri,
  planRevision: PlanRevisionStateV1,
  stage: TaskStage,
  oldTotal: number | undefined,
  newTotal: number | undefined
): Promise<void> {
  const resolvedAt = new Date().toISOString();
  // Bounded in-place retry rather than relying on some later, unguaranteed
  // re-entry into this function: nothing else in the workflow is certain to
  // call `preparePlanPromotion` for this task again once the stage transition
  // this is part of has already advanced past `plan`/`plan-review`. A short
  // retry absorbs a transient read/write hiccup; a genuinely broken
  // task-progress.json (a decode failure) will keep failing regardless, and
  // is reported honestly below rather than promised a retry that cannot help.
  const ADOPT_ATTEMPTS = 3;
  let adopted = false;
  // The proposal's own round-ledger row identity (`ChecklistChangeProposalV1.roundId`
  // — the round that mutated the checklist and was reverted), read back off
  // whichever attempt's write actually landed. Used below to correlate the
  // completion echo to a REAL `RoundLedgerEntryV1.roundId` (matching
  // `ChatMessage.roundId`'s documented contract) and to dedupe the append
  // itself — see the review fix note below this loop.
  let correlationRoundId: string | undefined;
  // The proposal record actually read back as "adopted" — which may belong
  // to a DIFFERENT caller's write than this loop's own (see the doc comment
  // immediately below) — captured so the round-ledger annotation below uses
  // the durable record's own `resolvedAt`/item counts, never this call's own
  // local `resolvedAt`/`oldTotal`/`newTotal`, which would be wrong whenever
  // some OTHER caller's write is the one that actually landed first.
  let adoptedProposal: ChecklistChangeProposalV1 | undefined;
  for (let attempt = 0; attempt < ADOPT_ATTEMPTS && !adopted; attempt++) {
    try {
      const patched = await patchTaskProgressStrictV1(taskFolderUri, (current) =>
        markChecklistChangeProposalAdoptedV1(current, planRevision.proposalAt, {
          resolvedAt,
          ...(oldTotal !== undefined ? { itemCountBefore: oldTotal } : {}),
          ...(newTotal !== undefined ? { itemCountAfter: newTotal } : {}),
        })
      );
      // `patched !== undefined` alone does NOT prove this write actually
      // adopted the proposal (2026-08-28 review fix, completion blocker:
      // "does not prove the proposal transform matched"): `update` returning
      // its own unchanged input on a stale/non-revising proposal, and
      // `patchTaskProgressStrictV1`'s own no-op short-circuit
      // (`unversionedEncoded === currentEncoded`), BOTH resolve to `current`
      // — a defined object — indistinguishable by presence alone from a real
      // write. Only a durable record showing this exact proposal as
      // `"adopted"` counts as success; any OTHER resolvedAt on that entry
      // means it was already adopted by a prior attempt/call, which is still
      // success (exactly-once from the durable record's point of view, even
      // if not from this loop's).
      const proposal = patched?.checklistChangeProposals?.find((p) => p.at === planRevision.proposalAt);
      adopted = proposal?.status === "adopted";
      if (adopted) {
        correlationRoundId = proposal?.roundId;
        adoptedProposal = proposal;
      }
    } catch {
      // adopted stays false; loop retries (or falls through) — see doc
      // comment above.
    }
  }
  if (adopted && planRevision.journaledPlanRef) {
    await deletePlanRevisionJournalBestEffortV1(taskFolderUri);
  }
  // Part 6 completion blocker, 2026-08-28 review fix: "the separate
  // best-effort write may fail or no-op after the originating row is
  // pruned — adoption may be marked durable on the proposal while the
  // required ledger record remains absent". The round-ledger annotation now
  // happens INSIDE `markChecklistChangeProposalAdoptedV1` itself, in the
  // SAME `patchTaskProgressStrictV1` transaction as the adoption write above
  // — there is no longer a separate call here that can fail independently.
  // `adoptedProposal.ledgerAnnotated` (read back from that same transaction)
  // records whether the row still existed to annotate; see that field's own
  // doc comment for why `false` there is a structural fact, not a retryable
  // failure.
  try {
    // Dedupe (2026-08-28 review fix, narrowed completion blocker: "concurrent/
    // repeated finalization can still produce more than one chat projection
    // because the chat append is outside the adoption transaction"): TWO
    // independent callers can both observe `adopted === true` for the SAME
    // proposal — the durable write is exactly-once by design (a second
    // caller's own no-op write still reads the FIRST caller's already-
    // "adopted" entry as success, per the doc comment above) — but nothing
    // previously stopped both from also appending their own echo of it. Skip
    // the append if one already exists for this exact completion.
    let alreadyEchoed = false;
    if (correlationRoundId) {
      const existing = await readChatHistory(taskFolderUri.fsPath, taskFolderUri.fsPath);
      alreadyEchoed = existing.some(
        (m) => m.kind === "activity" && m.roundId === correlationRoundId && m.text.startsWith("Plan revised")
      );
    }
    if (!alreadyEchoed) {
      const planRevisedText = adopted
        ? `Plan revised: ${oldTotal ?? "?"} → ${newTotal ?? "?"} items — Implementation and later reviews ` +
          "re-run." +
          (adoptedProposal?.ledgerAnnotated === false
            ? " (the mutating round's own ledger row was no longer available to annotate — the " +
              "proposal record above is the durable evidence of this completion.)"
            : "")
        : `Plan revised on disk: ${oldTotal ?? "?"} → ${newTotal ?? "?"} items, but the durable adoption ` +
          "record could not be written after 3 attempts — the proposal may still read as in-progress. " +
          "task-progress.json may need manual repair.";
      await appendChatMessageV1(
        taskFolderUri.fsPath,
        {
          role: "assistant",
          text: planRevisedText,
          stage,
          at: resolvedAt,
          kind: "activity",
          ...(correlationRoundId ? { roundId: correlationRoundId } : {}),
        },
        taskFolderUri.fsPath
      );
      // chat1 Step 5: the chat no longer renders this line; Notifications keeps it, naming the task.
      void logChatStatusToNotificationsV1(taskFolderUri.fsPath, planRevisedText, stage, adopted ? "info" : "warning");
    }
  } catch {
    // Best-effort — never blocks the transition this promotion is part of.
  }
}

export async function preparePlanPromotion(
  taskFolderUri: vscode.Uri
): Promise<PlanPromotion> {
  const resolved = await resolveImplementationArtifact(taskFolderUri);

  // Part 6 / item 7: an in-flight plan revision (`applyPlanRevisionPolicyV1`)
  // must re-publish plan-final.md even though the canonical artifact already
  // exists — normally this promotion is a one-time seed (nothing to do once
  // canonical exists), but a revision's whole point is replacing that seed
  // with the freshly-revised plan.md, ticks re-merged from the pre-revision
  // copy. Read once here, before the CAS-gated publish() closure below is
  // even constructed, so a caller that never calls publish() (a losing CAS
  // attempt) never touches task-progress.json either.
  const progressRead = await readTaskProgressStrictV1(taskFolderUri);
  const planRevision = progressRead.ok ? progressRead.decoded.progress.planRevision : undefined;
  const revisionStage = progressRead.ok ? progressRead.decoded.progress.currentStage : "plan";

  if (resolved.isCanonical && planRevision === undefined) {
    return { ready: true };
  }

  const currentPlanUri = await resolveCurrentPlanUri(taskFolderUri);
  const planContent = await readNonEmptyText(currentPlanUri);
  if (!planContent) {
    return { ready: false };
  }

  return {
    ready: true,
    publish: async (options) => {
      const deferAdoptionWrite = options?.deferAdoptionWrite ?? false;
      const canonicalUri = getCanonicalImplementationUri(taskFolderUri);
      let deferredAdoption: PlanRevisionAdoptionV1 | undefined;
      // Same per-uri lock and in-lock existence re-check as
      // materializeCanonicalIfNeeded above: a concurrent publish() or
      // materialize call for this uri may have already created the file
      // while this call was queued, and must not be silently overwritten.
      await withPlanFileWriteLockV1(canonicalUri, async () => {
        const canonicalContent = await readNonEmptyText(canonicalUri);
        if (canonicalContent !== undefined && planRevision === undefined) {
          // Ordinary one-time seed: canonical already exists and this is not
          // a revision — nothing to do (original behavior).
          return;
        }
        // Revision re-finalization merge source: prefer the revision-owned
        // journal snapshot (`snapshotPlanForRevisionV1`, taken BEFORE this
        // task's stage ever left `plan`/`plan-review`) over the live
        // canonical file — closing the gap where the live file was the only
        // source of prior ticks (2026-08-28 review fix, completion blocker:
        // "leaves the mutable canonical file as the only source until
        // promotion"). Falls back to the live canonical read when no journal
        // was taken (defensive; matches the pre-journal behavior exactly)
        // or the journal file is unexpectedly missing.
        let priorContent = canonicalContent;
        if (planRevision?.journaledPlanRef !== undefined) {
          const journaled = await readNonEmptyText(getPlanRevisionJournalUri(taskFolderUri));
          if (journaled !== undefined) {
            priorContent = journaled;
          }
        }
        // Revision re-finalization (or the ordinary first-seed case, where
        // priorContent is undefined and the merge below is a no-op):
        // re-merge whatever ticks the pre-revision plan-final.md carried into
        // the freshly-revised plan.md, so items the revision left unchanged
        // keep their checked state (item 7's explicit requirement).
        const merged = priorContent !== undefined ? mergeChecklistProgressV1(planContent, priorContent) : undefined;
        const mergedContent = merged?.kind === "merged" ? merged.content : planContent;
        // RC8 item 6: the checklist freezes ONCE, at the first promotion of
        // plan.md to plan-final.md. Items already closed without doing at that
        // moment get the closed-before-implementation marker (the excluded
        // marker stays last, so older versions still read them as excluded).
        // A later re-promotion (plan revision) only carries forward markers the
        // prior copy already had, so nothing closed since is newly marked and
        // no progress made after the first freeze leaves the count.
        const finalContent =
          priorContent === undefined
            ? markClosedBeforeImplementationV1(mergedContent)
            : carryClosedBeforeImplementationMarkersV1(mergedContent, priorContent);
        const nextBytes = new TextEncoder().encode(finalContent);
        // Report the exact raw bytes this write is about to replace, from
        // INSIDE this lock hold — the only point at which "what's on disk
        // right now" and "what we're about to overwrite" are guaranteed to
        // be the same thing. Re-read fresh (not `canonicalContent`, which is
        // `readNonEmptyText`'s trimmed string) so a caller restoring these
        // bytes on rollback gets the file back byte-for-byte. See
        // `onBeforeWrite`'s own doc comment.
        if (options?.onBeforeWrite) {
          const rawPriorBytes = (await statIfExists(canonicalUri)) !== undefined
            ? await vscode.workspace.fs.readFile(canonicalUri)
            : undefined;
          options.onBeforeWrite(rawPriorBytes, nextBytes);
        }
        if (options?.onBeforeArtifactWrite) {
          await options.onBeforeArtifactWrite(createHash("sha256").update(nextBytes).digest("hex"));
        }
        await backupArtifactBeforeWrite(canonicalUri);
        // Part 2 (item 15 hardening): atomic (temp file + rename) rather than
        // a direct `writeFile`, so a crash mid-write can never leave
        // plan-final.md half-written — a reader (or a stage-entry journal
        // rollback comparing hashes) always sees either the complete prior
        // content or the complete new content, never a partial file.
        // `writeAtomic` takes the string content directly (not `nextBytes`,
        // its UTF-8 encoding) since it re-encodes and validates the readback
        // itself; the two are byte-identical for this artifact, which is
        // always plain UTF-8 text (no BOM), unlike a stage-entry-journal
        // rollback restore, which must write pre-verified raw bytes exactly.
        await writeAtomic(canonicalUri, finalContent);
        if (planRevision !== undefined) {
          const oldTotal = priorContent !== undefined ? countChecklistProgressV1(priorContent)?.total : undefined;
          const newTotal = countChecklistProgressV1(finalContent)?.total;
          if (deferAdoptionWrite) {
            // Review fix (2026-09-22, completion blocker): the
            // `applyReviewerVerifiedTicks` card withdrawal below used to run
            // HERE, unconditionally and synchronously with the file write —
            // before the caller's own stage-transition progress commit (the
            // SAME `patchTaskProgressStrictV1` call this `publish` runs
            // inside, as `beforeWrite`) had actually landed. If that commit
            // then failed, a file-only rollback (`enterStageV1`'s
            // `onCommitFailure`, now via `recoverStageEntryJournalV1`)
            // could restore plan-final.md's prior bytes but had no way to
            // "un-withdraw" the decision it had already withdrawn — a real
            // side effect surviving a transition that never committed. Now
            // deferred alongside the adoption write itself: both only ever
            // run from `applyDeferredPlanRevisionAdoptionV1`
            // (`runStageEntryPostCommitV1`), which every production caller
            // invokes ONLY after its own stage-transition commit has already
            // succeeded — so a failed commit leaves neither the withdrawal
            // nor the adoption write performed, and a file rollback alone is
            // then sufficient to undo everything this `publish` call did.
            // Never write task-progress.json here — see
            // finalizePlanRevisionBestEffortV1's doc comment. The journal is
            // deliberately left in place too: it is deleted only once the
            // deferred adoption write actually lands, so a retry after a
            // failed deferred write still has its frozen pre-revision source.
            deferredAdoption = { proposalAt: planRevision.proposalAt, stage: revisionStage, oldTotal, newTotal };
          } else {
            // Non-deferred path: there is no outer commit this write is
            // waiting on, so the withdrawal is safe immediately — mirrors
            // the deferred path's withdrawal, just not postponed.
            await withdrawWorkflowDecisionsByKeyV1(
              { taskFolderPath: taskFolderUri.fsPath, canonicalId: normalizePath(taskFolderUri.fsPath) },
              "applyReviewerVerifiedTicks",
              "the plan was revised, replacing plan-final.md's checklist item set and ticks"
            );
            await finalizePlanRevisionBestEffortV1(taskFolderUri, planRevision, revisionStage, oldTotal, newTotal);
          }
        }
      });
      return deferredAdoption;
    },
  };
}

/**
 * Apply a `publish({ deferAdoptionWrite: true })` result once it is safe to
 * write task-progress.json again — i.e. after the outer stage-transition
 * `patchTaskProgressStrictV1` call that ran `publish` from its `beforeWrite`
 * has fully released `withTaskLock` (2026-08-28 review fix, new completion
 * blocker: see `finalizePlanRevisionBestEffortV1`'s doc comment for why the
 * write cannot happen any earlier). Re-reads progress fresh and only acts
 * when the SAME proposal is still the one in flight — a defensive check
 * against the (expected-rare) case where something else has already
 * resolved or superseded it between `publish()` returning and this running.
 *
 * Also performs the `applyReviewerVerifiedTicks` card withdrawal that
 * `publish`'s deferred path deliberately does NOT perform itself (review fix,
 * 2026-09-22, completion blocker — see the withdrawal's own doc comment at
 * its call site in `preparePlanPromotion`'s `publish` closure for why): this
 * function only ever runs after the caller's own stage-transition commit has
 * already succeeded, so withdrawing here can never survive a transition that
 * never landed. Idempotent — `withdrawWorkflowDecisionsByKeyV1` is a no-op
 * once the card is already gone, so a caller that runs this twice for the
 * same proposal (e.g. this function followed by `retryStuckPlanRevisionAdoptionV1`)
 * is safe.
 */
export async function applyDeferredPlanRevisionAdoptionV1(
  taskFolderUri: vscode.Uri,
  adoption: PlanRevisionAdoptionV1
): Promise<void> {
  const progressRead = await readTaskProgressStrictV1(taskFolderUri);
  if (!progressRead.ok) {
    return;
  }
  const planRevision = progressRead.decoded.progress.planRevision;
  if (!planRevision || planRevision.proposalAt !== adoption.proposalAt) {
    return;
  }
  await withdrawWorkflowDecisionsByKeyV1(
    { taskFolderPath: taskFolderUri.fsPath, canonicalId: normalizePath(taskFolderUri.fsPath) },
    "applyReviewerVerifiedTicks",
    "the plan was revised, replacing plan-final.md's checklist item set and ticks"
  );
  await finalizePlanRevisionBestEffortV1(
    taskFolderUri,
    planRevision,
    progressRead.decoded.progress.currentStage,
    adoption.oldTotal,
    adoption.newTotal
  );
}

/**
 * Guaranteed re-entry for a plan revision whose durable adoption record
 * failed to land (`finalizePlanRevisionBestEffortV1`'s bounded 3-attempt
 * retry exhausted, or the deferred write's own re-validation found nothing
 * to do because it raced something else). See that function's doc comment:
 * neither production caller of `preparePlanPromotion` runs again once the
 * task has moved past `plan`/`plan-review`, so without this, a proposal
 * stuck `"revising"` would stay stuck for the life of the task — permanently
 * blocking any FUTURE revision too (`applyPlanRevisionPolicyV1` refuses a
 * second revision while one is already `"revising"`).
 *
 * Meant to be called from the same periodic reconciliation sweep that already
 * self-heals `roundLedger` orphans and re-arms owed `implRecovery`
 * continuations (`scheduleTaskResume.ts`) — cheap and a true no-op whenever
 * nothing is stuck (`planRevision` unset, or its proposal already resolved
 * one way or the other). Re-derives `oldTotal`/`newTotal` from disk rather
 * than persisting them: the plan-final.md write always lands before the
 * adoption record is even attempted (`preparePlanPromotion`'s `publish`
 * closure writes the file, THEN computes the deferred/immediate adoption), so
 * by the time this runs the journal (pre-revision) and canonical (post-
 * revision) content are both already the right sources to recount from.
 */
export async function retryStuckPlanRevisionAdoptionV1(taskFolderUri: vscode.Uri): Promise<void> {
  const progressRead = await readTaskProgressStrictV1(taskFolderUri);
  if (!progressRead.ok) {
    return;
  }
  const { progress } = progressRead.decoded;
  const planRevision = progress.planRevision;
  if (!planRevision) {
    return;
  }
  const stillRevising = progress.checklistChangeProposals?.some(
    (p) => p.at === planRevision.proposalAt && p.status === "revising"
  );
  if (!stillRevising) {
    // Either already adopted (a prior attempt's write landed after all — the
    // stale `planRevision` on this read is about to be cleared by that same
    // write) or discarded; nothing for this sweep to do.
    return;
  }
  const canonicalContent = await readNonEmptyText(getCanonicalImplementationUri(taskFolderUri));
  const newTotal = canonicalContent !== undefined ? countChecklistProgressV1(canonicalContent)?.total : undefined;
  let oldTotal: number | undefined;
  if (planRevision.journaledPlanRef !== undefined) {
    const journaled = await readNonEmptyText(getPlanRevisionJournalUri(taskFolderUri));
    oldTotal = journaled !== undefined ? countChecklistProgressV1(journaled)?.total : undefined;
  }
  // Same withdrawal `applyDeferredPlanRevisionAdoptionV1` performs — this is
  // the guaranteed re-entry for the case where that call never ran at all
  // (e.g. the extension host died between the transition committing and its
  // post-commit work running), so the withdrawal must not depend on that
  // first attempt having happened. Idempotent; see that function's doc
  // comment.
  await withdrawWorkflowDecisionsByKeyV1(
    { taskFolderPath: taskFolderUri.fsPath, canonicalId: normalizePath(taskFolderUri.fsPath) },
    "applyReviewerVerifiedTicks",
    "the plan was revised, replacing plan-final.md's checklist item set and ticks"
  );
  await finalizePlanRevisionBestEffortV1(taskFolderUri, planRevision, progress.currentStage, oldTotal, newTotal);
}
