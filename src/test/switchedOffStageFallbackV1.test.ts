/** v1 fixes item 12: a stage with every model switched off uses the general model, and says so. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import type { ModelSettings } from "../utils/modelFallback";
import {
  GENERAL_MODEL_STAGE,
  describeGeneralModelAlsoMissingV1,
  describeSwitchedOffStageLabelsV1,
  resolveConfiguredReviewStages,
  resolveFreshModelForStage,
} from "../utils/modelSelection";
import { getModelResolutionNoteV1 } from "../utils/rememberedFallbackV1";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-switched-off-"));
after(() => safeRemoveDir(ROOT));

const off = { primary: "codex-cli:gpt-5", primaryEnabled: false, strategy: "alert-and-wait" } as const;
const settings = {
  [GENERAL_MODEL_STAGE]: { primary: "claude-cli:claude-x", strategy: "alert-and-wait" },
  impl: off,
  "impl-low-review": off,
} as unknown as ModelSettings;

void describe("an all-off stage", () => {
  void it("labels the row, and says a skipped optional review uses it only if started", () => {
    const labels = describeSwitchedOffStageLabelsV1(settings);
    assert.match(labels.impl ?? "", /^uses the general model \(.*claude-x.*\)$/);
    assert.match(labels["impl-low-review"] ?? "", /^skipped automatically; uses the general model \(.*\) if you start it$/);
    assert.equal(labels["impl-high-review"], undefined);
  });

  void it("never says there is no model when one resolves, for example one whose provider is disabled", () => {
    assert.equal(describeGeneralModelAlsoMissingV1("impl", settings), "");
    assert.equal(describeGeneralModelAlsoMissingV1("impl-high-review", settings), "");
    assert.match(
      describeGeneralModelAlsoMissingV1("impl", { impl: off } as unknown as ModelSettings),
      /Implementation stage has every model switched off, and the general model .* has none/
    );
  });

  void it("names the general model in the note, and both when neither has one", async () => {
    const workspace = vscode.workspace as unknown as { getConfiguration: unknown };
    const original = workspace.getConfiguration;
    workspace.getConfiguration = () => ({
      get: <T>(key: string, fallback?: T): T | undefined => (key === "modelSettings" ? (settings as T) : fallback),
      inspect: () => undefined,
      update: () => Promise.resolve(),
    });
    try {
      const folder = vscode.Uri.file(path.join(ROOT, "task"));
      const configured = await resolveConfiguredReviewStages(folder);
      assert.equal(configured.has("impl-low-review"), false, "auto-advance still skips the all-off optional review");
      assert.equal(configured.has("plan-low-review"), true, "a blank optional review still inherits the general model");
      const resolved = await resolveFreshModelForStage(folder, "impl");
      assert.equal(resolved.source, "general");
      assert.match(
        getModelResolutionNoteV1(folder.fsPath, "impl") ?? "",
        /model: .*claude-x.*, from the general model, because every model on this stage is switched off/
      );
    } finally {
      workspace.getConfiguration = original;
    }
    assert.match(describeGeneralModelAlsoMissingV1("impl"), /Implementation stage .*general model/);
  });
});
