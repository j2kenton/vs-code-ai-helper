/**
 * Plan Part 14 (items 7a and 8): the decision of what to do after a
 * mid-round provider failure — park the stage durably and offer a scheduled
 * resume, or simply alert and stop — belongs to the failure CLASSIFIER, not
 * to a user-facing setting. The old three-value `FallbackStrategy`
 * (`switch-to-backup` / `pause-and-resume` / `alert-and-wait`) conflated two
 * different axes: whether to use the backup chain at all (now the sole job
 * of `FallbackStrategy`, see `modelFallback.ts`), and what to do about the
 * PRIMARY's own failure once no backup can be tried. This module is the
 * second axis: a pure function of what actually failed, never of a stored
 * preference.
 *
 * `describeMidRoundOutcomeV1` is the second half of item 8: the "Ensemble
 * withheld the automatic switch to this stage's backup model" explanation
 * used to be attached only inside the non-auth quota/outage branches of
 * `runnerRegistry.ts`'s cascade, so an authentication failure that changed
 * files and then failed left the user with no explanation at all for why no
 * backup was tried — see the item 8 write-up ("Same guard, same trigger...
 * and only one path says so"). The guard is what withholds the switch; every
 * failure kind that guard applies to must carry the same sentence.
 *
 * Review completion blocker (2026-09-01): `chooseStopBehaviourV1` was
 * previously called in only ONE place in `runnerRegistry.ts` — the final
 * explanation fallthrough — where its output selected explanation TEXT but
 * controlled no actual behaviour. The durable `quotaParkRecord` write and the
 * "Rerun after reset" scheduled-resume offer were decided by separate, ad hoc
 * conditions in the withheld-cascade branch above it, which never called this
 * function at all. That made this module a description of a policy rather
 * than the policy itself. Both of those call sites now compute their
 * `MidRoundStopBehaviourV1` through `chooseStopBehaviourV1` and act on ITS
 * result — see the two `stopBehaviour ===` checks in `runnerRegistry.ts`
 * around the withheld-cascade branch — so this is the single place that
 * decides, for any mid-round failure, whether to durably park (and whether a
 * reset is near enough to schedule an automatic resume for) or merely alert.
 */

export type MidRoundFailureKindV1 =
  | "quota"
  | "temporarily-unavailable"
  | "model-entitlement"
  | "payment-required"
  | "generic"
  | undefined;

export interface MidRoundFailureClassificationV1 {
  readonly failureKind: MidRoundFailureKindV1;
  /**
   * Structural authentication verdict (`result.authFailure === true` OR a
   * match against `isAuthenticationFailure`) — independent of `failureKind`,
   * since a message can classify as e.g. "temporarily-unavailable" by its
   * "try again later" wording while ALSO being an auth failure by its "403 /
   * sign in" wording (the exact wf10 run 042 case item 8 is built from).
   */
  readonly authFailure: boolean;
  /**
   * A known, NEAR provider-reported reset instant (ISO string), when this
   * exact failure carries one — the caller resolves this the same way
   * `runnerRegistry.ts`'s withheld-cascade branch already did before this
   * fix (`parseQuotaResetV1` on this failure's own message, falling back to
   * the session/ledger-observed reset, then narrowed by
   * `isQuotaResetBeyondThresholdV1`). `undefined` covers both "no reset
   * could be determined at all" and "a reset is known but far enough off
   * that scheduling an automatic resume for it is not worthwhile" — both
   * collapse to the same non-scheduled park outcome (`"park"`) below, since
   * neither is a near-term promise worth automating a resume for. Omit this
   * field entirely (rather than passing `undefined`) at a call site that has
   * no reset information available at all — the two are equivalent, but an
   * explicit `undefined` documents "resets were considered and none apply
   * here" versus a caller that never attempted to parse one.
   */
  readonly knownNearResetAt?: string | undefined;
}

/**
 * `"park-and-schedule"` — a durable, recoverable block with a KNOWN, NEAR
 * reset time: record it (`quotaParkRecord`) so the task tree/status bar can
 * say so, AND offer a scheduled automatic resume at that instant.
 *
 * `"park"` — the same durable, recoverable block (quota/model-entitlement),
 * but with no near reset time to schedule against — either no reset could be
 * parsed at all, or the provider-reported reset is far enough off that an
 * automatic resume is not worth arming. Still recorded as `quotaParkRecord`
 * (the record's own `resetAt` is optional; downstream consumers such as
 * `reviewActions.ts`'s "Wait for reset" option already render the
 * no-known-reset case correctly), just with no scheduled-resume offer.
 *
 * `"alert-and-stop"` — an authentication/sign-in failure. Nothing about it
 * resolves itself with time, so there is nothing to park or schedule; the
 * user must act (sign in again) before any retry — automatic or manual —
 * can succeed.
 *
 * `"alert"` — anything else cascade-relevant (`temporarily-unavailable`
 * outages with no quota semantics, or a `generic` failure). Reported, not
 * tracked as a durable block.
 */
export type MidRoundStopBehaviourV1 = "park-and-schedule" | "park" | "alert-and-stop" | "alert";

export function chooseStopBehaviourV1(
  classification: MidRoundFailureClassificationV1
): MidRoundStopBehaviourV1 {
  if (classification.authFailure) {
    return "alert-and-stop";
  }
  if (
    classification.failureKind === "quota" ||
    classification.failureKind === "model-entitlement"
  ) {
    return classification.knownNearResetAt !== undefined ? "park-and-schedule" : "park";
  }
  return "alert";
}

/**
 * The six situations in which a mid-round failure ends without a backup
 * having actually been dispatched, and therefore needs an explanation of why.
 * `cascadeWithheldDirtyTree` / `noBackupConfigured` / `treeStateUnknown`
 * reproduce the exact wording `runnerRegistry.ts` already showed for the
 * non-auth case (unifying three inline template strings into one place);
 * `authFailureBackupWithheld` is the previously-missing case.
 *
 * `neverSwitchConfigured` is distinct from `noBackupConfigured`: the latter
 * means there is nothing usable to switch to (empty/unresolvable chain under
 * a `switch-to-backup` strategy); the former means a usable chain exists but
 * the stage's own setting says never to use it. Rendering both as "no backup
 * model is configured" would be false for a `never-switch` stage that DOES
 * have backups configured (plan Part 14 item 7/8 review finding).
 *
 * `notCascadeEligible` is a second, previously-missing case (review
 * completion blocker, 2026-09-01, round 2): a `"generic"` (or otherwise
 * unclassified) failure never enters a cascade at all, on a clean OR dirty
 * tree, regardless of whether a backup chain is configured — the caller's own
 * `isCascadeEligibleFailureKind` gate excludes it before any chain/tree check
 * runs. That is a materially different reason than any of the other five
 * (none of which apply — a chain may well be configured, `switch-to-backup`
 * may well be the strategy, and the tree state may well be known) and needs
 * its own explanation rather than silently returning the primary's raw,
 * unexplained error.
 *
 * Review completion blocker (2026-09-01, round 3): the branch above omitted
 * the item 8 guard sentence — "this round changed N file(s), so the switch
 * was withheld" — for a dirty tree, on the reasoning that a non-cascade-
 * eligible failure kind never attempts a backup regardless of tree state, so
 * the tree state seemed irrelevant. Item 8's rule is not "explain the guard
 * only when the guard is the OPERATIVE reason" — it is "any round that
 * changed files and then failed for any reason should carry the same
 * sentence" (plan item 8, verbatim). A dirty-tree `notCascadeEligible`
 * failure changed files and then failed, so it carries the sentence too,
 * alongside (not instead of) the failure-kind reason, exactly as
 * `authFailureBackupWithheld` already does for the auth case.
 *
 * `handedToBackup` (Part 15 / item 7b, review completion blocker 2026-09-01)
 * is the seventh case, and the one where the switch is NOT withheld: a
 * cascade-eligible dirty-tree failure with a usable backup available no
 * longer stops here — `runnerRegistry.ts` quarantines the primary's edits,
 * terminalizes the source round with a continuation owed, and hands the work
 * to the backup as a fresh, bounded `inspect-and-complete` continuation round
 * rather than invoking it inline against the tree the primary already
 * edited. `cascadeWithheldDirtyTree` remains the outcome only when no usable
 * backup exists for the hand-off (or the stage is `never-switch`, excluded
 * from reaching this branch at all).
 */
export interface BackupAttemptRecordV1 {
  /** Display label, e.g. "Copilot claude-sonnet-5.5". */
  readonly label: string;
  readonly outcome: "tried-and-failed" | "held-back" | "disabled";
  /** True for the stage's primary (configured or effective), which is not a backup. */
  readonly isPrimary?: boolean;
  /** The backup's own error, or the reason it was held back. */
  readonly reason: string;
  /** When the model's limit lifts, for a model skipped because it was already known to be limited. */
  readonly resetAt?: string;
}

/**
 * What a run file says a round's outcome was: its summary, else its error. When every model failed,
 * a partial summary must not hide which models failed, and why.
 */
export function describeRunLogResultBodyV1(result: {
  readonly status: string;
  readonly summary?: string;
  readonly errorMessage?: string;
  readonly chainEndingErrorV1?: string;
  readonly chainAttemptsV1?: readonly unknown[];
}): string {
  const body = result.summary ?? result.errorMessage ?? "";
  return result.status === "failed" && result.summary !== undefined && result.errorMessage !== undefined &&
    (result.chainEndingErrorV1 !== undefined || (result.chainAttemptsV1?.length ?? 0) > 1)
    ? `${body}\n\n${result.errorMessage ?? ""}`
    : body;
}

/** f10 item 2: one model's known limit reset. */
export interface ChainResetV1 {
  readonly label: string;
  readonly resetAt: string;
  /** The provider's own message, read for the time zone it named. */
  readonly reason?: string;
  /** Beyond the "near" threshold: waiting is not the advice. */
  readonly far: boolean;
}

/** A reset as "11:00", with the date when it is not today, in the zone the provider named. */
export function formatResetClockV1(resetAtIso: string, now: Date, reason?: string): string {
  const at = new Date(resetAtIso);
  if (Number.isNaN(at.getTime())) return resetAtIso;
  const named = /\(([A-Za-z_]+\/[A-Za-z0-9_+\-/]+)\)/.exec(reason ?? "")?.[1];
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let zone = named ?? local;
  let day: Intl.DateTimeFormat;
  try {
    day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: zone });
  } catch {
    zone = local;
    day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: zone });
  }
  const time = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: zone,
  }).format(at);
  const date = day.format(at) === day.format(now) ? "" : ` on ${day.format(at)}`;
  return `${time}${zone === local ? "" : ` (${zone})`}${date}`;
}

/** "Claude Code's limit resets at 11:00; run it again after that." One sentence per model, each once. */
export function describeChainResetsV1(resets: readonly ChainResetV1[], now: Date): string {
  const seen = new Set<string>();
  return resets
    .filter((reset) => {
      if (seen.has(reset.label)) return false;
      seen.add(reset.label);
      return true;
    })
    .map(
      (reset) =>
        `${reset.label.replace(/ CLI$/, "")}'s limit resets at ${formatResetClockV1(reset.resetAt, now, reset.reason)}; ` +
        (reset.far ? "switch the stage's model before rerunning rather than waiting." : "run it again after that.")
    )
    .join(" ");
}

/**
 * f10 item 2: what happened to the first model, in words that match the kind of failure. Only a
 * quota or payment failure is called a usage limit; an unrecognised error is shown as written.
 */
function firstFailureSentenceV1(
  providerLabel: string,
  errorMessage: string | undefined,
  outcome: { readonly failureKind?: MidRoundFailureKindV1; readonly capacity?: boolean; readonly signInFailed?: boolean }
): string {
  const tail = errorMessage ? `: ${errorMessage.replace(/\s*\.\s*$/, "")}` : "";
  if (outcome.capacity) {
    return `${providerLabel}: the model was at capacity (a temporary overload at OpenAI)${tail}`;
  }
  if (outcome.signInFailed) return `${providerLabel} could not sign in${tail}`;
  switch (outcome.failureKind) {
    case "quota":
    case "payment-required":
      return `${providerLabel} hit a usage limit${tail}`;
    case "temporarily-unavailable":
      return `${providerLabel} was unavailable (an outage or a timeout)${tail}`;
    case "model-entitlement":
      return `${providerLabel} can't use this model with this account${tail}`;
    default:
      if (!errorMessage) return `${providerLabel} failed`;
      return errorMessage.startsWith(`${providerLabel} failed`)
        ? errorMessage.replace(/\s*\.\s*$/, "")
        : `${providerLabel} failed${tail}`;
  }
}

/** The closing advice of an all-failed message whose chain needs a sign-in (`signInTo`). */
export const CHAIN_SIGN_IN_ADVICE_V1 = /Sign in to .+? again, then rerun this stage\./;

export type MidRoundStopOutcomeV1 =
  | {
      readonly kind: "cascadeWithheldDirtyTree";
      readonly limitLabel: string;
      readonly filesChangedCount: number;
      readonly remedyText: string;
      readonly affectedStagesClause: string;
      /**
       * RC4 item 1: label of the first enabled backup this withheld switch
       * held back (whatever its provider kind), so the message can say which
       * backup exists and how to use it.
       */
      readonly heldBackBackupLabel?: string;
      /** Human name of the stage action to run again, e.g. "Apply Review". */
      readonly rerunActionLabel?: string;
      /** All models in the chain with their respective outcomes. */
      readonly backups?: readonly BackupAttemptRecordV1[];
    }
  | {
      /**
       * RC4 item 1: the clean-tree cascade found backups configured for this
       * stage, but none rescued the round. `backups` is one record per
       * configured backup with the reason it did not.
       */
      readonly kind: "backupsExhausted";
      readonly backups: readonly BackupAttemptRecordV1[];
      readonly remedyText: string;
      /** The failure was a provider "at capacity" reply, not a usage limit. */
      readonly capacity?: boolean;
      /** f10 item 2: the first model's kind of failure; decides how it is described. */
      readonly failureKind?: MidRoundFailureKindV1;
      /** The first model's own failure was a sign-in failure. */
      readonly signInFailed?: boolean;
      /** Set when the run needs a sign-in: the provider to sign in to again. */
      readonly signInTo?: string;
    }
  | {
      readonly kind: "handedToBackup";
      readonly limitLabel: string;
      readonly filesChangedCount: number;
      readonly backupLabel: string;
    }
  | {
      readonly kind: "notCascadeEligible";
      readonly failureKind: MidRoundFailureKindV1;
      readonly dirtyTree: boolean;
      readonly filesChangedCount?: number;
    }
  | {
      readonly kind: "noBackupConfigured";
      readonly failureKind: MidRoundFailureKindV1;
      readonly capacity?: boolean;
    }
  | {
      readonly kind: "neverSwitchConfigured";
      readonly failureKind: MidRoundFailureKindV1;
      readonly capacity?: boolean;
    }
  | {
      readonly kind: "treeStateUnknown";
      readonly failureKind: MidRoundFailureKindV1;
      readonly capacity?: boolean;
    }
  | {
      readonly kind: "authFailureBackupWithheld";
      readonly dirtyTree: boolean;
      readonly filesChangedCount?: number;
      readonly backups?: readonly BackupAttemptRecordV1[];
    };

/** "X hit a quota failure" — or, for a provider overload, the capacity wording. */
function hitDescriptionV1(
  providerLabel: string,
  outcome: { readonly failureKind: MidRoundFailureKindV1; readonly capacity?: boolean }
): string {
  return outcome.capacity
    ? `${providerLabel}: the model was at capacity (a temporary overload at OpenAI)`
    : `${providerLabel} hit ${outcome.failureKind ?? "a"} failure`;
}

function normalizedReasonV1(text: string): string {
  return text.replace(/\s+/g, " ").replace(/[.\s]+$/, "").trim().toLowerCase();
}

/**
 * bugs3 Step 11: the records worth listing after the headline error. The model
 * that just ran is the one the headline describes, so exactly ONE "tried and
 * failed" record for it (its label is the headline's provider label, or extends
 * it with the model name, and it carries the same failure) is not a second
 * attempt and is dropped. Every other attempted model keeps its own record and
 * reason, even when it failed with the same wording, and the same label and
 * outcome is never listed twice. Without this the one error was printed twice
 * and the model that had just run was named as a backup.
 */
export function distinctBackupRecordsV1(
  backups: readonly BackupAttemptRecordV1[] | undefined,
  headlineError: string | undefined,
  headlineLabel?: string,
  headlineModelLabel?: string
): readonly BackupAttemptRecordV1[] {
  const headline = headlineError ? normalizedReasonV1(headlineError) : "";
  const label = headlineLabel?.trim().toLowerCase() ?? "";
  const modelLabel = headlineModelLabel?.trim().toLowerCase() ?? "";
  const list = backups ?? [];
  const labelOf = (backup: BackupAttemptRecordV1): string => backup.label.trim().toLowerCase();
  const repeatsHeadline = (backup: BackupAttemptRecordV1): boolean => {
    if (backup.outcome !== "tried-and-failed" || headline.length === 0) {
      return false;
    }
    const reason = normalizedReasonV1(backup.reason);
    if (reason.length === 0 || !(headline.includes(reason) || reason.includes(headline))) {
      return false;
    }
    if (modelLabel.length > 0) {
      // The caller knows which model produced the headline: only that model's
      // record is the headline again. A different model of the same provider
      // that failed with the same wording is a distinct attempt.
      return labelOf(backup) === modelLabel;
    }
    return label.length === 0 || labelOf(backup) === label || labelOf(backup).startsWith(`${label} `);
  };
  const exact = label.length > 0 ? list.findIndex((b) => repeatsHeadline(b) && labelOf(b) === label) : -1;
  const headlineIndex = exact >= 0 ? exact : list.findIndex(repeatsHeadline);
  const seen = new Set<string>();
  const kept: BackupAttemptRecordV1[] = [];
  list.forEach((backup, index) => {
    if (index === headlineIndex) {
      return;
    }
    const key = `${backup.label}\u0000${backup.outcome}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    kept.push(backup);
  });
  return kept;
}

/**
 * One model the chain actually tried (or skipped), with its own outcome (bugs4 item 31/62). The
 * structured counterpart of the "was tried and failed" sentences, so a card lists the primary and
 * every backup from data instead of parsing the failure text back apart.
 */
export interface ChainAttemptV1 {
  readonly label: string;
  readonly isPrimary: boolean;
  readonly outcome: "tried-and-failed" | "held-back" | "disabled";
  readonly reason: string;
}

/**
 * The primary-inclusive attempt list in order: the headline attempt first (the primary, whose own
 * failure is the error message), then each distinct backup record. The same model is never listed
 * twice, even when the headline and a record name it differently ("Codex" vs "Codex gpt-6.1…").
 */
export function buildChainAttemptListV1(
  primaryProviderLabel: string,
  headlineModelLabel: string | undefined,
  headlineError: string | undefined,
  backups: readonly BackupAttemptRecordV1[] | undefined
): readonly ChainAttemptV1[] {
  const records = distinctBackupRecordsV1(backups, headlineError, primaryProviderLabel, headlineModelLabel);
  const primaryRecord = records.find((record) => record.isPrimary === true);
  const attempts: ChainAttemptV1[] = [];
  const keyOf = (label: string): string => label.trim().toLowerCase();
  const headlineLabel = (headlineModelLabel ?? primaryProviderLabel).trim();
  // A primary record with another model's name means the headline model was not the primary
  // (a remembered backup ran and the primary was skipped): both are listed.
  const headlineIsAnotherModel =
    primaryRecord !== undefined &&
    headlineModelLabel !== undefined &&
    keyOf(primaryRecord.label) !== keyOf(headlineModelLabel);
  if (headlineLabel.length > 0 && (primaryRecord === undefined || headlineIsAnotherModel)) {
    attempts.push({
      label: headlineLabel,
      isPrimary: primaryRecord === undefined,
      outcome: "tried-and-failed",
      reason: headlineError?.trim() ?? "",
    });
  }
  const seen = new Set(attempts.map((attempt) => keyOf(attempt.label)));
  for (const record of records) {
    const key = keyOf(record.label);
    if (seen.has(key)) continue;
    seen.add(key);
    attempts.push({
      label: record.label,
      isPrimary: record.isPrimary === true,
      outcome: record.outcome,
      reason: record.reason,
    });
  }
  return attempts;
}

function describeBackupRecordV1(backup: BackupAttemptRecordV1): string {
  const subject = backup.isPrimary ? `The stage's primary ${backup.label}` : `Backup ${backup.label}`;
  return backup.outcome === "tried-and-failed"
    ? `${subject} was tried and failed: ${backup.reason}.`
    : backup.outcome === "disabled"
      ? `${subject} is disabled in the stage's chain; enable it to use it here.`
      : `${subject} was held back: ${backup.reason}.`;
}

export function describeMidRoundOutcomeV1(
  primaryProviderLabel: string,
  errorMessage: string | undefined,
  outcome: MidRoundStopOutcomeV1,
  headlineModelLabel?: string
): string {
  switch (outcome.kind) {
    case "cascadeWithheldDirtyTree": {
      const listed = distinctBackupRecordsV1(outcome.backups, errorMessage, primaryProviderLabel, headlineModelLabel);
      const backupDetails = listed.length > 0 ? " " + listed.map(describeBackupRecordV1).join(" ") : "";
      return (
        `Hit ${outcome.limitLabel} on ${primaryProviderLabel}` +
        (errorMessage ? ` (${errorMessage})` : "") +
        `. This round already changed ${outcome.filesChangedCount} file(s), so Ensemble withheld the ` +
        "automatic switch to this stage's backup model — switching mid-round on a dirty working tree " +
        `risks mixing two models' edits in one round. ${outcome.remedyText}${outcome.affectedStagesClause}` +
        (outcome.heldBackBackupLabel
          ? ` Backup ${outcome.heldBackBackupLabel} was held back because this round already changed ` +
            `${outcome.filesChangedCount} file(s). Once the tree is settled, run ` +
            `${outcome.rerunActionLabel ?? "this stage's action"} again: Ensemble will use ` +
            `${outcome.heldBackBackupLabel} if ${primaryProviderLabel} is still limited.`
          : "") +
        backupDetails
      );
    }
    case "backupsExhausted":
      return (
        firstFailureSentenceV1(primaryProviderLabel, errorMessage, outcome) +
        ". " +
        distinctBackupRecordsV1(outcome.backups, errorMessage, primaryProviderLabel, headlineModelLabel).map(describeBackupRecordV1).join(" ") +
        ` ${outcome.remedyText}` +
        (outcome.signInTo ? ` Sign in to ${outcome.signInTo} again, then rerun this stage.` : "")
      );
    case "handedToBackup":
      return (
        `Hit ${outcome.limitLabel} on ${primaryProviderLabel}` +
        (errorMessage ? ` (${errorMessage})` : "") +
        `. This round already changed ${outcome.filesChangedCount} file(s), so Ensemble handed the work ` +
        `to ${outcome.backupLabel} in inspect-and-complete mode — the primary's own edits are kept and ` +
        "quarantined, and the backup inspects what landed and finishes the round from there, rather than " +
        "starting over on a half-edited tree."
      );
    case "notCascadeEligible":
      return (
        `${primaryProviderLabel} hit ${outcome.failureKind ?? "a"} failure` +
        (errorMessage ? ` (${errorMessage})` : "") +
        ". Ensemble does not automatically retry this kind of failure against a backup model — it is " +
        "not a quota, rate-limit, outage or entitlement block that switching models would be expected " +
        "to resolve." +
        (outcome.dirtyTree
          ? ` This round already changed ${outcome.filesChangedCount ?? 0} file(s), so Ensemble ` +
            "withheld the automatic switch to this stage's backup model — switching mid-round on a " +
            "dirty working tree risks mixing two models' edits in one round, though a backup would " +
            "never have been tried for this failure kind regardless of the working tree state. Rerun " +
            "this stage to retry with the same model, or switch the stage's model before rerunning."
          : " Rerun this stage to retry with the same model, or switch the stage's model before " +
            "rerunning.")
      );
    case "noBackupConfigured":
      return (
        `${hitDescriptionV1(primaryProviderLabel, outcome)}; no backup model is ` +
        "configured for this stage/chain, so no automatic fallback was attempted."
      );
    case "neverSwitchConfigured":
      return (
        `${hitDescriptionV1(primaryProviderLabel, outcome)}. This stage's fallback ` +
        "setting is Never switch, so the backup model was withheld even though one is configured " +
        "— set it to Fall back to backup models to allow a switch, or rerun this stage to retry " +
        "with the same model."
      );
    case "treeStateUnknown":
      return (
        `${hitDescriptionV1(primaryProviderLabel, outcome)} with the working ` +
        "tree state unknown (git unavailable or not a repository); Ensemble withheld the " +
        "automatic switch to this stage's backup model because a dirty-vs-clean tree could " +
        "not be confirmed."
      );
    case "authFailureBackupWithheld": {
      const listed = distinctBackupRecordsV1(outcome.backups, errorMessage, primaryProviderLabel, headlineModelLabel);
      const backupDetails = listed.length > 0 ? " " + listed.map(describeBackupRecordV1).join(" ") : "";
      return (outcome.dirtyTree
        ? `Hit an authentication failure on ${primaryProviderLabel}` +
            (errorMessage ? ` (${errorMessage})` : "") +
            `. This round already changed ${outcome.filesChangedCount ?? 0} file(s), so Ensemble ` +
            "withheld the automatic switch to this stage's backup model — switching mid-round on a " +
            "dirty working tree risks mixing two models' edits in one round, and an authentication " +
            "failure is never auto-retried against a different model regardless of the working tree " +
            "state. Sign in again, then rerun this stage."
        : `Hit an authentication failure on ${primaryProviderLabel}` +
            (errorMessage ? ` (${errorMessage})` : "") +
            ". Ensemble does not automatically switch to a backup model on an authentication failure " +
            "— a different model would not resolve a sign-in problem with this account. Sign in " +
            "again, then rerun this stage.") + backupDetails;
    }
  }
}
