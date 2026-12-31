/**
 * Lines changed per round, counted against real temporary repositories.
 */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  beginRoundLineCountV1,
  formatRoundLineCountV1,
  parseRoundLineCountV1,
  RoundLineCountV1,
  withRoundLineCountV1,
} from "../utils/roundLineCountV1";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  });

function write(root: string, file: string, content: string | Uint8Array): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

const lines = (count: number, label = "line"): string =>
  Array.from({ length: count }, (_, i) => `${label} ${i}\n`).join("");

/** A repository with two committed source files; `workspace` may be a subfolder of it. */
function makeRepo(subfolder = ""): { repo: string; workspace: string; input: { workspaceRoot: string; taskFolderPath: string } } {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-line-count-test-"));
  git(repo, "init", "--quiet");
  git(repo, "config", "core.autocrlf", "false");
  const workspace = path.join(repo, subfolder);
  write(workspace, "src/a.ts", lines(4));
  write(workspace, "src/b.ts", lines(3));
  write(workspace, ".gitignore", "ignored.log\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "start");
  return { repo, workspace, input: { workspaceRoot: workspace, taskFolderPath: path.join(workspace, ".ensemble", "t1") } };
}

function editRound(workspace: string): void {
  write(workspace, "src/a.ts", lines(4) + "added 1\nadded 2\n");
  write(workspace, "src/b.ts", "line 0\n");
  write(workspace, "src/test/c.test.ts", lines(5, "test"));
}

const EDIT_ROUND_COUNT: RoundLineCountV1 = {
  counted: true,
  production: { added: 2, removed: 2 },
  tests: { added: 5, removed: 0 },
  docs: { added: 0, removed: 0 },
  binaryFiles: 0,
};

const zero = { added: 0, removed: 0 };
const NOTHING: RoundLineCountV1 = { counted: true, production: zero, tests: zero, docs: zero, binaryFiles: 0 };

const lineCountTempDirs = (): string[] =>
  fs.readdirSync(os.tmpdir()).filter((name) => /^ensemble-line-count-[A-Za-z0-9]{6}$/.test(name));

/** Temporary folders this run left behind; other test processes' short-lived ones are given time to go. */
async function assertNoNewTempDirs(before: readonly string[]): Promise<void> {
  let left: string[] = [];
  for (let attempt = 0; attempt < 50; attempt += 1) {
    left = lineCountTempDirs().filter((name) => !before.includes(name));
    if (left.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(left, []);
}

void describe("roundLineCountV1 counting", () => {
  void it("counts two edited source files and one added test, matching git diff --numstat", async () => {
    const { repo, workspace, input } = makeRepo();
    const { result, lines: counted } = await withRoundLineCountV1(input, () => {
      editRound(workspace);
      return Promise.resolve("done");
    });
    assert.equal(result, "done");
    assert.deepEqual(counted, EDIT_ROUND_COUNT);
    git(repo, "add", "-N", "src/test/c.test.ts");
    assert.equal(
      git(repo, "diff", "--numstat"),
      "2\t0\tsrc/a.ts\n0\t2\tsrc/b.ts\n5\t0\tsrc/test/c.test.ts\n"
    );
  });

  void it("counts in a repository whose path holds the path delimiter", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-delimiter-test-"));
    const workspace = path.join(parent, `a${path.delimiter}b`);
    write(workspace, "src/a.ts", lines(4));
    git(workspace, "init", "--quiet");
    git(workspace, "add", "-A");
    git(workspace, "commit", "--quiet", "-m", "start");
    const taskFolderPath = path.join(workspace, ".ensemble", "t1");
    const handle = await beginRoundLineCountV1({ workspaceRoot: workspace, taskFolderPath });
    write(workspace, "src/a.ts", lines(6));
    assert.deepEqual(await handle.finish(), { ...NOTHING, production: { added: 2, removed: 0 } });
  });

  void it("gives the same counts when the round stages or commits its edits", async () => {
    for (const settle of [
      (_repo: string): void => undefined,
      (repo: string): void => void git(repo, "add", "-A"),
      (repo: string): void => {
        git(repo, "add", "-A");
        git(repo, "commit", "--quiet", "-m", "mid-round");
      },
    ]) {
      const { repo, workspace, input } = makeRepo();
      const { lines: counted } = await withRoundLineCountV1(input, () => {
        editRound(workspace);
        settle(repo);
        return Promise.resolve();
      });
      assert.deepEqual(counted, EDIT_ROUND_COUNT);
    }
  });

  void it("does not count changes made before the round, new untracked files included", async () => {
    const { workspace, input } = makeRepo();
    write(workspace, "src/a.ts", lines(10));
    write(workspace, "src/earlier.ts", lines(7));
    const handle = await beginRoundLineCountV1(input);
    write(workspace, "src/later.ts", lines(1));
    assert.deepEqual(await handle.finish(), { ...NOTHING, production: { added: 1, removed: 0 } });
  });

  void it("gives zeros for a round that changes nothing", async () => {
    const { input } = makeRepo();
    const handle = await beginRoundLineCountV1(input);
    assert.deepEqual(await handle.finish(), NOTHING);
  });

  void it("leaves out task records, lockfiles, build output and ignored files, and handles deleted and binary files", async () => {
    const { workspace, input } = makeRepo();
    const handle = await beginRoundLineCountV1(input);
    write(workspace, ".ensemble/t1/plan.md", lines(9));
    write(workspace, "pnpm-lock.yaml", lines(9));
    write(workspace, "dist/extension.js", lines(9));
    write(workspace, "dist/test/a.test.js", lines(9));
    write(workspace, "ignored.log", lines(9));
    write(workspace, "docs/guide.md", lines(2));
    write(workspace, "media/icon.png", new Uint8Array([0, 1, 2, 0, 3]));
    fs.rmSync(path.join(workspace, "src/b.ts"));
    assert.deepEqual(await handle.finish(), {
      counted: true,
      production: { added: 0, removed: 3 },
      tests: zero,
      docs: { added: 2, removed: 0 },
      binaryFiles: 1,
    });
  });

  void it("leaves out a repository subfolder's task records and a task root that is not .ensemble", async () => {
    const { repo, workspace, input } = makeRepo("sub");
    const handle = await beginRoundLineCountV1(input);
    write(workspace, ".ensemble/t1/plan.md", lines(9));
    write(workspace, "dist/out.js", lines(9));
    write(workspace, "src/a.ts", lines(5));
    write(repo, "outside.ts", lines(2));
    assert.deepEqual(await handle.finish(), { ...NOTHING, production: { added: 3, removed: 0 } });

    // A task's folder exists before its rounds do; without it, a short (8.3) temporary path on Windows can't be resolved.
    fs.mkdirSync(path.join(workspace, "plans", "t2"), { recursive: true });
    const other = await beginRoundLineCountV1({ workspaceRoot: workspace, taskFolderPath: path.join(workspace, "plans", "t2") });
    write(workspace, "plans/t2/notes.ts", lines(4));
    write(workspace, "plans/t3/notes.ts", lines(4));
    assert.deepEqual(await other.finish(), NOTHING);
  });
});

void describe("roundLineCountV1 failures", () => {
  void it("says not counted for a non-repository, a git error and a timeout, and still returns the result", async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-line-count-plain-"));
    const broken = makeRepo();
    fs.writeFileSync(path.join(broken.repo, ".git", "index"), "not an index");
    const slow = makeRepo();
    const cases = [
      { input: { workspaceRoot: plain, taskFolderPath: path.join(plain, ".ensemble", "t") }, reason: /not a git repository/ },
      { input: broken.input, reason: /index|signature/i },
      { input: { ...slow.input, timeoutMs: 1 }, reason: /timed out/ },
      { input: { ...slow.input, gitCommand: "ensemble-no-such-git" }, reason: /git is not available/ },
    ];
    for (const { input, reason } of cases) {
      const { result, lines: counted } = await withRoundLineCountV1(input, () => Promise.resolve(7));
      assert.equal(result, 7);
      assert.ok(!counted.counted, `expected not counted for ${String(reason)}`);
      assert.match(counted.reason, reason);
      assert.ok(!counted.reason.includes("\n"));
    }
  });

  void it("leaves the repository's index and objects alone and removes its temporary folder", async () => {
    const { repo, workspace, input } = makeRepo();
    git(repo, "config", "core.splitIndex", "true");
    write(workspace, "src/earlier.ts", lines(2));
    const indexPath = path.join(repo, ".git", "index");
    const objects = (): string[] => (fs.readdirSync(path.join(repo, ".git", "objects"), { recursive: true }) as string[]).sort();
    const indexBefore = fs.readFileSync(indexPath);
    const objectsBefore = objects();
    const gitDirBefore = fs.readdirSync(path.join(repo, ".git")).sort();
    const tempBefore = lineCountTempDirs();

    await withRoundLineCountV1(input, () => {
      editRound(workspace);
      return Promise.resolve();
    });
    assert.ok(fs.readFileSync(indexPath).equals(indexBefore));
    assert.deepEqual(objects(), objectsBefore);
    assert.deepEqual(fs.readdirSync(path.join(repo, ".git")).sort(), gitDirBefore);
    await assertNoNewTempDirs(tempBefore);

    const boom = new Error("round exploded");
    await assert.rejects(
      withRoundLineCountV1(input, () => Promise.reject(boom)),
      (error) => error === boom
    );
    assert.ok(fs.readFileSync(indexPath).equals(indexBefore));
    await assertNoNewTempDirs(tempBefore);
  });
});

void describe("roundLineCountV1 text block", () => {
  const counted: RoundLineCountV1 = {
    counted: true,
    production: { added: 12, removed: 3 },
    tests: { added: 40, removed: 0 },
    docs: { added: 5, removed: 1 },
    binaryFiles: 1,
  };

  void it("writes both code lines always, and docs and binary only when not zero", () => {
    assert.equal(
      formatRoundLineCountV1(NOTHING),
      "Lines changed (working tree, before and after this round):\n- Production code: +0 -0\n- Tests: +0 -0"
    );
    assert.equal(
      formatRoundLineCountV1(counted),
      "Lines changed (working tree, before and after this round):\n- Production code: +12 -3\n- Tests: +40 -0\n" +
        "- Docs: +5 -1\n- Binary files: 1 (no line count)"
    );
  });

  void it("is read back after each kind of file list, and not from further down", () => {
    const lists = [
      "Files changed:\n- src/a.ts\n- src/b.ts",
      "Files changed:\n_none recorded_",
      "_no files changed_",
      "Changed files: /w/src/a.ts, /w/src/b.ts",
    ];
    for (const count of [counted, NOTHING, { counted: false, reason: "not a git repository" } as const]) {
      for (const list of lists) {
        const text = `# Run\n\n${list}\n\n${formatRoundLineCountV1(count)}\n\nSummary.\n`;
        assert.deepEqual(parseRoundLineCountV1(text), count, list);
        assert.deepEqual(parseRoundLineCountV1(text.replace(/\n/g, "\r\n")), count, list);
      }
    }
    const later = `Files changed:\n- src/a.ts\n\nSummary.\n\n${formatRoundLineCountV1(counted)}\n`;
    assert.equal(parseRoundLineCountV1(later), undefined);
    assert.equal(parseRoundLineCountV1(formatRoundLineCountV1(counted)), undefined);
  });
});
