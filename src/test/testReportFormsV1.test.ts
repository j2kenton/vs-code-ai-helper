import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  diagnoseApplicablePassingTestReportForItemV1,
  formatUncountedTestReportClaimsSectionV1,
  getApplicablePassingTestReportForItemV1,
  listUncountedTestReportClaimsV1,
  listProvisionalTestDependentChecklistItemsV1,
  POST_EDIT_STATEMENT_V1,
  reportCommandCoversTestIdentityV1,
  statesRunAfterEditV1,
} from "../utils/implementationChecklist";

// bugs4 item 21: test reports parse in the forms rounds actually write, and a
// report that does not count says why instead of silently counting nothing.

const GIT_LOCK_ITEM = "Add tests for the git index lock capture (gitIndexLockV1).";
const CRON_ITEM = "Add tests for the cron scheduler config.";
const PLAN = [
  "<!-- ensemble:implementation-checklist -->",
  `- [x] ${GIT_LOCK_ITEM}`,
  `- [x] ${CRON_ITEM}`,
].join("\n");

function report(checklist: string[], verification: string[]): string {
  return [
    "## Files Changed",
    "- src/utils/gitIndexLockV1.ts",
    "## Plan Item Checklist",
    ...checklist,
    "## Verification",
    ...verification,
  ].join("\n");
}

void describe("a parsed report passes the apply-time gate too (bugs4 item 21, 28)", () => {
  // Apply Reviewer-Verified Ticks re-checks a stored report's source statement and command. It
  // must accept exactly what the parser accepted, or a populated Verified Complete block still
  // verifies nothing ("applied 0 of 28").
  const stored = (summary: string, itemText: string) => {
    const found = getApplicablePassingTestReportForItemV1(PLAN, itemText, summary);
    assert.ok(found, "the parser must accept this form");
    return found;
  };

  void it("'on the final source' report: its statement and command are accepted at apply time", () => {
    const found = stored(
      report(
        [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
        ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed, on the final source."]
      ),
      GIT_LOCK_ITEM
    );
    assert.ok(POST_EDIT_STATEMENT_V1.test(found.sourceState), found.sourceState);
    assert.ok(reportCommandCoversTestIdentityV1(found.command, found.testIdentity));
  });

  void it("prose evidence over a compiled .js command is accepted at apply time", () => {
    const found = stored(
      report(
        [`- ${GIT_LOCK_ITEM} — done — \`gitIndexLockV1.test.ts\`, \`gitIndexLockRoundWrapperV1.test.ts\` (52 pass)`],
        [
          "- `node --require ./test-stubs/register.js --test out/test/gitIndexLockV1.test.js out/test/gitIndexLockRoundWrapperV1.test.js` — 52 passed, 0 failed.",
          "- Final post-edit run of the touched test files.",
        ]
      ),
      GIT_LOCK_ITEM
    );
    assert.ok(POST_EDIT_STATEMENT_V1.test(found.sourceState));
    assert.ok(reportCommandCoversTestIdentityV1(found.command, found.testIdentity));
  });

  void it("a vitest directory command stored against the item's evidence is accepted at apply time", () => {
    const found = stored(
      report(
        [`- ${CRON_ITEM} — done — apps/server/src/cron/__tests__/scheduler.test.ts passed in the server command under Verification`],
        [
          "- `cd apps/server && npx vitest run --config vitest.cron.config.ts apps/server/src/cron/__tests__/` — 15 files, 324 passed, 0 failed.",
          "- Tree fingerprint 5f4e71fc…, 0 files changed after the run.",
        ]
      ),
      CRON_ITEM
    );
    assert.ok(POST_EDIT_STATEMENT_V1.test(found.sourceState));
    assert.ok(reportCommandCoversTestIdentityV1(found.command, found.testIdentity));
  });

  void it("a bare test file is covered by its compiled counterpart or a directory, and by nothing else", () => {
    assert.ok(reportCommandCoversTestIdentityV1("node --test out/test/a.test.js", "a.test.ts"));
    assert.ok(reportCommandCoversTestIdentityV1("vitest run src/__tests__/", "src/__tests__/a.test.ts"));
    assert.ok(reportCommandCoversTestIdentityV1("node --test src/test/a.test.ts", "src/test/a.test.ts"));
    assert.equal(reportCommandCoversTestIdentityV1("node --test out/test/b.test.js", "a.test.ts"), false);
    assert.equal(reportCommandCoversTestIdentityV1("pnpm test", "a.test.ts"), false);
  });

  void it("the statement gate still refuses a report with no post-edit statement (control)", () => {
    assert.equal(POST_EDIT_STATEMENT_V1.test("ran before the edits, 12 passed"), false);
  });
});

void describe("test report forms (bugs4 item 21)", () => {
  void it("one command over several listed .js files, with evidence naming the .ts sources and a 'post-edit run'", () => {
    const summary = report(
      [
        `- ${GIT_LOCK_ITEM} — done — \`gitIndexLockV1.test.ts\`, \`gitIndexLockRoundWrapperV1.test.ts\` and the wrapper suite (52 pass)`,
      ],
      [
        "- `node --require ./test-stubs/register.js --test out/test/gitIndexLockV1.test.js out/test/gitIndexLockRoundWrapperV1.test.js` — 52 passed, 0 failed.",
        "- Final post-edit run of the touched test files.",
      ]
    );
    const found = getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary);
    assert.ok(found, "the real 476-pass form must yield a test report");
    assert.equal(found.passed, 52);
    assert.equal(found.failed, 0);
    assert.deepEqual(listProvisionalTestDependentChecklistItemsV1(PLAN, summary), [CRON_ITEM]);
  });

  void it("files listed as sub-bullets under one template command are covered by it", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      [
        "- `node --test out/test/<each file>.js` — 476 passed, 0 failed; post-edit source state: working tree after this round.",
        "  - out/test/gitIndexLockV1.test.js",
        "  - out/test/other.test.js",
      ]
    );
    assert.ok(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary));
  });

  void it("a listed file the round says it did not run is not covered", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      [
        "- `node --test out/test/other.test.js` — 4 passed, 0 failed; post-edit source state: working tree.",
        "  - gitIndexLockV1.test.ts was not run (refused)",
      ]
    );
    assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary), undefined);
  });

  void it("vitest over directories and a config covers the tests under them (item 21's server-suite form)", () => {
    const summary = report(
      [`- ${CRON_ITEM} — done — apps/server/src/cron/__tests__/scheduler.test.ts passed in the server command under Verification`],
      [
        "- `cd apps/server && npx vitest run --config vitest.cron.config.ts apps/server/src/cron/__tests__/` — 15 files, 324 passed, 0 failed.",
        "- Tree fingerprint 5f4e71fc…, 0 files changed after the run.",
      ]
    );
    const found = getApplicablePassingTestReportForItemV1(PLAN, CRON_ITEM, summary);
    assert.ok(found);
    assert.equal(found.passed, 324);
  });

  void it("'final source' counts as a post-edit statement", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed, on the final source."]
    );
    assert.ok(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary));
  });

  void it("node's own summary form (pass N / fail 0) counts", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — ℹ pass 12, ℹ fail 0; post-edit source state: working tree."]
    );
    assert.ok(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary));
  });

  void it("evidence that points at a command listed under Verification counts", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — passed under \`pnpm run test:unit -- src/test/gitIndexLockV1.test.ts\``],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed; post-edit source state: working tree."]
    );
    assert.ok(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary));
  });

  void it("evidence naming several files needs every one of them covered", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — \`gitIndexLockV1.test.ts\` and \`missingSuiteV1.test.ts\` (all pass)`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed; post-edit source state: working tree."]
    );
    assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary), undefined);
    const diagnosis = diagnoseApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary);
    assert.equal(diagnosis.kind, "not-applicable");
    assert.match(diagnosis.kind === "not-applicable" ? diagnosis.reason : "", /missingsuitev1\.test\.ts/);
  });

  void it("controls: a failing run, a bare 'test' word, and a command naming other tests never count", () => {
    const failing = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 11 passed, 1 failed; post-edit source state: working tree."]
    );
    assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, failing), undefined);
    const bareSuite = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm test` — 99 passed, 0 failed; post-edit source state: working tree."]
    );
    assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, bareSuite), undefined, "a whole-suite command names none of the item's tests");
    const otherTests = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/other.test.ts` — 4 passed, 0 failed; post-edit source state: working tree."]
    );
    assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, otherTests), undefined);
  });
});

void describe("a report that does not count says why (bugs4 item 21, never silently zero)", () => {
  const reasonOf = (summary: string, item = GIT_LOCK_ITEM): string => {
    const diagnosis = diagnoseApplicablePassingTestReportForItemV1(PLAN, item, summary);
    assert.equal(diagnosis.kind, "not-applicable");
    return diagnosis.kind === "not-applicable" ? diagnosis.reason : "";
  };

  void it("names a missing post-edit statement", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed."]
    );
    assert.match(reasonOf(summary), /post-edit tree/);
  });

  void it("names an item the round did not claim", () => {
    const summary = report(
      [`- ${CRON_ITEM} — done — test: scheduler.test.ts`],
      ["- `pnpm run test:unit -- src/test/scheduler.test.ts` — 12 passed, 0 failed; post-edit source state: tree."]
    );
    assert.match(reasonOf(summary), /did not claim this item done/);
  });

  void it("names a command whose counts are missing", () => {
    const summary = report(
      [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`],
      ["- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — ran; post-edit source state: tree."]
    );
    assert.match(reasonOf(summary), /did not report “N passed” with 0 failed/);
  });

  void it("names evidence with no test file or command, and a missing Verification section", () => {
    assert.match(
      reasonOf(report([`- ${GIT_LOCK_ITEM} — done — implemented in the helper`], ["- nothing"])),
      /names no test file, test name or command/
    );
    assert.match(
      reasonOf(
        ["## Files Changed", "- a.ts", "## Plan Item Checklist", `- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`].join("\n")
      ),
      /no `## Verification` section/
    );
  });

  void it("lists claimed-but-uncounted items with their reasons for the run log, and nothing for unclaimed or counted ones", () => {
    const summary = report(
      [
        `- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`,
        `- ${CRON_ITEM} — done — test: scheduler.test.ts`,
      ],
      [
        "- `pnpm run test:unit -- src/test/gitIndexLockV1.test.ts` — 12 passed, 0 failed; post-edit source state: tree.",
        "- `pnpm run test:unit -- src/test/other.test.ts` — 3 passed, 0 failed.",
      ]
    );
    const uncounted = listUncountedTestReportClaimsV1(PLAN, summary);
    assert.deepEqual(uncounted.map((entry) => entry.itemText), [CRON_ITEM]);
    assert.match(uncounted[0]!.reason, /scheduler\.test\.ts/);
    const section = formatUncountedTestReportClaimsSectionV1(uncounted);
    assert.match(section, /^\n\n## Test reports that did not count/);
    assert.ok(section.includes(`- ${CRON_ITEM} — `));
    assert.equal(formatUncountedTestReportClaimsSectionV1([]), "");
    const unclaimed = report([], ["- `pnpm test -- x.test.ts` — 1 passed, 0 failed; post-edit source state: tree."]);
    assert.deepEqual(listUncountedTestReportClaimsV1(PLAN, unclaimed), []);
  });

  void it("a non-test item is reported as such rather than as a gap", () => {
    const item = "Rename the helper.";
    const plan = `<!-- ensemble:implementation-checklist -->\n- [x] ${item}`;
    const diagnosis = diagnoseApplicablePassingTestReportForItemV1(plan, item, "## Plan Item Checklist\n");
    assert.deepEqual(diagnosis, { kind: "not-applicable", reason: "the item is not test-dependent" });
  });
});

// The Verification section of `.ensemble/2026-12-23_task_8/runs/009-claude-cli-impl.md`: counts on the line above the command.
const RUN_009_COMMAND =
  "pnpm run test:unit -- src/test/groupedFilesChangedReportV1.test.ts src/test/reportedFilesChangedLinksV1.test.ts src/test/implementationSummaryArtifact.test.ts src/test/noChangeRoundSummaryV1.test.ts src/test/codeBearingLedgerRowV1.test.ts src/test/implReviewFileSelection.test.ts src/test/publishScopeRebuildProvenanceV1.test.ts src/test/roundLedgerV1.test.ts src/test/roundLedgerReconciliationV1.test.ts src/test/implementationRecoveryRoundLedgerV1.test.ts src/test/reviewPartialScopeV1.test.ts src/test/reviewPartialScopeRoutingV1.test.ts src/test/recommendationCasesV1.test.ts src/test/reviewActionsUnchangedTreeGuard.test.ts src/test/claudeUsageLimitV1.test.ts src/test/quota.test.ts src/test/kimiQuotaClassificationV1.test.ts src/test/cliFailureClassification.test.ts src/test/devpassContractV1.test.ts src/test/cliAgentRunnerOutput.test.ts src/test/cliRetryEvidence.test.ts src/test/cliExitDiagnosticsV1.test.ts src/test/clineReceiptAttemptV1.test.ts src/test/planWritersCarryEvidenceV1.test.ts src/test/acceptPlanItemNarrowingCommandV1.test.ts src/test/settleChecklistItemV1.test.ts src/test/reconcilePlanChecklistCommand.test.ts src/test/decideOpenPlanItemsV1.test.ts src/test/handoffGuidanceV1.test.ts src/test/ownerPlanDecisionCommandV1.test.ts src/test/reviewReadinessBlockers.test.ts src/test/ownerEvidenceVerdictV1.test.ts src/test/ownerEvidenceV1.test.ts src/test/notificationTaskNamingScannerV1.test.ts src/test/workAdmissionRouteInventoryV1.test.ts src/test/workflowDecisionGatingInventoryV1.test.ts";

const RUN_009_VERIFICATION = [
  "",
  "This command ran against the post-edit source state: **1248 passed, 0 failed.**",
  "",
  `\`${RUN_009_COMMAND}\``,
  "",
  "- `pnpm run check-types` passed.",
  "- `pnpm run lint` gave 0 errors (warnings only).",
  "- `pnpm run verify:notification-task-naming` and `pnpm run verify:toast-allowlist` passed.",
  "- The full suite was not run; it runs before Publish.",
  "",
  "Checks still for you (details are in the plan's manual hand-off):",
  "",
  "- **The full `pnpm run verify` result (HIGH):** look for it under \"Commands that ran\" in `publish-review.md`.",
  "- **The verified count after \"Accept this narrowing\" (HIGH):** it should not drop.",
  "- **A real Claude Code limit message (LOW):** it should name the limit and reset time.",
  "- **The new refusal card in a real window (LOW):** \"Add the N changed files and run the review\" should start a review that includes them.",
];

const RUN_009_CLAIMS: ReadonlyArray<readonly [string, string]> = [
  ["Add a fixture folder under `src/test/fixtures/` with the 'Files Changed' section from `.ensemble/2026-12-23_task_1/runs/009-claude-cli-impl.md` and the 66 paths from the `caf7f583…` row of that task's `task-progress.json`.", "`src/test/fixtures/grouped-files-changed-2026-12-23/`, read by `src/test/groupedFilesChangedReportV1.test.ts`"],
  ["Create `src/test/groupedFilesChangedReportV1.test.ts` asserting that the fixture yields no path starting with `**`, and covering a label-only bullet, a bold path, `__init__.py` and a description mentioning `foo()`.", "`src/test/groupedFilesChangedReportV1.test.ts`"],
  ["Add tests that a labelled bullet naming only `src/test/` has no usable path, that a rejected-only report still reports a problem when a description mentions `editor.tabSize`, and that a labelled report matching nothing isn't newly rejected.", "`src/test/groupedFilesChangedReportV1.test.ts`"],
  ["Add tests that the fixture attributes 37 files and leaves 29 unattributed, that `package.json` matches the root file, and that an ambiguous name matches nothing.", "`src/test/groupedFilesChangedReportV1.test.ts`"],
  ["Add tests for each of the three reasons, the rebuilt general sentence, no sentence when at least one file matched, and no sentence when only a lockfile is unmatched.", "`src/test/groupedFilesChangedReportV1.test.ts`, `src/test/roundLedgerV1.test.ts`"],
  ["Add tests that more than 40 files keeps 'Add' recommended and states the limit, and that the existing partial-scope decision test reports 40 of 66 when adding 66 and keeps today's wording when adding 10.", "`src/test/reviewActionsUnchangedTreeGuard.test.ts`, `src/test/reviewPartialScopeV1.test.ts`"],
  ["Add tests that an unproven ledger with unattributed files offers 'Add' with the warning, and one with none keeps today's card.", "`src/test/reviewActionsUnchangedTreeGuard.test.ts`"],
  ["Add tests for the text-mode error event, a weekly limit, and the phrase appearing earlier in output with a different last line (not a usage limit).", "`src/test/claudeUsageLimitV1.test.ts`"],
  ["Add tests: warning plus another error gives the other error; warning alone is shown; warning with exit code 0 and normal output still completes.", "`src/test/claudeUsageLimitV1.test.ts`"],
  ["Add tests (`ownerPlanDecisionCommandV1`, `settleChecklistItemV1`): accepting this card's option excludes the ticked item; one found and one missing item give both statements; a missing item is never described as excluded.", "`src/test/ownerPlanDecisionCommandV1.test.ts`, `src/test/settleChecklistItemV1.test.ts`"],
  ["Add a test looping over the shared word list, checking each verb form with a negation gives no verdict.", "`src/test/ownerEvidenceVerdictV1.test.ts`, \"every verb form with a negation gives no verdict\""],
  ["Add tests: an excluded step with nothing left gives no line; an excluded owner-evidence item with open work left still gives the line; a line naming no step; a call with no plan text.", "`src/test/ownerEvidenceVerdictV1.test.ts`, \"a step the plan left out\""],
];

void describe("which counts belong to which command", () => {
  void it("the recorded run with the counts on the line above the command counts for all 12 items", () => {
    const plan = ["<!-- ensemble:implementation-checklist -->", ...RUN_009_CLAIMS.map(([item]) => `- [x] ${item}`)].join("\n");
    const summary = report(
      RUN_009_CLAIMS.map(([item, evidence]) => `- ${item} — done <!-- ensemble:retroactive --> — ${evidence}`),
      RUN_009_VERIFICATION
    );
    assert.equal(RUN_009_CLAIMS.length, 12);
    for (const [item] of RUN_009_CLAIMS) {
      const diagnosis = diagnoseApplicablePassingTestReportForItemV1(plan, item, summary);
      assert.equal(diagnosis.kind, "applicable", `${item}: ${JSON.stringify(diagnosis)}`);
      assert.equal(diagnosis.kind === "applicable" ? diagnosis.report.passed : 0, 1248);
    }
  });

  const A = "pnpm run test:unit -- src/test/gitIndexLockV1.test.ts";
  const B = "pnpm run test:unit -- src/test/scheduler.test.ts";
  const claims = [
    `- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`,
    `- ${CRON_ITEM} — done — test: scheduler.test.ts`,
  ];
  const counted = (verification: string[]): boolean[] => {
    const summary = report(claims, [...verification, "Post-edit source state."]);
    return [GIT_LOCK_ITEM, CRON_ITEM].map((item) => getApplicablePassingTestReportForItemV1(PLAN, item, summary) !== undefined);
  };
  const PASS = "12 passed, 0 failed";
  const FAIL = "11 passed, 1 failed";

  void it("one command and one set of counts pair up whichever comes first", () => {
    for (const lines of [(c: string) => [`- ${c}`, `- \`${A}\``], (c: string) => [`- \`${A}\``, `- ${c}`]]) {
      assert.deepEqual(counted(lines(PASS)), [true, false]);
      assert.deepEqual(counted(lines(FAIL)), [false, false]);
    }
  });

  void it("two commands with one set between them: neither gets it", () => {
    for (const counts of [PASS, FAIL]) {
      const summary = report(claims, [`\`${A}\``, counts, `\`${B}\``, "Post-edit source state."]);
      for (const item of [GIT_LOCK_ITEM, CRON_ITEM]) {
        const diagnosis = diagnoseApplicablePassingTestReportForItemV1(PLAN, item, summary);
        assert.deepEqual(diagnosis, { kind: "not-applicable", reason: "the counts can't be matched to one command" });
      }
    }
  });

  void it("counts written before each of two commands: neither gets the other's", () => {
    for (const counts of [PASS, FAIL]) {
      assert.deepEqual(counted([counts, `\`${A}\``, PASS, `\`${B}\``]), [false, false]);
    }
  });

  void it("counts written after each of two commands go to their own command", () => {
    assert.deepEqual(counted([`\`${A}\``, PASS, `\`${B}\``, FAIL]), [true, false]);
    assert.deepEqual(counted([`- \`${A}\` — ${PASS}`, `- \`${B}\` — ${FAIL}`]), [true, false]);
  });

  void it("two commands on one line with one set of counts: neither gets it", () => {
    assert.deepEqual(counted([`- \`${A}\` and \`${B}\` — ${PASS}`]), [false, false]);
    assert.deepEqual(counted([`- \`${A}\` — ${PASS}; \`${B}\` — ${PASS}`]), [true, true]);
  });

  void it("a test command never takes the counts of another listed command, which keeps them", () => {
    for (const counts of [PASS, FAIL]) {
      const lines = [`- \`${A}\``, `- \`make check\` — ${counts}`];
      assert.deepEqual(counted(lines), [false, false]);
      const summary = report([`- ${GIT_LOCK_ITEM} — done — passed under \`make check\``], [...lines, "Post-edit source state."]);
      assert.equal(getApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, summary) !== undefined, counts === PASS);
    }
  });

  void it("a run said to be before the edit is not a set of counts", () => {
    assert.deepEqual(counted([`\`${A}\``, `Before the edit: ${PASS}`]), [false, false]);
    assert.deepEqual(counted([`\`${A}\``, `Before the edit: ${FAIL}`, PASS]), [true, false]);
  });
});

void describe("counts beside a re-run note or a quoted phrase", () => {
  const A = "pnpm run test:unit -- src/test/gitIndexLockV1.test.ts";
  const BOTH = `${A} src/test/scheduler.test.ts`;
  const STATED = "Run on the post-edit source state";
  const counted = (verification: string[]): boolean =>
    getApplicablePassingTestReportForItemV1(
      PLAN,
      GIT_LOCK_ITEM,
      report([`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`], verification)
    ) !== undefined;

  void it("a failing result on a later line fails the command it follows", () => {
    for (const later of [
      "Re-run of the same command: 30 passed, 2 failed",
      "2 failed afterwards",
      "- Re-run: 30 passed, 2 failed",
      "`gitIndexLockV1.test.ts` again: 30 passed, 2 failed",
    ]) {
      assert.equal(counted([STATED, `\`${A}\`: 31 passed, 0 failed`, later]), false, later);
      assert.equal(counted([STATED, `- \`${A}\` — 31 passed, 0 failed`, "- `pnpm run lint` passed.", later]), false, later);
    }
    assert.equal(counted([STATED, `\`${A}\``, "31 passed, 0 failed", "2 failed afterwards"]), false);
  });

  void it("a later failure said to be before the edit, or a later clean line, changes nothing", () => {
    for (const later of ["Before the edit: 30 passed, 2 failed", "Re-run: 31 passed, 0 failed"]) {
      assert.equal(counted([STATED, `\`${A}\`: 31 passed, 0 failed`, later]), true, later);
    }
  });

  void it("a lint or type-check command keeps its own counts, whatever word it starts with", () => {
    for (const command of ["ruff check src", "poetry run mypy src", "turbo run lint", "uv run ruff check", "make check"]) {
      assert.equal(counted([STATED, `- \`${A}\``, `- Then I ran \`${command}\`: 10 passed, 0 failed`]), false, command);
    }
  });

  void it("a failing run is not dropped because its line mentions the time before the change", () => {
    const later = "- The new tests alone: 5 passed, 0 failed";
    for (const result of [
      "30 passed, 2 failed (those 2 failed before this change too)",
      "30 passed, 2 failed, unlike before the change",
      "30 passed, 2 failed before this change",
      "unlike before the change, 30 passed, 2 failed",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\`: ${result}`, later]), false, result);
      assert.equal(counted([STATED, `- \`${A}\``, `  ${result}`, later]), false, result);
      assert.equal(counted([STATED, `- \`${A}\``, `- ${result}`, later]), false, result);
      assert.equal(counted([STATED, `\`${A}\`: 31 passed, 0 failed`, result]), false, result);
    }
  });

  void it("a command whose own line sets a failure aside is lent no other counts", () => {
    for (const result of ["Before the fix, 2 failed.", "an earlier run had 2 failed before the fix"]) {
      assert.equal(counted([STATED, `- \`${A}\`: ${result}`, "- The new tests alone: 5 passed, 0 failed"]), false, result);
    }
  });

  void it("the last result of a command that was run again decides", () => {
    const pass = `\`${A}\`: 31 passed, 0 failed`;
    const rerun = (counts: string): string => `Ran \`${A}\` once more: ${counts}`;
    assert.equal(counted([STATED, pass, rerun("30 passed, 2 failed")]), false);
    assert.equal(counted([STATED, `\`${A}\`: 30 passed, 2 failed`, rerun("32 passed, 0 failed")]), true);
    for (const later of ["- Re-running it gave 30 passed, 2 failed", "- Re-ran it: 30 passed, 2 failed", "- Reran: 2 failed"]) {
      assert.equal(counted([STATED, `- ${pass}`, later]), false, later);
    }
  });

  void it("a failing result written inside backticks still fails the run", () => {
    const later = "- The new tests alone: 5 passed, 0 failed";
    for (const lines of [
      [`- \`${A}\`: \`30 passed, 2 failed\``, later],
      [`- \`${A}\``, "- `30 passed, 2 failed`", later],
      [`- \`${A}\`: \`# pass 30\`, \`# fail 2\``, later],
      [`- \`${A}\`: 31 passed, 0 failed`, "- Re-running it gave `30 passed, 2 failed`"],
    ]) {
      assert.equal(counted([STATED, ...lines]), false, lines.join(" / "));
    }
  });

  void it("passing results written inside backticks count and are never a command", () => {
    for (const lines of [
      [`- \`${A}\` — \`32 passed, 0 failed\``],
      [`- \`${A}\`: \`# pass 32\`, \`# fail 0\``],
      [`- \`${A}\`: \`ℹ pass 32\` \`ℹ fail 0\``],
      [`\`${A}\``, "`1 test passed, 0 failed`"],
      [`- \`${A}\``, "- `Tests: 32 passed, 0 failed, 32 total`"],
      [`- \`${A}\``, "- `32 passed (32)`, `0 failed in 1.25s`"],
    ]) {
      assert.equal(counted([STATED, ...lines]), true, lines.join(" / "));
    }
    for (const lines of [["`32 passed, 0 failed`"], [`\`${A}\``, "`pnpm run lint`: `32 passed, 0 failed`"]]) {
      assert.equal(counted([STATED, ...lines]), false, lines.join(" / "));
    }
  });

  void it("a quoted result with any other word is still read as a result", () => {
    const later = "- The new tests alone: 5 passed, 0 failed";
    for (const result of [
      "30 passed, 2 failed, 1 error",
      "2 failed, 30 passed, 1 warning in 1.2s",
      "30 passed; 2 failed; 0 ignored",
      "30 passed, 2 failed, 1 flaky",
      "test result: FAILED. 30 passed; 2 failed",
      "# pass 30, # fail 2, # duration_ms 812",
      "30/32 passed, 2 failed, 1 warning",
      "2 failed, 30 passed (gitIndexLockV1.test.ts)",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\`: \`${result}\``, later]), false, result);
      assert.equal(counted([STATED, `- \`${A}\``, `- \`${result}\``, later]), false, result);
    }
    for (const result of [
      "32 passed, 0 failed, 1 warning",
      "32 passed, 0 failed, 0 errors",
      "32 passed, 0 failed, 1 deselected",
      "test result: ok. 32 passed; 0 failed; 0 ignored",
      "# pass 32, # fail 0, # duration_ms 812",
      "32/32 passed, 0 failed, 1 warning",
      "32 passed, 0 failed (gitIndexLockV1.test.ts)",
      "gitIndexLockV1.test.ts: 32 passed, 0 failed",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\`: \`${result}\``]), true, result);
      assert.equal(counted([STATED, `- \`${A}\``, `  \`${result}\``]), true, result);
      assert.equal(counted([STATED, `\`${A}\``, "", `\`${result}\``]), true, result);
    }
  });

  void it("a quoted result that starts with a path or tool name is still read as a result", () => {
    const later = "- The new tests alone: 5 passed, 0 failed";
    for (const result of [
      "src/test/gitIndexLockV1.test.ts: 30 passed, 2 failed",
      "src/test/gitIndexLockV1.test.ts (32 tests | 2 failed)",
      "out/test/gitIndexLockV1.test.js: 2 failed",
      "tests/unit: 30 passed, 2 failed",
      "tests/unit: passed: 30, failed: 2",
      "cargo test: 30 passed; 2 failed",
      "node --test: 30 passed, 2 failed",
      "node --test: # pass 30, # fail 2",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\`: \`${result}\``, later]), false, result);
      assert.equal(counted([STATED, `- \`${A}\``, `- \`${result}\``, later]), false, result);
    }
    for (const result of [
      "src/test/gitIndexLockV1.test.ts: 32 passed, 0 failed",
      "out/test/gitIndexLockV1.test.js (32 tests): 32 passed, 0 failed",
      "node --test: 32 passed, 0 failed",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\`: \`${result}\``]), true, result);
    }
  });

  void it("a command whose flag or file name holds a number after 'fail' is still a command", () => {
    for (const command of [
      "uv run pytest --max-fail 2 src/test/gitIndexLockV1.test.ts",
      "tsx src/test/fail2.test.ts src/test/gitIndexLockV1.test.ts",
    ]) {
      assert.equal(counted([STATED, `- \`${command}\``, "- 32 passed, 0 failed"]), true, command);
    }
  });

  void it("a quoted result written word-first, after a path or not, is read as a result (v1f4 item 6)", () => {
    const later = "- The new tests alone: 5 passed, 0 failed";
    // The command names the samples' file too, so their counts are about its own run.
    const command = `${A} src/test/a.test.ts`;
    for (const result of [
      "src/test/a.test.ts failed: 2",
      "src/test/a.test.ts (failed 2, passed 30)",
      "out/test/a.test.js — failed: 2",
      "tests/unit FAILED=2",
    ]) {
      assert.equal(counted([STATED, `- \`${command}\`: \`${result}\``, later]), false, result);
      assert.equal(counted([STATED, `- \`${command}\``, `- \`${result}\``, later]), false, result);
      const clean = result.replace(/(failed\D*)2/i, "$10");
      assert.equal(counted([STATED, `- \`${command}\``, `  \`${clean}\``, "  32 passed, 0 failed"]), true, clean);
    }
  });

  void it("a command with a fail flag or a numbered file name is still read as a command (v1f4 item 6)", () => {
    for (const command of [
      "uv run pytest --max-fail 2 src/test/gitIndexLockV1.test.ts",
      "custom-runner --fail 2 src/test/gitIndexLockV1.test.ts",
      "tsx src/test/fail2.test.ts src/test/gitIndexLockV1.test.ts",
    ]) {
      assert.equal(counted([STATED, `- \`${command}\``, "- 32 passed, 0 failed"]), true, command);
    }
  });

  void it("a list item about another, wider run does not fail the command above it", () => {
    for (const later of [
      "- A wider run of 2,351 tests ran earlier in the round: 2,350 passed, 1 failed. Fixed since.",
      "- **Wider run:** 878 passed, 1 failed.",
      "- A 17-file regression run: 402 ran. 400 passed; the 2 failures now pass.",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\` — 31 passed, 0 failed.`, later]), true, later);
    }
  });

  void it("a quoted phrase on the counts line leaves the counts to the only test command", () => {
    for (const line of [
      "Result on the `post-edit source state`: 32 passed, 0 failed.",
      "`post-edit source state`: 32 passed, 0 failed.",
      "Result of the `post-edit test run`: 32 passed, 0 failed, post-edit source state.",
    ]) {
      assert.equal(counted([`\`${A}\``, "", line]), true, line);
      assert.equal(counted([line, "", `\`${A}\``]), true, line);
      assert.equal(counted([`\`${A}\``, "", line.replace("0 failed", "1 failed")]), false, line);
    }
  });

  void it("a line about a file the command names leaves the counts to that command", () => {
    const line = "`scheduler.test.ts` included: 32 passed, 0 failed, post-edit source state.";
    assert.equal(counted([`\`${BOTH}\``, line]), true);
    assert.equal(counted([line, `\`${BOTH}\``]), true);
  });

  void it("per-file counts under one command still count for their own files", () => {
    const lines = [
      STATED,
      `- \`${BOTH}\``,
      "- `gitIndexLockV1.test.ts`: 10 passed, 0 failed",
      "- `scheduler.test.ts`: 22 passed, 0 failed",
    ];
    assert.equal(counted(lines), true);
  });

  void it("another command's counts are still not lent, wherever it is named on the line", () => {
    for (const line of ["Ran `make check`: 12 passed, 0 failed", "12 passed, 0 failed under `make check`"]) {
      assert.equal(counted([STATED, `- \`${A}\``, `- ${line}`]), false, line);
    }
  });

  void it("a note that an earlier run failed does not fail the run reported above it", () => {
    for (const later of [
      "- An earlier run of the same files failed 1 test; the run above passes.",
      "- A first run of `gitIndexLockV1.test.ts` failed 2 of 4. I fixed the fixture.",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\` — 31 passed, 0 failed`, later]), true, later);
    }
  });

  void it("a sentence about an earlier run does not take away the counts on the same line", () => {
    for (const aside of [
      "Before that change, 11 tests failed.",
      "An earlier broader run had 2 failed.",
    ]) {
      assert.equal(counted([STATED, `- \`${A}\` — 31 passed, 0 failed. ${aside}`]), true, aside);
    }
    assert.equal(counted([STATED, `- \`${A}\` — 31 passed, 0 failed. That run was before the fix.`]), false);
  });

  void it("a result on a list item's continuation line belongs to the command in that item", () => {
    const result = (counts: string): string[] => [
      STATED,
      "- Test command:",
      `  \`${A}\``,
      `  Result: ${counts}.`,
      "- Neighbouring suites: 95/95 passed.",
    ];
    assert.equal(counted(result("31 passed, 0 failed")), true);
    assert.equal(counted(result("30 passed, 1 failed")), false);
    const B = "pnpm run test:unit -- src/test/scheduler.test.ts";
    assert.equal(counted([STATED, "- Tests:", "  12 passed, 0 failed", `  \`${A}\``, "  13 passed, 0 failed", `  \`${B}\``]), false);
  });

  void it("a command mentioned after the named test files does not take their counts", () => {
    const line = "- Ran `gitIndexLockV1.test.js` via a script, reverted after (`git diff --stat package.json` is clean) — 217/217 tests pass, 0 failures.";
    assert.equal(counted([STATED, line]), true);
  });

  void it("counts between two quoted file names are read", () => {
    const line = "Targeted run (`gitIndexLockV1.test.js`, `scheduler.test.js`): 77/77 pass, 0 fail — includes the new `case` row.";
    assert.equal(counted([STATED, `- ${line}`]), true);
  });

  void it("pass and fail numbers on neighbouring lines are one set", () => {
    assert.equal(counted([STATED, `\`${A}\``, "32 passing", "0 failing"]), true);
    assert.equal(counted([STATED, `\`${A}\``, "32 passing", "1 failing"]), false);
  });

  void it("'no failures on final source' is a statement, not a negated one", () => {
    assert.ok(statesRunAfterEditV1("32 passed, no failures on final source"));
    assert.equal(statesRunAfterEditV1("no final run was made"), false);
  });
});

void describe("a plain 'after the edit' statement", () => {
  const COMMAND = "pnpm run test:unit -- src/test/gitIndexLockV1.test.ts";
  const claim = [`- ${GIT_LOCK_ITEM} — done — test: gitIndexLockV1.test.ts`];
  const diagnose = (line: string) =>
    diagnoseApplicablePassingTestReportForItemV1(PLAN, GIT_LOCK_ITEM, report(claim, [line]));
  const filler = "the suite covers lock capture and release ".repeat(40);

  void it("the line from runs/017 counts", () => {
    const line = `- \`${COMMAND}\` — 32 passed, 0 failed, on the source after this edit.`;
    assert.ok(statesRunAfterEditV1(line));
    assert.equal(diagnose(line).kind, "applicable");
  });

  void it("accepts the other plain phrases", () => {
    for (const phrase of ["after the last change", "after these fixes", "post-edit source state", "final source"]) {
      assert.ok(statesRunAfterEditV1(`12 passed, 0 failed, ${phrase}`), phrase);
    }
  });

  void it("a long line is accepted with the statement at the start, middle or end, and so is its stored text", () => {
    const result = `\`${COMMAND}\` — 12 passed, 0 failed`;
    for (const line of [
      `- After the last change: ${result}; ${filler}`,
      `- ${result}; ${filler}; run after the last change; ${filler}`,
      `- ${result}; ${filler}; run after the last change.`,
    ]) {
      assert.ok(line.length > 1000);
      const diagnosis = diagnose(line);
      assert.equal(diagnosis.kind, "applicable", JSON.stringify(diagnosis));
      if (diagnosis.kind === "applicable") {
        assert.ok(diagnosis.report.sourceState.length <= 1000);
        assert.ok(statesRunAfterEditV1(diagnosis.report.sourceState), diagnosis.report.sourceState);
      }
    }
  });

  void it("refuses a negated phrase and anything said to be before the edit, also on a long line", () => {
    for (const phrase of [
      "not run after the last change",
      "this is not the post-edit source state",
      "run before the edit, post-edit source state pending",
    ]) {
      assert.equal(statesRunAfterEditV1(`12 passed, 0 failed; ${phrase}`), false, phrase);
      assert.equal(diagnose(`- \`${COMMAND}\` — 12 passed, 0 failed; ${filler}; ${phrase}`).kind, "not-applicable", phrase);
    }
  });

  void it("shows the reason when the statement's clause is too long to store", () => {
    const diagnosis = diagnose(`- \`${COMMAND}\` — 12 passed, 0 failed; ${filler} run after the last change`);
    assert.equal(diagnosis.kind, "not-applicable");
    assert.match(diagnosis.kind === "not-applicable" ? diagnosis.reason : "", /too long to store/);
  });
});
