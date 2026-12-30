/**
 * Which open owner checks the Publish review has already found met, with evidence the owner can open.
 * Pure and display only: nothing here changes what counts as done, verified or held. When in doubt, a
 * check is not reported, so it stays on the card as owed.
 */
import { parseRecordedCompletionChecksEvidenceV1 } from "./completionLint";
import type { OpenOwnerHandOffV1 } from "./implementationChecklist";
import { isStaleReviewArtifactV1 } from "./reviewReadiness";

export interface MetHandOffV1 {
  /** The check's item text, as the open list has it. */
  readonly text: string;
  readonly title: string;
  /** Where to see the evidence. */
  readonly where: string;
}

/** A check's item text without bold, its 'Priority' and 'Covers' parts, or end punctuation. */
export function handOffTitleV1(text: string): string {
  return text
    .replace(/\*\*|__/g, "")
    .replace(/\s*\bPriority:\s*(?:HIGH|MEDIUM|LOW)\b\.?/gi, "")
    .replace(/\s*\bCovers:\s*(?:[^.]|\.(?=\d))*\.?/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s.:;,!?]+$/, "");
}

const HEAD_MOVED_BANNER_RE_V1 = /^> ⚠ Stale: this review examined [0-9a-f]{7,40}, which is no longer HEAD\./im;
const BLOCK_START_RE_V1 = /^<!-- hand-offs-met:start -->[ \t]*\r?$/m;
const BLOCK_END_RE_V1 = /^<!-- hand-offs-met:end -->/;
const GENERATED_SECTION_RE_V1 = /<!-- (?:verification-heading|completion-checks):start -->/;
const MET_RE_V1 = /\b(?:met|settled|settles)\b/;
const GUARD_RE_V1 =
  /\b(?:not|cannot|no|never|partly|once|until|unless|if|when|will|after|yet|still|owed|pending|except)\b|\bapart from\b|n't\b/;
/** An apostrophe inside a word ("the plan's") neither opens nor closes a quote. */
const QUOTED_RE_V1 =
  /(?<![\p{L}\p{N}])'((?:[^'\n]|(?<=[\p{L}\p{N}])'(?=[\p{L}\p{N}]))+)'(?![\p{L}\p{N}])|"([^"\n]+)"|“([^”\n]+)”/gu;

function normalize(text: string): string {
  return text.replace(/\*\*|__/g, "").replace(/[‘’]/g, "'").replace(/\s+/g, " ").toLowerCase();
}

/** Index of `phrase` in `text` on word boundaries, or -1. */
function wordIndex(text: string, phrase: string): number {
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    if (!/[\p{L}\p{N}]/u.test(text[at - 1] ?? "") && !/[\p{L}\p{N}]/u.test(text[at + phrase.length] ?? "")) {
      return at;
    }
  }
  return -1;
}

interface NamedCheck {
  readonly check: OpenOwnerHandOffV1;
  /** The words of the normalized text that name it. */
  readonly spans: string[];
}

/** The checks a normalized text names: by title, or by a quoted phrase of 3+ words found in one title only. */
function checksNamedIn(text: string, checks: readonly OpenOwnerHandOffV1[]): NamedCheck[] {
  const titles = checks.map((check) => ({ check, title: normalize(handOffTitleV1(check.text)) }));
  const named = new Map<OpenOwnerHandOffV1, string[]>();
  const add = (check: OpenOwnerHandOffV1, span: string): void => {
    named.set(check, [...(named.get(check) ?? []), span]);
  };
  for (const { check, title } of titles) {
    if (title && wordIndex(text, title) >= 0) add(check, title);
  }
  for (const match of text.matchAll(QUOTED_RE_V1)) {
    const phrase = (match[1] ?? match[2] ?? match[3] ?? "").trim().replace(/[\s.:;,!?]+$/, "");
    if (phrase.split(" ").length < 3) continue;
    const holders = titles.filter(({ title }) => wordIndex(title, phrase) >= 0);
    if (holders.length === 1) add(holders[0]!.check, phrase);
  }
  return [...named].map(([check, spans]) => ({ check, spans }));
}

/** Paragraphs and list items of the reviewer's prose; headings, quotes, tables and code are left out. */
function proseBlocks(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fenced = false;
  const flush = (): void => {
    if (current.length > 0) blocks.push(current.join(" "));
    current = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      flush();
      continue;
    }
    if (fenced) continue;
    if (!line.trim() || /^\s*(?:#|<!--|>|\|)/.test(line)) {
      flush();
      continue;
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) flush();
    current.push(line.trim());
  }
  flush();
  return blocks;
}

function sentences(block: string): string[] {
  // A title quoted with its priority would otherwise be cut in two.
  return block
    .replace(/\.?\s*Priority:\s*(?:HIGH|MEDIUM|LOW)\.?(?=\*\*)/gi, "")
    .replace(/\*\*|__/g, "")
    .split(/(?<=[.!?]["')\]]?)\s+/);
}

function withoutTitle(line: string, title: string): string {
  const plain = line.replace(/\*\*/g, "");
  const at = plain.toLowerCase().indexOf(title.toLowerCase());
  return at < 0 ? plain : `${plain.slice(0, at)} ${plain.slice(at + title.length)}`;
}

const backticked = (text: string): string[] => [...text.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!.trim());

/**
 * Each open check the review says is met. A marked block, even an empty one, decides alone; without
 * one, the reviewer's own prose is read carefully. A stale review reports none.
 */
export function findMetHandOffsV1(
  checks: readonly OpenOwnerHandOffV1[],
  review: string,
  /** Whether a relative path names a file in the task folder or the workspace. */
  evidenceFileExists: (relativePath: string) => boolean = () => false
): MetHandOffV1[] {
  if (checks.length === 0 || isStaleReviewArtifactV1(review) || HEAD_MOVED_BANNER_RE_V1.test(review)) {
    return [];
  }
  const recorded = parseRecordedCompletionChecksEvidenceV1(review);
  const commands = recorded?.passed ? (recorded.commandsRun ?? []) : [];
  const commandEvidence = (text: string): string | undefined =>
    backticked(text).some((token) => commands.includes(token)) ? "Commands that ran in publish-review.md" : undefined;

  const met = new Map<OpenOwnerHandOffV1, string>();
  const reviewer = review.split(GENERATED_SECTION_RE_V1)[0]!;
  const blockStart = BLOCK_START_RE_V1.exec(reviewer);
  if (blockStart) {
    const lines = reviewer.slice(blockStart.index).split(/\r?\n/).slice(1);
    const end = lines.findIndex((line) => BLOCK_END_RE_V1.test(line));
    for (const line of lines.slice(0, Math.max(end, 0))) {
      const named = checksNamedIn(normalize(line), checks);
      if (named.length !== 1) continue;
      // A command or file the check's own title mentions is not evidence for it.
      const evidence = withoutTitle(line, handOffTitleV1(named[0]!.check.text));
      // The review lists failed runs too, so naming it cannot prove its own claim.
      const file = [...backticked(evidence), ...(evidence.match(/(?:[\w.-]+\/)*[\w-]+\.[A-Za-z0-9]+/g) ?? [])].find(
        (candidate) => !/(?:^|[/\\])publish-review\.md$/i.test(candidate) && evidenceFileExists(candidate)
      );
      const where = commandEvidence(evidence) ?? file;
      if (where !== undefined) met.set(named[0]!.check, where);
    }
  } else {
    for (const block of proseBlocks(reviewer)) {
      const where = commandEvidence(block);
      if (where === undefined) continue;
      for (const sentence of sentences(block)) {
        const text = normalize(sentence);
        const named = checksNamedIn(text, checks);
        if (named.length !== 1) continue;
        const rest = named[0]!.spans.reduce((left, span) => left.split(span).join(" "), text);
        if (MET_RE_V1.test(rest) && !GUARD_RE_V1.test(rest)) met.set(named[0]!.check, where);
      }
    }
  }
  return checks
    .filter((check) => met.has(check))
    .map((check) => ({ text: check.text, title: handOffTitleV1(check.text), where: met.get(check)! }));
}

/** Whether a check's heading, title or details say it needs the new build installed. */
export function handOffNeedsInstallV1(check: OpenOwnerHandOffV1): boolean {
  const said = [check.heading, check.text, ...check.details]
    .join("\n")
    // Installing packages, or saying none is needed, is not installing the new build.
    .replace(/`(?:pnpm|npm|yarn|bun|pip3?|apt(?:-get)?|brew)\s[^`\n]*\binstall\b[^`\n]*`/gi, " ")
    .replace(/\b(?:pnpm|npm|yarn|bun|pip3?|apt-get|apt|brew)\s+install\b/gi, " ")
    .replace(/\b(?:without|no need to|no)\s+(?:an?\s+)?(?:re-?)?install(?:ing|ation)?\b/gi, " ");
  return /\binstall(?:s|ed|ing|ation)?\b|\b(?:new|updated)\s+(?:build|version)\b/i.test(said);
}
