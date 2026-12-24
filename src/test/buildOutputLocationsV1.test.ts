/** v1 fixes item 13: the Implementation prompt names only the project's own output folders. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { describeBuildOutputLocationsV1, SCRATCH_COMPILE_DIR_V1 } from "../utils/buildOutputLocationsV1";
import { renderPromptTemplate } from "../utils/promptTemplates";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-output-locations-"));
after(() => safeRemoveDir(ROOT));
const REPO = path.resolve(__dirname, "..", "..");

void describe("build output locations", () => {
  void it("a workspace with no tsconfig.test.json is told of neither it nor out/", () => {
    const vitest = path.join(ROOT, "vitest");
    fs.mkdirSync(vitest, { recursive: true });
    const text = describeBuildOutputLocationsV1(vitest);
    assert.doesNotMatch(text, /tsconfig\.test\.json|`out\/`|`dist\/`|\.scratch/);
    assert.ok(text.includes(SCRATCH_COMPILE_DIR_V1));
    assert.ok(fs.existsSync(SCRATCH_COMPILE_DIR_V1));
  });

  void it("a layout like this repo's names out/ and tsconfig.test.json, through comments", () => {
    const layout = path.join(ROOT, "layout");
    fs.mkdirSync(layout, { recursive: true });
    fs.writeFileSync(path.join(layout, "tsconfig.json"), '{ // build\n "compilerOptions": { "outDir": "dist", }, }');
    fs.writeFileSync(path.join(layout, "tsconfig.test.json"), '{ "compilerOptions": { "outDir": "./out" } }');
    const text = describeBuildOutputLocationsV1(layout);
    assert.match(text, /`dist\/` \(`tsconfig\.json`\), `out\/` \(`tsconfig\.test\.json`\)/);
  });

  void it("the rendered prompt leaves no placeholder for it", async () => {
    const fsBridge = vscode.workspace.fs as unknown as { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
    const previous = fsBridge.readFile;
    fsBridge.readFile = (uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath).then((b) => new Uint8Array(b));
    try {
      const prompt = await renderPromptTemplate(
        vscode.Uri.file(REPO),
        "run-implementation.md",
        {
          contextPack: "pack",
          plan: "plan",
          roundProgressPath: "round-progress.md",
          planFinalPath: "plan-final.md",
          implSummaryPath: "impl-summary.md",
          taskArtifactGuidance: "guidance",
          openPlanItems: "items",
        },
        { projectRoot: ROOT }
      );
      assert.doesNotMatch(prompt, /\{\{\w+\}\}/);
      assert.doesNotMatch(prompt, /verify:workflow-safety/);
      assert.match(prompt, /existing ignored output folder/);
    } finally {
      fsBridge.readFile = previous;
    }
  });
});
