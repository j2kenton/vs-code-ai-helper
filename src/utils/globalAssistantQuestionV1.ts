/** Pure reading of a Global Assistant message: which tasks it is about, and whether it only asks. */

export interface AssistantInventoryTaskV1 {
  readonly folderName: string;
  readonly displayName?: string;
  readonly status?: string;
  readonly isCurrent?: boolean;
  readonly hasOpenCard?: boolean;
  /** `pausedReason`, `escalation` or `quotaParkRecord` is recorded. */
  readonly hasStopReason?: boolean;
}

interface NameHitV1 {
  readonly folderName: string;
  readonly end: number;
}

const WORD_CHAR_V1 = /[\p{L}\p{N}_]/u;

/** Whole-word, case-blind hits; longer names claim their text first. */
function findNamedTasksV1(text: string, tasks: readonly AssistantInventoryTaskV1[]): NameHitV1[] {
  const haystack = text.toLowerCase();
  const names = tasks
    .flatMap((task) =>
      [task.displayName, task.folderName]
        .filter((name): name is string => !!name?.trim())
        .map((name) => ({ name: name.trim().toLowerCase(), folderName: task.folderName }))
    )
    .sort((a, b) => b.name.length - a.name.length);
  const claimed: { start: number; end: number; name: string }[] = [];
  const hits: NameHitV1[] = [];
  for (const { name, folderName } of names) {
    for (let from = haystack.indexOf(name); from >= 0; from = haystack.indexOf(name, from + 1)) {
      const end = from + name.length;
      if (WORD_CHAR_V1.test(haystack[from - 1] ?? "") || WORD_CHAR_V1.test(haystack[end] ?? "")) {
        continue;
      }
      // Two tasks may share a display name; both claim the same text.
      if (claimed.some((span) => from < span.end && end > span.start && span.name !== name)) {
        continue;
      }
      claimed.push({ start: from, end, name });
      hits.push({ folderName, end });
    }
  }
  return hits;
}

/**
 * The folder names of the tasks to describe: those named in the message, else the one named most
 * recently in the conversation, else every task that could be stuck.
 */
export function selectTasksForQuestionV1(
  message: string,
  conversation: readonly string[],
  tasks: readonly AssistantInventoryTaskV1[]
): readonly string[] {
  const named = findNamedTasksV1(message, tasks);
  if (named.length > 0) {
    return [...new Set(named.sort((a, b) => a.end - b.end).map((hit) => hit.folderName))];
  }
  for (let i = conversation.length - 1; i >= 0; i--) {
    const hits = findNamedTasksV1(conversation[i]!, tasks);
    if (hits.length > 0) {
      return [hits.sort((a, b) => b.end - a.end)[0]!.folderName];
    }
  }
  return tasks
    .filter((task) => {
      const status = task.status ?? "active";
      return (
        status === "active" ||
        task.isCurrent === true ||
        (status === "paused" && (task.hasOpenCard === true || task.hasStopReason === true))
      );
    })
    .map((task) => task.folderName);
}

const GREETING_V1 = /^(?:(?:hi|hey|hello|ok|okay|so|and|also|but)\b[\s,.!:-]*)+/;
const POLITE_OPENING_V1 =
  /^(?:(?:(?:can|could|would|will) you|please)(?:\s+(?:please|kindly|just|also))*\s+|would you mind\s+)/;
const EXPLAINING_VERB_V1 =
  /^(?:tell(?:ing)? (?:me|us)|explain(?:ing)?|check(?:ing)?|show(?:ing)?|describ(?:e|ing)|say|summari[sz]e|look|see|find out|let me know|walk me through|clarify|confirm|answer|help me understand)\b/;
// Explaining verbs that ask a question even without a polite opening.
const BARE_EXPLAINING_V1 =
  /^(?:tell (?:me|us)|explain|describe|summari[sz]e|show (?:me|us)|check (?:whether|if|why|what|how)|find out|let me know|walk me through|help me understand)\b/;
const QUESTION_OPENING_V1 =
  /^(?:why|what|what's|whats|is|isn't|are|aren't|should|shouldn't|did|didn't|does|doesn't|do (?:i|we|you|they)\b|was|were|how|how's|when|where|which|who|has|have (?:i|we|you|they)\b|am|will|would|can|could|any)\b/;

/** A question, or anything relayed from a viewer window, gets an answer and never an action. */
export function isAnswerOnlySendV1(message: string, relayed: boolean): boolean {
  return relayed || isAssistantQuestionV1(message);
}

/** True when the message asks for an explanation rather than for something to be done. */
export function isAssistantQuestionV1(message: string): boolean {
  const text = message.trim().toLowerCase().replace(/’/g, "'").replace(GREETING_V1, "");
  const polite = POLITE_OPENING_V1.exec(text);
  if (polite) {
    return EXPLAINING_VERB_V1.test(text.slice(polite[0].length));
  }
  return QUESTION_OPENING_V1.test(text) || BARE_EXPLAINING_V1.test(text) || /\?["')\]]*$/.test(text);
}
