/**
 * v1 fixes item 2: what a card that offers moving on says first: the number, the gap by kind, why moving
 * on is still right, who closes the gap and what could go wrong. Pure: text only, no gate or recommendation.
 */
import {
  countChecklistEvidenceProgressV1,
  describeOpenAndHandOffsV1,
  getPlanRevisionV1,
  isTestDependentChecklistItemV1,
  listOpenOwnerHandOffsV1,
  listProvisionalTickedItemsV1,
  listUnsettledPlanItemsV1,
  normalizeChecklistItemTextV1,
  type OwnerDecisionRowV1,
} from "./implementationChecklist";
import { handOffNeedsInstallV1, type MetHandOffV1 } from "./metHandOffsV1";
import { isPublishSettledItemV1 } from "./publishSettledItemV1";

/** What the task's rounds said about one open item: their newest note that says whether it was built. */
export interface RoundItemNoteV1 {
  readonly built: boolean;
  readonly note: string;
}

const BUILT_WORD_V1 = "(?:written|built|implemented)";
const NOT_BUILT_RE_V1 = /\bnot\s+(?:yet\s+)?(?:written|built|implemented)\b|\bunbuilt\b/i;
const QUOTED_OR_UNBUILT_RE_V1 = /`[^`]*`|"[^"]*"|(?<!\w)'[^']*'(?!\w)|\bunbuilt\b/gi;
/** Wider forms, not applied to a "done" line: its evidence often describes behaviour ("nothing is written"). */
const STILL_TO_BUILD_RE_V1 = new RegExp(
  [
    `(?:\\bnot|n['’]t)\\s+(?:(?:yet|been|be|being|fully)\\s+|\\w+\\s+or\\s+){0,3}${BUILT_WORD_V1}\\b`,
    "\\b(?:nothing|never|cannot)\\s+(?:(?:is|was|has|been|be|yet)\\s+){0,3}(?:built|implemented)\\b",
    `\\b(?:to|will)\\s+be\\s+${BUILT_WORD_V1}\\b`,
    "\\b(?:remains?|yet|still)\\s+to\\s+(?:write|build|implement)\\b",
  ].join("|"),
  "i"
);
/** "needs Step 5 built first": the word is about what the item waits for, not the item. */
const PREREQUISITE_RE_V1 = new RegExp(
  `\\b(?:needs?|requires?|until|once|after|depends?\\s+on|blocked\\s+(?:by|on)|wait(?:s|ing)?\\s+(?:for|on))\\b[^.;,:(—]*?\\b${BUILT_WORD_V1}\\b`,
  "gi"
);

/**
 * Whether a round's line says the item was built: `true`, `false`, or `undefined` when it does not say
 * (such as "not reached").
 */
export function classifyRoundItemNoteV1(status: string, note: string): boolean | undefined {
  const text = `${status} ${note}`;
  const done = /^\W*done\b/i.test(status);
  // A "done" line's evidence often names the wording it built ("no longer calls written work unbuilt").
  if (NOT_BUILT_RE_V1.test(done ? text.replace(QUOTED_OR_UNBUILT_RE_V1, " ") : text)) {
    return false;
  }
  if (done) {
    return true;
  }
  if (STILL_TO_BUILD_RE_V1.test(text)) {
    return false;
  }
  // An item the round never reached: a "built" in its note is about something else.
  if (/^\W*not\s+reached\b/i.test(status)) {
    return undefined;
  }
  if (/\[PROVISIONAL/i.test(text) || new RegExp(`\\b${BUILT_WORD_V1}\\b`, "i").test(text.replace(PREREQUISITE_RE_V1, ""))) {
    return true;
  }
  return undefined;
}

/** A test report or an earlier step can be had on any machine. */
const NOT_A_MACHINE_NEED_RE_V1 =
  /^(?:(?:a|an|the|its|another)\s+)?(?:(?:passing|matching|new|counted)\s+)*test\s+(?:report|evidence)\b(?!\s+(?:from|on)\b)|^(?:steps?|parts?|items?)\s+\d/i;

/** A need the machine cannot meet ("needs Windows"); waiting on a review, approval or decision does not count. */
function statesMachineNeedV1(note: string): boolean {
  return [...note.matchAll(/\b(?:needs?|requires?)\s+([^.;,]+)/gi)].some(
    (match) => !/\b(?:review|approval|approve|decision)\b/i.test(match[1]!) && !NOT_A_MACHINE_NEED_RE_V1.test(match[1]!)
  );
}

export interface MoveOnFactsV1 {
  readonly planOfRecord: string;
  readonly itemEvidence?: Parameters<typeof listProvisionalTickedItemsV1>[1];
  readonly ownerDecisions?: readonly OwnerDecisionRowV1[];
  /** `"full"`, or the ended line's "given N of M changed files in full; …"; omitted when unknown. */
  readonly coverage?: string;
  /** Who reads the code next when coverage is partial. */
  readonly nextReader?: string;
  /** False when the card only offers moving on. */
  readonly recommended: boolean;
  /** What supports moving on, as one sentence. */
  readonly why: string;
  /** By normalized item text; absent when none of the task's round reports could be read. */
  readonly roundNotes?: ReadonlyMap<string, RoundItemNoteV1>;
  /** Owner checks the Publish review found met; they are not listed as owed. */
  readonly metHandOffs?: readonly MetHandOffV1[];
  /** Plan items an open plan-deviation card covers: built, but differently from the plan. */
  readonly awaitingOwnerAnswer?: readonly string[];
}

const MAX_NAMES_V1 = 5;
const MAX_NAME_CHARS_V1 = 120;
const MAX_NOTE_CHARS_V1 = 120;

function names(items: readonly string[], maxChars: number): string {
  const shown = items
    .slice(0, MAX_NAMES_V1)
    .map((item) => `"${item.length > maxChars ? `${item.slice(0, maxChars)}…` : item}"`);
  if (items.length > shown.length) shown.push(`and ${items.length - shown.length} more`);
  return shown.join("; ");
}

const ONE_LINE_SUMMARY_RE_V1 =
  /^All (\d+) of \1 plan items are settled(?: and the review (?:read every changed file|was given every changed file in full))?(?: \((?:\d+ owner hand-offs? still to check(?:, \d+ already met)?|\d+ owner hand-offs? already met)\))?\.$/;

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
  const open = listOpenOwnerHandOffsV1(facts.planOfRecord);
  const met = (facts.metHandOffs ?? []).filter((found) => open.some((check) => check.text === found.text));
  const owed = open.filter((check) => !met.some((found) => found.text === check.text));
  const handOffs = owed.map((check) => check.text);
  if (remaining === 0 && partial === undefined) {
    const read = facts.coverage === "full" ? " and the review was given every changed file in full" : "";
    const noun = (count: number): string => `${count} owner hand-off${count === 1 ? "" : "s"}`;
    const waiting =
      owed.length > 0
        ? ` (${noun(owed.length)} still to check${met.length > 0 ? `, ${met.length} already met` : ""})`
        : met.length > 0
          ? ` (${noun(met.length)} already met)`
          : "";
    return `All ${total} of ${total} plan items are settled${read}${waiting}.`;
  }

  const afterInstall = owed.filter(handOffNeedsInstallV1).length;
  const checks = `${owed.length} ${owed.length === 1 ? "check" : "checks"}`;
  const ownerCloses =
    afterInstall === 0
      ? `you: ${checks}`
      : afterInstall === owed.length
        ? `you, after install: ${checks}`
        : `you: ${checks}, ${afterInstall} of them after install`;

  // A built test item stays unticked until its report counts, so an unticked one is not known to be unbuilt.
  const unticked = listUnsettledPlanItemsV1(facts.planOfRecord).map((item) => item.text);
  const revision = getPlanRevisionV1(facts.planOfRecord);
  const claimed = new Set(
    (facts.itemEvidence ?? [])
      .filter((record) => record.planRevision === revision && ((record as { claims?: unknown[] }).claims?.length ?? 0) > 0)
      .map((record) => record.itemKey)
  );
  const unbuilt: string[] = [];
  const untickedTests: string[] = [];
  const unproven: string[] = [];
  const needsMachine: string[] = [];
  const awaitingKeys = new Set((facts.awaitingOwnerAnswer ?? []).map(normalizeChecklistItemTextV1));
  const awaitingAnswer: string[] = [];
  const waitingForPublish: string[] = [];
  for (const text of unticked) {
    const key = normalizeChecklistItemTextV1(text);
    if (awaitingKeys.has(key)) {
      awaitingAnswer.push(text);
      continue;
    }
    // f10 item 4: a check only Publish can run is neither unbuilt nor missing a round's evidence.
    if (isPublishSettledItemV1(text)) {
      waitingForPublish.push(text);
      continue;
    }
    const note = facts.roundNotes?.get(key);
    const sign = facts.roundNotes !== undefined && (note?.built ?? (claimed.has(key) || /\[PROVISIONAL/i.test(text)));
    if (sign && note && statesMachineNeedV1(note.note)) {
      const said = note.note.length > MAX_NOTE_CHARS_V1 ? `${note.note.slice(0, MAX_NOTE_CHARS_V1)}…` : note.note;
      needsMachine.push(`${text.length > MAX_NAME_CHARS_V1 ? `${text.slice(0, MAX_NAME_CHARS_V1)}…` : text} [${said}]`);
    } else if (isTestDependentChecklistItemV1(text)) {
      untickedTests.push(text);
    } else if (sign) {
      unproven.push(text);
    } else {
      unbuilt.push(text);
    }
  }
  const provisional = listProvisionalTickedItemsV1(facts.planOfRecord, facts.itemEvidence ?? [], facts.ownerDecisions ?? []);
  const unchecked = provisional.filter((item) => !item.testDependent).map((item) => item.text);
  const awaitingTests = provisional.filter((item) => item.testDependent).map((item) => item.text);

  const kinds: readonly [string, readonly string[], string][] = [
    ["Not built", unbuilt, "an Implementation round builds what is not built"],
    [
      "Built differently from the plan, waiting for your answer",
      awaitingAnswer,
      "you: answer the open plan-deviation card",
    ],
    [
      "Not ticked: not built, or built without a test report that counted",
      untickedTests,
      "an Implementation round builds it or records a passing test report",
    ],
    [
      "Written, but needs something this machine doesn't have",
      needsMachine,
      "written items are proven where their tests can run",
    ],
    ["Not ticked: not built, or not yet proven", unproven, "a review or a passing test report proves what is written"],
    ["Built but not checked", unchecked, "the next review checks what is built"],
    ["Waiting for test evidence", awaitingTests, "a round with a passing test report supplies the evidence"],
    [
      "Waiting for Publish Checks",
      waitingForPublish,
      waitingForPublish.length === 1 ? "Publish settles it" : "Publish settles them",
    ],
    ["Owner hand-offs", handOffs, ownerCloses],
  ];
  const present = kinds.filter(([, items]) => items.length > 0);

  const alreadyMet = met.length > 0 ? `, ${met.length} of them already met` : "";
  const lines = [
    `${settled} of ${total} plan items are settled (${describeOpenAndHandOffsV1(facts.planOfRecord)}${alreadyMet}).`,
  ];
  if (partial !== undefined) {
    lines.push(`The review was ${partial}${facts.nextReader ? `; ${facts.nextReader} reads the code next` : ""}.`);
  }
  if (present.length > 0) {
    lines.push(
      "What is missing:",
      ...present.map(
        ([kind, items]) =>
          `- ${kind} (${items.length}): ${names(items, items === needsMachine ? Number.POSITIVE_INFINITY : MAX_NAME_CHARS_V1)}`
      )
    );
  }
  if (met.length > 0) {
    lines.push(`Already met: ${met.map((found) => `"${found.title}" (see ${found.where})`).join("; ")}.`);
  }
  // One paragraph, so `stripMoveOnSummaryV1` can find where the summary ends.
  const why = facts.why.replace(/\s*\n\s*/g, " ");
  lines.push(`${facts.recommended ? "Why moving on is still right" : "What supports moving on"}: ${why}`);
  const closers = present.map(([, , who]) => who);
  if (partial !== undefined) closers.push(`${facts.nextReader ?? "a later review"} covers the files it wasn't given in full`);
  lines.push(`Who closes the gap: ${closers.join("; ")}.`);
  const risks: string[] = [];
  if (unbuilt.length > 0) risks.push("part of the plan ships unbuilt");
  if (awaitingAnswer.length > 0) risks.push("the change may not be what you want");
  if (untickedTests.length > 0) risks.push("a test item may be missing or unproven");
  if (needsMachine.length + unproven.length > 0) risks.push("something written may not work");
  if (unchecked.length + awaitingTests.length > 0) risks.push("something marked done may not work");
  if (waitingForPublish.length > 0) risks.push("a check may fail at Publish");
  if (owed.length > 0) risks.push(`a hand-off check may fail${afterInstall === owed.length ? " after install" : ""}`);
  if (partial !== undefined) risks.push("a fault in a file it wasn't given in full goes unnoticed");
  lines.push(`If the gap is real: ${risks.join("; ") || "a remaining item is missed"}.`);
  return lines.join("\n");
}
