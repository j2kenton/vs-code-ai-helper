/**
 * bugs4 items 5 and 27: why a plan item is still open, as the "nothing more to
 * build" card states it. The card used to print "no reason given" for every item
 * the round did not name and call all of them items "the round could not build".
 * This classifier gives each item the reason the system actually has:
 *
 * - `refused-by-round`: the round itself said it could not build the item, and
 *   why. Only these items may be called "could not build".
 * - `awaiting-test-report`: the item requires tests, the round durably claimed it
 *   built, and no passing test report has been recorded, so the evidence rule
 *   withholds it. An item with no built signal is `not-reached` however
 *   test-dependent it is: nothing says the work exists. The remedy is an
 *   editing round that runs the tests, not hand-settling the checklist.
 * - `verified-by-review-no-report`: the latest review verified the item built,
 *   but the test-evidence rule (or an unticked box) still holds it back.
 * - `claimed-built`: the round reported the item built (it is not test-dependent), but it is not ticked or
 *   verified yet. Never shown as "not reached" (1.19.8 report item 4).
 * - `not-reached`: the round neither reported the item built nor unbuildable.
 *
 * Pure: no I/O. The test-evidence rule itself is not touched.
 */
import { isTestDependentChecklistItemV1, normalizeChecklistItemTextV1 } from "./implementationChecklist";
import { isPublishSettledItemV1 } from "./publishSettledItemV1";

export type OpenPlanItemCategoryV1 =
  | "refused-by-round"
  | "awaiting-test-report"
  | "verified-by-review-no-report"
  | "claimed-built"
  | "not-reached"
  /** f10 item 4: only Publish Checks can run this check. */
  | "waiting-for-publish";

export interface ClassifiedOpenPlanItemV1 {
  readonly itemText: string;
  readonly category: OpenPlanItemCategoryV1;
  /** True when the item requires tests (see `isTestDependentChecklistItemV1`). */
  readonly testDependent: boolean;
  /** One plain sentence; never empty, never "no reason given". */
  readonly reason: string;
}

export interface ClassifyOpenPlanItemInputV1 {
  readonly itemText: string;
  /** The reason the round gave for this item (empty when it named none). */
  readonly roundReason: string;
  /** Normalized item keys (see `normalizeChecklistItemTextV1`) the latest review verified complete. */
  readonly reviewVerifiedKeys?: ReadonlySet<string>;
  /**
   * Normalized item keys the round durably claimed built (a `planItemEvidence`
   * claim for the current plan revision). With a review verification, the only
   * built signal: without one a test-dependent item is not "waiting for a report".
   */
  readonly builtClaimedKeys?: ReadonlySet<string>;
}

const AWAITING_TEST_REPORT_REASON_V1 =
  "waiting for a passing test report: no editing round has recorded one for this item";
const VERIFIED_NO_REPORT_TEST_REASON_V1 =
  "verified built by the review; held back only because no passing test report is recorded";
const VERIFIED_NO_REPORT_REASON_V1 = "verified built by the review; not yet ticked";
const CLAIMED_BUILT_NOT_TICKED_REASON_V1 =
  "the round reported it built; not yet ticked or verified";
const NOT_REACHED_REASON_V1 = "not reached: the round did not report it built or unbuildable";

export function classifyOpenPlanItemV1(input: ClassifyOpenPlanItemInputV1): ClassifiedOpenPlanItemV1 {
  const roundReason = input.roundReason.trim();
  const testDependent = isTestDependentChecklistItemV1(input.itemText);
  // First, before the round's own reason: a round that "could not" run a Publish check is expected.
  if (isPublishSettledItemV1(input.itemText)) {
    return {
      itemText: input.itemText,
      category: "waiting-for-publish",
      testDependent,
      reason: "only Publish Checks can run this check; Publish settles it",
    };
  }
  if (roundReason.length > 0) {
    return {
      itemText: input.itemText,
      category: "refused-by-round",
      testDependent,
      reason: `the round said: ${roundReason}`,
    };
  }
  const reviewVerified = input.reviewVerifiedKeys?.has(normalizeChecklistItemTextV1(input.itemText)) === true;
  if (reviewVerified) {
    return {
      itemText: input.itemText,
      category: "verified-by-review-no-report",
      testDependent,
      reason: testDependent ? VERIFIED_NO_REPORT_TEST_REASON_V1 : VERIFIED_NO_REPORT_REASON_V1,
    };
  }
  const builtClaimed = input.builtClaimedKeys?.has(normalizeChecklistItemTextV1(input.itemText)) === true;
  if (testDependent && builtClaimed) {
    return {
      itemText: input.itemText,
      category: "awaiting-test-report",
      testDependent,
      reason: AWAITING_TEST_REPORT_REASON_V1,
    };
  }
  if (builtClaimed) {
    // 1.19.8 report item 4: an item the round reported built is never "not reached".
    return { itemText: input.itemText, category: "claimed-built", testDependent, reason: CLAIMED_BUILT_NOT_TICKED_REASON_V1 };
  }
  return { itemText: input.itemText, category: "not-reached", testDependent, reason: NOT_REACHED_REASON_V1 };
}

export function classifyOpenPlanItemsV1(
  items: readonly { readonly itemText: string; readonly reason: string }[],
  reviewVerifiedKeys?: ReadonlySet<string>,
  builtClaimedKeys?: ReadonlySet<string>
): ClassifiedOpenPlanItemV1[] {
  return items.map((item) =>
    classifyOpenPlanItemV1({
      itemText: item.itemText,
      roundReason: item.reason,
      ...(reviewVerifiedKeys ? { reviewVerifiedKeys } : {}),
      ...(builtClaimedKeys ? { builtClaimedKeys } : {}),
    })
  );
}

const CATEGORY_HEADINGS_V1: Readonly<Record<OpenPlanItemCategoryV1, string>> = {
  "refused-by-round": "The round could not build these",
  "awaiting-test-report": "Waiting for a passing test report",
  "verified-by-review-no-report": "Verified built by the review",
  "claimed-built": "Reported built by the round",
  "not-reached": "Not reached by the round",
  "waiting-for-publish": "Waiting for Publish Checks",
};

const CATEGORY_ORDER_V1: readonly OpenPlanItemCategoryV1[] = [
  "refused-by-round",
  "not-reached",
  "awaiting-test-report",
  "claimed-built",
  "verified-by-review-no-report",
  "waiting-for-publish",
];

/** The card's evidence block: items grouped by category, each with its own reason. */
export function formatClassifiedOpenPlanItemsV1(items: readonly ClassifiedOpenPlanItemV1[]): string {
  const sections: string[] = [];
  for (const category of CATEGORY_ORDER_V1) {
    const inCategory = items.filter((item) => item.category === category);
    if (inCategory.length === 0) continue;
    sections.push(
      `**${CATEGORY_HEADINGS_V1[category]} (${inCategory.length}):**\n` +
        inCategory.map((item) => `- ${item.itemText} — ${item.reason}`).join("\n")
    );
  }
  return sections.join("\n\n");
}

/**
 * True when every open item is held only by missing test evidence (or is
 * review-verified and held only by it), so the real recovery is an editing
 * round that runs the named tests. An item waiting for Publish Checks is never
 * counted as one: no editing round can produce its evidence.
 */
export function onlyMissingTestEvidenceV1(items: readonly ClassifiedOpenPlanItemV1[]): boolean {
  return (
    items.length > 0 &&
    items.every(
      (item) =>
        item.testDependent &&
        (item.category === "awaiting-test-report" || item.category === "verified-by-review-no-report")
    )
  );
}
