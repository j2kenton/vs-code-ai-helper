/**
 * Whether open decision cards are all that holds a stage: every blocker names one of them, so answering the cards
 * is the step that moves the task and the stop card should recommend nothing of its own.
 */

const OWNER_PLAN_DECISION_KEY_PREFIX_V1 = "ownerPlanDecision:";

/** The number of open cards the blockers name, or 0 when any blocker names none. */
export function countOpenCardsSettlingBlockersV1(
  blockerDescriptions: readonly string[],
  openDecisionKeys: readonly string[]
): number {
  const cards = openDecisionKeys
    .filter((key) => key.startsWith(OWNER_PLAN_DECISION_KEY_PREFIX_V1))
    .map((key) => key.slice(OWNER_PLAN_DECISION_KEY_PREFIX_V1.length));
  const named = new Set<string>();
  for (const description of blockerDescriptions) {
    const hits = cards.filter((id) =>
      new RegExp(`(?:^|[^\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i").test(description)
    );
    if (hits.length === 0) {
      return 0;
    }
    hits.forEach((id) => named.add(id));
  }
  return named.size;
}

export function describeAnswerCardsFirstV1(
  count: number,
  details?: { readonly cardNames?: readonly string[]; readonly nextPress?: string }
): string {
  const names = details?.cardNames ?? [];
  const named = names.length > 0 ? ` (${names.map((name) => `"${name}"`).join("; ")})` : "";
  const sentence =
    count === 1
      ? `Answer the open decision card${named} first; it settles these blockers`
      : `Answer the ${count} open decision cards${named} first; they settle these blockers`;
  return details?.nextPress ? `${sentence}, ${details.nextPress}.` : `${sentence}.`;
}
