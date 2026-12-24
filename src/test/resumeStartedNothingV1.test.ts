/** v1 fixes item 16: what a plain Resume says when it started nothing. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { resumeTaskCommandV1 } from "../commands/resumeTask";
import type { TaskInventory } from "../state/taskInventory";
import type { TaskProgress } from "../types/taskProgress";
import type { CurrentTaskStore } from "../utils/currentTaskStore";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-resume-nothing-"));
after(() => safeRemoveDir(ROOT));

async function resume(name: string, extra: Partial<TaskProgress>): Promise<string> {
  const folder = path.join(ROOT, ".ensemble", name);
  fs.mkdirSync(folder, { recursive: true });
  const progress = {
    ensembleProgressVersion: 1,
    taskFolder: name,
    currentStage: "impl",
    status: "paused",
    createdAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    ownership: fixtureOwnershipFor(folder),
    ...extra,
  } as TaskProgress;
  fs.writeFileSync(path.join(folder, "task-progress.json"), JSON.stringify(progress), "utf8");

  const item = { canonicalId: folder, taskFolderPath: folder, folderName: name, sourceScopeKey: folder, progress };
  const inventory = {
    refresh: (): Promise<void> => Promise.resolve(),
    getTasks: () => [item],
    getTaskById: () => item,
    getTaskByPath: () => item,
    getVisibleTaskForSuppressedId: () => undefined,
    getVisibleTaskForSuppressedPath: () => undefined,
  } as unknown as TaskInventory;
  const store = {
    get: () => undefined,
    set: () => Promise.resolve(),
    clear: () => Promise.resolve(),
  } as unknown as CurrentTaskStore;

  const workspace = vscode.workspace as unknown as Record<string, unknown>;
  const fsBridge = vscode.workspace.fs as unknown as { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
  const previous = { folders: workspace.workspaceFolders, readFile: fsBridge.readFile };
  workspace.workspaceFolders = [{ uri: vscode.Uri.file(ROOT), name: "root", index: 0 }];
  fsBridge.readFile = (uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath).then((b) => new Uint8Array(b));
  try {
    const result = await resumeTaskCommandV1(inventory, store, { taskFolderPath: folder });
    assert.equal(result.outcome, "resumed");
  } finally {
    workspace.workspaceFolders = previous.folders;
    fsBridge.readFile = previous.readFile;
  }
  const chat = path.join(folder, "chat-v1.json");
  return fs.existsSync(chat) ? fs.readFileSync(chat, "utf8") : "";
}

void describe("a plain Resume", () => {
  void it("2026-11-26: after every configured model was tried, says nothing was started and what to click", async () => {
    const chat = await resume("models-tried", {});
    assert.equal(chat.split("Resumed. Nothing was started").length - 1, 1, chat);
    assert.match(chat, /Nothing was started: No plan-final\.md[^"]*Next: fix that, then run this stage's action/);
  });

  void it("says nothing when work is queued", async () => {
    const chat = await resume("queued", {
      scheduledRun: { runAt: "2099-01-01T00:00:00.000Z", stage: "impl" },
    });
    assert.doesNotMatch(chat, /Nothing was started/);
  });
});
