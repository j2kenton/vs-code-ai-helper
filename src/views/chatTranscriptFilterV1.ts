/**
 * chat1 Step 2 / chat2 Step 1: how much weight each chat entry gets.
 *
 * - `conversation`: the owner's messages, questions, AI replies, and anything that asks the owner to
 *   act. Shown in full.
 * - `status`: what Ensemble says about its own work. Collapsed into status rows.
 * - `anchor`: the line that only places a decision card. Never shown.
 *
 * Entries stay in `chat-v1.json` unchanged; this only decides how the transcript renders them.
 *
 * Absence of a `kind` never means status: an untyped entry is conversation unless the whole line
 * matches the exact format a producer writes, so an AI reply that merely mentions "Progress" is
 * never collapsed.
 */

/** The few entry fields the filter reads. */
export interface TranscriptFilterEntryV1 {
  readonly role: "user" | "assistant" | "question";
  readonly text: string;
  readonly kind?: string;
  readonly decisionId?: string;
  readonly endedOperationId?: string;
  readonly roundId?: string;
}

export type ChatEntryWeightV1 = "conversation" | "status" | "anchor";

/** `endedBeforeStartLineV1`: it asks the owner to choose again, so it is never collapsed. */
const STOPPED_BEFORE_START_PATTERN_V1 =
  /^.+ stopped before it started, so nothing ran\. The notification above says why; choose it again when that is resolved\.$/;

// One line, anchored at both ends. `.` does not match a newline, so a multi-line reply never matches.
const LEGACY_STATUS_LINE_PATTERNS_V1: readonly RegExp[] = [
  // traceDecisionOperationV1: `Started ${label} at ${HH:MM | YYYY-MM-DD}.`
  /^Started .+ at \d{1,2}:\d{2}\.$|^Started .+ at \d{4}-\d{2}-\d{2}[ T\d:]*\.$/,
  // `Resumed ${label}.`
  /^Resumed .+\.$/,
  // `Progress: ${label}.`
  /^Progress: .+\.$/,
  // operationEndedLineV1: `Ended ${label} — ${state}[: ${reason}].`
  /^Ended .+ — .+\.$/,
  // Answer acknowledgements: `Recorded: …`.
  /^Recorded: .+$/,
  // Dismissal acknowledgements: `Dismissed "…" …` / `Dismissed “…” …` / `Dismissed: "…" …`.
  /^Dismissed(?::| [“"]).+$/,
  // `Withdrawn: ${reason}`.
  /^Withdrawn: .+$/,
  // startupAnnouncerLinesV1.
  /^.+ is starting — wait here; progress appears below\.$/,
  /^.+ is still starting \(\d+(?:\.\d+)? min\)\.$/,
  // Status lines saved without a kind.
  /^Review scope: .+$/,
  /^Accepted the partial scope \(.+$/,
  /^Added .+ to this review's scope\. Running the review again\.$/,
  /^Publish review passed — Commit & Push is next\.$/,
  /^Using the Publish Checks that passed(?: at .+)? on this code\.$/,
  /^Apply Review reported no plan deviations\. Noted: .+$/,
  /^Ticked \d+ items? \(verified by .+?\): .+$/,
  /^Ticked \d+ items? in plan-final\.md; Fast Forward's next round counts them\.(?: .+)?$/,
  /^Reviewing .+ again before applying fixes: .+$/,
  // Lines only older builds wrote.
  /^Reviewed: \d+ of \d+ changed files\.(?: .*)?$/,
  /^Reviewing in \d+ parts \(.+\): part 1 of \d+.*$/,
  /^Part \d+ of \d+ of .+ is reviewed; .+$/,
  /^The review's file list changed \(.+\), so .+ runs again\.$/,
  /^Reviewing .+ first: the plan or task description changed after the last review, .+$/,
];

/**
 * The plan-deviation round-end line older builds wrote; a problem text may span lines. Some builds
 * counted the round's decisions before "card(s)" and added when an answer's run starts.
 */
export const LEGACY_PLAN_DEVIATION_LINE_PATTERN_V1 =
  /^(Implementation|Apply Review) completed with plan deviation\(s\): [\s\S]+\. (?:Decision|\d+ decisions? from this round:) card\(s\) raised for owner approval\.(?: A run that one of your answers starts waits until they are all answered, or until you choose Run now\.)?$/;

/** An older build's answer acknowledgement, whose option consequence may list items on further lines. */
const LEGACY_RECORDED_ANSWER_PATTERN_V1 = /^Recorded: "[^\n]+" — (?:applying now|this does nothing further)\./;

/** True for an untyped assistant line in a status format a producer wrote without a kind. */
export function isLegacyStatusLineV1(entry: Pick<TranscriptFilterEntryV1, "role" | "text" | "kind">): boolean {
  if (entry.role !== "assistant" || entry.kind !== undefined) return false;
  const text = entry.text.trim();
  if (STOPPED_BEFORE_START_PATTERN_V1.test(text)) return false;
  if (LEGACY_PLAN_DEVIATION_LINE_PATTERN_V1.test(text) || LEGACY_RECORDED_ANSWER_PATTERN_V1.test(text)) return true;
  if (text.includes("\n")) return false;
  return LEGACY_STATUS_LINE_PATTERNS_V1.some((pattern) => pattern.test(text));
}

/** The weight of one entry: shown in full, collapsed as status, or only placing a card. */
export function chatEntryWeightV1(entry: TranscriptFilterEntryV1): ChatEntryWeightV1 {
  if (entry.role === "user" || entry.role === "question") return "conversation";
  if (
    (entry.kind === undefined || entry.kind === "activity") &&
    STOPPED_BEFORE_START_PATTERN_V1.test(entry.text.trim())
  ) {
    return "conversation";
  }
  if (entry.kind === "decision" && entry.decisionId !== undefined) return "anchor";
  if (entry.kind === "activity" || entry.kind === "outcome") return "status";
  // A terminal "Ended …" line is recognisable by the operation it closes even without a kind.
  if (entry.endedOperationId !== undefined) return "status";
  if (entry.kind !== undefined) return "conversation";
  // An untyped entry that carries a round id is that round's visible ending.
  if (entry.roundId !== undefined) return "conversation";
  return isLegacyStatusLineV1(entry) ? "status" : "conversation";
}

/** Whether an entry is part of the conversation the chat shows in full. */
export function isConversationEntryV1(entry: TranscriptFilterEntryV1): boolean {
  return chatEntryWeightV1(entry) === "conversation";
}
