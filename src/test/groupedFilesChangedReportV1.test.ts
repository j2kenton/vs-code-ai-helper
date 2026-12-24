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
import { describeUnmatchedRoundFilesV1 } from "../utils/unmatchedRoundFilesV1";

const FIXTURE = path.join(__dirname, "..", "..", "src", "test", "fixtures", "grouped-files-changed-2026-12-23");
const REPORT = readFileSync(path.join(FIXTURE, "impl-report.md"), "utf8");
const CHANGED = JSON.parse(readFileSync(path.join(FIXTURE, "files-changed.json"), "utf8")) as string[];

const report = (...bullets: string[]): string => `## Files Changed\n${bullets.map((b) => `- ${b}`).join("\n")}\n`;
const parse = (...bullets: string[]) => parseReportedFilesChangedV1(report(...bullets))!;

void describe("grouped `## Files Changed` bullets", () => {
  void it("the captured report yields no label as a path and attributes 37 of the 66 files", () => {
    const parsed = parseReportedFilesChangedV1(REPORT)!;
    assert.deepEqual([...parsed.paths, ...(parsed.laterPaths ?? [])].filter((p) => p.startsWith("**")), []);
    const split = resolveCompletedRoundAttributionV1({ summary: REPORT, workspaceRoot: "/ws", filesChanged: CHANGED });
    assert.equal(split.attributed.length, 37);
    assert.equal(split.unattributed.length, 29);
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

  void it("a labelled bullet naming only a folder has no usable path", () => {
    const parsed = parse("**Tests:** files under `src/test/`");
    assert.equal(parsed.rejected.length, 1);
    assert.equal(parsed.laterPaths, undefined);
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

  void it("is silent when at least one file matched", () => {
    assert.equal(describeUnmatchedRoundFilesV1(changed, ["src/b.ts"], undefined), undefined);
  });

  void it("is silent when only a lockfile is unmatched", () => {
    assert.equal(describeUnmatchedRoundFilesV1(["pnpm-lock.yaml"], ["pnpm-lock.yaml"], undefined), undefined);
  });
});
