/** Writes gathered facts as short labelled lines, conclusions first, within a size limit. */
import { formatStageChainV1 } from "./taskStopReasonV1";
import type { TaskDiagnosisFactsV1 } from "./taskDiagnosisGatherV1";

export const MAX_TASK_FACT_BYTES_V1 = 12 * 1024;
export const MAX_TOTAL_FACT_BYTES_V1 = 60 * 1024;
const MAX_LINE_CHARS_V1 = 600;

const basenameV1 = (value: string): string => value.split(/[\\/]+/).filter(Boolean).at(-1) ?? "";
// An apostrophe between two letters is part of a name (O'Brien), not a closing quote.
const APOSTROPHE_V1 = "(?<=[A-Za-z])'(?=[A-Za-z])";
const nameCharV1 = (excluded: RegExp): string => `(?:${excluded.source}|${APOSTROPHE_V1})`;
// Windows drive and UNC paths may hold spaces inside folder names.
const WINDOWS_PATH_V1 = new RegExp(
  `${/(?:\b[A-Za-z]:[\\/]|\\\\)/.source}(?:${nameCharV1(/[^\\/\r\n"'`<>|:*?]/)}+[\\\\/]+)*${nameCharV1(/[^\\/\s"'`<>|:*?,;()[\]]/)}*`,
  "g"
);
// A Unix folder name may hold spaces too. A space after a file name or colon, or before `--`, `&&` or `and/or`, ends the path.
const UNIX_WORD_V1 = `${nameCharV1(/[^/\s"'`<>|()[\]{},;]/)}+`;
const UNIX_FOLDER_V1 = `${UNIX_WORD_V1}(?:(?<!\\.[A-Za-z][A-Za-z0-9]{0,4}|:) +(?!--|&&|and/or\\b)${UNIX_WORD_V1})*\\/`;
const UNIX_PATH_V1 = new RegExp(
  `${/(^|[\s"'`(=[{<>:,;*|—–]|file:\/\/)\//.source}(?:${UNIX_FOLDER_V1})+${nameCharV1(/[^/\s"'`<>|()[\]{},;:]/)}*`,
  "g"
);
// Action envelopes, and the markers around the facts section of the prompt.
const PROMPT_CONTROL_TEXT_V1 = /\[\[\s*ACTION\s*:|<<<\s*(?:END\s+)?TASK\s+FACTS\s*>>>/gi;

/** Makes a recorded string safe for the prompt: no absolute paths, action envelopes or fact markers, one line. */
export function cleanRecordedTextV1(text: string): string {
  let cleaned = text
    .replace(WINDOWS_PATH_V1, (match) => basenameV1(match))
    .replace(UNIX_PATH_V1, (match, lead: string) => `${lead === "file://" ? "" : lead}${basenameV1(match.slice(lead.length))}`)
    .replace(/\s*[\r\n]+\s*/g, " ");
  // Repeated, so that removing one can't join the pieces of another.
  for (let previous = ""; previous !== cleaned; ) {
    previous = cleaned;
    cleaned = cleaned.replace(PROMPT_CONTROL_TEXT_V1, "");
  }
  return cleaned;
}

const clipV1 = (line: string): string => (line.length > MAX_LINE_CHARS_V1 ? `${line.slice(0, MAX_LINE_CHARS_V1 - 1)}…` : line);

function factLinesV1(facts: TaskDiagnosisFactsV1): string[] {
  const lines: string[] = [];
  const add = (label: string, value: string | undefined): void => {
    if (value) lines.push(`${label}: ${value}`);
  };
  add("Task", `${facts.name} (folder: ${facts.folderName}; status: ${facts.status ?? "unknown"}; stage: ${facts.stage ?? "unknown"})`);

  add("Running state", facts.liveness ? `${facts.liveness.verdict} (${facts.liveness.evidence.join("; ")})` : "unknown");
  add("Restart", facts.liveness?.restart);
  add("After restarting", facts.liveness?.thenCard);
  add("Why it stopped", facts.stop?.category ?? "unknown");
  for (const line of facts.stop?.lines ?? []) add("Stop detail", line);
  for (const layer of facts.stop?.layers ?? []) add("Likely layer", `${layer.layer} (evidence: ${layer.evidence})`);
  add("Likely layer", facts.stop?.layerUnknown);
  add("Count change", facts.countChange?.statement);
  add("Count now", facts.countNow);
  add("Score", facts.stuckScore);
  for (const card of facts.cards) for (const note of card.notes) add("Card warning", note);
  for (const loop of facts.loops) {
    add(
      "Loop",
      `${loop.pattern}: ${loop.rounds} rounds over ${loop.minutes} minutes (${loop.leftoversLeftOut} leftover records left out). Click: ${loop.click}`
    );
  }

  // Above the long lists, so the size limit doesn't cut them.
  add("Review coverage", facts.coverage?.text);
  add("Models of the last round", facts.lastRoundModels);
  for (const chain of facts.chains) add("Models now", formatStageChainV1(chain));

  for (const card of facts.cards) {
    add("Open card", `"${card.title}" (stage ${card.stage}; ${card.ageMinutes ?? "unknown"} minutes old; ${card.holds})`);
    for (const option of card.options) {
      add("  Option", `'${option.label}': ${option.consequence}${option.disabledReason ? ` [disabled: ${option.disabledReason}]` : ""}`);
    }
    add("  Recommended", card.recommendation);
  }
  if (facts.cards.length === 0) add("Open cards", "none");
  for (const question of facts.questions) add("Unanswered question", question);

  if (facts.numbers) {
    const n = facts.numbers;
    add(
      "Plan counts",
      `Tasks pane ${n.ticked}/${n.paneTotal} (${n.paneTotal ? Math.floor((n.ticked / n.paneTotal) * 100) : 0}%); gate ${n.settled}/${n.total} (${
        n.total ? Math.floor((n.settled / n.total) * 100) : 0
      }%); unticked ${n.unticked}`
    );
    add("Why they differ", n.explanation);
    add("Awaiting verification", n.provisionalItems.join("; "));
    add("Open items", n.openItems.join("; "));
    add("Open owner hand-offs", n.handOffs.join("; "));
  }
  if (facts.review) {
    add("Last review", `${facts.review.stage}, score ${facts.review.score ?? "unknown"}/10 (${facts.review.file})`);
    for (const blocker of facts.review.blockers) add("  Blocker", blocker);
    add("  Scope note", facts.review.scopeNote);
  }
  for (const round of facts.recentRounds) add("Recent round", round);
  if (facts.unknown.length) add("Unknown (couldn't be read)", facts.unknown.join(", "));
  return lines.map((line) => clipV1(cleanRecordedTextV1(line)));
}

export function formatTaskDiagnosisV1(facts: TaskDiagnosisFactsV1, maxBytes = MAX_TASK_FACT_BYTES_V1): string {
  const lines = factLinesV1(facts);
  const kept: string[] = [];
  // Room for the line that says what was left out.
  let size = 80;
  for (const line of lines) {
    size += Buffer.byteLength(line, "utf8") + 1;
    if (size > maxBytes) break;
    kept.push(line);
  }
  if (kept.length < lines.length) kept.push(`(left out for size: ${lines.length - kept.length} more lines)`);
  return kept.join("\n");
}

export function formatDiagnosisFactsV1(all: readonly TaskDiagnosisFactsV1[]): string {
  const blocks: string[] = [];
  const omitted: string[] = [];
  let size = 1024;
  for (const facts of all) {
    const block = formatTaskDiagnosisV1(facts);
    const bytes = Buffer.byteLength(block, "utf8") + 2;
    if (size + bytes > MAX_TOTAL_FACT_BYTES_V1) {
      omitted.push(cleanRecordedTextV1(facts.name));
      continue;
    }
    size += bytes;
    blocks.push(block);
  }
  if (omitted.length) blocks.push(clipV1(`(left out for size, ask about them by name: ${omitted.join(", ")})`));
  return blocks.join("\n\n");
}
