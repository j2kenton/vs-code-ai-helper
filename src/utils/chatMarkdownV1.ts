/**
 * The formatting Chat With AI shows in an AI message: paragraphs, headings, lists, quotes, code blocks, tables,
 * and bold, italic and code inside a line.
 *
 * AI text is untrusted, so it is never turned into HTML. This reads it into the plain data below, and the page
 * (`chatView.ts`) builds each piece with its own fixed tags and sets the words as text. HTML in a message stays
 * visible as typed, pictures are never loaded, and a link shows its address and is not clickable.
 *
 * What is not recognised is left exactly as written. Underscores format only around a whole paragraph, as in
 * Ensemble's own notes, because `__init__` and `_private` are far more common here than underscore emphasis. The
 * marks in a path such as `src/**` are left alone.
 */
export type ChatInlineV1 =
  | string
  | { readonly t: "b" | "i"; readonly c: readonly ChatInlineV1[] }
  | { readonly t: "code"; readonly text: string };

export type ChatBlockV1 =
  | { readonly t: "p"; readonly c: readonly ChatInlineV1[] }
  | { readonly t: "h"; readonly level: number; readonly c: readonly ChatInlineV1[] }
  /** `title` is what the opening line says beside the language, usually a file name. */
  | { readonly t: "code"; readonly text: string; readonly title?: string }
  | { readonly t: "quote"; readonly c: readonly ChatBlockV1[] }
  | {
      readonly t: "list";
      /** The number each item was written with, or null for a bulleted list. */
      readonly numbers: readonly number[] | null;
      readonly items: readonly (readonly ChatBlockV1[])[];
    }
  | {
      readonly t: "table";
      readonly head: readonly (readonly ChatInlineV1[])[];
      readonly rows: readonly (readonly (readonly ChatInlineV1[])[])[];
    }
  | { readonly t: "hr" };

/** Lists and quotes nested deeper than this are shown as written. */
const MAX_DEPTH_V1 = 6;

const FENCE_V1 = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const HEADING_V1 = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/;
const RULE_V1 = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const QUOTE_V1 = /^ {0,3}> ?/;
const ITEM_V1 = /^( *)([-*+]|\d{1,9}[.)])( +)(\S.*)$/;
const TABLE_RULE_V1 = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const CHECKBOX_V1 = /^\[([ xX])\] +/;

/** Reads one chat message. Its words all stay, in order; only a code block's language name is left out. */
export function parseChatMarkdownV1(text: string): readonly ChatBlockV1[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  return readBlocks(lines.map((line) => line.replace(/^[ \t]+/, (space) => space.replace(/\t/g, "    "))), 0);
}

function readBlocks(lines: readonly string[], depth: number): ChatBlockV1[] {
  const blocks: ChatBlockV1[] = [];
  let paragraph: string[] = [];
  const endParagraph = (): void => {
    if (paragraph.length > 0) blocks.push({ t: "p", c: readInline(paragraph.join("\n")) });
    paragraph = [];
  };
  let at = 0;
  while (at < lines.length) {
    const line = lines[at]!;
    if (line.trim() === "") {
      endParagraph();
      at += 1;
      continue;
    }
    const fence = FENCE_V1.exec(line);
    if (fence) {
      endParagraph();
      const end = fenceEnd(lines, at, fence[1]!);
      const indent = line.length - line.trimStart().length;
      const title = fenceTitle(fence[2]!.trim());
      blocks.push({
        t: "code",
        text: lines.slice(at + 1, end).map((code) => dropIndent(code, indent)).join("\n"),
        ...(title !== "" ? { title } : {}),
      });
      at = end + 1;
      continue;
    }
    const heading = HEADING_V1.exec(line);
    if (heading) {
      endParagraph();
      blocks.push({ t: "h", level: heading[1]!.length, c: readInline(withoutClosingHashes(heading[2]!)) });
      at += 1;
      continue;
    }
    if (RULE_V1.test(line)) {
      endParagraph();
      blocks.push({ t: "hr" });
      at += 1;
      continue;
    }
    if (line.includes("|") && TABLE_RULE_V1.test(lines[at + 1] ?? "") && (lines[at + 1] ?? "").includes("|")) {
      const head = tableCells(line);
      if (head.length === tableCells(lines[at + 1]!).length) {
        endParagraph();
        const rows: ChatInlineV1[][][] = [];
        at += 2;
        while (at < lines.length && lines[at]!.trim() !== "" && lines[at]!.includes("|")) {
          rows.push(tableCells(lines[at]!).map(readInline));
          at += 1;
        }
        blocks.push({ t: "table", head: head.map(readInline), rows });
        continue;
      }
    }
    if (depth < MAX_DEPTH_V1 && QUOTE_V1.test(line)) {
      endParagraph();
      const quoted: string[] = [];
      while (at < lines.length && QUOTE_V1.test(lines[at]!)) {
        quoted.push(lines[at]!.replace(QUOTE_V1, ""));
        at += 1;
      }
      blocks.push({ t: "quote", c: readBlocks(quoted, depth + 1) });
      continue;
    }
    const item = ITEM_V1.exec(line);
    // "1." starts a list in the middle of a paragraph; "1987." at the start of a wrapped line does not.
    if (depth < MAX_DEPTH_V1 && item && (paragraph.length === 0 || !/^\d/.test(item[2]!) || /^1[.)]$/.test(item[2]!))) {
      endParagraph();
      const list = readList(lines, at, depth);
      blocks.push(list.block);
      at = list.next;
      continue;
    }
    paragraph.push(line);
    at += 1;
  }
  endParagraph();
  return blocks;
}

/** "## Title ##" is the title alone; "Learn C#" keeps its hash. */
function withoutClosingHashes(heading: string): string {
  const title = heading.trimEnd();
  let end = title.length;
  while (title[end - 1] === "#") end -= 1;
  return end < title.length && /[ \t]/.test(title[end - 1] ?? "") ? title.slice(0, end).trimEnd() : title;
}

/** "ts src/a.ts" and "src/a.ts" name a file; "ts" alone is the language, which goes. */
function fenceTitle(info: string): string {
  const [first = "", ...rest] = info.split(/\s+/);
  return /^[\w+#-]*$/.test(first) ? rest.join(" ") : info;
}

/** The line that closes the code block opened at `open`, or the end of the message when nothing does. */
function fenceEnd(lines: readonly string[], open: number, mark: string): number {
  for (let at = open + 1; at < lines.length; at += 1) {
    const close = lines[at]!.trim();
    if (close.length >= mark.length && close === mark[0]!.repeat(close.length)) return at;
  }
  return lines.length;
}

function dropIndent(line: string, indent: number): string {
  let drop = 0;
  while (drop < indent && line[drop] === " ") drop += 1;
  return line.slice(drop);
}

function listKind(mark: string): string {
  return /^\d/.test(mark) ? mark.slice(-1) : mark;
}

function readList(
  lines: readonly string[],
  from: number,
  depth: number
): { readonly block: ChatBlockV1; readonly next: number } {
  const first = ITEM_V1.exec(lines[from]!)!;
  const base = first[1]!.length;
  const kind = listKind(first[2]!);
  const numbers: number[] = [];
  const items: ChatBlockV1[][] = [];
  let at = from;
  while (at < lines.length) {
    const item = ITEM_V1.exec(lines[at]!);
    if (!item || item[1]!.length < base || item[1]!.length > base + 1 || listKind(item[2]!) !== kind || RULE_V1.test(lines[at]!)) {
      break;
    }
    const checkbox = CHECKBOX_V1.exec(item[4]!);
    const content = checkbox
      ? `${checkbox[1] === " " ? "☐" : "☑"} ${item[4]!.slice(checkbox[0].length)}`
      : item[4]!;
    const inner: string[] = [content];
    // Text under the item belongs to it from one column past the mark on: AI text indents it by two, three or four.
    const contentColumn = item[1]!.length + item[2]!.length + Math.min(item[3]!.length, 4);
    at += 1;
    while (at < lines.length) {
      const line = lines[at]!;
      const indent = line.length - line.trimStart().length;
      if (line.trim() === "") {
        let later = at + 1;
        while (later < lines.length && lines[later]!.trim() === "") later += 1;
        const next = lines[later];
        if (next === undefined || next.length - next.trimStart().length <= item[1]!.length + 1) break;
        for (; at < later; at += 1) inner.push("");
        continue;
      } else if (indent > item[1]!.length + 1) {
        inner.push(dropIndent(line, contentColumn));
      } else if (startsBlock(line) || lines[at - 1]!.trim() === "") {
        break;
      } else {
        inner.push(line.trimStart());
      }
      at += 1;
    }
    numbers.push(Number.parseInt(item[2]!, 10));
    items.push(readBlocks(inner, depth + 1));
    // A blank line between two items does not end the list.
    let peek = at;
    while (peek < lines.length && lines[peek]!.trim() === "") peek += 1;
    const nextItem = peek < lines.length ? ITEM_V1.exec(lines[peek]!) : null;
    if (nextItem && nextItem[1]!.length >= base && nextItem[1]!.length <= base + 1 && listKind(nextItem[2]!) === kind) at = peek;
  }
  return { block: { t: "list", numbers: /^\d/.test(first[2]!) ? numbers : null, items }, next: at };
}

function startsBlock(line: string): boolean {
  return FENCE_V1.test(line) || HEADING_V1.test(line) || RULE_V1.test(line) || QUOTE_V1.test(line) || ITEM_V1.test(line);
}

function tableCells(line: string): string[] {
  const row = line.trim().replace(/^\|/, "").replace(/(^|[^\\])\|$/, "$1");
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  for (let at = 0; at < row.length; at += 1) {
    if (row[at] === "`") inCode = !inCode;
    if (row[at] === "\\" && row[at + 1] === "|") {
      cell += "|";
      at += 1;
    } else if (row[at] === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += row[at]!;
    }
  }
  cells.push(cell.trim());
  return cells;
}

/** A paragraph wrapped in underscores, as in Ensemble's own notes: `_Updated the plan._` */
const NOTE_V1 = /^_(?![_\s])([^_]*\s[^_]*)_$/;

/** Code spans first, so the marks inside one are never read; each is blanked out and the rest is read for emphasis. */
function readInline(text: string): ChatInlineV1[] {
  const note = NOTE_V1.exec(text);
  if (note) return [{ t: "i", c: readInline(note[1]!) }];
  const codes = new Map<number, { readonly end: number; readonly text: string }>();
  const unclosed = new Set<number>();
  let masked = "";
  let at = 0;
  while (at < text.length) {
    if (text[at] !== "`") {
      masked += text[at]!;
      at += 1;
      continue;
    }
    const open = runEnd(text, at, "`");
    const length = open - at;
    const close = unclosed.has(length) ? -1 : closingTicks(text, open, length);
    if (close < 0) {
      unclosed.add(length);
      masked += text.slice(at, open);
      at = open;
      continue;
    }
    const inside = text.slice(open, close).replace(/\n/g, " ");
    const padded = inside.startsWith(" ") && inside.endsWith(" ") && inside.trim() !== "";
    codes.set(at, { end: close + length, text: padded ? inside.slice(1, -1) : inside });
    masked += "\0".repeat(close + length - at);
    at = close + length;
  }
  return readEmphasis({ text, masked, codes }, 0, text.length, "");
}

interface InlineSourceV1 {
  readonly text: string;
  /** `text` with every code span blanked out. */
  readonly masked: string;
  readonly codes: ReadonlyMap<number, { readonly end: number; readonly text: string }>;
}

function runEnd(text: string, from: number, mark: string): number {
  let end = from;
  while (text[end] === mark) end += 1;
  return end;
}

function closingTicks(text: string, from: number, length: number): number {
  let at = text.indexOf("`", from);
  while (at >= 0) {
    const end = runEnd(text, at, "`");
    if (end - at === length) return at;
    at = text.indexOf("`", end);
  }
  return -1;
}

const LINK_V1 = /!?\[([^[\]\n]+)\]\(([^()\s]+)\)/y;

/** `inside` is the emphasis already open ("b", "i" or both): one kind never nests in itself. */
function readEmphasis(source: InlineSourceV1, from: number, to: number, inside: string): ChatInlineV1[] {
  const { text, masked, codes } = source;
  const out: ChatInlineV1[] = [];
  let plain = "";
  const add = (...parts: readonly ChatInlineV1[]): void => {
    for (const part of parts) {
      if (typeof part === "string") {
        plain += part;
        continue;
      }
      if (plain !== "") out.push(plain);
      plain = "";
      out.push(part);
    }
  };
  let at = from;
  while (at < to) {
    const code = codes.get(at);
    if (code) {
      add({ t: "code", text: code.text });
      at = code.end;
      continue;
    }
    const mark = masked[at]!;
    if (mark === "[" || (mark === "!" && masked[at + 1] === "[")) {
      LINK_V1.lastIndex = at;
      const link = LINK_V1.exec(masked);
      if (link && at + link[0].length <= to) {
        const label = at + (mark === "!" ? 2 : 1);
        const address = text.slice(label + link[1]!.length + 2, at + link[0].length - 1);
        const words = text.slice(label, label + link[1]!.length);
        add(...readEmphasis(source, label, label + link[1]!.length, inside), ...(words === address ? [] : [` (${address})`]));
        at += link[0].length;
        continue;
      }
    }
    if (mark !== "*") {
      add(text[at]!);
      at += 1;
      continue;
    }
    const end = Math.min(runEnd(masked, at, "*"), to);
    const size = end - at;
    const kind = size === 1 ? "i" : "b";
    const width = size === 1 ? 1 : 2;
    const opens = size <= 3 && !inside.includes(kind) && canOpen(masked, at, end, from, kind);
    const close = opens ? closingStars(masked, end, to, width) : -1;
    if (close < 0) {
      add(text.slice(at, end));
      at = end;
      continue;
    }
    add({ t: kind, c: readEmphasis(source, at + width, close, inside + kind) });
    at = close + width;
  }
  if (plain !== "") out.push(plain);
  return out;
}

/** Not in the middle of a word, number or path, so `2**3`, `src/**` and `*.ts` keep their stars. */
function canOpen(masked: string, at: number, end: number, from: number, kind: "b" | "i"): boolean {
  if (at > from && /[A-Za-z0-9_/\\.]/.test(masked[at - 1]!)) return false;
  const next = masked[end] ?? " ";
  return kind === "b" ? /[^\s\\]/.test(next) : /[\p{L}\p{N}\0"'“‘([]/u.test(next);
}

/**
 * Where the stars that close a `width`-star opening start, or -1. Only the next stars of that width can: if those
 * can't, the opening stars were not emphasis (`*args, *rest`), and a later pair is left to open for itself.
 */
function closingStars(masked: string, from: number, to: number, width: 1 | 2): number {
  let at = masked.indexOf("*", from);
  while (at >= 0 && at < to) {
    const end = Math.min(runEnd(masked, at, "*"), to);
    const size = end - at;
    if (size === width || size === 3) return canClose(masked, from, at, end, width) ? end - width : -1;
    at = masked.indexOf("*", end);
  }
  return -1;
}

function canClose(masked: string, from: number, at: number, end: number, width: 1 | 2): boolean {
  const before = masked[at - 1]!;
  const after = masked[end] ?? " ";
  if (/[\s\\]/.test(before)) return false;
  // "**PR**s" is bold; "*args*2" and "**a**_b" are not.
  if (width === 2 ? /[0-9_/\\]/.test(after) : /[A-Za-z0-9_/\\]/.test(after)) return false;
  // A slash beside the stars is a command or a folder when it is one word ("**/review**", "**src/utils/**"), and a
  // pattern when there is one on both sides ("**/node_modules/**").
  const slashes = (masked[from] === "/" ? 1 : 0) + (before === "/" ? 1 : 0);
  return slashes === 0 || (slashes === 1 && !/\s/.test(masked.slice(from, at)));
}
