/**
 * f10 item 4: which stop cards replace which. A newer card withdraws the older ones for the same stop,
 * only after the newer card has been posted, and never a card holding the task paused in favour of one
 * that is not.
 */
import type { TaskStage } from "../types/taskProgress";
import type { ChatTarget } from "../views/chatView";
import type { WorkflowDecisionV1 } from "../types/workflowDecisionV1";
import { OPEN_PLAN_ITEMS_DECISION_KEY_V1 } from "./openItemsCardStalenessV1";
import { listPendingWorkflowDecisionsForTaskV1, withdrawWorkflowDecisionsByKeyV1 } from "./workflowDecisionDispatchV1";

export const LATCH_CLEARED_OFFER_KEY_V1 = "chatActionOffer:resumeAndApplyCurrentStageAction";
export const LATCHED_OPEN_ITEMS_KEY_V1 = "latchedCleanReviewOpenItems";
const LATCH_CLEARED_OPENING_V1 = "The plan checklist is no longer flagged unreliable";

/** The "flag cleared, resume" offer, told apart from the other offers that share its key. */
export function isLatchClearedOfferV1(decision: { readonly whatHappened: string }): boolean {
  return decision.whatHappened.startsWith(LATCH_CLEARED_OPENING_V1);
}

function isBreakerCardV1(decision: Pick<WorkflowDecisionV1, "decisionKey" | "whatHappened">): boolean {
  return decision.decisionKey.startsWith("reviewEscalation:") && /no-progress breaker/i.test(decision.whatHappened);
}

/** Is a latched-review, breaker or open-items card open for this stage? */
export function hasOpenStopCardForStageV1(taskCanonicalId: string, stage: TaskStage): boolean {
  return listPendingWorkflowDecisionsForTaskV1(taskCanonicalId).some(
    (decision) =>
      decision.stage === stage &&
      (decision.decisionKey === LATCHED_OPEN_ITEMS_KEY_V1 ||
        decision.decisionKey === OPEN_PLAN_ITEMS_DECISION_KEY_V1 ||
        isBreakerCardV1(decision))
  );
}

type StopCardTargetV1 = Pick<ChatTarget, "taskFolderPath" | "canonicalId">;

export async function withdrawLatchClearedOfferV1(target: StopCardTargetV1, reason: string): Promise<void> {
  await withdrawWorkflowDecisionsByKeyV1(target, LATCH_CLEARED_OFFER_KEY_V1, reason, isLatchClearedOfferV1).catch(
    () => undefined
  );
}

/**
 * Call once `posted` is in the chat. `publishOnly` is true when every open item is one only
 * Publish can settle; only then do the open-items card and the others replace each other.
 */
export async function withdrawOlderStopCardsV1(
  target: StopCardTargetV1,
  posted: "latched" | "breaker" | "openItems",
  publishOnly: boolean
): Promise<void> {
  const reason = "a newer card for the same stop replaces this one";
  const withdraw = (key: string): Promise<void> =>
    withdrawWorkflowDecisionsByKeyV1(target, key, reason).catch(() => undefined);
  if (posted === "latched") {
    await withdrawLatchClearedOfferV1(target, reason);
    if (publishOnly) await withdraw(OPEN_PLAN_ITEMS_DECISION_KEY_V1);
    return;
  }
  if (posted === "breaker") {
    await withdrawLatchClearedOfferV1(target, reason);
    await withdraw(LATCHED_OPEN_ITEMS_KEY_V1);
    if (publishOnly) await withdraw(OPEN_PLAN_ITEMS_DECISION_KEY_V1);
    return;
  }
  // The open-items card. The breaker card holds the task paused, so it is never withdrawn for this one.
  if (publishOnly) await withdraw(LATCHED_OPEN_ITEMS_KEY_V1);
}

/** A breaker card already open for this stop replaces a later card about the same Publish-only items. */
export function hasOpenBreakerCardV1(taskCanonicalId: string, stage: TaskStage): boolean {
  return listPendingWorkflowDecisionsForTaskV1(taskCanonicalId).some(
    (decision) => decision.stage === stage && isBreakerCardV1(decision)
  );
}
