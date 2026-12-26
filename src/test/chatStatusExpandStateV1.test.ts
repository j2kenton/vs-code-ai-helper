/** chat2 Step 5: expanded status rows survive a reload; collapsed is the default and is not stored. */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  readStatusExpandedIdsV1,
  saveStatusExpandChoiceV1,
  STATUS_EXPANDED_IDS_KEY_V1,
} from "../views/chatStatusExpandStateV1";

function memento(initial?: unknown): {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): Promise<void>;
  readonly stored: Map<string, unknown>;
} {
  const stored = new Map<string, unknown>(initial === undefined ? [] : [[STATUS_EXPANDED_IDS_KEY_V1, initial]]);
  return {
    stored,
    get: <T>(key: string, defaultValue: T): T => (stored.has(key) ? (stored.get(key) as T) : defaultValue),
    update: (key, value) => {
      stored.set(key, value);
      return Promise.resolve();
    },
  };
}

void describe("status row expand state", () => {
  void it("saves an expanded id, reads it back and forgets it when collapsed", async () => {
    const state = memento();
    await saveStatusExpandChoiceV1(state, "g:1", true);
    await saveStatusExpandChoiceV1(state, "g:1", true);
    assert.deepEqual(readStatusExpandedIdsV1(state), ["g:1"]);
    await saveStatusExpandChoiceV1(state, "g:1", false);
    assert.deepEqual(readStatusExpandedIdsV1(state), []);
  });

  void it("keeps the newest 300", async () => {
    const state = memento(Array.from({ length: 300 }, (_, i) => `id-${i}`));
    await saveStatusExpandChoiceV1(state, "new", true);
    const ids = readStatusExpandedIdsV1(state);
    assert.equal(ids.length, 300);
    assert.equal(ids.at(-1), "new");
    assert.ok(!ids.includes("id-0"));
  });

  void it("drops malformed data and never throws on a failed save", async () => {
    assert.deepEqual(readStatusExpandedIdsV1(memento("nonsense")), []);
    assert.deepEqual(readStatusExpandedIdsV1(memento([1, "a", null])), ["a"]);
    assert.deepEqual(readStatusExpandedIdsV1(undefined), []);
    await saveStatusExpandChoiceV1({ get: <T>(_k: string, d: T) => d, update: () => Promise.reject(new Error("no")) }, "a", true);
  });
});
