import * as vscode from "vscode";
import { AgentRunRequest, AgentRunResult } from "../types/agentRunner";
import type { TaskStage } from "../types/taskProgress";
import { notifyDesktop } from "./desktopNotifier";
import { taskOperations } from "./taskOperations";
import { NotificationRouter } from "./notificationRouter";
import { formatNotificationTaskLabelV1 } from "./notificationTaskContextV1";
import { parseModelSelection } from "../runners/providers";
import { getResilienceSettings, resolveQuotaAccountKeyV1 } from "../config/settings";
import { awaitWorkflowDecisionAnswerV1 } from "./workflowDecisionDispatchV1";
import { ChatTarget } from "../views/chatView";
import { formatProviderErrorV1 } from "./providerErrorFormatterV1";

export interface PendingResumeOperation {
  request: Omit<AgentRunRequest, "taskFolderUri" | "workspaceUri" | "outputFile"> & {
    taskFolderPath: string; workspacePath: string; outputFilePath: string;
  };
  attempts: number;
  createdAt: string;
}

const KEY = "pendingQuotaResume";
// Payment-required detection runs before these quota markers, so "insufficient credits"
// cannot be parked as a resettable quota. Deliberately excludes a bare "exceeded" marker: real quota phrasing
// already matches via "quota"/"rate limit"/"usage limit"/"session limit" (e.g. "exceeded
// your current quota" matches on "quota" alone), while "exceeded" alone
// would false-positive on unrelated errors like "context length exceeded"
// or an argv-size cap message.
const QUOTA_MARKERS = ["quota", "rate limit", "ratelimit", "credits", "credit limit", "usage limit", "session limit"];
/** Claude's limit sentence as the whole failure text, after Ensemble's own lead-ins only. */
const CLAUDE_USAGE_LIMIT_FAILURE_V1 = new RegExp(
  "^(?:invoked, but (?:(?! - ).)+ - )?(?:cliExit\\.\\d+: )?(?:Claude Code CLI failed: )?" +
    "You(?:'|’)ve hit your (?:[A-Za-z0-9-]+(?: [A-Za-z0-9-]+){0,2} )?limit" +
    "(?:\\s*·\\s*resets\\s+" +
    // optional date, then a time, then an optional zone
    "(?:[A-Z][a-z]{2,8} \\d{1,2}(?:st|nd|rd|th)?(?:,? \\d{4})?(?:,| at)? )?" +
    "(?:\\d{1,2}(?::\\d{2})?\\s*[AaPp]\\.?[Mm]\\.?|\\d{1,2}:\\d{2})" +
    "(?:\\s*\\([A-Za-z0-9_+/-]+\\))?" +
    ")?(?:\\s*·\\s*progress saved)?\\.?$"
);
/**
 * True when `message` is nothing but Claude Code's "You've hit your … limit", so a
 * file or another provider's error that only quotes the words never matches.
 */
export function isClaudeUsageLimitFailureV1(message: string | undefined): boolean {
  return CLAUDE_USAGE_LIMIT_FAILURE_V1.test((message ?? "").trim());
}
/** Payment exhaustion is not a quota reset: a balance will not replenish on its own. */
export function isPaymentRequiredFailureV1(message: string | undefined): boolean {
  const value = message ?? "";
  return /(?:\bstatus["']?\s*[:=]\s*["']?402\b|\bhttp\s*402\b)/i.test(value) ||
    /\binsufficient\b.{0,48}\b(?:funds?|credits?)\b/i.test(value);
}
const TEMPORARY_MARKERS = ["temporarily unavailable", "service unavailable", "too many requests", "try again later"];
// Transient provider-side failures that are worth retrying. Most entries are
// transport-level drops: the request/stream died in transit rather than the
// service answering with a refusal ("nobody said anything, the pipe broke").
// The list also carries ONE non-transport member — a provider's explicit
// overload reply ("at capacity") — because that is likewise temporary and
// provider-side; its own entry below records the observed wording and why it
// belongs here rather than in one of the other lists.
//
// Kept separate from TEMPORARY_MARKERS so the two intents stay auditable:
// TEMPORARY_MARKERS means "the server said no for now" and is applied by
// classifyFailure to EVERY provider (opaque-text providers and edit-mode runs
// included), whereas this list is only consulted by applyTransportTransience
// in cliAgentRunner.ts, which has the provider and mode context needed to gate
// a text match safely.
//
// Deliberately narrow. Anything vaguer ("network error", "connection closed",
// "stream error") is a phrase that occurs in ordinary source code, and for
// providers whose failure detail is still raw stdout (kiro-cli) a loose marker
// would classify an unrelated failure as retryable and burn a backup
// allocation.
//
// "streaming response failed" is opencode's wording, taken verbatim from a
// captured production failure: an event-stream line
// {"type":"error",...,"error":{"name":"UnknownError","data":{"message":"\"Streaming response failed\""}}}.
// That shape carries no isRetryable field, so string matching — not the
// structural signal — is what recognizes it.
const TRANSPORT_MARKERS = [
  "streaming response failed",
  "socket hang up",
  "econnreset",
  "econnaborted",
  "fetch failed",
  "premature close",
  // Observed on RC7 (.ensemble/2026-10-02_task_1) on 2026-10-03: Codex
  // `gpt-6-sol@high` replied "Selected model is at capacity. Please try a
  // different model." That is a temporary provider-side overload, not a usage
  // limit, so the existing read-only retry path (the same attempt count and
  // delay as every other marker here) is the correct response.
  //
  // Deliberately absent from QUOTA_MARKERS: an overload is not a usage limit
  // and must not park the task on a quota prompt. Deliberately absent from
  // TEMPORARY_MARKERS: classifyFailure applies those phrases to every
  // provider, including opaque-text providers and edit-mode runs, where a
  // raw-stdout phrase match is not trustworthy — only applyTransportTransience
  // has the context to gate it.
  //
  // A further overload phrase may be added here only when a real provider
  // message is cited for it.
  "at capacity",
];

// This exact phrase is generated by THIS codebase itself (cliAgentRunner.ts's
// argv-prompt-size guard), never by a vendor CLI's own output, so — unlike
// the bare "exceeded" text isQuotaError deliberately excludes above — it can
// be matched narrowly and safely: nothing else can produce it. A prompt that
// is too large for one provider's argv-only transport (e.g. Kimi's `-p`,
// which has no stdin/file input at all — see providers.ts) is a structural
// limit of THAT provider, not a transient blip, but the same cascade that
// already exists for quota/temporary-unavailable failures is exactly the
// right response: a different backup provider very likely has a higher (or
// no) prompt-size ceiling, so trying it is safe and often succeeds outright.
const PROVIDER_PROMPT_TOO_LARGE_MARKER = "prompt is too large for this cli mode";

// Model-entitlement failures (e.g. Bedrock's "anthropic.claude-sonnet-5 is
// not available for this account") are NOT authentication failures: the
// credential is valid and the request reached the provider, which simply
// refuses to serve THIS model id to THIS account. The only remedies are
// switching models or changing the account's entitlement — a re-login hint
// can never fix it, and (unlike a real credential 401/403) a different
// model id, which is exactly what a backup model is, is a legitimate fix.
// The discriminator is deliberately this phrasing, never the 403 status
// code alone, since genuine credential 403s must keep classifying as auth.
// Extensible: expect more provider-specific equivalents over time.
const MODEL_ENTITLEMENT_MARKERS = [
  "is not available for this account",
  "not enabled for this account",
  "does not have access to model",
  "does not have access to the model",
  "not entitled to model",
  "configured model may not be available for this account or cli version",
];

export function isModelEntitlementFailure(message: string | undefined): boolean {
  const value = (message ?? "").toLowerCase();
  return MODEL_ENTITLEMENT_MARKERS.some((marker) => value.includes(marker));
}

// Authentication failures are terminal for the selected provider. Keep this
// deliberately broad: providers often label expired credentials as generic
// unavailability (or even "try again later"-style transient wording) rather
// than a clean 401/403, so a narrow match would auto-fallback to the backup
// model on what is actually an auth problem — exactly what callers must
// never do. Exported for direct unit testing.
export function isAuthenticationFailure(message: string | undefined): boolean {
  const value = message ?? "";
  if (/not\s+installed|command\s+not\s+found|could\s+not\s+start\b/i.test(value)) {
    return false;
  }
  // A model-entitlement refusal (see isModelEntitlementFailure) often also
  // carries "403"/"forbidden" wording that the broad regex below would
  // otherwise match — checked first so entitlement failures never
  // misclassify as auth regardless of which status text accompanies them.
  if (isModelEntitlementFailure(value)) {
    return false;
  }
  // "session"/"token" tolerate a short word gap (e.g. "session has timed
  // out", "token has been revoked") instead of requiring the state word to
  // sit directly next to the noun.
  return /sign[\s-]*in|log(?:ged|ging)?[\s-]*(?:in|out)|session(?:\s+\w+){0,3}\s+(?:expired|invalid|missing|timed?\s*out)|authenticat\w*|authoris\w*|authoriz\w*|credential|re[-\s]?auth\w*|token(?:\s+\w+){0,3}\s+(?:expired|invalid|missing|revoked)|api\s*key|access\s*denied|permission\s*denied|forbidden|unauthori[sz]ed|\b(?:401|403)\b/i.test(value);
}

/**
 * bugs3 Step 11: a provider's own usage-limit reply — an HTTP 429 and quota or
 * usage-limit wording on the SAME line ("429 You've reached your 5-hour usage
 * limit…"). Such a line is a quota failure whatever else the scanned text
 * mentions: a round that edited auth tests carries "login" and "401" in its
 * output, and reading the limit as a sign-in problem both sends the owner to a
 * useless re-login and bars the backup cascade a quota failure is meant to reach.
 */
export function isExplicitProviderUsageLimitV1(text: string | undefined): boolean {
  return explicitProviderUsageLimitLineV1(text) !== undefined;
}

/** The first line that is an explicit usage-limit reply, trimmed, or undefined. */
export function explicitProviderUsageLimitLineV1(text: string | undefined): string | undefined {
  for (const rawLine of (text ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/\b429\b/.test(line) && /usage[\s-]*limit|quota|rate[\s-]*limit|limit\s+(?:reached|exceeded)/i.test(line)) {
      return line;
    }
  }
  return undefined;
}

/** Group 1 is the window name, when Claude gave one; group 2 is the reset text. */
const CLAUDE_USAGE_LIMIT_LINE_V1 =
  /^You(?:'|’)ve hit your (?:([A-Za-z0-9][A-Za-z0-9 -]{0,30}?) )?limit(?:\s*·\s*resets\s+(.+?))?(?:\s*·\s*progress saved\.?)?$/;

/**
 * Claude Code's "You've hit your 5-hour limit · resets 1pm (…)", only when it
 * is the whole of the last non-empty line of `text`. Without a window name the
 * words are too ordinary for that, so they must be the only line.
 */
export function claudeUsageLimitLineV1(text: string | undefined): string | undefined {
  const lines = (text ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const last = lines.at(-1);
  const match = last === undefined ? null : CLAUDE_USAGE_LIMIT_LINE_V1.exec(last);
  return match && (match[1] !== undefined || lines.length === 1) ? last : undefined;
}

/**
 * A plain-words statement of a usage limit for the failure message, naming the
 * window when the provider did ("Kimi Code CLI's 5-hour usage limit is used up;
 * it resets when the window ends."). Never mentions signing in.
 */
export function describeExplicitUsageLimitV1(providerLabel: string, limitLine: string): string {
  const claude = CLAUDE_USAGE_LIMIT_LINE_V1.exec(limitLine);
  if (claude) {
    const resetsAt = claude[2] ? `it resets ${claude[2]}` : "check the provider for when it resets";
    const subject = claude[1] ? `${providerLabel}'s ${claude[1]}` : "Claude Code CLI's";
    return `${subject} usage limit is used up; ${resetsAt}.`;
  }
  const windowMatch = /(\d+)[\s-]*(hour|minute|day|week)/i.exec(limitLine);
  const windowWord = windowMatch ? `${windowMatch[1]}-${windowMatch[2]!.toLowerCase()} ` : "";
  const resets = /reset/i.test(limitLine) && windowMatch
    ? "it resets when the window ends"
    : "check the provider for when it resets";
  return `${providerLabel}'s ${windowWord}usage limit is used up; ${resets}.`;
}

/**
 * `structuredSignal` is an OR'd-in, provider-scoped structural verdict (e.g.
 * claude-cli's stream-json `result` event carrying `error: "rate_limit"` —
 * see extractClaudeCliStructuredDiagnostics in cliAgentRunner.ts) that a
 * caller has already determined, independent of any text. It exists because
 * a structured error CODE (underscored, like "rate_limit") does not
 * necessarily contain any of QUOTA_MARKERS' phrase spellings ("rate limit"
 * with a space, "ratelimit" with none) as a literal substring, so relying on
 * the phrase scan alone would miss it. The phrase-based scan below still
 * runs unconditionally — this is an ADDITIONAL signal, never a replacement,
 * so free-text quota phrasing from providers with no structural signal at
 * all keeps working exactly as before.
 */
export function isQuotaError(
  message: string | undefined,
  structuredSignal?: boolean
): boolean {
  if (isPaymentRequiredFailureV1(message)) {
    return false;
  }
  if (structuredSignal === true) {
    return true;
  }
  const value = (message ?? "").toLowerCase();
  return QUOTA_MARKERS.some((marker) => value.includes(marker)) || isClaudeUsageLimitFailureV1(message);
}

/**
 * True when a failure message describes a temporary provider-side failure
 * rather than a refusal: most often a transport-level drop, plus a provider's
 * explicit overload reply ("at capacity"). Such failures are recoverable by
 * retrying or by switching to another model, so they must not be classified
 * "generic" — see classifyFailure and applyTransportTransience.
 */
export function isTransportError(message: string | undefined): boolean {
  const value = (message ?? "").toLowerCase();
  return TRANSPORT_MARKERS.some((marker) => value.includes(marker));
}

/**
 * Shared by the text path (action coordinator) and the edit path
 * (`runImplementationWithCli`): a Codex "at capacity" reply is retried on the
 * same model this many times, after this delay, before the model counts as
 * temporarily unavailable.
 */
export const MAX_PROVIDER_CAPACITY_RETRIES_V1 = 2;
export const PROVIDER_CAPACITY_RETRY_DELAY_MS_V1 = 5_000;

/** True for the one observed provider-overload phrase that merits a bounded same-model retry. */
export function isProviderCapacityError(message: string | undefined): boolean {
  return (message ?? "").toLowerCase().includes("at capacity");
}

// ─── Quota reset-time parsing ───────────────────────────────────────────────
//
// Providers report a reset time in two observed shapes:
//   - a wall-clock time plus an IANA zone: "resets 12:10am (Asia/Jerusalem)"
//   - a relative duration: "resets in 8d 19h", "resets in 45 minutes",
//     "resets in 2h 30m"
// parseQuotaResetV1 resolves either into an absolute ISO instant. Any
// ambiguity — an unrecognized zone, an unparsable unit, no match at all —
// returns `undefined` rather than guess, so callers degrade to today's
// manual-retry behavior instead of acting on a fabricated time.

const DURATION_UNIT_MS: Record<string, number> = {
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000,
};

/**
 * "resets 12:10am (Asia/Jerusalem)" — resolves the next occurrence of that
 * wall-clock time in the named zone, rolling to tomorrow when today's
 * occurrence has already passed. Offsets are recomputed per candidate day
 * (via Intl's `longOffset`) so a DST transition on the target day is
 * reflected rather than assumed constant. Each candidate instant is
 * validated by formatting it back through the zone and checking it reproduces
 * the requested hour/minute — a mismatch means the requested wall-clock time
 * does not exist that day (a DST spring-forward gap), and that candidate is
 * rejected rather than returned as a shifted guess. The next-day candidate is
 * derived from plain calendar arithmetic on (year, month, day), not by
 * re-converting a shifted UTC instant through the zone: for a negative-offset
 * (west-of-UTC) zone, reformatting `naiveUtcMs + 24h` back through the zone
 * can land on the *same* calendar day it started from, which would silently
 * fail to roll the date forward.
 */
function parseClockTimeReset(message: string, now: Date): string | undefined {
  const match = /resets?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?\s*\(([^)]+)\)/i.exec(message);
  // RC4 item 1: "resets 11am (Asia/Jerusalem)" carries no minutes. An hour is
  // accepted without minutes only when an am/pm suffix is present; a bare
  // "resets 11 (zone)" stays no match.
  if (!match || (match[2] === undefined && !match[3])) {
    return undefined;
  }
  const hourRaw = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  const ampm = match[3];
  const timeZone = match[4]!.trim();
  if (!Number.isFinite(hourRaw) || !Number.isFinite(minute) || minute > 59) {
    return undefined;
  }
  let hour24 = hourRaw;
  if (ampm) {
    if (hourRaw < 1 || hourRaw > 12) {
      return undefined;
    }
    const isPm = /p/i.test(ampm);
    hour24 = (hourRaw % 12) + (isPm ? 12 : 0);
  } else if (hourRaw > 23) {
    return undefined;
  }

  try {
    let { year, month, day } = datePartsInZoneV1(now, timeZone);
    for (let attempt = 0; attempt < 2; attempt++) {
      const candidate = resolveWallTimeInZoneV1(year, month, day, hour24, minute, timeZone);
      if (candidate === "ambiguous") {
        return undefined;
      }
      if (candidate !== undefined && candidate > now.getTime()) {
        return new Date(candidate).toISOString();
      }
      const next = new Date(Date.UTC(year, month - 1, day + 1));
      year = next.getUTCFullYear();
      month = next.getUTCMonth() + 1;
      day = next.getUTCDate();
    }
    return undefined;
  } catch {
    // Unknown/invalid IANA zone name — Intl throws RangeError.
    return undefined;
  }
}

/** The calendar date of `date` in `timeZone`. Throws on an unknown zone. */
function datePartsInZoneV1(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day") };
}

/**
 * The instant of a wall-clock time in `timeZone`: `undefined` when a clock change skips it, `"ambiguous"` when
 * one repeats it. Throws on an unknown zone.
 */
function resolveWallTimeInZoneV1(
  year: number,
  month: number,
  day: number,
  hour24: number,
  minute: number,
  timeZone: string
): number | undefined | "ambiguous" {
    const offsetMinutesAt = (utcGuessMs: number): number | undefined => {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone, timeZoneName: "longOffset", hour: "2-digit",
      }).formatToParts(new Date(utcGuessMs));
      const raw = parts.find((p) => p.type === "timeZoneName")?.value;
      if (raw === "GMT") {
        return 0;
      }
      const offsetMatch = raw ? /^GMT([+-])(\d{1,2}):(\d{2})$/.exec(raw) : null;
      if (!offsetMatch) {
        return undefined;
      }
      const sign = offsetMatch[1] === "-" ? -1 : 1;
      return sign * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3]));
    };
    // Resolves (year, month, day, hour24, minute) in `timeZone` to a UTC
    // instant, then verifies the round trip: if formatting that instant back
    // through the zone does not reproduce the requested wall-clock time, the
    // time was skipped by a DST transition on that calendar day.
    const reproducesWallTime = (utcMs: number): boolean => {
      const check = new Intl.DateTimeFormat("en-US", {
        timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(new Date(utcMs));
      const gotHour = Number(check.find((p) => p.type === "hour")?.value);
      const gotMinute = Number(check.find((p) => p.type === "minute")?.value);
      return gotHour === hour24 && gotMinute === minute;
    };
    const naiveUtcMs = Date.UTC(year, month - 1, day, hour24, minute, 0);
    const offsetMinutes = offsetMinutesAt(naiveUtcMs);
    if (offsetMinutes === undefined) {
      return undefined;
    }
    const targetUtcMs = naiveUtcMs - offsetMinutes * 60_000;
    if (!reproducesWallTime(targetUtcMs)) {
      return undefined;
    }
    // A DST fall-back fold repeats one local hour on the transition day:
    // two distinct UTC instants (the pre- and post-transition offsets)
    // both reproduce the requested wall-clock time. Probe the offsets well
    // outside the transition window (+/-12h) and, if they differ, check
    // whether the other offset also yields a valid, distinct candidate.
    const offsetBefore = offsetMinutesAt(targetUtcMs - 12 * 3_600_000);
    const offsetAfter = offsetMinutesAt(targetUtcMs + 12 * 3_600_000);
    if (offsetBefore !== undefined && offsetAfter !== undefined && offsetBefore !== offsetAfter) {
      for (const altOffset of [offsetBefore, offsetAfter]) {
        if (altOffset === offsetMinutes) {
          continue;
        }
        const altUtcMs = naiveUtcMs - altOffset * 60_000;
        if (altUtcMs !== targetUtcMs && reproducesWallTime(altUtcMs)) {
          return "ambiguous";
        }
      }
    }
    return targetUtcMs;
}

const SHORT_OR_FULL_MONTHS_V1 = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/**
 * "resets Dec 30, 5pm (Asia/Jerusalem)", with a year only when it differs ("Jan 2, 2027, 5pm (…)"). Without a
 * year it is the next time that date occurs in the zone. `null` when the message has this form but names no
 * real future instant, so no other parser may read its date without the zone.
 */
function parseDatedZonedReset(message: string, now: Date): string | null | undefined {
  const match =
    /\bresets?\s+([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?\s*\(([^)]*)\)/i.exec(
      message
    );
  if (!match) {
    return undefined;
  }
  const name = match[1]!.toLowerCase();
  const month = SHORT_OR_FULL_MONTHS_V1.findIndex(
    (full) => full === name || full.slice(0, 3) === name || (name === "sept" && full === "september")
  ) + 1;
  const day = Number(match[2]);
  const hour = Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const timeZone = match[7]!.trim();
  if (month === 0 || hour < 1 || hour > 12 || minute > 59 || timeZone.length === 0) {
    return null;
  }
  const hour24 = (hour % 12) + (match[6]!.toLowerCase() === "p" ? 12 : 0);
  try {
    const first = match[3] === undefined ? datePartsInZoneV1(now, timeZone).year : Number(match[3]);
    // Without a year, 29 February may be several years away.
    const last = match[3] === undefined ? first + 8 : first;
    for (let year = first; year <= last; year++) {
      if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
        continue;
      }
      const instant = resolveWallTimeInZoneV1(year, month, day, hour24, minute, timeZone);
      if (instant === undefined || instant === "ambiguous") {
        return null;
      }
      if (instant > now.getTime()) {
        return new Date(instant).toISOString();
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** "resets in 8d 19h", "resets in 45 minutes", "in 2h 30m". */
function parseRelativeDurationReset(message: string, now: Date): string | undefined {
  const outer = /\bin\s+((?:\d+\s*[a-z]+\s*)+)/i.exec(message);
  if (!outer) {
    return undefined;
  }
  const tokenPattern = /(\d+)\s*([a-z]+)/gi;
  let totalMs = 0;
  let matchedAny = false;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = tokenPattern.exec(outer[1]!)) !== null) {
    const unitMs = DURATION_UNIT_MS[tokenMatch[2]!.toLowerCase()];
    if (unitMs === undefined) {
      // An unrecognized unit means this "in ..." phrase probably isn't a
      // duration at all — do not guess at a partial total.
      return undefined;
    }
    totalMs += Number(tokenMatch[1]) * unitMs;
    matchedAny = true;
  }
  if (!matchedAny || totalMs <= 0) {
    return undefined;
  }
  return new Date(now.getTime() + totalMs).toISOString();
}

/**
 * "...or try again at 4:12 PM." — a free-form clock-time mention with no
 * "resets" keyword and no parenthesized timezone, the exact shape Codex's
 * observed quota message uses (2026-09-15 post-freeze findings, item 4).
 * Unlike {@link parseClockTimeReset}, no IANA zone is named in the message,
 * so there is nothing to resolve the wall-clock time against except the
 * zone this process itself runs in — the same assumption
 * `Date.prototype.toLocaleString()` already makes everywhere this reset time
 * is displayed to the user (buildQuotaRemedyTextV1 above). That is a
 * consistent, load-bearing interpretation of an unqualified time, not a
 * guess at a fact the message never stated (contrast: guessing an unstated
 * IANA zone name would be inventing information; reading an unqualified time
 * as local time is the ordinary convention this codebase already applies).
 * Rolls to tomorrow when today's occurrence has already passed, exactly like
 * parseClockTimeReset's own next-day handling.
 */
function parseTryAgainAtReset(message: string, now: Date): string | undefined {
  const match = /\btry\s+again\s+at\s+(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?/i.exec(message);
  if (!match) {
    return undefined;
  }
  const hourRaw = Number(match[1]);
  const minute = Number(match[2]);
  const ampm = match[3];
  if (!Number.isFinite(hourRaw) || !Number.isFinite(minute) || minute > 59) {
    return undefined;
  }
  let hour24 = hourRaw;
  if (ampm) {
    if (hourRaw < 1 || hourRaw > 12) {
      return undefined;
    }
    const isPm = /p/i.test(ampm);
    hour24 = (hourRaw % 12) + (isPm ? 12 : 0);
  } else if (hourRaw > 23) {
    return undefined;
  }
  const candidate = new Date(now.getTime());
  candidate.setHours(hour24, minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

const MONTH_INDEX_V1: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6,
  august: 7, september: 8, october: 9, november: 10, december: 11,
};

/**
 * "...resets September 1, 2026 at 3:00 AM" — an absolute calendar date, the
 * shape Copilot's ChatQuotaExceeded message uses. No zone is named, so the
 * wall-clock time is read in this process's own zone, the same convention as
 * {@link parseTryAgainAtReset}. A date already in the past is not a reset.
 */
function parseAbsoluteDateReset(message: string, now: Date): string | undefined {
  const match =
    /\bresets?\s+(?:on\s+)?([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?)?/i.exec(
      message
    );
  if (!match) {
    return undefined;
  }
  const month = MONTH_INDEX_V1[match[1]!.toLowerCase()];
  if (month === undefined) {
    return undefined;
  }
  let hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  if (match[6]) {
    if (hour < 1 || hour > 12) {
      return undefined;
    }
    hour = (hour % 12) + (/p/i.test(match[6]) ? 12 : 0);
  } else if (hour > 23) {
    return undefined;
  }
  if (minute > 59) {
    return undefined;
  }
  const candidate = new Date(Number(match[3]), month, Number(match[2]), hour, minute, 0, 0);
  if (Number.isNaN(candidate.getTime()) || candidate.getTime() <= now.getTime()) {
    return undefined;
  }
  return candidate.toISOString();
}

/**
 * Parses a provider-reported quota/rate-limit reset time out of a failure
 * message. Returns an ISO timestamp for when the limit is expected to lift,
 * or `undefined` on any ambiguity — see parseClockTimeReset/
 * parseRelativeDurationReset/parseTryAgainAtReset for the three recognized
 * shapes. Clock-time-with-zone phrasing is tried first (most specific),
 * then relative duration, then the free-form "try again at HH:MM" shape
 * (least specific, so it never shadows a more precise match elsewhere in
 * the same message).
 */
export function parseQuotaResetV1(message: string | undefined, now: Date): string | undefined {
  const value = message ?? "";
  const soon = parseClockTimeReset(value, now) ?? parseRelativeDurationReset(value, now);
  if (soon !== undefined) {
    return soon;
  }
  const dated = parseDatedZonedReset(value, now);
  if (dated !== undefined) {
    return dated ?? undefined;
  }
  return parseAbsoluteDateReset(value, now) ?? parseTryAgainAtReset(value, now);
}

/** Byte-for-byte the tail every quota-parked remedy message used before a
 * reset time was ever known — preserved verbatim as the "no known reset at
 * all" fallback so that common case stays non-breaking. */
const QUOTA_REMEDY_UNKNOWN_RESET_TEXT_V1 =
  "Rerun this stage to retry with the same model, or switch the stage's model before rerunning.";

/**
 * Workflow 3 continuation, first item: branch a quota/entitlement-parked
 * stage's remedy text by how soon (if at all) the provider's own reported
 * reset time falls.
 *  - no known `resetAt` → today's wording, unchanged;
 *  - `resetAt` within `ensemble.resilience.quotaResetNearThresholdHours`
 *    (default 24) → name the local rerun time and the "Rerun after reset"
 *    action a near reset actually attaches (runnerRegistry.ts's withheld-
 *    cascade notice and pauseTaskForExhaustedChainV1 in reviewActions.ts
 *    both gate that action on this exact same near/far branch), or
 *    switching the stage's model instead;
 *  - `resetAt` beyond the threshold → name the concrete date/time the
 *    provider stays blocked and advise switching the stage's model instead,
 *    without offering or implying an immediate rerun — a scheduled resume
 *    days out is not a recovery, it is an abandonment with extra steps.
 */
/**
 * Whether a known quota/entitlement reset time falls BEYOND the "near"
 * threshold `buildQuotaRemedyTextV1` branches on — the same threshold, read
 * the same way (explicit override else `ensemble.resilience.
 * quotaResetNearThresholdHours`), exposed separately so a caller that needs
 * to know WHICH branch applies (e.g. to decide whether to enumerate other
 * affected stages) doesn't have to re-parse `resetAt` or duplicate the
 * threshold lookup. An unknown/unparsable `resetAt` is never "far" — with no
 * known reset time there is nothing to compare against the threshold.
 */
export function isQuotaResetBeyondThresholdV1(
  resetAt: string | undefined,
  now: Date = new Date(),
  thresholdHoursOverride?: number
): boolean {
  if (!resetAt) {
    return false;
  }
  const resetDate = new Date(resetAt);
  if (Number.isNaN(resetDate.getTime())) {
    return false;
  }
  const hoursUntilReset = (resetDate.getTime() - now.getTime()) / 3_600_000;
  const thresholdHours =
    thresholdHoursOverride ?? getResilienceSettings().quotaResetNearThresholdHours;
  return hoursUntilReset > thresholdHours;
}

/** A reset time as a person reads it: local time, or the input when it cannot be parsed. */
export function formatQuotaResetTimeV1(resetAtIso: string): string {
  const date = new Date(resetAtIso);
  return Number.isNaN(date.getTime()) ? resetAtIso : date.toLocaleString();
}

export function buildQuotaRemedyTextV1(
  resetAt: string | undefined,
  now: Date = new Date(),
  thresholdHoursOverride?: number
): string {
  if (!resetAt) {
    return QUOTA_REMEDY_UNKNOWN_RESET_TEXT_V1;
  }
  const resetDate = new Date(resetAt);
  if (Number.isNaN(resetDate.getTime())) {
    return QUOTA_REMEDY_UNKNOWN_RESET_TEXT_V1;
  }
  const localResetTime = resetDate.toLocaleString();
  if (!isQuotaResetBeyondThresholdV1(resetAt, now, thresholdHoursOverride)) {
    return (
      `Rerun this stage after ${localResetTime}, once the limit lifts — use the "Rerun after ` +
      'reset" action to schedule the retry automatically, or switch the stage\'s model before ' +
      "rerunning."
    );
  }
  return (
    `This provider is expected to stay blocked until ${localResetTime} — switch the stage's ` +
    "model before rerunning rather than waiting."
  );
}

const PAYMENT_REMEDY_V1 = "Add credits or choose a free model.";

/**
 * The payment-required failure text: the provider's own message in readable form (cut at a
 * word boundary, not mid-word), then the remedy once. Re-classifying a message that already
 * carries the wrapper or the remedy never stacks either again (bugs4 item 31: "Add credits or
 * choose a free model" appeared three times, behind a message cut off mid-word).
 */
export function paymentRequiredMessageV1(rawMessage: string | undefined): string {
  const readable =
    formatProviderErrorV1(rawMessage ?? "", { maxChars: 500 }) ?? "insufficient provider funds or credits";
  const providerText = readable
    .replace(/(?:HTTP 402 payment required:\s*)+/gi, "")
    .replace(/\s*Add credits or choose a free model\.?/gi, "")
    .replace(/[\s.]+$/, "");
  return `HTTP 402 payment required: ${providerText || "insufficient provider funds or credits"}. ${PAYMENT_REMEDY_V1}`;
}

export function classifyFailure<T extends { errorMessage?: string; authDiagnosticText?: string; structuredQuotaSignal?: boolean }>(result: T): T & { failureKind: "quota" | "temporarily-unavailable" | "model-entitlement" | "payment-required" | "generic" } {
  const message = (result.errorMessage ?? "").toLowerCase();
  // Payment-required first, then quota: an HTTP 402 with provider.quota-shaped
  // metadata is a balance issue, while a rate-limited request whose stream also dropped is a quota
  // event, and reporting it as a transport blip would retry straight back into
  // the same limit.
  //
  // TEMPORARY_MARKERS may not promote a message that is ALSO an
  // authentication failure: the text-mode cascade gate (runnerRegistry.ts)
  // keys on failureKind alone with no auth check of its own (unlike the
  // implementation-mode gate, which separately consults authFailure before
  // ever looking at this classification), so a credentials/entitlement
  // message that happens to also read "service unavailable" would otherwise
  // cascade through every configured backup model there — exactly what must
  // never happen for an auth failure. Quota's own markers are left ungated:
  // they are quota-specific vocabulary that does not plausibly overlap with
  // an auth message, and a rate-limited request must keep classifying as
  // quota regardless.
  //
  // TRANSPORT_MARKERS is deliberately NOT checked here, even though it once
  // was: this function is shared with Copilot's own failure classification
  // and has no provider context, so it cannot tell a structured-stream CLI
  // (opencode, whose diagnostic text is scoped to parsed error events) from
  // an opaque one (kiro-cli, codex-cli, whose diagnostic text IS raw
  // stdout/model prose) — a distinction that matters enormously for whether
  // a transport-phrase match is trustworthy. See applyTransportTransience
  // (cliAgentRunner.ts), which has that provider context and applies
  // TRANSPORT_MARKERS there instead, scoped accordingly.
  // Prefers authDiagnosticText over errorMessage, mirroring runnerRegistry.ts's
  // own auth check: on the CLI path errorMessage may already have the
  // provider's login hint appended (see toFriendlyError in cliAgentRunner.ts),
  // and that hint text itself contains phrases ("log in", "API key") that
  // isAuthenticationFailure matches — so scanning errorMessage directly would
  // let an appended hint re-confirm the very auth verdict that produced it.
  // authDiagnosticText is absent for non-CLI callers (e.g. Copilot), which
  // fall back to errorMessage exactly as before.
  const isAuth =
    !isExplicitProviderUsageLimitV1(result.authDiagnosticText ?? result.errorMessage) &&
    isAuthenticationFailure(result.authDiagnosticText ?? result.errorMessage);
  // Checked before the auth gate (isAuth above already excludes entitlement
  // phrasing itself — see isAuthenticationFailure) so a Bedrock/Vertex-style
  // "not available for this account" message classifies as its own kind
  // rather than falling through to "generic", which would suppress the
  // backup cascade (runnerRegistry.ts) exactly when a different model id is
  // the correct remedy.
  const isEntitlement = isModelEntitlementFailure(result.authDiagnosticText ?? result.errorMessage);
  const failureKind = isPaymentRequiredFailureV1(result.errorMessage)
    ? "payment-required" as const
    : isQuotaError(result.errorMessage, result.structuredQuotaSignal || isExplicitProviderUsageLimitV1(result.errorMessage))
    ? "quota" as const
    : isEntitlement
      ? "model-entitlement" as const
      : !isAuth && (
          TEMPORARY_MARKERS.some(m => message.includes(m)) ||
          message.includes(PROVIDER_PROMPT_TOO_LARGE_MARKER)
        )
        ? "temporarily-unavailable" as const
        : "generic" as const;
  return {
    ...result,
    ...(failureKind === "payment-required"
      ? {
          errorMessage: paymentRequiredMessageV1(result.errorMessage),
        }
      : {}),
    failureKind,
  };
}

export function classifyCliFailure<T extends { status: "completed" | "failed" | "cancelled"; errorMessage?: string; authDiagnosticText?: string }>(result: T): T & { failureKind: "quota" | "temporarily-unavailable" | "model-entitlement" | "payment-required" | "generic" } {
  return classifyFailure(result);
}

/**
 * The failure kinds a backup-model cascade may fire on: the primary is
 * reachable and simply cannot serve this request right now (quota,
 * temporary outage) or cannot serve THIS model id to this account
 * (model-entitlement) — in every case a different model id is a legitimate
 * remedy. "generic" (including auth) is deliberately excluded: nothing about
 * switching models fixes a credentials problem or an unexplained failure.
 */
export function isCascadeEligibleFailureKind(
  failureKind: "quota" | "temporarily-unavailable" | "model-entitlement" | "payment-required" | "generic" | undefined
): boolean {
  return (
    failureKind === "quota" ||
    failureKind === "payment-required" ||
    failureKind === "temporarily-unavailable" ||
    failureKind === "model-entitlement"
  );
}

export async function savePendingResume(context: vscode.ExtensionContext, request: AgentRunRequest): Promise<void> {
  const existing = context.workspaceState.get<PendingResumeOperation>(KEY);
  const next: PendingResumeOperation = {
    request: { stage: request.stage, prompt: request.prompt, modelId: request.modelId, taskFolderPath: request.taskFolderUri.fsPath, workspacePath: request.workspaceUri.fsPath, outputFilePath: request.outputFile.fsPath },
    attempts: existing?.request.prompt === request.prompt ? existing.attempts + 1 : 0,
    createdAt: new Date().toISOString(),
  };
  await context.workspaceState.update(KEY, next);
}

export function getPendingResume(context: vscode.ExtensionContext): PendingResumeOperation | undefined {
  return context.workspaceState.get<PendingResumeOperation>(KEY);
}

export async function clearPendingResume(context: vscode.ExtensionContext): Promise<void> { await context.workspaceState.update(KEY, undefined); }

export async function handleQuotaFailure(context: vscode.ExtensionContext, request: AgentRunRequest, result: AgentRunResult, switchModel?: () => Thenable<void>): Promise<"resume" | "switch" | undefined> {
  if (result.failureKind !== "quota") {
    return undefined;
  }
  await savePendingResume(context, request);
  notifyDesktop("Ensemble — question", "AI credits are exhausted. Resume when they restore, or switch model?");
  taskOperations.report(request.taskFolderUri.fsPath, "waiting for your answer — credits exhausted");
  // The run cannot proceed at all without this choice — swap the row's
  // spinner for the "waiting for you" indicator so it doesn't read as
  // background work quietly making progress.
  taskOperations.setWaitingForUser(request.taskFolderUri.fsPath, true);
  // Also route into the internal Notifications panel as a terminal/error
  // record (per severity policy: exhausted credits block the run). The
  // interactive choice itself must stay a real decision below — "Resume" vs
  // "Switch model" are genuine alternative actions the caller branches on.
  const taskLabel = formatNotificationTaskLabelV1(undefined, request.taskFolderUri.fsPath);
  NotificationRouter.showError(
    `${taskLabel}: AI credits are exhausted. Can't proceed without your input — resume when credits restore, or switch model.`
  );
  // Migrated off `vscode.window.showWarningMessage` (task "Actionable
  // Hand-offs", Part 11 notification audit, site #23): this caller `await`s
  // the answer and branches on it, so — unlike the two advisory,
  // fire-and-forget dialogs already migrated in reviewActions.ts — it needs
  // `awaitWorkflowDecisionAnswerV1`, not `postWorkflowDecisionV1`.
  const target: ChatTarget = {
    canonicalId: request.taskFolderUri.fsPath,
    taskFolderPath: request.taskFolderUri.fsPath,
    stage: request.stage,
  };
  const chosenOptionId = await awaitWorkflowDecisionAnswerV1(
    {
      decisionKey: "quotaExhaustedDuringRun",
      taskCanonicalId: request.taskFolderUri.fsPath,
      stage: request.stage,
      whatHappened: "AI credits are exhausted, so this run cannot proceed.",
      whyUserNeeded: "The run cannot continue without your choice, and the extension cannot resume credits or switch models on its own.",
      options: [
        {
          optionId: "resume",
          label: "Resume when credits restore",
          resumeKind: "continue",
          consequence: "Waits and retries this same request once credits are available again; nothing runs until then.",
          effect: { kind: "doNothing" },
        },
        {
          optionId: "switch",
          label: "Switch model",
          resumeKind: "unpause",
          consequence:
            "Opens model selection so a different model (with its own credit pool) can be used instead of " +
            "retrying this one. Nothing retries automatically — once you've chosen a model there, resume this " +
            "task (or choose Retry) to try again with it.",
          effect: { kind: "doNothing" },
        },
      ],
      recommendation: {
        kind: "none",
        reasoning: "Only you know whether waiting for credits to restore or switching models is preferable right now.",
      },
      gating: {
        holdsTaskPaused: true,
        unblocksProgress: true,
        detail: "The run is waiting on this exact choice; answering it either resumes the run or lets you pick a different model to run instead.",
      },
    },
    target
  );
  taskOperations.report(request.taskFolderUri.fsPath, undefined);
  taskOperations.setWaitingForUser(request.taskFolderUri.fsPath, false);
  if (chosenOptionId === "switch") { await switchModel?.(); return "switch"; }
  return chosenOptionId === "resume" ? "resume" : undefined;
}

// ─── Session-observed quota status ──────────────────────────────────────────
//
// No provider exposes a numeric "percent of quota remaining" through its
// discovery/CLI surface, so a fabricated percentage would just be a made-up
// number (see the settings webview's explicit "never present fabricated
// usage data" comment). What we *can* report honestly is what this session
// has actually observed: the most recent run for a given stage+model either
// completed/failed for a non-quota reason ("ok"), or failed because the
// provider reported quota/rate-limit exhaustion ("exhausted"). This is reset
// each time the extension host restarts — it is a live signal, not a
// persisted ledger.

export type QuotaState = "ok" | "exhausted" | "unavailable" | "entitlement-blocked";

export interface QuotaObservation {
  state: QuotaState;
  observedAt: string;
  /** Only present when the provider explicitly reported a percentage. */
  remainingPercent?: number;
  /**
   * ISO instant the provider reported the limit will lift, parsed via
   * parseQuotaResetV1. Only present when the failure message carried a
   * recognizable reset time. This observation itself does not survive an
   * extension-host restart (see the module doc comment above) — a durable,
   * cross-restart record keyed by provider/account/model is tracked as
   * remaining Part 5 work, not built here.
   */
  resetAt?: string;
}

const quotaObservations = new Map<string, QuotaObservation>();

function quotaKey(stage: TaskStage, modelId: string | undefined): string {
  return `${stage}::${modelId ?? "(default)"}`;
}

// ─── Cross-restart quota ledger (Part 5 step 2) ────────────────────────────
//
// `quotaObservations` above is a session-only signal, reset on every
// extension-host restart (see its doc comment). This ledger is the durable
// counterpart: a workspace-independent record in `ExtensionContext.
// globalState`, keyed by provider + account/credential context + model id
// (deliberately NOT model id alone — two accounts sharing a model id, e.g.
// two Bedrock profiles both able to select the same Claude model id, must
// never contaminate each other's recorded quota state).
//
// `context` is threaded as an explicit parameter, mirroring the existing
// pattern already used by `savePendingResume`/`getPendingResume`/
// `handleQuotaFailure` in this same file. It is optional: a caller with no
// natural access to an `ExtensionContext` in scope may omit it, in which case
// only the in-memory `quotaObservations` map is updated. In practice every
// production call site inside runnerRegistry.ts supplies one via
// `getExtensionContextV1()` (`src/utils/extensionContextV1.ts`) — a
// process-wide accessor set once by `activate()`, used here specifically
// because those call sites sit many layers deep in the V1 action-
// coordinator/execution-broker call graph, where threading an explicit
// parameter through every intervening signature would be a large, unrelated
// refactor. The optional-parameter shape is kept (rather than reading the
// singleton directly inside this file) so unit tests can still exercise the
// explicit-context path without touching the singleton at all.

const QUOTA_LEDGER_GLOBAL_STATE_KEY = "ensembleQuotaLedgerV1";

/** One durable ledger entry, keyed by provider+account+model (see quotaLedgerKey). */
export interface QuotaLedgerEntryV1 {
  failureKind: "quota" | "temporarily-unavailable" | "model-entitlement";
  /** ISO instant the provider reported the limit will lift, when known. */
  resetAt?: string;
  /** ISO instant this entry was last written. */
  observedAt: string;
}

type QuotaLedgerV1 = Record<string, QuotaLedgerEntryV1>;

/**
 * Keys the ledger by provider + account/credential context + model id.
 * `accountKey` is whatever real account/credential identifier the caller has
 * on hand (e.g. `providerAccountIdForModelId`'s result) — when none is
 * available, callers pass `undefined` and this falls back to a documented
 * `"(default)"` placeholder rather than inventing fake plumbing.
 */
export function quotaLedgerKey(
  providerId: string,
  accountKey: string | undefined,
  modelId: string
): string {
  return `${providerId}::${accountKey ?? "(default)"}::${modelId}`;
}

function readQuotaLedger(context: vscode.ExtensionContext): QuotaLedgerV1 {
  return context.globalState.get<QuotaLedgerV1>(QUOTA_LEDGER_GLOBAL_STATE_KEY, {});
}

async function writeQuotaLedger(
  context: vscode.ExtensionContext,
  ledger: QuotaLedgerV1
): Promise<void> {
  await context.globalState.update(QUOTA_LEDGER_GLOBAL_STATE_KEY, ledger);
}

/**
 * Per-context write queue: `Memento.update`'s returned promise tracks disk
 * persistence, not ordering, so two overlapping `await context.globalState
 * .update(...)` calls for the SAME context race — whichever disk write lands
 * last wins, even if it started from a now-stale read. This queue makes every
 * `updateQuotaLedger` mutation for a given context a strict FIFO: `mutate` is
 * not invoked until every earlier-enqueued write for that context has fully
 * landed, so it always sees the result of the previous mutation rather than a
 * read taken before it. A `WeakMap` keyed on the context itself needs no
 * explicit teardown — entries drop out with the context.
 */
const quotaLedgerWriteQueues = new WeakMap<vscode.ExtensionContext, Promise<void>>();

function enqueueQuotaLedgerWrite(
  context: vscode.ExtensionContext,
  mutate: (ledger: QuotaLedgerV1) => QuotaLedgerV1 | undefined
): Promise<void> {
  const previous = quotaLedgerWriteQueues.get(context) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const ledger = readQuotaLedger(context);
    const mutated = mutate(ledger);
    if (mutated === undefined) {
      return;
    }
    await writeQuotaLedger(context, mutated);
  });
  quotaLedgerWriteQueues.set(context, next);
  return next;
}

/** Read a single ledger entry, or `undefined` if none is recorded for this key. */
export function getQuotaLedgerEntry(
  context: vscode.ExtensionContext,
  providerId: string,
  accountKey: string | undefined,
  modelId: string
): QuotaLedgerEntryV1 | undefined {
  return readQuotaLedger(context)[quotaLedgerKey(providerId, accountKey, modelId)];
}

/**
 * Enumerate every currently-parked ledger entry (quota/model-entitlement
 * blocks the ledger's own clearing rules haven't retired) — the read side
 * for enumeration, since `getQuotaLedgerEntry` requires already knowing which
 * provider+account+model to ask about. `quotaLedgerKey`'s `::`-joined format
 * is parsed back apart here rather than storing the parts redundantly in each
 * entry.
 *
 * The settings panel used to render every entry as a standing warning and no
 * longer does: an entry is only a past observation (only a later observation
 * clears it, so a provider nobody uses stays parked indefinitely), and its
 * remedy text (`buildQuotaRemedyTextV1`) is written for the stage-scoped
 * notification a failing round raises. Anything that displays these entries
 * must say what is known ("last seen quota-exhausted <date> — not retried
 * since"), never a present-tense claim.
 */
export function listParkedQuotaLedgerEntriesV1(
  context: vscode.ExtensionContext
): Array<QuotaLedgerEntryV1 & { providerId: string; accountKey: string; modelId: string }> {
  const ledger = readQuotaLedger(context);
  return Object.entries(ledger).map(([key, entry]) => {
    const [providerId = "", accountKey = "", modelId = ""] = key.split("::");
    return { ...entry, providerId, accountKey, modelId };
  });
}

/**
 * Update (or clear) the durable ledger entry for one provider+account+model.
 *
 * Clearing rules (deliberately NOT time-based — a reset time merely passing
 * is a prediction, not a confirmation):
 *  - a later successful/generic-failure observation ("ok", i.e. `failureKind`
 *    is `undefined` or `"generic"`) clears the entry — the provider is
 *    reachable again;
 *  - a contradicting fresh observation of a DIFFERENT non-quota/entitlement
 *    kind (`"temporarily-unavailable"`) also clears it, since it is no
 *    longer known to be quota/entitlement-blocked;
 *  - a quota/model-entitlement observation writes/overwrites the entry.
 */
async function updateQuotaLedger(
  context: vscode.ExtensionContext,
  providerId: string,
  accountKey: string | undefined,
  modelId: string,
  failureKind: "quota" | "temporarily-unavailable" | "model-entitlement" | "payment-required" | "generic" | undefined,
  resetAt: string | undefined,
  observedAt: string
): Promise<void> {
  // Routed through the per-context write queue (see enqueueQuotaLedgerWrite)
  // rather than reading/mutating/writing directly: two `updateQuotaLedger`
  // calls for the same context — e.g. a primary and a backup observation
  // recorded moments apart in the same cascade — must apply in call order
  // against each other's result, not race a read taken before either
  // committed.
  const key = quotaLedgerKey(providerId, accountKey, modelId);
  await enqueueQuotaLedgerWrite(context, (ledger) => {
    if (failureKind === "quota" || failureKind === "model-entitlement") {
      return { ...ledger, [key]: { failureKind, resetAt, observedAt } };
    }
    if (key in ledger) {
      // "ok" (undefined/generic) or a contradicting "temporarily-unavailable"
      // observation both clear a previously-parked entry.
      const { [key]: _removed, ...rest } = ledger;
      return rest;
    }
    return undefined;
  });
}

/**
 * Record what a completed run revealed about a stage+model's quota state.
 * Called after every run that has a `failureKind` classification (quota or
 * generic) or completed successfully — anything other than "quota" means the
 * provider was reachable and not currently blocked by quota exhaustion.
 *
 * `context`, when supplied, additionally updates the cross-restart
 * globalState ledger (see the "Cross-restart quota ledger" section above) —
 * omit it to preserve exactly today's session-only behavior. `resetAtOverride`
 * lets a caller that already has a more authoritative parsed reset time
 * supply it directly; when absent, the reset time is parsed internally from
 * `errorMessage` exactly as before (today's only caller shape).
 *
 * Returns the ledger write's promise (resolved immediately with no `context`,
 * or no ledger-affecting change). The in-memory `quotaObservations` map is
 * always updated synchronously before this function returns, so callers that
 * only need the session-observed signal may safely ignore the return value
 * exactly as before; a caller that specifically needs the durable write to
 * have landed (e.g. a test asserting restart survival, or a future caller
 * that must not proceed until the park is durable) can await it.
 */
export function recordQuotaObservation(
  stage: TaskStage,
  modelId: string | undefined,
  failureKind: "quota" | "temporarily-unavailable" | "model-entitlement" | "payment-required" | "generic" | undefined,
  errorMessage?: string,
  context?: vscode.ExtensionContext,
  resetAtOverride?: string,
  // Review completion blocker: the account/credential key previously wasn't
  // resolved until AFTER the run it describes had already completed — so if
  // the user edited `ensemble.providerAccountLabels` while the run was in
  // flight, this call's ledger write and the caller's own pre-dispatch
  // identity (e.g. a `quotaParkRecord` stamped before the run started) could
  // disagree about which account the SAME attempt belongs to. Callers that
  // already resolved the account key before dispatching pass it here so the
  // ledger write always uses the identity that was true when the attempt was
  // actually made; omitted only by call sites with no pre-dispatch identity
  // of their own, which keep today's resolve-at-write-time behavior.
  accountKeyOverride?: string
): Promise<void> {
  const percentMatch = /(?:remaining|left|available)[^\d]{0,12}(\d{1,3})\s*%/i.exec(errorMessage ?? "");
  const parsedPercent = percentMatch ? Number(percentMatch[1]) : undefined;
  // A reset time only means anything for a quota exhaustion; parsing it out
  // of an unrelated generic/entitlement message risks a coincidental "in N
  // ..." match being presented as a meaningful resume time.
  const resetAt =
    resetAtOverride ??
    (failureKind === "quota" ? parseQuotaResetV1(errorMessage, new Date()) : undefined);
  const observedAt = new Date().toISOString();
  quotaObservations.set(quotaKey(stage, modelId), {
    state:
      failureKind === "quota"
        ? "exhausted"
        : failureKind === "temporarily-unavailable"
          ? "unavailable"
          // A model this account cannot use at all must never read as "OK" —
          // that reading is what previously sent an operator back to the
          // provider's own re-login flow for a problem no re-login can fix.
          : failureKind === "model-entitlement"
            ? "entitlement-blocked"
            : "ok",
    observedAt,
    ...(parsedPercent !== undefined && parsedPercent <= 100 ? { remainingPercent: parsedPercent } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
  });
  if (context && modelId) {
    const providerId = parseModelSelection(modelId).provider;
    const accountKey = accountKeyOverride ?? resolveQuotaAccountKeyV1(modelId);
    // Most call sites throughout runnerRegistry.ts still don't await this —
    // the in-memory map above is always updated synchronously first, so the
    // session-observed signal is never blocked on the durable write. But the
    // write itself is no longer fire-and-forget in the sense of "may be
    // lost or reordered": `updateQuotaLedger` queues onto a per-context
    // promise chain (see enqueueQuotaLedgerWrite) so concurrent observations
    // for the same context apply in call order rather than racing a
    // read-modify-write, and the promise is returned here so a caller that
    // needs the write to have landed before proceeding can await it.
    return updateQuotaLedger(context, providerId, accountKey, modelId, failureKind, resetAt, observedAt);
  }
  return Promise.resolve();
}

export function getQuotaObservation(
  stage: TaskStage,
  modelId: string | undefined
): QuotaObservation | undefined {
  return quotaObservations.get(quotaKey(stage, modelId));
}

/** Human-readable status for the settings webview. Never fabricates a number. */
export function formatQuotaStatus(observation: QuotaObservation | undefined): string {
  if (!observation) {
    return "No usage observed yet this session";
  }
  const time = new Date(observation.observedAt).toLocaleTimeString();
  const percent = observation.remainingPercent === undefined ? "" : ` (${observation.remainingPercent}% remaining)`;
  const resetSuffix =
    observation.resetAt === undefined ? "" : ` — resets ${new Date(observation.resetAt).toLocaleString()}`;
  return observation.state === "exhausted"
    ? `Quota exhausted as of ${time}${percent}${resetSuffix}`
    : observation.state === "unavailable"
      ? `Unavailable as of ${time}`
      : observation.state === "entitlement-blocked"
        ? `Not available for this account as of ${time}`
    : `OK as of ${time}${percent}`;
}

export function getQuotaStatusText(stage: TaskStage, modelId: string | undefined): string {
  if (!modelId) {
    return "-";
  }
  return formatQuotaStatus(getQuotaObservation(stage, modelId));
}

/** Tooltip paired with getQuotaStatusText's "-" placeholder vs. observed text. */
export function getQuotaStatusTooltip(modelId: string | undefined): string {
  if (!modelId) {
    return "No model configured for this slot — usage cannot be observed.";
  }
  return "Session-observed usage status, not a live percentage (no provider exposes numeric quota remaining).";
}

export const __quotaTestOnly = {
  clear(): void {
    quotaObservations.clear();
  },
  /**
   * Directly set an observation with an arbitrary `observedAt`, bypassing
   * recordQuotaObservation's "now" timestamp — needed to test callers that
   * gate on observation recency (e.g. runAiToFile's backup-skip check in
   * reviewActions.ts) against an observation old enough that it should no
   * longer apply, which the public recording API can't produce on demand.
   */
  setObservation(
    stage: TaskStage,
    modelId: string | undefined,
    observation: QuotaObservation
  ): void {
    quotaObservations.set(quotaKey(stage, modelId), observation);
  },
};
