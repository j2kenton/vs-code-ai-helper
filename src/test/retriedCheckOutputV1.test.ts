/** v1 fixes item 10: a check that failed and then passed keeps what failed. */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { readTaskProgressStrictV1 } from "../services/taskProgressReaderV1";
import {
  collectCompletionLint,
  parseRecordedCompletionChecksEvidenceV1,
  persistCompletionLintResultV1,
} from "../utils/completionLint";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-retried-check-"));
after(() => safeRemoveDir(ROOT));

// Fails once with a test-runner style report, then passes.
const FAIL_ONCE = [
  "const fs = require('fs');",
  "if (!fs.existsSync('ran')) {",
  "  fs.writeFileSync('ran', '1');",
  "  console.log('✖ failing tests:\\n\\ntest at out/a.test.js:1:1\\n✖ adds two numbers (1ms)\\n  AssertionError: 1 !== 2');",
  "  process.exit(1);",
  "}",
].join("\n");

void describe("a check that passed on a retry", () => {
  void it("names the failing test and error, keeps the full output in runs/, and survives a rewrite", async () => {
    const dir = path.join(ROOT, "workspace");
    const task = path.join(ROOT, "task");
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(task, { recursive: true });
    fs.writeFileSync(path.join(dir, "fail-once.js"), FAIL_ONCE, "utf8");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "x", scripts: { lint: "node -e \"0\"", "check-types": "node -e \"0\"", test: "node fail-once.js", build: "node -e \"0\"" } }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(task, "task-progress.json"),
      JSON.stringify({
        ensembleProgressVersion: 1,
        taskFolder: "task",
        currentStage: "publish",
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        ownership: fixtureOwnershipFor(task),
      }),
      "utf8"
    );

    const result = await collectCompletionLint(dir, [], { taskFolderUri: vscode.Uri.file(task) });
    const [retried] = result.retriedPasses ?? [];
    assert.ok(retried, result.summary);
    const lines = retried.detailLines ?? [];
    assert.match(lines.join("\n"), /Failing tests: .*adds two numbers/);
    assert.match(lines.join("\n"), /First error: .*(AssertionError|adds two numbers)/);
    const logPath = lines[lines.length - 1]?.split("full output: ")[1] ?? "";
    assert.match(logPath, /^runs\/raw-check-output-.*-retried\.log$/);
    assert.match(fs.readFileSync(path.join(task, logPath), "utf8"), /AssertionError: 1 !== 2/);

    const fsBridge = vscode.workspace.fs as unknown as { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
    const previous = fsBridge.readFile;
    fsBridge.readFile = (uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath).then((b) => new Uint8Array(b));
    try {
      await persistCompletionLintResultV1(vscode.Uri.file(task), result);
      const decoded = await readTaskProgressStrictV1(vscode.Uri.file(task));
      assert.ok(decoded.ok, "the saved progress still decodes");
      const report = fs.readFileSync(path.join(task, "publish-review.md"), "utf8");
      const parsed = parseRecordedCompletionChecksEvidenceV1(report);
      assert.deepEqual(parsed?.retriedPasses?.[0]?.detailLines, lines);
      assert.ok(parsed);
      await persistCompletionLintResultV1(vscode.Uri.file(task), parsed);
      const rewritten = fs.readFileSync(path.join(task, "publish-review.md"), "utf8");
      for (const line of lines) assert.ok(rewritten.includes(line), line);
    } finally {
      fsBridge.readFile = previous;
    }
  });
});
