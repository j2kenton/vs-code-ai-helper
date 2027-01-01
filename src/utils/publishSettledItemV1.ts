/**
 * f10 item 4: plan items only Publish Checks can settle, and when a stop card may recommend moving on
 * because of them. Changes only wording and recommendations, never what counts as settled.
 *
 * Pure: no vscode, no I/O.
 */
import {
  listProvisionalTickedItemsV1,
  listUncheckedChecklistItemTextsV1,
  unescapeChecklistItemTextV1,
  type OwnerDecisionRowV1,
} from "./implementationChecklist";

/** A plan item that only asks for a check to be run or confirmed, rather than for code to be built. */
const VERIFICATION_ITEM_RE =
  /^(?:step\s+\d+\s*[:—–-]\s*|\d+\.\s*)?(?:\*\*[^*]+\*\*\s*)?(?:verify|confirm|check\s+(?:that|whether)|manually|run\s+(?:the\s+)?(?:full\s+|unit\s+|targeted\s+)?(?:tests?|suite|lint|type[- ]?check|check-types|verify)|owner\s+check|inspect\s+(?:the\s+)?(?:effective|live))\b|verified by publish checks/i;

export function isVerificationChecklistItemV1(itemText: string): boolean {
  return VERIFICATION_ITEM_RE.test(itemText.trim());
}

/** Labels a checklist line may lead with before what it asks. */
const LEAD_LABEL_RE = /^(?:(?:step\s+\d+\s*[:—–-]|\d+\.|[A-Z]\d+\.)\s*)?(?:\*\*[^*]+\*\*\s*)?/i;
const ASKS_TO_CONFIRM_RE = /^(?:verify|verified by|confirm|check\s+(?:that|whether|the))\b/i;
const ABOUT_A_CHECK_RUN_RE =
  /\b(?:check run|checks? (?:run|pass(?:es|ed)?)|test suite|unit tests?|tests?|lint|type[- ]?check|check-types)\b|\b(?:pnpm|npm|yarn) (?:run )?(?:verify|test|lint|check)/i;
const NAMES_PUBLISH_RE = /publish-review\.md|\bpublish checks\b/i;
/** Work to be built, looked for outside quoted names and commands. */
const ASKS_FOR_WORK_RE =
  /\b(?:add|create|write|implement|build|update|change|edit|remove|delete|rename|move|fix|refactor|introduce|extend|make|wire|copy|record)\b|\b(?:tests?|files?|code)\b[^.;]*\bexist(?:s)?\b/i;
/** A check a person carries out is not one Publish Checks runs. */
const BY_HAND_RE = /\b(?:manually|by hand|installed build|dev ?box|your (?:machine|project|account))\b/i;

/**
 * True only for an item that (a) asks to confirm something, (b) is about a check run, and (c) names
 * `publish-review.md` or Publish Checks. Anything that also asks for work, and anything unclear, is not.
 */
export function isPublishSettledItemV1(itemText: string): boolean {
  const text = unescapeChecklistItemTextV1(itemText).trim().replace(LEAD_LABEL_RE, "");
  const unquoted = text.replace(/`[^`]*`|"[^"]*"|(?<!\w)'[^']*'(?!\w)/g, " ");
  return (
    ASKS_TO_CONFIRM_RE.test(text) &&
    ABOUT_A_CHECK_RUN_RE.test(text) &&
    NAMES_PUBLISH_RE.test(text) &&
    !ASKS_FOR_WORK_RE.test(unquoted) &&
    !BY_HAND_RE.test(unquoted)
  );
}

export interface PublishMoveOnAssessmentV1 {
  /** Open items only Publish can settle. */
  readonly publishItems: readonly string[];
  /** Open items that ask for work to be built. */
  readonly buildItems: readonly string[];
  /** Open checks that are not Publish's alone. */
  readonly otherChecks: readonly string[];
  /** Ticked items still unverified. */
  readonly unverified: readonly string[];
}

export function assessOpenItemsForMoveOnV1(
  openItems: readonly string[],
  unverified: readonly string[] = []
): PublishMoveOnAssessmentV1 {
  const publishItems: string[] = [];
  const buildItems: string[] = [];
  const otherChecks: string[] = [];
  for (const item of openItems) {
    if (isPublishSettledItemV1(item)) publishItems.push(item);
    else if (isVerificationChecklistItemV1(item)) otherChecks.push(item);
    else buildItems.push(item);
  }
  return { publishItems, buildItems, otherChecks, unverified };
}

export function assessPlanForMoveOnV1(
  planOfRecord: string,
  itemEvidence: Parameters<typeof listProvisionalTickedItemsV1>[1] = [],
  ownerDecisions: readonly OwnerDecisionRowV1[] = []
): PublishMoveOnAssessmentV1 {
  return assessOpenItemsForMoveOnV1(
    listUncheckedChecklistItemTextsV1(planOfRecord, Number.MAX_SAFE_INTEGER).items,
    listProvisionalTickedItemsV1(planOfRecord, itemEvidence, ownerDecisions).map((item) => item.text)
  );
}

/** At least one open item, every one only Publish's, and nothing ticked left unverified. */
export function isPublishOnlyMoveOnV1(assessment: PublishMoveOnAssessmentV1): boolean {
  return (
    assessment.publishItems.length > 0 &&
    assessment.buildItems.length === 0 &&
    assessment.otherChecks.length === 0 &&
    assessment.unverified.length === 0
  );
}

export function describePublishSettlesItemsV1(items: readonly string[]): string {
  const named = items.map((item) => `"${unescapeChecklistItemTextV1(item)}"`).join("; ");
  return `Only Publish Checks can run what is left, so no round here can settle it. Publish settles ${
    items.length === 1 ? "it" : "them"
  }: ${named}.`;
}
