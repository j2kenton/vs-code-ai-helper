/**
 * A report that groups its files by plan item must still tie them to the round,
 * and a round none of whose files could be matched must say so.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  attributeImplementationRoundFilesV1,
  describeUnparsedFilesChangedReportV1,
  parseReportedFilesChangedV1,
  resolveCompletedRoundAttributionV1,
} from "../utils/implementationArtifactResolver";
import {
  describeUnmatchedRoundFilesFromLedgerV1,
  describeUnmatchedRoundFilesV1,
} from "../utils/unmatchedRoundFilesV1";

const FIXTURE = path.join(__dirname, "..", "..", "src", "test", "fixtures", "grouped-files-changed-2026-12-23");
const REPORT = readFileSync(path.join(FIXTURE, "impl-report.md"), "utf8");
const CHANGED = JSON.parse(readFileSync(path.join(FIXTURE, "files-changed.json"), "utf8")) as string[];

const report = (...bullets: string[]): string => `## Files Changed\n${bullets.map((b) => `- ${b}`).join("\n")}\n`;
const parse = (...bullets: string[]) => parseReportedFilesChangedV1(report(...bullets))!;

void describe("grouped `## Files Changed` bullets", () => {
  void it("the captured report yields no label as a path and attributes 64 of the 66 files", () => {
    const parsed = parseReportedFilesChangedV1(REPORT)!;
    assert.deepEqual([...parsed.paths, ...(parsed.laterPaths ?? [])].filter((p) => p.startsWith("**")), []);
    const split = resolveCompletedRoundAttributionV1({ summary: REPORT, workspaceRoot: "/ws", filesChanged: CHANGED });
    assert.equal(split.attributed.length, 64);
    // "two prompt templates" names neither a file nor a folder.
    assert.deepEqual(split.unattributed, [
      "resources/prompts/apply-impl-review-code.md",
      "resources/prompts/run-implementation.md",
    ]);
  });

  void it("a bold label gives its backticked files and never the label", () => {
    const parsed = parse("**Item 6:** `resumeTask.ts`, `src/a.ts:12`, `resumeTask.ts`, `src/test/`, `foo()`");
    assert.deepEqual(parsed.paths, []);
    assert.deepEqual(parsed.laterPaths, ["resumeTask.ts", "src/a.ts"]);
  });

  void it("a label-only bullet is not understood", () => {
    const parsed = parse("**Tests:** updated as needed", "__Note__ nothing else");
    assert.deepEqual(parsed.paths, []);
    assert.equal(parsed.rejected.length, 2);
  });

  void it("a bold path, `__init__.py` and a description mentioning `foo()` are read as paths", () => {
    const parsed = parse("**src/a.ts** — changed", "__init__.py — new", "src/b.ts — calls `foo()`");
    assert.deepEqual(parsed.paths, ["src/a.ts", "__init__.py", "src/b.ts"]);
    assert.equal(parsed.laterPaths, undefined);
    assert.equal(parsed.labels, undefined);
  });

  void it("a labelled bullet naming only a folder gives that folder", () => {
    const parsed = parse("**Tests:** files under `src/test/`");
    assert.deepEqual(parsed.folders, ["src/test"]);
    assert.equal(parsed.rejected.length, 0);
    assert.equal(parsed.laterPaths, undefined);
    assert.equal(describeUnparsedFilesChangedReportV1(parsed, ["src/a.ts"]), undefined);
  });

  void it("a rejected-only report still reports a problem when a description mentions `editor.tabSize`", () => {
    const parsed = parse("../outside.ts — sets `editor.tabSize`");
    assert.ok(describeUnparsedFilesChangedReportV1(parsed, ["src/a.ts"]));
  });

  void it("a later token that matches a changed file suppresses the problem", () => {
    const parsed = parse("../outside.ts — and `src/a.ts`");
    assert.equal(describeUnparsedFilesChangedReportV1(parsed, ["src/a.ts"]), undefined);
  });

  void it("a labelled report matching nothing isn't newly rejected", () => {
    assert.equal(describeUnparsedFilesChangedReportV1(parse("**Tests:** none"), ["src/a.ts"]), undefined);
  });
});

void describe("bare file names", () => {
  void it("the exact path wins, so `package.json` matches the root file", () => {
    const split = attributeImplementationRoundFilesV1(["package.json", "packages/x/package.json"], ["package.json"]);
    assert.deepEqual(split.attributed, ["package.json"]);
  });

  void it("a name two changed files share matches nothing", () => {
    const split = attributeImplementationRoundFilesV1(["src/a/x.ts", "src/b/x.ts"], ["x.ts"]);
    assert.deepEqual(split.attributed, []);
  });
});

const RECORDED = path.join(__dirname, "..", "..", "src", "test", "fixtures", "f7-2026-12-29");

const attribute = (summary: string, filesChanged: string[]) =>
  resolveCompletedRoundAttributionV1({ summary, workspaceRoot: "/ws", filesChanged });

void describe("folders in `## Files Changed`", () => {
  for (const [id, count] of [["f6", 44], ["ai1", 36]] as const) {
    void it(`attributes all ${count} files of the recorded '${id}' round`, () => {
      const summary = readFileSync(path.join(RECORDED, `${id}-files-changed-section.md`), "utf8");
      const changed = JSON.parse(readFileSync(path.join(RECORDED, `${id}-files-changed.json`), "utf8")) as string[];
      assert.equal(changed.length, count);
      const split = attribute(summary, changed);
      assert.deepEqual(split.unattributed, []);
      assert.equal(split.attributed.length, count);
    });
  }

  void it("`src/test/` matches whole segments only, with or without the final `/`", () => {
    const changed = ["src/test/a.test.ts", "src/testing/b.ts"];
    for (const named of ["`src/test/`: cases", "`src/test`: cases", "src/test/: cases"]) {
      assert.deepEqual(attribute(report(named), changed).attributed, ["src/test/a.test.ts"], named);
    }
  });

  void it("a path that is a changed file is matched as a file, not as a folder", () => {
    const split = attribute(report("`src/a` — script"), ["src/a", "src/a/b.ts"]);
    assert.deepEqual(split.attributed, ["src/a"]);
  });

  void it("a single bare word is never a folder", () => {
    assert.deepEqual(attribute(report("`src` — everything"), ["src/a.ts"]).attributed, []);
  });

  void it("leaves a file outside every named file and folder unmatched, and says how many", () => {
    const changed = ["src/a.ts", "src/test/a.test.ts", "scripts/x.ps1"];
    const split = attribute(report("`src/a.ts`: fix", "`src/test/`: cases"), changed);
    assert.deepEqual(split.unattributed, ["scripts/x.ps1"]);
    assert.equal(
      describeUnmatchedRoundFilesV1(changed, split.unattributed, split.reported),
      "1 of the 3 changed file(s) could not be matched to the round's report"
    );
  });

  void it("returns a named folder that holds none of the round's changes", () => {
    const split = attribute(report("`src/a.ts`: fix", "`docs/`: notes"), ["src/a.ts"]);
    assert.deepEqual(split.unmatchedFolders, ["docs"]);
    assert.deepEqual(split.unattributed, []);
  });

  void it("never counts the workspace root, and says why", () => {
    for (const root of ["`.`", "`./`", "`/ws`", "`/ws/`", "**Tests:** `./`"]) {
      const split = attribute(report(`${root}: everything`), ["src/a.ts"]);
      assert.deepEqual(split.attributed, [], root);
      assert.match(split.reported?.rejected[0]?.reason ?? "", /workspace root/, root);
    }
  });

  void it("a report that names only folders isn't called unreadable", () => {
    const split = attribute(report("`docs/`: notes"), ["src/a.ts"]);
    assert.equal(describeUnparsedFilesChangedReportV1(split.reported, ["src/a.ts"]), undefined);
    assert.match(
      describeUnmatchedRoundFilesV1(["src/a.ts"], ["src/a.ts"], split.reported) ?? "",
      /not among those that changed/
    );
  });

  void it("ignores a folder named in the description of a path-led bullet", () => {
    const changed = ["src/a.ts", "src/commands/b.ts"];
    for (const bullet of [
      "`src/a.ts`: used by `src/commands/`",
      "`src/a.ts` — moved out of `src/commands`",
      "`src/a.ts` (from `src/commands/`) now standalone",
      "src/a.ts: `src/commands/` calls it",
    ]) {
      assert.deepEqual(attribute(report(bullet), changed).attributed, ["src/a.ts"], bullet);
    }
    assert.deepEqual(attribute(report("`src/a.ts`, `src/commands/`: moved"), changed).attributed, changed);
  });

  void it("counts no folder in a bullet that says what did not change", () => {
    const changed = ["src/commands/b.ts"];
    for (const bullet of [
      "Nothing under `src/commands/` changed",
      "No changes to `src/commands`",
      "None in `src/commands/`",
      "**Not changed:** `src/commands/`",
    ]) {
      assert.deepEqual(attribute(report(bullet), changed).attributed, [], bullet);
    }
  });
});

void describe("describeUnmatchedRoundFilesV1", () => {
  const changed = ["src/a.ts", "src/b.ts"];
  const sentence = (summary: string): string | undefined =>
    describeUnmatchedRoundFilesV1(changed, changed, parseReportedFilesChangedV1(summary));

  void it("says there is no readable section", () => {
    assert.match(sentence("## Verification\n- ok") ?? "", /none of the 2 .*no readable `## Files Changed` section/);
  });

  void it("says the bullets are labels, naming up to three", () => {
    const text = sentence(report("**One:** x", "**Two:** x", "**Three:** x", "**Four:** x")) ?? "";
    assert.match(text, /labels instead of paths/);
    assert.ok(text.includes("`**Three:**`") && !text.includes("Four"), text);
  });

  void it("says the named files are not among those that changed", () => {
    assert.match(sentence(report("src/c.ts — x")) ?? "", /not among those that changed/);
  });

  void it("gives the number when only some files went unmatched, and is silent when none did", () => {
    assert.equal(
      describeUnmatchedRoundFilesV1(changed, ["src/b.ts"], undefined),
      "1 of the 2 changed file(s) could not be matched to the round's report"
    );
    assert.equal(describeUnmatchedRoundFilesV1(changed, [], undefined), undefined);
    assert.equal(
      describeUnmatchedRoundFilesFromLedgerV1(changed, ["src/b.ts"]),
      "1 of the 2 changed file(s) could not be matched to the round's report"
    );
  });

  void it("is silent when only a lockfile is unmatched", () => {
    assert.equal(describeUnmatchedRoundFilesV1(["pnpm-lock.yaml"], ["pnpm-lock.yaml"], undefined), undefined);
  });
});
