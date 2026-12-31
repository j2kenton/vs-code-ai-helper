/**
 * bugs5 Step 27 (item 15): a review says how much of the change it was shown. Replays the shape of bugs4's
 * run 141: a tracked scope that holds tests and part of the production files, against a larger change set.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  changedFileKindV1,
  computeReviewScopeGapV1,
  describeReviewedCountV1,
  describeTrackedScopeFallbackLineV1,
  formatMissingFilesSectionV1,
  isProductionSourceFileV1,
} from "../utils/reviewScopeGapV1";

const prod = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/utils/file${i}.ts`);
const tests = (n: number): string[] => Array.from({ length: n }, (_, i) => `src/test/file${i}.test.ts`);

void describe("isProductionSourceFileV1", () => {
  void it("counts src/ and packages/ source, not tests, fixtures or other folders", () => {
    assert.equal(isProductionSourceFileV1("src/utils/a.ts"), true);
    assert.equal(isProductionSourceFileV1("packages/ensemble-core/src/a.ts"), true);
    assert.equal(isProductionSourceFileV1("src/test/a.test.ts"), false);
    assert.equal(isProductionSourceFileV1("src/test/fixtures/b.json"), false);
    assert.equal(isProductionSourceFileV1("packages/x/src/a.test.ts"), false);
    assert.equal(isProductionSourceFileV1("docs/a.md"), false);
  });

  void it("1.19.8 item 6: production files are recognised anywhere in a monorepo, not only under src/ or packages/", () => {
    for (const file of [
      "apps/server/lib/otp.ts",
      "apps/server/lib/schema.ts",
      "apps/server/src/processor.ts",
      "apps/server/drizzle/0042_identity_aliases.sql",
      "amplify/backend.ts",
      "amplify/functions/catchallDigest/jokeOfTheYear.ts",
    ]) {
      assert.equal(isProductionSourceFileV1(file), true, file);
    }
    for (const file of [
      "apps/server/src/processor.identity-aliases.test.ts",
      "apps/server/lib/competition/joke-of-the-year.test.ts",
      "apps/server/test/helpers.ts",
      "apps/web/e2e/login.spec.ts",
      "apps/server/README.md",
      "docs/architecture/overview.ts",
      "apps/web/dist/main.js",
      "apps/web/public/app.min.js",
      "apps/server/src/__snapshots__/a.snap",
    ]) {
      assert.equal(isProductionSourceFileV1(file), false, file);
    }
  });

  void it("PR #15 review item 6: docs, build, coverage and e2e folders below a package root are source folders", () => {
    for (const file of [
      "src/docs/renderDocsPage.ts",
      "src/build/compileTemplates.ts",
      "src/coverage/coverageReporter.ts",
      "src/e2e/harnessServer.ts",
      "lib/e2e/runner.ts",
      "apps/web/src/build/bundleConfig.ts",
      "packages/core/src/out/writer.ts",
    ]) {
      assert.equal(isProductionSourceFileV1(file), true, file);
    }
    for (const file of [
      "docs/guide/example.ts",
      "build/bundle.js",
      "coverage/lcov-report/index.js",
      "e2e/login.ts",
      "apps/web/e2e/checkout.ts",
      "apps/web/build/main.js",
      "packages/core/dist/index.js",
      "packages/core/docs/api.ts",
      "out/extension.js",
      "src/generated/client.ts",
    ]) {
      assert.equal(isProductionSourceFileV1(file), false, file);
    }
  });
});

void describe("changedFileKindV1", () => {
  void it("sorts a changed file into generated, test, docs or production", () => {
    const cases: [string, ReturnType<typeof changedFileKindV1>][] = [
      ["src/utils/a.ts", "production"],
      ["src/test/a.test.ts", "test"],
      ["src/a.spec.tsx", "test"],
      ["src/test/fixtures/audit/sample.md", "test"],
      ["docs/guide.md", "docs"],
      ["README.md", "docs"],
      ["dist/extension.js", "generated"],
      ["dist/utils/a.test.js", "generated"],
      ["packages/core/out/test/a.test.js", "generated"],
      ["src/a.generated.ts", "generated"],
      ["./src\\test\\b.test.ts", "test"],
    ];
    for (const [file, kind] of cases) {
      assert.equal(changedFileKindV1(file), kind, file);
    }
    assert.equal(isProductionSourceFileV1(""), false);
  });
});

void describe("computeReviewScopeGapV1", () => {
  void it("replay: 40 tracked paths (25 production + 15 tests) against 88 changed production files", () => {
    const allProduction = prod(88);
    const scope = [...allProduction.slice(0, 25), ...tests(15)];
    const gap = computeReviewScopeGapV1({
      ledgerFiles: [...allProduction, ...tests(15)],
      workingTreeFiles: [],
      scopeFiles: scope,
    });
    assert.equal(gap.missingProduction.length, 63);
    assert.equal(gap.productionChangedCount, 88);
    assert.equal(gap.productionReviewedCount, 25);
    assert.equal(describeReviewedCountV1(gap), "Reviewed 40 of 103 changed files (25 of 88 production files)");
    const section = formatMissingFilesSectionV1(gap);
    assert.match(section, /^## Changed files not in this review's scope/);
    assert.match(section, /src\/utils\/file87\.ts/);
    assert.equal(
      describeTrackedScopeFallbackLineV1(40, gap),
      "Review scope: using the 40 files already tracked; the round history couldn't confirm a complete list. 63 changed files are not included."
    );
  });

  void it("shows nothing when the scope matches the change set", () => {
    const files = [...prod(5), ...tests(2)];
    const gap = computeReviewScopeGapV1({ ledgerFiles: files, workingTreeFiles: files.slice(0, 3), scopeFiles: files });
    assert.equal(gap.missing.length, 0);
    assert.equal(formatMissingFilesSectionV1(gap), "");
    assert.equal(describeTrackedScopeFallbackLineV1(7, gap), undefined);
  });

  void it("leaves out .ensemble/ and quarantined files, and counts working-tree changes", () => {
    const gap = computeReviewScopeGapV1({
      ledgerFiles: [".ensemble/t/plan-final.md", "src/a.ts"],
      workingTreeFiles: ["src\\b.ts", "src/held.ts"],
      scopeFiles: ["src/a.ts"],
      quarantinedFiles: ["src/held.ts"],
    });
    assert.deepEqual(gap.missing, ["src/b.ts"]);
    assert.equal(gap.changedCount, 2);
  });

  void it("leaves out lockfiles and other machine-maintained artifacts, which never enter a scope", () => {
    const gap = computeReviewScopeGapV1({
      ledgerFiles: ["pnpm-lock.yaml", "src/a.ts"],
      workingTreeFiles: ["dist/app.min.js"],
      scopeFiles: ["src/a.ts"],
    });
    assert.deepEqual(gap.changeSet, ["src/a.ts"]);
    assert.equal(gap.missing.length, 0);
  });

  void it("leaves out the whole task root, whatever it is called", () => {
    const gap = computeReviewScopeGapV1({
      ledgerFiles: ["src/a.ts"],
      workingTreeFiles: ["plans/task-1/plan.md", "plans/task-2/task.md", "src/a.ts", "src/b.ts"],
      scopeFiles: ["src/a.ts"],
      taskRecordFolders: ["plans"],
    });
    assert.deepEqual(gap.changeSet, ["src/a.ts", "src/b.ts"]);
    // A task root outside the workspace (a "../" relative path) excludes nothing.
    const outside = computeReviewScopeGapV1({
      ledgerFiles: [],
      workingTreeFiles: ["src/a.ts"],
      scopeFiles: [],
      taskRecordFolders: ["../elsewhere"],
    });
    assert.deepEqual(outside.changeSet, ["src/a.ts"]);
  });

  void it("does not count working-tree changes another open task claims, unless this task's own records name them", () => {
    const gap = computeReviewScopeGapV1({
      ledgerFiles: ["src/mine.ts", "src/shared.ts"],
      workingTreeFiles: ["src/theirs.ts", "src/shared.ts", "src/unclaimed.ts", "src/tracked-here.ts"],
      scopeFiles: ["src/mine.ts", "src/tracked-here.ts"],
      otherTaskFiles: ["src/theirs.ts", "src/shared.ts", "src/tracked-here.ts"],
    });
    assert.deepEqual(gap.changeSet, ["src/mine.ts", "src/shared.ts", "src/tracked-here.ts", "src/unclaimed.ts"]);
    assert.deepEqual(gap.missing, ["src/shared.ts", "src/unclaimed.ts"]);
  });

  void it("caps the listed files and says how many more", () => {
    const gap = computeReviewScopeGapV1({ ledgerFiles: prod(200), workingTreeFiles: [], scopeFiles: [] });
    assert.match(formatMissingFilesSectionV1(gap), /… and 80 more/);
  });
});

void describe("1.19.8 item 6: the card's production count", () => {
  void it("counts a monorepo's production files, and leaves the count out when there are none", () => {
    const gap = computeReviewScopeGapV1({
      ledgerFiles: [],
      workingTreeFiles: ["apps/server/src/index.ts", "apps/server/src/index.test.ts", "amplify/backend.ts", "README.md"],
      scopeFiles: ["apps/server/src/index.test.ts", "README.md"],
    });
    assert.equal(gap.productionChangedCount, 2);
    assert.deepEqual(gap.missingProduction, ["amplify/backend.ts", "apps/server/src/index.ts"]);
    assert.equal(describeReviewedCountV1(gap), "Reviewed 2 of 4 changed files (0 of 2 production files)");

    const testsOnly = computeReviewScopeGapV1({
      ledgerFiles: [],
      workingTreeFiles: ["src/test/a.test.ts", "docs/notes.md"],
      scopeFiles: [],
    });
    assert.equal(describeReviewedCountV1(testsOnly), "Reviewed 0 of 2 changed files");
    assert.doesNotMatch(describeReviewedCountV1(testsOnly), /0 of 0/);
  });
});
