/**
 * The Audit tab's records, collected from real temporary task folders and repositories.
 */
import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vscode from "vscode";
import { collectTaskAuditV1, parseRunFileListV1, TaskAuditV1 } from "../utils/taskAuditV1";
import type { RoundLedgerEntryV1, TaskProgress } from "../types/taskProgress";

const FIXTURES = path.join(__dirname, "..", "..", "src", "test", "fixtures", "audit-2026-12-31");

const fsTarget = vscode.workspace.fs as unknown as Record<string, unknown>;
let originalReadFile: unknown;
before(() => {
  originalReadFile = fsTarget.readFile;
  fsTarget.readFile = (uri: vscode.Uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath);
});
after(() => {
  fsTarget.readFile = originalReadFile;
});

function makeTask(): { workspace: string; task: string } {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-audit-"));
  const task = path.join(workspace, ".ensemble", "2026-12-31_task_1");
  fs.mkdirSync(path.join(task, "runs"), { recursive: true });
  return { workspace, task };
}

function fixture(workspace: string, task: string, name: string, as: string = name): void {
  const text = fs.readFileSync(path.join(FIXTURES, name), "utf8").split("/workspace/sample").join(workspace);
  fs.writeFileSync(path.join(task, "runs", as), text);
}

function run(task: string, name: string, text: string): void {
  fs.writeFileSync(path.join(task, "runs", name), text);
}

const row = (overrides: Partial<RoundLedgerEntryV1> & { roundId: string }): RoundLedgerEntryV1 => ({
  attemptIds: [],
  stage: "impl",
  mode: "implementation",
  startedAt: "2026-12-30T10:00:00.000Z",
  endedAt: "2026-12-30T10:05:00.000Z",
  state: "completed",
  ...overrides,
});

const progressOf = (roundLedger: RoundLedgerEntryV1[], extra: Partial<TaskProgress> = {}): TaskProgress =>
  ({
    taskFolder: "2026-12-31_task_1",
    currentStage: "impl",
    status: "active",
    createdAt: "2026-12-31T00:00:00.000Z",
    updatedAt: "2026-12-31T00:00:00.000Z",
    roundLedger,
    ...extra,
  }) as TaskProgress;

const collect = (
  { workspace, task }: { workspace: string; task: string },
  progress: TaskProgress
): Promise<TaskAuditV1> => collectTaskAuditV1({ workspaceRoot: workspace, taskFolderPath: task, progress });

void describe("taskAuditV1 rounds", () => {
  void it("matches run files by each kind of ID and lists the rest under other run files", async () => {
    const made = makeTask();
    fixture(made.workspace, made.task, "005-claude-cli-impl.md");
    run(made.task, "005-claude-cli-impl_prev.md", "# Implementation Run\n\nRound ID: 99277183-5de6-4e27-bdfa-5ecc0f56029c\n");
    fixture(made.workspace, made.task, "007-review-v1-impl-high-review.md");
    run(made.task, "008-claude-cli-impl.md", "# Implementation Run\n\nPrompt Round ID: attempt-8\n");
    run(made.task, "009-x-impl.md", "# Audit\n\n- Operation: op-9\n");
    run(made.task, "010-y-impl.md", "# Something else\n\nRound ID: nobody\n");
    run(made.task, "abc.prompt.txt", "prompt");
    const audit = await collect(
      made,
      progressOf(
        [
          row({ roundId: "99277183-5de6-4e27-bdfa-5ecc0f56029c" }),
          row({ roundId: "review", attemptIds: ["705c1f85-20ad-4aeb-9df5-4ec4f6b6ebcf"], mode: "review", stage: "impl-high-review" }),
          row({ roundId: "r8", attemptIds: ["attempt-8"] }),
          row({ roundId: "r9", operationId: "op-9" }),
        ],
        {
          reviewScoreHistory: [
            {
              stage: "impl-high-review",
              score: 9,
              attemptId: "705c1f85-20ad-4aeb-9df5-4ec4f6b6ebcf",
              at: "2026-12-30T10:00:00.000Z",
              blockerCount: 0,
              taskFixableCount: 0,
              reviewer: { storedModelId: "claude-cli:claude-opus-5-6@high", providerLabel: "Claude Code" },
            },
          ],
        }
      )
    );
    const byKey = new Map(audit.rounds.map((round) => [round.key, round]));
    const first = byKey.get("99277183-5de6-4e27-bdfa-5ecc0f56029c")!;
    assert.deepEqual(
      first.runFiles.map((file) => [file.name, file.role]),
      [
        ["005-claude-cli-impl.md", "run file"],
        ["005-claude-cli-impl_prev.md", "earlier version"],
      ]
    );
    assert.equal(first.label, "Implementation: completed");
    assert.equal(first.model, "Claude Code (claude-sonnet-5-6@high)");
    assert.equal(first.durationMs, 5 * 60 * 1000);
    assert.equal(first.linesText, "code +12 -3, tests +40 -0");
    assert.equal(byKey.get("review")!.runFiles[0]?.name, "007-review-v1-impl-high-review.md");
    assert.equal(byKey.get("review")!.model, "Claude Code (claude-cli:claude-opus-5-6@high)");
    assert.equal(byKey.get("review")!.filesText, undefined);
    assert.equal(byKey.get("r8")!.runFiles[0]?.name, "008-claude-cli-impl.md");
    assert.equal(byKey.get("r9")!.runFiles[0]?.name, "009-x-impl.md");
    assert.deepEqual(
      audit.otherRunFiles.map((file) => file.name),
      ["010-y-impl.md", "abc.prompt.txt"]
    );
  });

  void it("shows three files of one fix as one entry, taken from the file with the outcome", async () => {
    const made = makeTask();
    for (const name of ["195-antigravity-cli-publish.md", "196-devpass-cli-publish.md", "197-claude-cli-publish.md"]) {
      fixture(made.workspace, made.task, name);
    }
    const audit = await collect(made, progressOf([]));
    assert.equal(audit.rounds.length, 1);
    const fix = audit.rounds[0]!;
    assert.equal(fix.label, "Fix Linting & Code Errors: completed");
    assert.equal(fix.model, "Claude Code — claude-cli:claude-sonnet-5-5@high");
    assert.deepEqual(
      fix.files.map((file) => file.file),
      ["src/test/first.test.ts", "src/test/second.test.ts", "src/test/third.test.ts"]
    );
    assert.equal(fix.linesText, "code +0 -0, tests +9 -4");
    assert.equal(fix.startedAt, Date.parse("2026-10-31T21:15:56.355Z"));
    assert.deepEqual(
      fix.runFiles.map((file) => [file.name, file.role]),
      [
        ["197-claude-cli-publish.md", "run file"],
        ["196-devpass-cli-publish.md", "earlier attempt"],
        ["195-antigravity-cli-publish.md", "earlier attempt"],
      ]
    );
    assert.match(fix.runFiles[2]!.model!, /Antigravity CLI/);
  });

  void it("keeps fixes with different operation IDs apart, and says when no outcome was recorded", async () => {
    const made = makeTask();
    fixture(made.workspace, made.task, "195-antigravity-cli-publish.md");
    fixture(made.workspace, made.task, "196-devpass-cli-publish.md");
    run(
      made.task,
      "198-claude-cli-publish.md",
      "# Fix Linting & Code Errors\n\nDispatch started with Claude Code — sonnet.\nOperation: op-other. Attempt: a.\n"
    );
    const audit = await collect(made, progressOf([]));
    assert.equal(audit.rounds.length, 2);
    for (const round of audit.rounds) {
      assert.equal(round.state, "no outcome recorded");
      assert.equal(round.filesText, "files changed: not recorded");
    }
    const grouped = audit.rounds.find((round) => round.runFiles.length === 2)!;
    assert.match(grouped.model!, /devpass-code/);
  });

  void it("reads a fix file with and without a terminal outcome section", async () => {
    const made = makeTask();
    fixture(made.workspace, made.task, "194-lint-fixes-publish.md");
    fixture(made.workspace, made.task, "197-claude-cli-publish.md");
    // 194 called no model, so it has no Operation line and stands alone.
    const audit = await collect(made, progressOf([]));
    const byState = new Map(audit.rounds.map((round) => [round.state, round]));
    const cancelled = byState.get("cancelled")!;
    assert.equal(cancelled.filesText, "0 files, may include earlier changes");
    assert.equal(cancelled.linesText, "code +0 -0, tests +0 -0");
    assert.equal(cancelled.model, undefined);
    assert.equal(byState.get("completed")!.filesText, "3 files");
  });

  void it("makes a resumed round without a ledger row its own entry", async () => {
    const made = makeTask();
    run(made.task, "011-copilot-lm-impl.md", "# Resumed applyReviewEdit.v1 run\n\nResult: completed\n\n_no files changed_\n");
    const audit = await collect(made, progressOf([]));
    assert.equal(audit.rounds[0]?.label, "Resumed Apply Review: completed");
    assert.equal(audit.rounds[0]?.filesText, "0 files");
    assert.equal(audit.rounds[0]?.linesText, "lines not recorded");
  });

  void it("reads both file-list formats and the wordings for no files", () => {
    assert.deepEqual(parseRunFileListV1("Files changed:\n- src/a.ts\n- src/b.ts\n\nSummary"), ["src/a.ts", "src/b.ts"]);
    assert.deepEqual(parseRunFileListV1("Changed files: /w/src/a.ts, /w/src/b.ts\n"), ["/w/src/a.ts", "/w/src/b.ts"]);
    for (const none of ["Files changed:\n_none recorded_\n", "_no files changed_", "Changed files: none reported"]) {
      assert.deepEqual(parseRunFileListV1(none), [], none);
    }
    assert.equal(parseRunFileListV1("Nothing here"), undefined);
  });

  void it("cautions about cancelled and interrupted file lists, and never shows a missing list as 0", async () => {
    const made = makeTask();
    const many = Array.from({ length: 57 }, (_, i) => `src/f${i}.ts`);
    const audit = await collect(
      made,
      progressOf([
        row({ roundId: "cancelled", state: "cancelled", outcome: { filesChanged: many } }),
        row({ roundId: "interrupted", state: "interrupted", outcome: { filesChanged: ["src/a.ts"] } }),
        row({ roundId: "none" }),
        row({ roundId: "unknown", outcome: { filesChangedUnknown: true } }),
      ])
    );
    const text = Object.fromEntries(audit.rounds.map((round) => [round.key, round.filesText]));
    assert.deepEqual(text, {
      cancelled: "57 files, may include earlier changes",
      interrupted: "1 file, may include earlier changes",
      none: "files changed: not recorded",
      unknown: "files changed: unknown",
    });
  });

  void it("says an older run file has no line count, ignoring such text in a model's summary", async () => {
    const made = makeTask();
    run(
      made.task,
      "001-claude-cli-impl.md",
      "# Implementation Run\n\nRound ID: old\n\nFiles changed:\n- src/a.ts\n\nSummary.\n\n" +
        "Lines changed (working tree, before and after this round):\n- Production code: +9 -9\n- Tests: +9 -9\n"
    );
    const audit = await collect(made, progressOf([row({ roundId: "old" })]));
    assert.equal(audit.rounds[0]?.linesText, "lines not recorded");
  });

  void it("shows no model for a row with no attempt IDs and no run file", async () => {
    const made = makeTask();
    // Older rows have no attemptIds field at all, which the model lookup would read as "any attempt".
    const legacy = row({ roundId: "legacy" }) as { attemptIds?: string[] };
    delete legacy.attemptIds;
    const audit = await collect(
      made,
      progressOf([row({ roundId: "bare" }), legacy as RoundLedgerEntryV1, row({ roundId: "known", attemptIds: ["x"] })], {
        roundOutcomes: [{ stage: "impl", modelId: "some-model", attemptId: "x" }] as never,
      })
    );
    const models = Object.fromEntries(audit.rounds.map((round) => [round.key, round.model]));
    assert.deepEqual(models, { bare: undefined, legacy: undefined, known: "some-model" });
    assert.deepEqual(audit.rounds[0]?.runFiles, []);
  });

  void it("labels the round that wrote the plan as Plan", async () => {
    const audit = await collect(makeTask(), progressOf([row({ roundId: "p", stage: "plan" })]));
    assert.equal(audit.rounds[0]?.label, "Plan: completed");
  });

  void it("keeps the other rounds when a run file cannot be read or is too large", async () => {
    const made = makeTask();
    fixture(made.workspace, made.task, "005-claude-cli-impl.md");
    fs.mkdirSync(path.join(made.task, "runs", "006-unreadable-impl.md"));
    run(made.task, "012-large-impl.md", "x".repeat(2 * 1024 * 1024 + 1));
    const audit = await collect(made, progressOf([row({ roundId: "99277183-5de6-4e27-bdfa-5ecc0f56029c" })]));
    assert.equal(audit.rounds[0]?.runFiles[0]?.name, "005-claude-cli-impl.md");
    assert.deepEqual(
      audit.otherRunFiles.map((file) => [file.name, file.note]),
      [
        ["012-large-impl.md", "over 2 MB, not read"],
        ["006-unreadable-impl.md", "could not be read"],
      ]
    );
  });
});

void describe("taskAuditV1 commits", () => {
  const completedAt = "2026-12-30T12:00:00.000Z";

  function repository(): { workspace: string; task: string; commit: (file: string, at: string, subject: string) => string } {
    const made = makeTask();
    const git = (args: string[], env: NodeJS.ProcessEnv = {}): string =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: made.workspace,
        encoding: "utf8",
        env: { ...process.env, ...env },
      });
    git(["init", "--quiet"]);
    fs.writeFileSync(path.join(made.workspace, ".gitignore"), ".ensemble/\n");
    const commit = (file: string, at: string, subject: string): string => {
      fs.mkdirSync(path.dirname(path.join(made.workspace, file)), { recursive: true });
      fs.appendFileSync(path.join(made.workspace, file), `${subject}\n`);
      git(["add", "-A"]);
      git(["commit", "--quiet", "-m", subject], { GIT_COMMITTER_DATE: at, GIT_AUTHOR_DATE: at });
      return git(["rev-parse", "HEAD"]).trim();
    };
    return { ...made, commit };
  }

  const ledger = [row({ roundId: "r", outcome: { filesChanged: ["src/a.ts"] } })];

  void it("marks a commit made just after completion, leaves out later ones, and has no cut-off before completion", async () => {
    const repo = repository();
    const baseline = repo.commit("src/a.ts", "2026-12-30T09:00:00Z", "before the task");
    fs.writeFileSync(path.join(repo.task, ".impl-baseline-commit"), `${baseline}\n`);
    repo.commit("src/a.ts", "2026-12-30T11:00:00Z", "during");
    repo.commit("src/other.ts", "2026-12-30T11:30:00Z", "other files only");
    repo.commit("src/a.ts", "2026-12-30T12:00:43Z", "43 seconds after");
    repo.commit("src/a.ts", "2026-12-30T13:00:00Z", "an hour after");

    const done = await collect(repo, progressOf(ledger, { status: "completed", completedAt }));
    assert.deepEqual(
      done.commits.commits.map((commit) => [commit.subject, commit.afterCompletion]),
      [
        ["43 seconds after", true],
        ["during", false],
      ]
    );
    const open = await collect(repo, progressOf(ledger));
    assert.deepEqual(
      open.commits.commits.map((commit) => [commit.subject, commit.afterCompletion]),
      [
        ["an hour after", false],
        ["43 seconds after", false],
        ["during", false],
      ]
    );
  });

  void it("reuses a list only while HEAD, the round files and the completion stay the same", async () => {
    const repo = repository();
    const baseline = repo.commit("src/a.ts", "2026-12-30T09:00:00Z", "before the task");
    fs.writeFileSync(path.join(repo.task, ".impl-baseline-commit"), `${baseline}\n`);
    repo.commit("src/a.ts", "2026-12-30T11:00:00Z", "first");
    const subjects = async (rounds: RoundLedgerEntryV1[], extra: Partial<TaskProgress> = {}): Promise<string[]> =>
      (await collect(repo, progressOf(rounds, extra))).commits.commits.map((commit) => commit.subject);
    assert.deepEqual(await subjects(ledger), ["first"]);
    repo.commit("src/b.ts", "2026-12-30T13:00:00Z", "second");
    assert.deepEqual(await subjects(ledger), ["first"]);
    repo.commit("src/a.ts", "2026-12-30T13:30:00Z", "third");
    assert.deepEqual(await subjects(ledger), ["third", "first"], "a new commit shows");
    const both = [row({ roundId: "r", outcome: { filesChanged: ["src/a.ts", "src/b.ts"] } })];
    assert.deepEqual(await subjects(both), ["third", "second", "first"]);
    assert.deepEqual(await subjects(both, { status: "completed", completedAt }), ["first"]);
  });

  void it("explains a missing starting commit and a commit git cannot find", async () => {
    const repo = repository();
    repo.commit("src/a.ts", "2026-12-30T09:00:00Z", "only");
    const missing = await collect(repo, progressOf(ledger));
    assert.match(missing.commits.explanation!, /No starting commit/);
    fs.writeFileSync(path.join(repo.task, ".impl-baseline-commit"), `${"a".repeat(40)}\n`);
    const unknown = await collect(repo, progressOf(ledger));
    assert.match(unknown.commits.explanation!, /Git couldn't list/);
    assert.deepEqual(unknown.commits.commits, []);
  });
});
