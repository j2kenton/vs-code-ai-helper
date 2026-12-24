/**
 * v1 fixes item 2: what a card that offers moving on says first: the number, the gap by kind, why moving
 * on is still right, who closes the gap and what could go wrong. Pure: text only, no gate or recommendation.
 */
import {
  countChecklistEvidenceProgressV1,
  describeOpenAndHandOffsV1,
  isTestDependentChecklistItemV1,
  listOpenOwnerHandOffTextsV1,
  listProvisionalTickedItemsV1,
  listUnsettledPlanItemsV1,
  type OwnerDecisionRowV1,
} from "./implementationChecklist";

export interface MoveOnFactsV1 {
  readonly planOfRecord: string;
  readonly itemEvidence?: Parameters<typeof listProvisionalTickedItemsV1>[1];
  readonly ownerDecisions?: readonly OwnerDecisionRowV1[];
  /** `"full"`, or "read N of M changed files"; omitted when unknown. */
  readonly coverage?: string;
  /** Who reads the code next when coverage is partial. */
  readonly nextReader?: string;
  /** False when the card only offers moving on. */
  readonly recommended: boolean;
  /** What supports moving on, as one sentence. */
  readonly why: string;
}

const MAX_NAMES_V1 = 5;
const MAX_NAME_CHARS_V1 = 120;

function names(items: readonly string[]): string {
  const shown = items
    .slice(0, MAX_NAMES_V1)
    .map((item) => `"${item.length > MAX_NAME_CHARS_V1 ? `${item.slice(0, MAX_NAME_CHARS_V1)}…` : item}"`);
  if (items.length > shown.length) shown.push(`and ${items.length - shown.length} more`);
  return shown.join("; ");
}

const ONE_LINE_SUMMARY_RE_V1 =
  /^All (\d+) of \1 plan items are settled(?: and the review read every changed file)?(?: \(\d+ owner hand-offs? still to check\))?\.$/;

/**
 * A card's own text, without a summary it leads with: for places that quote the card's first line.
 * Unchanged when there is no summary, or nothing but the summary.
 */
export function stripMoveOnSummaryV1(text: string): string {
  const end = text.indexOf("\n\n");
  if (end < 0) return text;
  const lead = text.slice(0, end);
  const isSummary =
    ONE_LINE_SUMMARY_RE_V1.test(lead) ||
    (/^\d+ of \d+ plan items are settled \(/.test(lead) && lead.includes("\nIf the gap is real: "));
  return isSummary ? text.slice(end + 2) : text;
}

/** `undefined` when the plan has no countable checklist. */
export function buildMoveOnSummaryV1(facts: MoveOnFactsV1): string | undefined {
  const counted = countChecklistEvidenceProgressV1(
    facts.planOfRecord,
    facts.itemEvidence ?? [],
    facts.ownerDecisions ?? []
  );
  if (!counted) return undefined;
  const { settled, total, remaining } = counted.gate;
  const partial = facts.coverage !== undefined && facts.coverage !== "full" ? facts.coverage : undefined;
  const handOffs = listOpenOwnerHandOffTextsV1(facts.planOfRecord);
  if (remaining === 0 && partial === undefined) {
    const read = facts.coverage === "full" ? " and the review read every changed file" : "";
    const waiting = handOffs.length > 0 ? ` (${handOffs.length} owner hand-off${handOffs.length === 1 ? "" : "s"} still to check)` : "";
    return `All ${total} of ${total} plan items are settled${read}${waiting}.`;
  }

  // A built test item stays unticked until its report counts, so an unticked one is not known to be unbuilt.
  const unticked = listUnsettledPlanItemsV1(facts.planOfRecord).map((item) => item.text);
  const unbuilt = unticked.filter((text) => !isTestDependentChecklistItemV1(text));
  const untickedTests = unticked.filter((text) => isTestDependentChecklistItemV1(text));
  const provisional = listProvisionalTickedItemsV1(facts.planOfRecord, facts.itemEvidence ?? [], facts.ownerDecisions ?? []);
  const unchecked = provisional.filter((item) => !item.testDependent).map((item) => item.text);
  const awaitingTests = provisional.filter((item) => item.testDependent).map((item) => item.text);

  const kinds: readonly [string, readonly string[], string][] = [
    ["Not built", unbuilt, "an Implementation round builds what is not built"],
    [
      "Not ticked: not built, or built without a test report that counted",
      untickedTests,
      "an Implementation round builds it or records a passing test report",
    ],
    ["Built but not checked", unchecked, "the next review checks what is built"],
    ["Waiting for test evidence", awaitingTests, "a round with a passing test report supplies the evidence"],
    ["Owner hand-offs", handOffs, `you, after install: ${handOffs.length} ${handOffs.length === 1 ? "check" : "checks"}`],
  ];
  const present = kinds.filter(([, items]) => items.length > 0);

  const lines = [`${settled} of ${total} plan items are settled (${describeOpenAndHandOffsV1(facts.planOfRecord)}).`];
  if (partial !== undefined) {
    lines.push(`The review ${partial}${facts.nextReader ? `; ${facts.nextReader} reads the code next` : ""}.`);
  }
  if (present.length > 0) {
    lines.push("What is missing:", ...present.map(([kind, items]) => `- ${kind} (${items.length}): ${names(items)}`));
  }
  // One paragraph, so `stripMoveOnSummaryV1` can find where the summary ends.
  const why = facts.why.replace(/\s*\n\s*/g, " ");
  lines.push(`${facts.recommended ? "Why moving on is still right" : "What supports moving on"}: ${why}`);
  const closers = present.map(([, , who]) => who);
  if (partial !== undefined) closers.push(facts.nextReader ? `${facts.nextReader} covers the unread files` : "a later review covers the unread files");
  lines.push(`Who closes the gap: ${closers.join("; ")}.`);
  const risks: string[] = [];
  if (unbuilt.length > 0) risks.push("part of the plan ships unbuilt");
  if (untickedTests.length > 0) risks.push("a test item may be missing or unproven");
  if (unchecked.length + awaitingTests.length > 0) risks.push("something marked done may not work");
  if (handOffs.length > 0) risks.push("a hand-off check may fail after install");
  if (partial !== undefined) risks.push("a fault in an unread file goes unnoticed");
  lines.push(`If the gap is real: ${risks.join("; ") || "a remaining item is missed"}.`);
  return lines.join("\n");
}
