/**
 * bugs4 item 3: a review refused BEFORE any provider was invoked.
 *
 * The scope guard in `runReviewForFolder` used to write a run file, raise a
 * notification and `return;` — a normally returned function that every caller
 * (manual, automatic, resumed, Fast Forward) could only read as "the review
 * ran". This is the typed refusal that replaces those bare returns. It is not
 * a review outcome: it carries no verdict, score, readiness or stage advance,
 * and it is distinct from a provider failure, a cancellation and a completed
 * review. It names the missing evidence and the concrete recovery, so the one
 * chat terminal line (and the recovery card) can say both.
 */
import { IMPL_REVIEW_FILES_MAX_ENTRIES_V1 } from "./taskProgressTransforms";

export type ReviewPreflightRefusalCauseV1 =
  | "progress-unreadable"
  | "ledger-unproven"
  | "ledger-proves-empty"
  | "changes-unattributed";

export interface ReviewPreflightRecoveryV1 {
  /** Short action label, e.g. "Run Implementation". */
  readonly label: string;
  /** What to do and why repeating the review unchanged does not help. */
  readonly detail: string;
  /** Command the chat card runs; absent when the recovery is a manual check. */
  readonly command?: string;
  /**
   * A file in the task folder the recovery is about. When there is no
   * `command`, the chat card opens it, so even a manual repair is one click
   * away in chat rather than described only in prose.
   */
  readonly openTaskFile?: string;
  /** Arguments for `command`; the task folder alone when absent. */
  readonly args?: readonly unknown[];
  /** The command's own consequence line on the card, instead of `detail`. */
  readonly consequence?: string;
  /** Why the card recommends the command, when not the refusal itself. */
  readonly recommendation?: string;
  readonly alternatives?: readonly { readonly label: string; readonly command: string; readonly consequence: string }[];
  readonly evidence?: readonly { readonly label: string; readonly detail: string }[];
}

/** Changed files no round's report was matched to, offered to the review as they are. */
export interface UnattributedScopeOfferV1 {
  readonly taskFolderPath: string;
  readonly stage: string;
  readonly files: readonly string[];
}

export interface ReviewPreflightRefusalV1 {
  readonly kind: "not-run";
  readonly cause: ReviewPreflightRefusalCauseV1;
  /** Display name of the review that did not run, e.g. "High-Level Code Review". */
  readonly stageLabel: string;
  /** The missing evidence, in plain words. */
  readonly reason: string;
  readonly recovery: ReviewPreflightRecoveryV1;
}

const RUN_IMPLEMENTATION_COMMAND_V1 = "vs-code-ai-helper.runImplementationWithAI";
const RESOLVE_PARTIAL_SCOPE_COMMAND_V1 = "vs-code-ai-helper.resolvePartialReviewScopeV1";

function addUnattributedRecoveryV1(offer: UnattributedScopeOfferV1, unproven: boolean): ReviewPreflightRecoveryV1 {
  const count = offer.files.length;
  const capNote =
    count > IMPL_REVIEW_FILES_MAX_ENTRIES_V1
      ? `One review takes at most ${IMPL_REVIEW_FILES_MAX_ENTRIES_V1} of the ${count} files and the rest will be reported as missing.`
      : "";
  const consequence = [
    `Adds the ${count} changed file(s) to this review's scope and runs the review.`,
    "The list may include files edited by hand during the round.",
    capNote,
    unproven
      ? "The ledger still can't prove the list is complete, so some edited files may be missing; choosing this lets the review run on this list."
      : "",
  ].filter(Boolean).join(" ");
  return {
    label: `Add the ${count} changed ${count === 1 ? "file" : "files"} and run the review`,
    detail: "Add the changed files to the review, or run an Implementation round whose report names them. Running the review again unchanged refuses the same way.",
    command: RESOLVE_PARTIAL_SCOPE_COMMAND_V1,
    args: [{ taskFolderPath: offer.taskFolderPath, stage: offer.stage, action: "addAndRereview", missingFiles: offer.files, hash: "" }],
    consequence,
    ...(capNote
      ? { recommendation: `Nothing is in scope yet, so adding the files is what lets the review read any of them. ${capNote}` }
      : {}),
    alternatives: [
      {
        label: "Run Implementation",
        command: RUN_IMPLEMENTATION_COMMAND_V1,
        consequence: "Runs an Implementation round, whose report records the files it changes.",
      },
    ],
    evidence: [{ label: "Changed files", detail: offer.files.join("\n") }],
  };
}

export function buildReviewPreflightRefusalV1(input: {
  readonly cause: ReviewPreflightRefusalCauseV1;
  readonly stageLabel: string;
  /** The task-owned ledger's own reason (for `ledger-unproven`). */
  readonly ledgerReason?: string;
  /** For `changes-unattributed` and `ledger-unproven`: the files that could be added. */
  readonly unattributed?: UnattributedScopeOfferV1;
}): ReviewPreflightRefusalV1 {
  const offer = input.unattributed?.files.length ? input.unattributed : undefined;
  switch (input.cause) {
    case "changes-unattributed":
      return {
        kind: "not-run",
        cause: input.cause,
        stageLabel: input.stageLabel,
        reason: `${offer?.files.length ?? 0} file(s) changed, but none of them could be matched to a round's report, so nothing is in review scope`,
        recovery: addUnattributedRecoveryV1(offer ?? { taskFolderPath: "", stage: "", files: [] }, false),
      };
    case "progress-unreadable":
      return {
        kind: "not-run",
        cause: input.cause,
        stageLabel: input.stageLabel,
        reason:
          "this task's changed-file scope could not be established because its progress record is missing or unreadable, and open editors are never used as a substitute",
        recovery: {
          label: "Restore the progress record",
          detail:
            "Open task-progress.json in the task folder and restore it from task-progress_prev.json if it is damaged, then run the review again. Running the review again without repairing the record refuses the same way.",
          openTaskFile: "task-progress.json",
        },
      };
    case "ledger-proves-empty":
      return {
        kind: "not-run",
        cause: input.cause,
        stageLabel: input.stageLabel,
        reason: "the task ledger proves that no reviewable implementation files changed, so there is nothing to review",
        recovery: {
          label: "Run Implementation",
          detail:
            "Run an Implementation round so the ledger records the files it changes. Running the review again unchanged refuses the same way.",
          command: RUN_IMPLEMENTATION_COMMAND_V1,
        },
      };
    case "ledger-unproven":
      return {
        kind: "not-run",
        cause: input.cause,
        stageLabel: input.stageLabel,
        reason:
          "no changed files are tracked for this task and its round ledger could not prove a complete set" +
          (input.ledgerReason ? ` (${input.ledgerReason.replace(/^ledger skipped:\s*/i, "")})` : "") +
          ", so open editors were not used",
        recovery: offer ? addUnattributedRecoveryV1(offer, true) : {
          label: "Run Implementation",
          detail:
            "Run an Implementation round so a change list is recorded for this task; the review can then rebuild its scope from it. Running the review again unchanged refuses the same way.",
          command: RUN_IMPLEMENTATION_COMMAND_V1,
        },
      };
  }
}

/** The one-sentence terminal text: what did not run, why, and what to do. */
export function describeReviewPreflightRefusalV1(refusal: ReviewPreflightRefusalV1): string {
  const reason = refusal.reason.replace(/[.\s]+$/, "");
  return `${refusal.stageLabel} was not run (no reviewer was invoked): ${reason}. ${refusal.recovery.detail}`;
}

/**
 * Whether Fast Forward's generic "did not produce a new, comparable result ...
 * run Implementation" stalled warning applies. A re-review refused before any
 * reviewer ran has already settled its own typed not-run outcome and chat
 * line (the loop sees it as `review() === null`, i.e. "stalled"), so the
 * generic warning would name the wrong cause and give the wrong advice. The
 * open-items probe is a thunk because reading it consumes the card marker; it
 * is evaluated only for a stalled run, in the order the call site always had.
 */
export function shouldWarnFastForwardStalledV1(input: {
  readonly stalled: boolean;
  readonly openItemsCardPostedSinceRunStart: () => boolean;
  readonly preflightRefused: boolean;
}): boolean {
  return input.stalled && !input.openItemsCardPostedSinceRunStart() && !input.preflightRefused;
}
