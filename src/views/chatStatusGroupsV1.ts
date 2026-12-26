/**
 * chat2 Step 4: turns Ensemble's own status lines into one collapsed row per run.
 *
 * Pure (no `vscode`). Runs are worked out first, over every entry of the stage shown; only then are
 * lines grouped. Everything is read from the saved line text and the ids entries already carry, so an
 * ending this cannot read shows as its own word or "no ending recorded", never as "finished".
 */
import type { TaskStage } from "../types/taskProgress";
import { describeRoundActionV1 } from "../utils/stageActionWordingV1";
import type { StepKindV1 } from "../utils/stepLabelsV1";
import { formatTimeHHmm } from "../utils/timeFormat";
import {
  chatEntryWeightV1,
  LEGACY_PLAN_DEVIATION_LINE_PATTERN_V1,
  type TranscriptFilterEntryV1,
} from "./chatTranscriptFilterV1";

export interface StatusEntryV1 extends TranscriptFilterEntryV1 {
  readonly at: string;
  readonly intentId?: string;
  readonly atLabel?: string;
  readonly atTitle?: string;
}

export type StatusTimelineItemV1<E extends StatusEntryV1, D extends { readonly decisionId: string }> =
  | { readonly type: "message"; readonly value: E }
  | { readonly type: "decision"; readonly value: D };

export interface StatusLineViewV1 {
  readonly id: string;
  readonly summary: string;
  readonly text: string;
  readonly atLabel: string;
  readonly atTitle: string;
  readonly expandable: boolean;
  readonly expanded: boolean;
}

export interface StatusGroupViewV1 {
  readonly id: string;
  readonly summary: string;
  /** The full reason of a bad ending, for the row's tooltip. */
  readonly reason?: string;
  readonly expanded: boolean;
  readonly lines: readonly StatusLineViewV1[];
}

export type GroupedTimelineItemV1<E extends StatusEntryV1, D extends { readonly decisionId: string }> =
  | StatusTimelineItemV1<E, D>
  | { readonly type: "statusGroup"; readonly value: StatusGroupViewV1 };

export interface StatusGroupsContextV1 {
  readonly openDecisionIds?: ReadonlySet<string>;
  /** `startedAt` of the non-waiting operation live on the shown stage, when there is one. */
  readonly liveStartedAt?: number;
  /** `startedAt` of each round ledger row, by round id. */
  readonly roundStartTimes?: ReadonlyMap<string, string>;
  readonly expandedIds?: ReadonlySet<string>;
}

export interface RunEndingV1 {
  readonly step?: string;
  readonly state: string;
  readonly reason?: string;
  readonly score?: string;
  readonly typeCheckFailed?: boolean;
  readonly continuationOwed?: boolean;
  readonly handBack?: string;
}

export interface StatusRunV1 {
  readonly start: number;
  /** `Number.POSITIVE_INFINITY` for the live run, which reaches up to now. */
  readonly end: number;
  readonly label?: string;
  readonly closeIndex?: number;
  readonly live: boolean;
}

export interface StatusRunsV1 {
  readonly runs: readonly StatusRunV1[];
  /** Entry indexes of start lines that are not shown (duplicates and overtaken "is starting" lines). */
  readonly dropped: ReadonlySet<number>;
  readonly runOfIndex: ReadonlyMap<number, number>;
}

const SUMMARY_MAX_CHARS_V1 = 100;
const DUPLICATE_START_WINDOW_MS_V1 = 60_000;
const LIVE_START_SLACK_MS_V1 = 60_000;
const QUIET_GAP_MS_V1 = 30 * 60_000;
const ANCHOR_MATCH_CHARS_V1 = 60;
// The start of `AUTO_UPDATE_WARNING_TEXT_V1`; that module imports VS Code, so this one cannot import it.
const AUTO_UPDATE_WARNING_PREFIX_V1 = "VS Code may update Ensemble during this run";

function stripEmphasisV1(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 1 && trimmed.startsWith("_") && trimmed.endsWith("_") ? trimmed.slice(1, -1) : trimmed;
}

/** The first sentence of a line, at most 100 characters, without the surrounding `_…_`. */
export function statusLineSummaryV1(text: string): string {
  const flat = stripEmphasisV1(text).replace(/\s+/g, " ").trim();
  const end = /[.!?](?= |$)/.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length > SUMMARY_MAX_CHARS_V1
    ? `${sentence.slice(0, SUMMARY_MAX_CHARS_V1 - 1).trimEnd()}…`
    : sentence;
}

const ACTION_TEXTS_V1: ReadonlySet<string> = new Set(
  (["review", "re-review", "apply-review", "implementation", "continuation"] as StepKindV1[]).flatMap((mode) =>
    ([undefined, "plan", "impl", "publish"] as (TaskStage | undefined)[]).map((stage) =>
      describeRoundActionV1(mode, stage)
    )
  )
);

/** Parts of an `_Ended:` line that always follow any reason, so nothing after them can be one. */
function isTailPartV1(part: string): boolean {
  return (
    ACTION_TEXTS_V1.has(part) ||
    /^mode \S+$/.test(part) ||
    part.startsWith("model ") ||
    /[\\/]runs[\\/][^\\/]+\.(?:log|md|txt|jsonl?)$/.test(part)
  );
}

function isKnownPartV1(part: string): boolean {
  return (
    isTailPartV1(part) ||
    part.startsWith("continuation of the round started ") ||
    part === "type-check failed" ||
    part === "a continuation is owed" ||
    /^score \d/.test(part) ||
    /^\d+ file\(s\) changed/.test(part) ||
    part === "no files changed" ||
    part === "files changed (exact set unknown)" ||
    part.startsWith("re-raised a blocker the plan declares out of scope:") ||
    part.startsWith("provenance degraded:") ||
    /^task\.md is \d+ KB$/.test(part) ||
    /^\d+% of the review-input limit/.test(part) ||
    part.startsWith("Review the changes or run another Implementation round") ||
    part.startsWith("No follow-up was scheduled")
  );
}

const OPERATION_STATES_V1 = /^(succeeded|completed|failed|cancelled|interrupted|refused|stopped|rejected|dropped|quota-blocked)\b/;

function parseLedgerEndingV1(body: string): RunEndingV1 {
  const parts = body.slice("Ended: ".length).split(" — ");
  const step = parts[0]!;
  const state = (parts[1] ?? "").trim() || "ended";
  const rest = parts.slice(2);
  const score = rest.map((part) => /^score (\d+(?:\.\d+)?)(?:\/10)?(?= ·|,|$)/.exec(part)?.[1]).find((s) => s !== undefined);
  const handBack = rest.find((part) => part.startsWith("Review the changes or run another Implementation round"));
  const reasonParts: string[] = [];
  for (const part of rest) {
    if (reasonParts.length === 0) {
      if (isTailPartV1(part)) break;
      if (!isKnownPartV1(part)) reasonParts.push(part);
    } else {
      if (isKnownPartV1(part)) break;
      reasonParts.push(part);
    }
  }
  const reason = reasonParts.join(" — ").trim().replace(/[.\s]+$/, "");
  return {
    step,
    state,
    ...(reason ? { reason } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(rest.includes("type-check failed") ? { typeCheckFailed: true } : {}),
    ...(rest.includes("a continuation is owed") ? { continuationOwed: true } : {}),
    ...(handBack !== undefined ? { handBack } : {}),
  };
}

function parseOperationEndingV1(body: string): RunEndingV1 | undefined {
  const parts = body.slice("Ended ".length).replace(/\.$/, "").split(" — ");
  if (parts.length < 2) return undefined;
  let stateAt = parts.findIndex((part, index) => index > 0 && OPERATION_STATES_V1.test(part));
  if (stateAt < 0) stateAt = 1;
  const tail = parts.slice(stateAt).join(" — ");
  const known = OPERATION_STATES_V1.exec(tail)?.[1];
  const state = known ?? tail.split(":")[0]!.trim();
  let after = tail.slice(state.length);
  if (state === "refused") after = after.replace(/^ — it did not start/, "");
  const reason = after.replace(/^(?::| — )\s*/, "").trim().replace(/[.\s]+$/, "");
  return { step: parts[0]!, state, ...(reason ? { reason } : {}) };
}

/** Read either ending format: a round's `_Ended: …_` or an operation's `Ended … — ….`. */
export function parseRunEndingV1(text: string): RunEndingV1 | undefined {
  const body = stripEmphasisV1(text);
  if (body.startsWith("Ended: ")) return parseLedgerEndingV1(body);
  if (body.startsWith("Ended ")) return parseOperationEndingV1(body);
  return undefined;
}

type LineV1 =
  | { readonly type: "autoStart"; readonly intentId?: string }
  | { readonly type: "started"; readonly label: string; readonly key: string }
  | { readonly type: "opEnd"; readonly key: string; readonly ending: RunEndingV1 }
  | { readonly type: "ledgerEnd"; readonly roundId?: string; readonly ending: RunEndingV1 }
  | { readonly type: "visibleEnd"; readonly roundId: string }
  | { readonly type: "starting"; readonly name: string }
  | { readonly type: "stopped"; readonly name: string }
  | { readonly type: "answered" | "withdrawn" | "leadIn" | "other" };

const RESUME_TASK_LABEL_V1 = "Resume Task";

function labelKeyV1(label: string): string {
  return label.startsWith("Applying ") ? "Applying" : label;
}

function classifyLineV1(entry: StatusEntryV1): LineV1 {
  if (entry.role !== "assistant") return { type: "other" };
  const text = entry.text.trim();
  const stopped = /^(.+) stopped before it started, so nothing ran\./.exec(text);
  if (stopped) return { type: "stopped", name: stopped[1]! };
  if (chatEntryWeightV1(entry) === "conversation") {
    return entry.kind === undefined && entry.roundId !== undefined
      ? { type: "visibleEnd", roundId: entry.roundId }
      : { type: "other" };
  }
  if (text.startsWith("_Auto-starting:")) {
    return { type: "autoStart", ...(entry.intentId !== undefined ? { intentId: entry.intentId } : {}) };
  }
  if (text.startsWith("_Ended:")) {
    const ending = parseRunEndingV1(text);
    if (ending) return { type: "ledgerEnd", ...(entry.roundId !== undefined ? { roundId: entry.roundId } : {}), ending };
  }
  const started = /^Started ([\s\S]+?) at (?:\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}[ T\d:]*)\.$/.exec(text);
  if (started) {
    const body = started[1]!;
    const head = body.split(" — ")[0]!;
    // A detail follows the stage, or the apply label, which names none; a label may itself hold ": ".
    const label = (head === body || body.startsWith("Applying ") ? head.split(": ")[0]! : head).trim();
    return { type: "started", label, key: labelKeyV1(label) };
  }
  if (/^Ended (?!:)/.test(text)) {
    const ending = parseRunEndingV1(text);
    if (ending) return { type: "opEnd", key: labelKeyV1(ending.step ?? ""), ending };
  }
  const starting = /^(.+) is (?:still )?starting(?: — wait here; progress appears below\.| \([\d.]+ min\)\.)$/.exec(text);
  if (starting) return { type: "starting", name: starting[1]! };
  if (/^(?:Recorded:|Dismissed[: ])/.test(text)) return { type: "answered" };
  if (text.startsWith("Withdrawn: ")) return { type: "withdrawn" };
  if (/^(?:Review scope:|Using the Publish Checks|Reviewing .+ again )/.test(text)) return { type: "leadIn" };
  return { type: "other" };
}

/** Start lines that are not shown: duplicate "Started" lines and overtaken "is starting" lines. */
function droppedStartLinesV1(entries: readonly StatusEntryV1[], lines: readonly LineV1[]): Set<number> {
  const dropped = new Set<number>();
  const lastStart = new Map<string, { readonly at: number; readonly label: string }>();
  lines.forEach((line, index) => {
    const at = Date.parse(entries[index]!.at);
    if (line.type === "started") {
      const previous = lastStart.get(line.key);
      if (previous !== undefined && at - previous.at <= DUPLICATE_START_WINDOW_MS_V1) {
        dropped.add(index);
      } else {
        lastStart.set(line.key, { at, label: line.label });
      }
    } else if (line.type === "opEnd") {
      lastStart.delete(line.key);
    } else if (line.type === "ledgerEnd") {
      // A round's ending stands in for the operation's "Ended" line, so a later start is a retry.
      const step = stepWithoutStageV1(line.ending.step ?? "");
      for (const [key, start] of lastStart) {
        if (isSameStepV1(start.label, step)) lastStart.delete(key);
      }
    } else if (line.type === "visibleEnd") {
      lastStart.clear();
    } else if (line.type === "starting") {
      for (let later = index + 1; later < lines.length; later++) {
        const next = lines[later]!;
        const soon = Date.parse(entries[later]!.at) - at <= DUPLICATE_START_WINDOW_MS_V1;
        if ((next.type === "started" && soon) || (next.type === "stopped" && next.name === line.name)) {
          dropped.add(index);
          break;
        }
      }
    }
  });
  return dropped;
}

/** The kind of step a start label or a round's step name stands for. */
function stepKindOfV1(name: string): "apply" | "review" | "implementation" | "plan" | undefined {
  if (/^(?:Applying |Apply Review)/.test(name)) return "apply";
  if (/review/i.test(name)) return "review";
  if (/^(?:(?:Run|Generate) )?Implementation|^Continuation/.test(name)) return "implementation";
  return /^(?:(?:Run|Generate) )?Plan$/.test(name) ? "plan" : undefined;
}

function isEndingLineV1(line: LineV1): boolean {
  return line.type === "opEnd" || line.type === "ledgerEnd" || line.type === "visibleEnd";
}

/** The operation a start or ending line names; "Resume Task" only wraps another one, so it names none. */
function operationOfV1(line: LineV1): string | undefined {
  const name =
    line.type === "started"
      ? line.label
      : line.type === "opEnd" || line.type === "ledgerEnd"
        ? stepWithoutStageV1(line.ending.step ?? "")
        : "";
  return name === "" || name === RESUME_TASK_LABEL_V1 ? undefined : name;
}

function isSameStepV1(first: string, second: string): boolean {
  const kind = stepKindOfV1(first);
  return labelKeyV1(first) === labelKeyV1(second) || (kind !== undefined && kind === stepKindOfV1(second));
}

/** Match each start to its end: by id, then by label, then by elimination; rounds with no start stand alone. */
export function findStatusRunsV1(entries: readonly StatusEntryV1[], liveStartedAt?: number): StatusRunsV1 {
  const lines = entries.map(classifyLineV1);
  const dropped = droppedStartLinesV1(entries, lines);
  const matches = new Map<number, number>();
  const usedEnds = new Set<number>();
  const match = (start: number, end: number): void => {
    matches.set(start, end);
    usedEnds.add(end);
  };
  const isStart = (index: number): boolean => {
    const line = lines[index]!;
    if (dropped.has(index)) return false;
    return line.type === "autoStart" || (line.type === "started" && line.label !== RESUME_TASK_LABEL_V1);
  };
  lines.forEach((line, index) => {
    if (line.type !== "autoStart" || line.intentId === undefined) return;
    for (let end = lines.length - 1; end > index; end--) {
      const ending = lines[end]!;
      if ((ending.type === "ledgerEnd" || ending.type === "visibleEnd") && ending.roundId === line.intentId) {
        match(index, end);
        return;
      }
    }
  });
  const openByKey = new Map<string, number>();
  lines.forEach((line, index) => {
    if (line.type === "started" && isStart(index)) {
      openByKey.set(line.key, index);
    } else if (line.type === "opEnd") {
      const start = openByKey.get(line.key);
      if (start !== undefined) {
        match(start, index);
        openByKey.delete(line.key);
      }
    }
  });
  const liveCandidate = (): number | undefined => {
    if (liveStartedAt === undefined) return undefined;
    // An ending written before the live operation began closed an earlier run, even when it has not
    // been matched to that run's start yet (a round that speaks for its operation).
    const earlier = lines.reduce(
      (last, line, index) => (isEndingLineV1(line) && Date.parse(entries[index]!.at) < liveStartedAt ? index : last),
      -1
    );
    for (let index = earlier + 1; index < lines.length; index++) {
      if (!isStart(index) || matches.has(index)) continue;
      if (Date.parse(entries[index]!.at) < liveStartedAt - LIVE_START_SLACK_MS_V1) continue;
      let inside = false;
      for (const [start, end] of matches) {
        if (start < index && end > index) inside = true;
      }
      if (!inside) return index;
    }
    return undefined;
  };
  const protectedStart = liveCandidate();
  let lastEnding = -1;
  lines.forEach((line, index) => {
    if (line.type === "opEnd" && !usedEnds.has(index) && line.key !== RESUME_TASK_LABEL_V1) {
      const open: number[] = [];
      for (let start = lastEnding + 1; start < index; start++) {
        if (isStart(start) && !matches.has(start)) open.push(start);
      }
      if (open.length === 1 && open[0] !== protectedStart) match(open[0]!, index);
    }
    if (line.type === "opEnd" || line.type === "ledgerEnd" || line.type === "visibleEnd") lastEnding = index;
  });
  const liveStart = liveCandidate();

  // An automatic start's line announces the "Started" line right after it: one run, not two.
  const announcedStart = (auto: number): number | undefined => {
    for (let index = auto + 1; index < lines.length; index++) {
      if (Date.parse(entries[index]!.at) - Date.parse(entries[auto]!.at) > DUPLICATE_START_WINDOW_MS_V1) break;
      if (isEndingLineV1(lines[index]!)) break;
      if (isStart(index)) return index;
    }
    return undefined;
  };
  interface Interval {
    start: number;
    end: number;
    closeIndex?: number;
    label?: string;
    live: boolean;
  }
  const intervals: Interval[] = [];
  lines.forEach((line, index) => {
    if (!isStart(index)) return;
    const close = matches.get(index);
    const announced = close === undefined && line.type === "autoStart" ? announcedStart(index) : undefined;
    const live = index === liveStart;
    intervals.push({
      start: index,
      end: live ? Number.POSITIVE_INFINITY : (close ?? announced ?? index),
      ...(close !== undefined ? { closeIndex: close } : {}),
      ...(line.type === "started" ? { label: line.label } : {}),
      live,
    });
  });
  // The operation's own "Ended" line is left out when its round writes one, so a recent start of the
  // same kind of step, with no other start or ending since, is closed by that round.
  const startAwaitingRound = (round: number, step: string): Interval | undefined => {
    let previousStatusAt: number | undefined;
    for (let index = round - 1; index >= 0; index--) {
      if (dropped.has(index)) continue;
      if (previousStatusAt === undefined && chatEntryWeightV1(entries[index]!) === "status") {
        previousStatusAt = Date.parse(entries[index]!.at);
        if (Date.parse(entries[round]!.at) - previousStatusAt > QUIET_GAP_MS_V1) return undefined;
      }
      const line = lines[index]!;
      if (isEndingLineV1(line)) return undefined;
      if (!isStart(index)) continue;
      const kind = line.type === "started" ? stepKindOfV1(line.label) : undefined;
      if (kind === undefined || kind !== stepKindOfV1(stepWithoutStageV1(step))) return undefined;
      return intervals.find((run) => run.start === index && run.closeIndex === undefined && !run.live);
    }
    return undefined;
  };
  // A round with no start is a run of its own; two of them with different round ids are two runs.
  const loneRounds = new Map<string, Interval>();
  lines.forEach((line, index) => {
    if (line.type !== "ledgerEnd") return;
    if (intervals.some((run) => run.start <= index && run.end >= index)) return;
    const key = line.roundId ?? `#${index}`;
    const existing = loneRounds.get(key);
    if (existing) {
      existing.end = index;
      existing.closeIndex = index;
    } else {
      const own = startAwaitingRound(index, line.ending.step ?? "");
      if (own) {
        own.end = index;
        own.closeIndex = index;
      }
      loneRounds.set(key, own ?? { start: index, end: index, closeIndex: index, live: false });
    }
  });
  const sorted = [...new Set([...intervals, ...loneRounds.values()])].sort(
    (a, b) => a.start - b.start || b.end - a.end
  );
  const runs: Interval[] = [];
  for (const next of sorted) {
    const current = runs[runs.length - 1];
    if (current && next.start <= current.end) {
      // The outermost start names the run; a later interval reaching further brings its closing line.
      if (next.end > current.end) {
        current.end = next.end;
        current.closeIndex = next.closeIndex;
      }
      current.label ??= next.label;
      current.live ||= next.live;
    } else {
      runs.push({ ...next });
    }
  }
  const runOfIndex = new Map<number, number>();
  runs.forEach((run, id) => {
    for (let index = run.start; index <= Math.min(run.end, lines.length - 1); index++) {
      runOfIndex.set(index, id);
    }
  });
  return { runs, dropped, runOfIndex };
}

function isSuccessV1(ending: RunEndingV1): boolean {
  return ending.state === "completed" || ending.state === "succeeded";
}

function describeEndingV1(ending: RunEndingV1): { readonly text: string; readonly reason?: string } {
  if (isSuccessV1(ending)) {
    const owed = [
      ...(ending.typeCheckFailed ? ["type-check failed"] : []),
      ...(ending.continuationOwed ? ["a continuation is owed"] : []),
    ];
    if (owed.length > 0) return { text: `finished, but ${owed.join(" and ")}` };
    return { text: ending.handBack !== undefined ? `finished · ${ending.handBack}` : "finished" };
  }
  const words: Readonly<Record<string, string>> = {
    rejected: "result rejected",
    "quota-blocked": "stopped by a usage limit",
    dropped: "did not start",
    refused: "did not start",
  };
  const word = words[ending.state] ?? ending.state;
  return ending.reason !== undefined
    ? { text: `${word}: ${statusLineSummaryV1(ending.reason)}`, reason: ending.reason }
    : { text: word };
}

export interface RunStandingInputV1 {
  /** Every round ending in the row, and every operation ending in it that did not succeed, in order. */
  readonly rounds: readonly RunEndingV1[];
  /** The run's own closing line, when the row holds it. */
  readonly closing?: RunEndingV1;
  readonly hasRun: boolean;
  readonly live?: boolean;
  readonly continuesBelow?: boolean;
  readonly visibleEndingBelow?: boolean;
  readonly openCards?: number;
}

/** "How it stands" for one row. `finished` needs a recorded success; `running` never replaces an ending. */
export function describeRunStandingV1(input: RunStandingInputV1): { readonly text?: string; readonly reason?: string } {
  const { rounds, closing } = input;
  const last = rounds[rounds.length - 1];
  const failedRounds = rounds.filter((round) => !isSuccessV1(round));
  let shown: RunEndingV1 | undefined;
  let text: string | undefined;
  let reason: string | undefined;
  let countsEarlier = false;
  const show = (ending: RunEndingV1): void => {
    shown = ending;
    ({ text, reason } = describeEndingV1(ending));
  };
  if (input.visibleEndingBelow) {
    text = "ended, see the message below";
    countsEarlier = true;
  } else if (input.continuesBelow) {
    if (last && !isSuccessV1(last)) {
      show(last);
    } else {
      text = "continues below";
      countsEarlier = true;
    }
  } else if (input.live) {
    text = "running";
    countsEarlier = true;
  } else if (last && !isSuccessV1(last)) {
    show(last);
  } else if (closing && !isSuccessV1(closing)) {
    show(closing);
  } else if (last ?? closing) {
    show((last ?? closing)!);
    countsEarlier = true;
  } else if (input.hasRun) {
    text = "no ending recorded";
  }
  const open = input.openCards ?? 0;
  if (open > 0) {
    const cards = open === 1 ? "the card below" : `the ${open} cards below`;
    if (text === "running") {
      text = `running · ${open} card${open === 1 ? "" : "s"} below`;
    } else if (text === "finished" || text?.startsWith("finished · ")) {
      text = `stopped, choose on ${cards}`;
    } else {
      text = text === undefined ? `choose on ${cards}` : `${text} · choose on ${cards}`;
    }
  }
  const earlier = countsEarlier ? failedRounds.filter((round) => round !== shown).length : 0;
  if (earlier > 0) {
    text = `${text} · ${earlier} earlier round${earlier === 1 ? "" : "s"} didn't finish`;
  }
  return { ...(text !== undefined ? { text } : {}), ...(reason !== undefined ? { reason } : {}) };
}

/** `Apply Review (High-Level Code Review)` → `Apply Review`; stage names can nest brackets. */
function stepWithoutStageV1(step: string): string {
  if (!step.endsWith(")")) return step;
  let depth = 0;
  for (let index = step.length - 1; index >= 0; index--) {
    if (step[index] === ")") depth++;
    else if (step[index] === "(" && --depth === 0) return step.slice(0, index).trim();
  }
  return step;
}

function timeOfDayV1(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? formatTimeHHmm(new Date(ms)) : "";
}

/** The plan-deviation line of an older build, shortened when its cards are found, so their text is not repeated. */
function shortDeviationLineV1(
  entries: readonly StatusEntryV1[],
  index: number
): { readonly summary: string; readonly text: string } | undefined {
  const entry = entries[index]!;
  const match = LEGACY_PLAN_DEVIATION_LINE_PATTERN_V1.exec(entry.text.trim());
  if (!match) return undefined;
  const found = new Set<string>();
  for (let before = index - 1; before >= 0; before--) {
    const anchor = entries[before]!;
    if (anchor.text.trim().startsWith("_Ended:")) break;
    if (anchor.kind !== "decision" || anchor.decisionId === undefined) continue;
    const body = anchor.text.replace(/^Decision raised: /, "").slice(0, ANCHOR_MATCH_CHARS_V1);
    if (body.length > 0 && entry.text.includes(body)) found.add(anchor.decisionId);
  }
  if (found.size === 0) {
    return { summary: `${match[1]} completed with plan deviations`, text: entry.text };
  }
  const short = `${match[1]} completed · ${found.size} decision${found.size === 1 ? "" : "s"} below`;
  return { summary: short, text: short };
}

interface RowV1<E, D> {
  readonly indexes: number[];
  readonly cards: D[];
  readonly above: E[];
  runId?: number;
  lastEndingRoundId?: string;
  hasEnding: boolean;
  hasNonLeadIn: boolean;
}

function isLeadInV1(line: LineV1): boolean {
  return (
    line.type === "autoStart" ||
    line.type === "started" ||
    line.type === "starting" ||
    line.type === "answered" ||
    line.type === "leadIn"
  );
}

/**
 * The sorted timeline with its status lines replaced by `statusGroup` items. Anchors are left out,
 * conversation entries stay as they are, and cards raised during a row follow it.
 */
export function buildStatusGroupsV1<E extends StatusEntryV1, D extends { readonly decisionId: string }>(
  timeline: readonly StatusTimelineItemV1<E, D>[],
  context: StatusGroupsContextV1 = {}
): GroupedTimelineItemV1<E, D>[] {
  const entries: E[] = [];
  for (const item of timeline) {
    if (item.type === "message") entries.push(item.value);
  }
  const lines = entries.map(classifyLineV1);
  const { runs, dropped, runOfIndex } = findStatusRunsV1(entries, context.liveStartedAt);
  const result: GroupedTimelineItemV1<E, D>[] = [];
  const idCounts = new Map<string, number>();
  const stableId = (prefix: string, entry: E): string => {
    const base = `${prefix}:${entry.at}:${entry.roundId ?? ""}`;
    const seen = idCounts.get(base) ?? 0;
    idCounts.set(base, seen + 1);
    return `${base}:${seen}`;
  };
  const expandedIds = context.expandedIds ?? new Set<string>();
  let row: RowV1<E, D> | undefined;

  const buildGroup = (current: RowV1<E, D>, below: { continues: boolean; visibleEnding: boolean }): StatusGroupViewV1 => {
    const first = entries[current.indexes[0]!]!;
    const last = entries[current.indexes[current.indexes.length - 1]!]!;
    const id = stableId("g", first);
    const views = current.indexes.map((index): StatusLineViewV1 => {
      const entry = entries[index]!;
      const short = shortDeviationLineV1(entries, index);
      const text = stripEmphasisV1(short?.text ?? entry.text);
      const summary = short?.summary ?? statusLineSummaryV1(entry.text);
      const lineId = stableId("l", entry);
      return {
        id: lineId,
        summary,
        text,
        atLabel: entry.atLabel ?? "",
        atTitle: entry.atTitle ?? "",
        expandable: summary !== text,
        expanded: expandedIds.has(lineId),
      };
    });
    const runIds = [...new Set(current.indexes.map((index) => runOfIndex.get(index)).filter((n) => n !== undefined))];
    const rowRuns = runIds.map((runId) => runs[runId]!);
    const rowLines = current.indexes.map((index) => lines[index]!);
    const rounds: RunEndingV1[] = [];
    let closing: RunEndingV1 | undefined;
    let score: string | undefined;
    // The step of a round that didn't succeed, until a start or another ending follows it.
    let failedStep: string | undefined;
    for (const index of current.indexes) {
      const line = lines[index]!;
      if (line.type === "started") failedStep = undefined;
      if (line.type !== "ledgerEnd" && line.type !== "opEnd") continue;
      const step = stepWithoutStageV1(line.ending.step ?? "");
      // The operation can report the same failure as its round; it is counted once, as the round.
      const repeatsRound = line.type === "opEnd" && failedStep !== undefined && isSameStepV1(failedStep, step);
      failedStep = line.type === "ledgerEnd" && !isSuccessV1(line.ending) ? step : undefined;
      // With no run, a named operation's success is the row's own ending, so it can read "finished".
      const isClosing =
        rowRuns.some((run) => run.closeIndex === index) ||
        (rowRuns.length === 0 && isSuccessV1(line.ending) && operationOfV1(line) !== undefined);
      if (isClosing) closing = line.ending;
      if (line.type === "ledgerEnd") {
        rounds.push(line.ending);
        score = line.ending.score ?? score;
      } else if (!isClosing && !repeatsRound && !isSuccessV1(line.ending)) {
        rounds.push(line.ending);
      }
    }
    const openCards = current.cards.filter((card) => context.openDecisionIds?.has(card.decisionId)).length;
    const standing = describeRunStandingV1({
      rounds,
      ...(closing !== undefined ? { closing } : {}),
      hasRun: rowRuns.length > 0,
      live: rowRuns.some((run) => run.live),
      continuesBelow: below.continues,
      visibleEndingBelow: below.visibleEnding,
      openCards,
    });

    let name = rowRuns.map((run) => run.label).find((label) => label !== undefined);
    if (name === undefined && rowRuns.length > 0) {
      const steps = rowLines.flatMap((line) =>
        line.type === "ledgerEnd" && line.ending.step ? [stepWithoutStageV1(line.ending.step)] : []
      );
      name = steps.length > 0 ? [...new Set(steps)].join(" + ") : "Automatic run";
    }
    if (name === undefined) {
      const operations = rowLines.flatMap((line) => (line.type === "opEnd" ? (operationOfV1(line) ?? []) : []));
      if (operations.length > 0) name = [...new Set(operations)].join(" + ");
    }
    if (name === undefined) {
      const answered = rowLines.filter((line) => line.type === "answered").length;
      const withdrawn = rowLines.filter((line) => line.type === "withdrawn").length;
      name =
        answered > 0
          ? `Answered ${answered} card${answered === 1 ? "" : "s"}`
          : withdrawn > 0
            ? `${withdrawn} card${withdrawn === 1 ? "" : "s"} withdrawn`
            : "Ensemble notes";
    }

    // A run with only an end line has no start time of its own; the round ledger may still have it.
    const firstLine = rowLines[0]!;
    const firstRunId = runOfIndex.get(current.indexes[0]!);
    const roundStart =
      firstLine.type === "ledgerEnd" &&
      firstLine.roundId !== undefined &&
      firstRunId !== undefined &&
      runs[firstRunId]!.start === current.indexes[0]
        ? context.roundStartTimes?.get(firstLine.roundId)
        : undefined;
    const from = timeOfDayV1(roundStart ?? first.at);
    const to = timeOfDayV1(last.at);
    const count = `${views.length} line${views.length === 1 ? "" : "s"}`;
    const summary = [
      `${name} ${from === to ? from : `${from}–${to}`}`,
      ...(score !== undefined ? [`review ${score}/10`] : []),
      ...(standing.text !== undefined ? [standing.text] : []),
    ].join(" · ");
    return {
      id,
      summary: `${summary} (${count})`,
      ...(standing.reason !== undefined ? { reason: standing.reason } : {}),
      expanded: expandedIds.has(id),
      lines: views,
    };
  };

  /** Emit the open row. `messageIndex` is the conversation entry that ends it, when one does. */
  const flush = (messageIndex?: number): void => {
    if (!row) return;
    const current = row;
    row = undefined;
    let continues = false;
    let visibleEnding = false;
    if (messageIndex !== undefined) {
      const lastIndex = current.indexes[current.indexes.length - 1]!;
      const runId = runOfIndex.get(lastIndex);
      if (runId !== undefined) {
        continues = entries.some(
          (entry, index) =>
            index > messageIndex &&
            runOfIndex.get(index) === runId &&
            !dropped.has(index) &&
            chatEntryWeightV1(entry) === "status"
        );
      }
      // The run's own visible ending may follow other messages; one right below only speaks for a row
      // that recorded no ending of its own.
      const close = runId !== undefined ? runs[runId]!.closeIndex : undefined;
      const closesVisibly = close !== undefined && close > lastIndex && lines[close]!.type === "visibleEnd";
      const endedByNext =
        lines[messageIndex]!.type === "visibleEnd" &&
        !current.indexes.some((index) => lines[index]!.type === "ledgerEnd" || lines[index]!.type === "opEnd");
      visibleEnding = !continues && (closesVisibly || endedByNext);
    }
    for (const warning of current.above) result.push({ type: "message", value: warning });
    result.push({ type: "statusGroup", value: buildGroup(current, { continues, visibleEnding }) });
    for (const card of current.cards) result.push({ type: "decision", value: card });
  };

  let index = -1;
  for (const item of timeline) {
    if (item.type === "decision") {
      if (row) row.cards.push(item.value);
      else result.push(item);
      continue;
    }
    index++;
    const entry = entries[index]!;
    const weight = chatEntryWeightV1(entry);
    if (weight === "anchor") continue;
    if (weight === "conversation") {
      // The auto-update warning stays in full above the row it falls in, without splitting it.
      if (row && entry.role === "assistant" && entry.text.startsWith(AUTO_UPDATE_WARNING_PREFIX_V1)) {
        row.above.push(entry);
        continue;
      }
      flush(index);
      result.push(item);
      continue;
    }
    if (dropped.has(index)) continue;
    const line = lines[index]!;
    const isEnding = line.type === "ledgerEnd" || line.type === "opEnd";
    const roundId = isEnding ? entry.roundId : undefined;
    const runId = runOfIndex.get(index);
    if (row) {
      const previous = row.indexes[row.indexes.length - 1]!;
      const sameRun = runId !== undefined && runId === row.runId;
      // One row never holds two runs, nor a run after an ending that belongs to none: either would
      // let one run's outcome stand for the other.
      const otherRun = runId !== undefined && !sameRun && (row.runId !== undefined || row.hasEnding);
      // An "Ended" line with no start belongs to no run; another operation's row would rename its outcome.
      const ended = line.type === "opEnd" && runId === undefined ? operationOfV1(line) : undefined;
      const otherOperation =
        ended !== undefined &&
        row.indexes.some((held) => {
          const operation = operationOfV1(lines[held]!);
          return operation !== undefined && !isSameStepV1(operation, ended);
        });
      if (
        otherRun ||
        otherOperation ||
        (!sameRun &&
          (Date.parse(entry.at) - Date.parse(entries[previous]!.at) > QUIET_GAP_MS_V1 ||
            (roundId !== undefined && row.lastEndingRoundId !== undefined && roundId !== row.lastEndingRoundId) ||
            (isLeadInV1(line) && row.hasNonLeadIn)))
      ) {
        flush();
      }
    }
    row ??= { indexes: [], cards: [], above: [], hasEnding: false, hasNonLeadIn: false };
    row.indexes.push(index);
    row.runId ??= runId;
    if (roundId !== undefined) row.lastEndingRoundId = roundId;
    if (isEnding) row.hasEnding = true;
    if (!isLeadInV1(line)) row.hasNonLeadIn = true;
  }
  flush();
  return result;
}
