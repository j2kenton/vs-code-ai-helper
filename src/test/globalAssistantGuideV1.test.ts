import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { GLOBAL_ASSISTANT_GUIDE_V1 } from "../utils/globalAssistantGuideV1";

const root = path.join(__dirname, "..", "..");
const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");

/** Button names are written in single quotes and start with a capital. */
const quoted = (text: string): string[] => [...text.matchAll(/'([A-Z][^'\n]*?)'/g)].map((match) => match[1]!);

function knownButtons(): Set<string> {
  const manifest = JSON.parse(read("package.json")) as { contributes: { commands: { title: string }[] } };
  return new Set(manifest.contributes.commands.map((command) => command.title.replace(/ \[[^\]]*\]$/, "")));
}

const LABEL_SOURCES = ["src/views/settingsView.ts", "src/commands/scheduleTaskResume.ts", "src/utils/reviewReadiness.ts", "src/utils/taskOperations.ts", "src/commands/reviewActions.ts"];

void describe("the built-in guide", () => {
  void it("stays within 12 KB", () => {
    assert.ok(Buffer.byteLength(GLOBAL_ASSISTANT_GUIDE_V1, "utf8") <= 12 * 1024);
  });

  void it("has no private names, paths or register numbers", () => {
    assert.doesNotMatch(GLOBAL_ASSISTANT_GUIDE_V1, /Jonathan|kenton|\/workspace|\/home\/|devbox|\bbugs\d|claude-skills|box-models/i);
  });

  void it("names only buttons that exist", () => {
    const titles = knownButtons();
    const sources = LABEL_SOURCES.map(read).join("\n");
    const named = [...quoted(GLOBAL_ASSISTANT_GUIDE_V1), ...quoted(read("src/utils/taskLoopPatternsV1.ts"))];
    assert.ok(named.length > 10);
    for (const name of new Set(named)) {
      const inSource = sources.includes(`"${name}"`) || sources.includes(`>${name}<`);
      assert.ok(titles.has(name) || inSource, `no button or label called "${name}"`);
    }
  });
});
