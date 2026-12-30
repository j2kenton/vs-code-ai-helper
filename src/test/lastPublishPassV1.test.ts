import * as assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import { describeSinceLastPublishPassV1, writeLastPublishPassV1 } from "../utils/lastPublishPassV1";
import { computeTreeFingerprintSnapshotV1 } from "../utils/publishChecksFreshness";
import { recordPublishChecksOutcomeV1 } from "../utils/publishChecksOutcomeV1";
import { safeRemoveDir } from "./testFsUtils";

function git(cwd: string, command: string): string {
  return childProcess.execSync(`git ${command}`, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

interface Fixture {
  readonly root: string;
  readonly taskFolder: string;
  readonly uri: vscode.Uri;
  readonly write: (name: string, content: string) => void;
  readonly commit: (message: string) => void;
  /** Records the tree as it is now as the last pass. */
  readonly pass: (commitSha?: string) => Promise<void>;
  readonly describe: () => Promise<string>;
}

const PASSED_AT = new Date(2026, 11, 29, 21, 21).toISOString();
const SAME_DAY = (): Date => new Date(2026, 11, 29, 22, 0);

async function withRepo(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-last-pass-"));
  try {
    const write = (name: string, content: string): void => fs.writeFileSync(path.join(root, name), content, "utf8");
    const commit = (message: string): void => {
      // Double quotes: cmd.exe on Windows passes single quotes on to git.
      git(root, 'add -A -- . ":!.ensemble"');
      git(root, `commit --allow-empty -m ${message}`);
    };
    git(root, "init");
    git(root, 'config user.name "Test User"');
    git(root, 'config user.email "test@example.com"');
    write("a.ts", "a\n");
    write("b.ts", "b\n");
    commit("init");
    const taskFolder = path.join(root, ".ensemble", "2026-12-29_last-pass");
    fs.mkdirSync(taskFolder, { recursive: true });
    const uri = vscode.Uri.file(taskFolder);
    await run({
      root,
      taskFolder,
      uri,
      write,
      commit,
      pass: async (commitSha) => {
        const snapshot = await computeTreeFingerprintSnapshotV1(root);
        assert.ok(snapshot);
        await writeLastPublishPassV1(taskFolder, {
          scopeFolder: root,
          at: PASSED_AT,
          commitSha: commitSha ?? git(root, "rev-parse HEAD"),
          commandsRun: ["npm test"],
          snapshot,
        });
      },
      describe: () => describeSinceLastPublishPassV1(uri, root, SAME_DAY),
    });
  } finally {
    safeRemoveDir(root);
  }
}

void describe("what changed since the checks last passed", () => {
  void it("says no passing run is recorded when there is none", async () => {
    await withRepo(async (fixture) => {
      assert.equal(await fixture.describe(), "No passing Publish Checks run is recorded for this task.");
    });
  });

  void it("says nothing has changed, and includes the date on another day", async () => {
    await withRepo(async (fixture) => {
      await fixture.pass();
      assert.equal(await fixture.describe(), "The checks last passed at 21:21; nothing has changed since.");
      const nextDay = await describeSinceLastPublishPassV1(fixture.uri, fixture.root, () => new Date(2026, 11, 30, 8, 0));
      assert.equal(nextDay, "The checks last passed on 29 Dec at 21:21; nothing has changed since.");
    });
  });

  void it("names edited, added and deleted files, against a dirty tree at the pass", async () => {
    await withRepo(async (fixture) => {
      fixture.write("a.ts", "a changed before the pass\n");
      await fixture.pass();
      fixture.write("b.ts", "b changed\n");
      fixture.write("c.ts", "c\n");
      fs.rmSync(path.join(fixture.root, "a.ts"));
      assert.equal(
        await fixture.describe(),
        "The checks last passed at 21:21; 3 files have changed since: `a.ts`, `b.ts`, `c.ts`."
      );
    });
  });

  void it("counts committed changes and names at most five", async () => {
    await withRepo(async (fixture) => {
      await fixture.pass();
      for (let index = 1; index <= 7; index++) {
        fixture.write(`new${index}.ts`, `${index}\n`);
      }
      fixture.commit("more");
      assert.equal(
        await fixture.describe(),
        "The checks last passed at 21:21; 7 files have changed since: `new1.ts`, `new2.ts`, `new3.ts`, `new4.ts`, `new5.ts` and 2 more."
      );
    });
  });

  void it("says the commit changed but no file contents did", async () => {
    await withRepo(async (fixture) => {
      fixture.write("a.ts", "a2\n");
      await fixture.pass();
      fixture.commit("same-content");
      assert.equal(
        await fixture.describe(),
        "The checks last passed at 21:21; the commit has changed since, but no file contents have."
      );
    });
  });

  void it("says the changes can't be listed when the old commit can't be read", async () => {
    await withRepo(async (fixture) => {
      await fixture.pass("0".repeat(40));
      fixture.write("a.ts", "a2\n");
      assert.equal(await fixture.describe(), "The checks last passed at 21:21; what has changed since can't be listed.");
    });
  });

  void it("survives a later failure", async () => {
    await withRepo(async (fixture) => {
      await fixture.pass();
      await recordPublishChecksOutcomeV1(fixture.uri, {
        outcome: "failed",
        at: new Date().toISOString(),
        failedCommands: ["npm test"],
      });
      assert.equal(await fixture.describe(), "The checks last passed at 21:21; nothing has changed since.");
    });
  });
});
