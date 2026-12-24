/**
 * bugs4 item 19 / Step 27: an owner-evidence gate the plan describes in the present tense
 * ("the current `task.md` has no …") goes stale the moment the owner records the evidence. The
 * latest review has already decided whether `task.md` now satisfies the gate, so a round that is
 * carrying that blocker is told the verdict, and a round whose summary contradicts a "satisfied"
 * verdict is flagged instead of being counted as a stall.
 *
 * Pure text functions: nothing here reads files or posts anything.
 */
import {
  isChecklistItemAlreadyExcludedV1,
  listPlanItemStepOwnersV1,
  listStepNumbersNamedInTextV1,
} from "./implementationChecklist";

export interface OwnerEvidenceVerdictV1 {
  readonly state: "satisfied" | "unmet";
  /** The review sentence or blocker the verdict was read from (trimmed, one line). */
  readonly sourceText: string;
}

const BLOCKERS_BLOCK_RE = /<!--\s*blockers:start\s*-->([\s\S]*?)<!--\s*blockers:end\s*-->/i;
const OWNER_EVIDENCE_BLOCKER_RE = /\bowner[- ]evidence\b/i;
/** Verbs that act on the gate ("satisfies the gate") and states it can be in ("is met"). */
const ACTIVE_VERBS_V1 = ["satisfy", "satisfies", "satisfied", "meet", "meets", "fulfils", "fulfilled"];
const STATE_WORDS_V1 = ["satisfied", "met", "recorded", "present"];
/** @internal exported for testing */
export const OWNER_EVIDENCE_VERBS_V1: readonly string[] = [...new Set([...ACTIVE_VERBS_V1, ...STATE_WORDS_V1])];

const anyOf = (words: readonly string[]): string => `(?:${words.join("|")})`;

/** "task.md now satisfies the owner-preservation prerequisite", "the gate is satisfied", … */
const SATISFIED_RE = new RegExp(
  `\\b(?:now\\s+)?${anyOf(ACTIVE_VERBS_V1)}\\b[^.\\n]{0,120}\\b(?:owner|evidence|prerequisite|gate)\\b` +
    `|\\b(?:owner|evidence|prerequisite|gate)\\b[^.\\n]{0,120}\\b(?:is|are|now)\\s+${anyOf(STATE_WORDS_V1)}\\b`,
  "i"
);

const GATE_NOUN = "(?:owner|approval|yes|evidence|prerequisite|gate|decision)\\b";
/** "no owner yes", "without the evidence", "the approval is still pending". */
const MISSING_NOUN_RE = new RegExp(
  `\\b(?:no|none\\s+of|without|lacks|missing|awaiting|pending)\\b(?:\\s+[\\w'’-]+){0,2}?\\s+${GATE_NOUN}` +
    `|\\b${GATE_NOUN}(?:\\s+[\\w'’-]+){0,3}?\\s+(?:is|are|remains?)\\s+(?:still\\s+)?(?:missing|pending|awaited)\\b`,
  "i"
);
/** Any negation ahead of the verb in the same clause, however many words lie between. */
const NEGATED_VERB_RE = new RegExp(
  "(?:\\b(?:not|never|no|none|neither|nor|nothing|nobody|cannot|without|lacks?|fails? to|failed to|unable to|yet to)\\b" +
    "|n['’]t\\b)" +
    `.*\\b${anyOf(OWNER_EVIDENCE_VERBS_V1)}\\b` +
    `|\\b${anyOf(OWNER_EVIDENCE_VERBS_V1)}\\s+(?:by\\s+)?(?:no|none|nothing|neither|nobody)\\b`,
  "i"
);
/** A condition ahead of the verb, trailing it, or opening a phrase after a comma or colon. */
const CONDITIONAL_RE = new RegExp(
  `\\b(?:until|unless|before|if|once|whether)\\b[^,]*?\\b${anyOf(OWNER_EVIDENCE_VERBS_V1)}\\b` +
    `|\\b${anyOf(OWNER_EVIDENCE_VERBS_V1)}\\b[^,:]*?\\b(?:if|once|until|unless)\\b` +
    "|(?:^\\W*|[,:]\\s*(?:(?:and|but)\\s+)?(?:(?:only|not)\\s+)?)(?:if|once|until|unless)\\b",
  "i"
);
const GATE_NOUN_RE = new RegExp(`\\b${GATE_NOUN}`, "i");
const EVIDENCE_VERB_RE = new RegExp(`\\b${anyOf(OWNER_EVIDENCE_VERBS_V1)}\\b`, "i");

/** A word that can begin a clause of its own, as opposed to "so far" or "since then". */
const NEW_SUBJECT =
  "(?=\\s+(?:the|this|that|these|those|it|its|a|an|all|both|each|every|there|we|they|step|item|taskmd" +
  "|owner|gate|evidence|prerequisite|no|none|nothing|neither)\\b)";
const CLAUSE_JOINER_RE = new RegExp(
  "(?:,?\\s*\\b(?:and|but|so|because|although|though|whereas|now that)\\b" +
    `|,\\s*(?:since|as|while|yet)\\b|\\s*:|\\s+[—–-])${NEW_SUBJECT}`,
  "gi"
);
const FINITE_VERB_RE =
  /\b(?:is|are|was|were|be|been|has|have|had|does|do|did|can|could|will|would|may|might|must|should|remains?|blocks|holds|stands|applies|needs|satisfies|satisfied|meets|met|recorded|present)\b|n['’]t\b/i;
/** A condition still running at a joiner also covers what follows it. */
const OPEN_CONDITION_RE = /\b(?:until|unless|before|if|once|whether)\b[^,]*$/i;
/** "With no other blockers, the gate …": the opening phrase negates nothing in the main clause. */
const OPENING_PHRASE_RE = new RegExp(
  `^\\W*(?:with|after|although|though|while|since|as|because)\\b[^,]*,${NEW_SUBJECT}`,
  "i"
);

/** Splits only after something that reads as a whole clause, so one subject keeps its verb. */
function clausesOfV1(text: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  for (const joiner of text.matchAll(CLAUSE_JOINER_RE)) {
    const head = text.slice(start, joiner.index);
    if (!FINITE_VERB_RE.test(head) || OPEN_CONDITION_RE.test(head)) continue;
    clauses.push(head);
    start = joiner.index + joiner[0].length;
  }
  clauses.push(text.slice(start));
  return clauses;
}

function clauseDeniesV1(clause: string): boolean {
  return MISSING_NOUN_RE.test(clause) || NEGATED_VERB_RE.test(clause.replace(OPENING_PHRASE_RE, ""));
}

/** Whether one piece says the gate is satisfied, with nothing in it denying or deferring that. */
function pieceSaysSatisfiedV1(piece: string): boolean {
  const text = piece
    // Its full stop would otherwise read as the end of a sentence.
    .replace(/`?task\.md`?/gi, "taskmd")
    .replace(/`/g, "")
    // Whether the step is built says nothing about the evidence.
    .replace(/(?:\bnot|n['’]t)\s+(?:yet\s+)?(?:been\s+)?(?:built|started)\b/gi, " built");
  const clauses = clausesOfV1(text);
  return (
    clauses.some(
      (clause) => SATISFIED_RE.test(clause) && !clauseDeniesV1(clause) && !CONDITIONAL_RE.test(clause)
    ) &&
    // Another clause denying part of the gate leaves the piece unclear.
    !clauses.some(
      (clause) => GATE_NOUN_RE.test(clause) && EVIDENCE_VERB_RE.test(clause) && clauseDeniesV1(clause)
    )
  );
}

/** A step the plan left out, with nothing of it still to build, has no gate to satisfy. */
function namesOnlyLeftOutStepsV1(line: string, planText: string | undefined): boolean {
  if (planText === undefined) return false;
  const cell = /^\s*\|\s*(\d+)\s*\|/.exec(line)?.[1];
  const steps = [...listStepNumbersNamedInTextV1(line).steps, ...(cell ? [Number(cell)] : [])];
  if (steps.length === 0) return false;
  const owners = listPlanItemStepOwnersV1(planText);
  return steps.every((step) => {
    const items = owners.filter((item) => item.stepNumber === step);
    return (
      items.every((item) => item.settled) &&
      items.some((item) => isChecklistItemAlreadyExcludedV1(planText, item.itemText))
    );
  });
}

/** Bold and italic marks, which would otherwise hide a "**not**". */
const EMPHASIS_RE = /\*+|(?<![A-Za-z0-9])_+|_+(?![A-Za-z0-9])/g;

function lineSaysSatisfiedV1(rawLine: string, planText: string | undefined): boolean {
  const line = rawLine.replace(EMPHASIS_RE, "");
  return (
    /task\.md|owner/i.test(line) &&
    !/\b(?:left out|excluded)\b/i.test(line) &&
    line.split(/(?<=[.!?])\s+|;|\|/).some(pieceSaysSatisfiedV1) &&
    !namesOnlyLeftOutStepsV1(line, planText)
  );
}

function stripBlockersBlock(review: string): string {
  return review.replace(BLOCKERS_BLOCK_RE, "");
}

function oneLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > 240 ? `${collapsed.slice(0, 237).trimEnd()}…` : collapsed;
}

/**
 * The latest review's verdict on the owner-evidence gate, or undefined when it says nothing
 * about one. An owner-evidence blocker still listed means "unmet"; a review sentence outside
 * the blockers block that says the evidence/prerequisite/gate is satisfied, with no such blocker
 * left, means "satisfied".
 */
export function readOwnerEvidenceVerdictV1(
  reviewContent: string,
  /** The plan of record, so a step it left out is never reported as satisfied. */
  planText?: string
): OwnerEvidenceVerdictV1 | undefined {
  const blockers = BLOCKERS_BLOCK_RE.exec(reviewContent)?.[1] ?? "";
  const unmetLine = blockers
    .split(/\r?\n/)
    .find((line) => line.trim().startsWith("-") && OWNER_EVIDENCE_BLOCKER_RE.test(line));
  if (unmetLine !== undefined) {
    return { state: "unmet", sourceText: oneLine(unmetLine.replace(/^\s*-\s*/, "")) };
  }
  const satisfiedLine = stripBlockersBlock(reviewContent)
    .split(/\r?\n/)
    .find((line) => lineSaysSatisfiedV1(line, planText));
  if (satisfiedLine !== undefined) {
    return { state: "satisfied", sourceText: oneLine(satisfiedLine.replace(/^\s*[-*>]\s*/, "")) };
  }
  return undefined;
}

/**
 * The block appended to a round's review text. Empty when the review has no verdict. A
 * "satisfied" verdict also tells the round the plan's gate wording is superseded.
 */
export function formatOwnerEvidenceVerdictForRoundV1(reviewContent: string, planText?: string): string {
  const verdict = readOwnerEvidenceVerdictV1(reviewContent, planText);
  if (verdict === undefined) return "";
  if (verdict.state === "unmet") {
    return (
      "\n\n## Owner-evidence verdict from the latest review\n\n" +
      `owner evidence: not yet satisfied — ${verdict.sourceText}\n`
    );
  }
  return (
    "\n\n## Owner-evidence verdict from the latest review\n\n" +
    `owner evidence: satisfied — ${verdict.sourceText}\n\n` +
    "The `## User Request` section above is the current `task.md`. Where the plan says `task.md` " +
    "currently has no such evidence, that wording is superseded by this verdict and by the current " +
    "`task.md`; do not treat the gate as unmet. Build the work the gate was holding back.\n"
  );
}

/** Round-summary phrasings that declare an owner-evidence gate unmet. */
const SUMMARY_DECLARES_UNMET_RE =
  /\b(?:task\.md\b[^.\n]{0,100}\b(?:still\s+)?(?:has|contains|records|names|lacks)\s+no\b|no\s+owner[- ](?:selected|recorded|supplied)\b|owner[- ]evidence\b[^.\n]{0,60}\b(?:is\s+)?(?:still\s+)?(?:missing|unmet|not\s+(?:recorded|present|satisfied)))/i;

export interface OwnerEvidenceContradictionV1 {
  readonly summaryText: string;
  readonly reviewVerdictText: string;
}

/**
 * The latest review marked the gate satisfied but the round's summary says it is unmet. Returns
 * undefined when the review has no "satisfied" verdict or the summary does not claim the opposite.
 */
export function detectOwnerEvidenceContradictionV1(
  reviewContent: string,
  roundSummary: string,
  planText?: string
): OwnerEvidenceContradictionV1 | undefined {
  const verdict = readOwnerEvidenceVerdictV1(reviewContent, planText);
  if (verdict?.state !== "satisfied") return undefined;
  const line = roundSummary.split(/\r?\n/).find((candidate) => SUMMARY_DECLARES_UNMET_RE.test(candidate));
  if (line === undefined) return undefined;
  return { summaryText: oneLine(line), reviewVerdictText: verdict.sourceText };
}

/** The one chat line for a contradiction. */
export function formatOwnerEvidenceContradictionLineV1(contradiction: OwnerEvidenceContradictionV1): string {
  return (
    "The round reported an owner-evidence gate as unmet, but the latest review found it satisfied. " +
    `Round: “${contradiction.summaryText}” Review: “${contradiction.reviewVerdictText}” ` +
    "This round is not counted as a stall; run the next stage action again and it will carry the review's verdict."
  );
}
