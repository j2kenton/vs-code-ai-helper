/** v1 fixes item 22: task files are recognised when the repo was opened through a symlink. */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { getChangedFiles } from "../commands/commitAndPushTask";
import { computeWorkingTreeFingerprintV1 } from "../utils/gitRepoInfo";
import { safeRemoveDir } from "./testFsUtils";

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-symlinked-repo-")));
after(() => safeRemoveDir(ROOT));

const real = path.join(ROOT, "real");
const link = path.join(ROOT, "link");

function setUp(): void {
  if (fs.existsSync(link)) return;
  fs.mkdirSync(path.join(real, "plans", "task_1"), { recursive: true });
  fs.writeFileSync(path.join(real, "a.ts"), "export {};\n");
  execFileSync("git", ["-C", real, "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", real, "add", "a.ts"], { stdio: "ignore" });
  execFileSync("git", ["-C", real, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "base"], { stdio: "ignore" });
  fs.symlinkSync(real, link, "junction");
}

void describe("a repo opened through a symlink", () => {
  void it("leaves the excluded review file out of the fingerprint, and still sees other changes", async () => {
    setUp();
    const review = path.join(link, "plans", "task_1", "publish-review.md");
    const fingerprint = () => computeWorkingTreeFingerprintV1(link, { excludeAbsolutePaths: [review] });
    const before = await fingerprint();
    assert.ok(before);
    fs.writeFileSync(review, "review\n");
    assert.equal(await fingerprint(), before);
    fs.appendFileSync(path.join(link, "a.ts"), "// changed\n");
    assert.notEqual(await fingerprint(), before);
  });

  void it("Commit & Push leaves the task folder out", async () => {
    setUp();
    const task = path.join(link, "plans", "task_1");
    fs.writeFileSync(path.join(task, "publish-review.md"), "review\n");
    fs.writeFileSync(path.join(link, "b.ts"), "export {};\n");
    const { scopedFiles } = await getChangedFiles(real, task, false);
    assert.ok(scopedFiles.includes("b.ts"), JSON.stringify(scopedFiles));
    assert.ok(!scopedFiles.some((file) => file.startsWith("plans/task_1/")), JSON.stringify(scopedFiles));
  });
});
