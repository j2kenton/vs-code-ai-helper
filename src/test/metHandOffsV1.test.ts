import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { listOpenOwnerHandOffsV1 } from "../utils/implementationChecklist";
import { findMetHandOffsV1, handOffNeedsInstallV1, handOffTitleV1 } from "../utils/metHandOffsV1";
import { buildArtifactChangeStaleBannerV1 } from "../utils/reviewReadiness";

const FIXTURES = path.join(process.cwd(), "src", "test", "fixtures", "f8-2026-12-30");
const read = (name: string): string => fs.readFileSync(path.join(FIXTURES, name), "utf8").replace(/\r\n/g, "\n");

const review = read("f7-publish-review.md");
const checks = listOpenOwnerHandOffsV1(read("f7-plan-final.md"));
const FULL_RUN = "The full check run passed";
const MET_SENTENCE =
  "The fifth owner check, **the full check run passed**, is met: `pnpm run verify` is listed under 'Commands that ran' and passed.";

const titles = (text: string, exists?: (file: string) => boolean): string[] =>
  findMetHandOffsV1(checks, text, exists).map((found) => found.title);

/** The recorded review with its 'is met' sentence replaced. */
function saying(sentence: string): string {
  assert.ok(review.includes(MET_SENTENCE), "the fixture must carry the recorded sentence");
  return review.replace(MET_SENTENCE, sentence);
}

/** The recorded review with a marked block ahead of its Verification section. */
function withBlock(lines: string, base: string = review): string {
  return base.replace(
    "<!-- verification-heading:start -->",
    `<!-- hand-offs-met:start -->\n${lines}<!-- hand-offs-met:end -->\n\n<!-- verification-heading:start -->`
  );
}

void describe("owner checks the Publish review found met", () => {
  void it("reads the five open checks with their headings and details", () => {
    assert.equal(checks.length, 5);
    assert.equal(handOffTitleV1(checks[0]!.text), FULL_RUN);
    assert.equal(checks[0]!.heading, "Checks for the owner");
    assert.ok(checks[0]!.details.some((line) => line.includes("**How:**")));
    assert.equal(
      handOffTitleV1("**A report that names a folder reaches the review whole. Priority: LOW. Covers: Step 7.**"),
      "A report that names a folder reaches the review whole"
    );
    assert.deepEqual(
      checks.map(handOffNeedsInstallV1),
      [false, true, false, true, true],
      "only checks that mention the install or the new build"
    );
  });

  void it("finds the full check run in f7's and ai2's recorded reviews", () => {
    assert.deepEqual(findMetHandOffsV1(checks, review), [
      { text: checks[0]!.text, title: FULL_RUN, where: "Commands that ran in publish-review.md" },
    ]);
    const ai2 = listOpenOwnerHandOffsV1(read("ai2-plan-final.md"));
    assert.equal(ai2.length, 5);
    assert.deepEqual(
      findMetHandOffsV1(ai2, read("ai2-publish-review.md")).map((found) => found.title),
      [FULL_RUN]
    );
  });

  void it("lists all five without the sentence, or when the review is stale", () => {
    assert.deepEqual(titles(saying("")), []);
    for (const banner of [
      "> ⚠ Stale: this review examined ca70a23992729dacfa491b0f2b5ac16f77f0fb3a, which is no longer HEAD.",
      buildArtifactChangeStaleBannerV1("plan-final.md", "2026-12-30T00:20:00.000Z"),
    ]) {
      assert.deepEqual(titles(review.replace("Readiness: 9/10", `Readiness: 9/10\n${banner}`)), [], banner);
    }
  });

  void it("needs a passed status and the command among those that ran", () => {
    assert.deepEqual(titles(review.replace("- Status: Passed", "- Status: Failed")), []);
    assert.ok(review.includes("\n- `pnpm run verify`\n"));
    assert.deepEqual(titles(review.replace("\n- `pnpm run verify`\n", "\n")), []);
  });

  void it("leaves the check owed when the sentence is guarded", () => {
    for (const sentence of [
      "**The full check run passed** is not met: `pnpm run verify`.",
      "**The full check run passed** is met once `pnpm run verify` runs.",
      "**The full check run passed** can't be called met: `pnpm run verify`.",
      "**The full check run passed** is partly met: `pnpm run verify`.",
      "**The full check run passed** and **the packaged build starts** are met: `pnpm run verify`.",
    ]) {
      assert.deepEqual(titles(saying(sentence)), [], sentence);
    }
  });

  void it("lets a marked block decide, and an empty block means none", () => {
    assert.deepEqual(titles(withBlock("")), [], "the prose still says 'is met'");
    const silent = saying("");
    assert.deepEqual(titles(withBlock(`- ${FULL_RUN} — \`pnpm run verify\`\n`, silent)), [FULL_RUN]);
    assert.deepEqual(titles(withBlock(`- ${FULL_RUN} — \`pnpm run nothing\`\n`, silent)), []);
    assert.deepEqual(titles(withBlock("- The packaged build starts — it looked fine\n", silent)), []);
    const byFile = withBlock("- The packaged build starts — `evidence/package.txt`\n", silent);
    assert.deepEqual(titles(byFile), []);
    assert.deepEqual(findMetHandOffsV1(checks, byFile, (file) => file === "evidence/package.txt"), [
      { text: checks[4]!.text, title: "The packaged build starts", where: "evidence/package.txt" },
    ]);
  });

  void it("does not take the review itself as evidence for a failed run", () => {
    const failed = review.replace("- Status: Passed", "- Status: Failed");
    for (const named of ["publish-review.md", ".ensemble/task/publish-review.md"]) {
      const block = withBlock(`- ${FULL_RUN} — \`pnpm run verify\`, listed in \`${named}\`\n`, failed);
      assert.deepEqual(titles(block, (file) => file.endsWith("publish-review.md")), [], named);
    }
  });

  void it("does not take a file named in the check's own title as its evidence", () => {
    const listed = [{ text: "The notes.md file opens.", heading: "Checks", details: [] }];
    const block = (line: string): string => `<!-- hand-offs-met:start -->\n${line}\n<!-- hand-offs-met:end -->\n`;
    assert.deepEqual(findMetHandOffsV1(listed, block("- The notes.md file opens — looks fine"), () => true), []);
    assert.equal(
      findMetHandOffsV1(listed, block("- The notes.md file opens — `evidence/open.txt`"), () => true)[0]!.where,
      "evidence/open.txt"
    );
  });

  void it("does not count package installs or 'without installing' as needing the build", () => {
    const check = { text: "The run passes.", heading: "Checks", details: ["Run `pnpm install`, then pnpm install again."] };
    assert.equal(handOffNeedsInstallV1(check), false);
    assert.equal(handOffNeedsInstallV1({ ...check, details: ["It works without installing anything."] }), false);
    assert.equal(handOffNeedsInstallV1({ ...check, heading: "Owner checks after installing the new build" }), true);
  });
});
