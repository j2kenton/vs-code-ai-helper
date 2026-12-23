/**
 * bugs10 item 10: a task last saved by a newer Ensemble showed "needs recovery".
 *
 * The 1.19.0–1.19.7 pre-releases wrote eight fields that this (1.18-based) loader does not know, and the loader
 * refuses any unknown property while `ensembleProgressVersion` stays 1, so every task one of those versions touched
 * read as damaged. Before validation the loader now removes exactly these known newer-version fields from the
 * entries they appear in, and logs one line per task. Any OTHER unknown property still fails exactly as before; the
 * loader's unknown-property checks are not loosened in general.
 *
 * Mutates the freshly parsed document in place (the decoder owns it). Returns the names of the fields removed,
 * one per distinct field path, in a stable order.
 */

/** `roundLedger[]` entry fields written by 1.19.x. */
const NEWER_ROUND_LEDGER_FIELDS_V1 = ["fastForwardStampedV1", "fastForwardRunV1"] as const;
/** `roundLedger[].outcome` fields written by 1.19.x. */
const NEWER_ROUND_OUTCOME_FIELDS_V1 = ["processStartedAt", "processEndedAt", "attributedFiles"] as const;
/** `planItemEvidence[]` entry fields written by 1.19.x. */
const NEWER_PLAN_ITEM_EVIDENCE_FIELDS_V1 = ["itemContentHash", "itemOccurrence", "itemNested"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripFrom(entry: Record<string, unknown>, fields: readonly string[], prefix: string, removed: Set<string>): void {
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(entry, field)) {
      delete entry[field];
      removed.add(`${prefix}${field}`);
    }
  }
}

export function stripKnownNewerVersionFieldsV1(document: Record<string, unknown>): string[] {
  const removed = new Set<string>();
  const ledger = document["roundLedger"];
  if (Array.isArray(ledger)) {
    for (const entry of ledger) {
      if (!isRecord(entry)) {continue;}
      stripFrom(entry, NEWER_ROUND_LEDGER_FIELDS_V1, "roundLedger[].", removed);
      const outcome = entry["outcome"];
      if (isRecord(outcome)) {
        stripFrom(outcome, NEWER_ROUND_OUTCOME_FIELDS_V1, "roundLedger[].outcome.", removed);
      }
    }
  }
  const evidence = document["planItemEvidence"];
  if (Array.isArray(evidence)) {
    for (const entry of evidence) {
      if (!isRecord(entry)) {continue;}
      stripFrom(entry, NEWER_PLAN_ITEM_EVIDENCE_FIELDS_V1, "planItemEvidence[].", removed);
    }
  }
  return [...removed].sort();
}
