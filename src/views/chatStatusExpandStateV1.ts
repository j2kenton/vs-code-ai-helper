/**
 * chat2 Step 5: remember which status rows and lines the owner expanded, so the choice survives a
 * re-render and a window reload. Modelled on `chatCardExpandStateV1.ts`: one key in workspace state
 * holding a bounded list. Collapsed is the default and is not stored.
 */
import type { CardExpandMementoV1 } from "./chatCardExpandStateV1";

export const STATUS_EXPANDED_IDS_KEY_V1 = "vs-code-ai-helper.chatView.statusExpandedIds";
const MAX_REMEMBERED_IDS_V1 = 300;

/** The saved ids; anything malformed in the stored value is dropped, never thrown on. */
export function readStatusExpandedIdsV1(state: CardExpandMementoV1 | undefined): string[] {
  const raw = state?.get<unknown>(STATUS_EXPANDED_IDS_KEY_V1, []);
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string").slice(-MAX_REMEMBERED_IDS_V1)
    : [];
}

/** Save one row's choice. Best-effort: a failed save must never break the toggle. */
export async function saveStatusExpandChoiceV1(
  state: CardExpandMementoV1 | undefined,
  id: string,
  expanded: boolean
): Promise<void> {
  if (!state) return;
  const others = readStatusExpandedIdsV1(state).filter((existing) => existing !== id);
  try {
    await state.update(STATUS_EXPANDED_IDS_KEY_V1, expanded ? [...others, id].slice(-MAX_REMEMBERED_IDS_V1) : others);
  } catch {
    // The toggle already happened in the page; only persistence across a reload is lost.
  }
}
