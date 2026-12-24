/** v1 fixes item 21: the Windows path rules, run with the platform passed in. */
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";

import { sanitizeAuthoritativePromptContextV1, uniqueTaskFoldersV1 } from "../utils/foreignTaskArtifactContainmentV1";

const OWN = "C:\\r\\.ensemble\\t2";
const OTHER = "C:\\r\\.ensemble\\t1";

function clean(text: string): string {
  return sanitizeAuthoritativePromptContextV1(text, OWN, [OTHER, "c:\\r\\.ensemble\\T2"], "win32");
}

void describe("Windows task folder paths", () => {
  void it("removes another task's file in either slash form, a mix, a link and any case", () => {
    for (const form of [
      "C:\\r\\.ensemble\\t1\\plan-final.md",
      "C:/r/.ensemble/t1/plan-final.md",
      "C:\\r/.ensemble\\t1/plan-final.md",
      "c:\\R\\.ensemble\\T1\\plan-final.md",
      "[the plan](C:/r/.ensemble/t1/plan-final.md)",
    ]) {
      assert.equal(clean(`see ${form} now`), "see [foreign task artifact omitted] now", form);
    }
  });

  void it("keeps the task's own file, whatever its spelling", () => {
    const own = "see c:/r/.ensemble/t2/plan-final.md";
    assert.equal(clean(own), own);
  });

  void it("lists one folder once and never the task's own folder; Linux stays exact", () => {
    assert.deepEqual(uniqueTaskFoldersV1([OTHER, OTHER.toLowerCase(), OWN.toLowerCase()], OWN, "win32"), [OTHER]);
    assert.equal(uniqueTaskFoldersV1(["/r/A", "/r/a"], undefined, "linux").length, 2);
    const linux = sanitizeAuthoritativePromptContextV1(
      `see ${path.join("/r/T1", "plan-final.md")}`,
      "/r/t2",
      ["/r/t1"],
      "linux"
    );
    assert.match(linux, /T1/);
  });
});
