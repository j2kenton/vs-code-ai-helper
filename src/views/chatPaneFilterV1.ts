/**
 * Search and filter for Chat With AI, worked from the box at the top of the pane: the search is typed in it, the
 * filter menu drops from the icon inside it, and a line under it says what is on.
 *
 * As in the other panes, the search is session-only and the filter is remembered. The page (`chatView.ts`) does the
 * matching, because only it holds the text of a card; these are the parts that need no page.
 */
/** What a row of the chat is, for the filter. */
export type ChatRowKindV1 = "openCard" | "closedCard" | "message" | "status";

/** The filter's choices, in the order the list shows them. `label` is also how the pane names them. */
export const CHAT_ROW_KINDS_V1: readonly {
  readonly kind: ChatRowKindV1;
  readonly label: string;
  readonly detail: string;
}[] = [
  { kind: "openCard", label: "Open cards", detail: "waiting for your answer" },
  { kind: "closedCard", label: "Closed cards", detail: "answered, dismissed or no longer needed" },
  { kind: "message", label: "Messages", detail: "yours and the AI's" },
  { kind: "status", label: "Status updates", detail: "what Ensemble did" },
];

const ALL_KINDS_V1: readonly ChatRowKindV1[] = CHAT_ROW_KINDS_V1.map((row) => row.kind);

/** Memento key for the kinds the owner chose to show. */
export const CHAT_ROW_FILTER_KEY_V1 = "vs-code-ai-helper.chatView.rowFilter";

/** Nothing chosen means everything, as in the Notifications filter; so does anything unreadable. */
export function normalizeChatRowFilterV1(raw: unknown): ReadonlySet<ChatRowKindV1> {
  const kinds = Array.isArray(raw) ? ALL_KINDS_V1.filter((kind) => raw.includes(kind)) : [];
  return new Set(kinds.length > 0 ? kinds : ALL_KINDS_V1);
}

function isChatRowFilterActiveV1(kinds: ReadonlySet<ChatRowKindV1>): boolean {
  return kinds.size < ALL_KINDS_V1.length;
}

/** What the page needs to apply the search and filter, and to say what is on. */
export interface ChatPaneFilterPayloadV1 {
  readonly query: string;
  /** Every one of these must appear in a row, in any order. */
  readonly words: readonly string[];
  /** The kinds to show, or null when no filter is on. */
  readonly kinds: readonly ChatRowKindV1[] | null;
  readonly kindLabels: string;
}

export function chatPaneFilterPayloadV1(query: string, kinds: ReadonlySet<ChatRowKindV1>): ChatPaneFilterPayloadV1 {
  const shown = CHAT_ROW_KINDS_V1.filter((row) => kinds.has(row.kind));
  return {
    query,
    words: query.toLowerCase().split(/\s+/).filter((word) => word.length > 0),
    kinds: isChatRowFilterActiveV1(kinds) ? shown.map((row) => row.kind) : null,
    kindLabels: shown.map((row) => row.label).join(", "),
  };
}

interface CardedV1 {
  readonly card?: { readonly state: string };
}

/** How many rows of each kind the chat holds, for the filter list. */
export function countChatRowsV1(chat: {
  readonly timeline: readonly { readonly type: string; readonly value: unknown }[];
  readonly interactions: readonly CardedV1[];
  readonly forms: readonly CardedV1[];
}): Readonly<Record<ChatRowKindV1, number>> {
  const counts: Record<ChatRowKindV1, number> = { openCard: 0, closedCard: 0, message: 0, status: 0 };
  const add = (row: CardedV1): void => {
    counts[row.card === undefined ? "message" : row.card.state === "open" ? "openCard" : "closedCard"] += 1;
  };
  for (const item of chat.timeline) {
    if (item.type === "statusGroup") counts.status += 1;
    else add(item.value as CardedV1);
  }
  chat.interactions.forEach(add);
  chat.forms.forEach(add);
  return counts;
}
