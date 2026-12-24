/**
 * v1 fixes item 1: the situations where a card's recommendation has been wrong, pinned in one table.
 * A new wrong-recommendation finding adds a row when it is fixed.
 *
 * Entries left out, with reasons:
 * - T2 (bugs6 item 12): the reset is about how verified items are counted, not what a card recommends.
 * - T4, the timing of the plateau pause: it decides what runs next.
 * - T5, the endless loop itself: stopping it changes what runs next.
 * - T10 (bugs4 item 28): it is about which model runs, not a card's recommendation.
 * - T13 (bugs7 item 6, bugs6 item 42): the "stage is done" card came from the rolled-back versions and is
 *   not in the current code.
 * - T14 (bugs9 item 9): the current code still recommends "Not yet, keep the gate down"; changing that is V2 work.
 * - T15, the "Review the remaining N files" option: it is not in the current code.
 * - bugs7 item 4: the "standing blocker" rule behind that card is not in the current code.
 * - bugs7 item 5: the test-evidence card with "Record a run I did" is not in the current code.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import * as vscode from "vscode";

import { offerCompletedImplementationReviewInChatV1 } from "../commands/reviewActions";
import { buildOpenPlanItemsNeedDecisionCardInputV1 } from "../commands/decideOpenPlanItemsV1";
import { buildPartialScopeDecisionInputV1 } from "../commands/partialScopeDecisionV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { countChecklistProgressV1, normalizeChecklistItemTextV1 } from "../utils/implementationChecklist";
import { planInterruptedRecoveryV1 } from "../utils/interruptedRecoveryPlanV1";
import { cancelledFixHandbackV1, decideFixHandbackV1 } from "../utils/lintFixHandbackPolicyV1";
import { planPublishChecksFixV1 } from "../utils/publishChecksFailureNoticeV1";
import {
  buildEscalationDecisionV1,
  recommendForBreakerCardV1,
  type EscalationPlateauContextV1,
} from "../utils/reviewEscalation";
import { parsePlanDeviationsV1 } from "../utils/reviewReadiness";
import { fixtureOwnershipFor } from "./taskFolderFixture";
import { safeRemoveDir } from "./testFsUtils";

const TARGET = { canonicalId: "/ws/.ensemble/t", taskFolderPath: "/ws/.ensemble/t" };
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-recommendation-cases-"));
after(() => safeRemoveDir(ROOT));

interface RecommendationCaseV1 {
  readonly source: string;
  readonly state: string;
  readonly recommended: () => string | Promise<string>;
  readonly expected: string;
}

function recommendedOf(card: { readonly recommendation?: { readonly kind: string; readonly optionId?: string } }): string {
  return card.recommendation?.kind === "option" ? card.recommendation.optionId ?? "none" : "none";
}

const PLATEAU: EscalationPlateauContextV1 = {
  blockersCount: 1,
  primaryBlockerDescription: "[completion] something",
  allBlockerDescriptions: ["[completion] something"],
  narrowedNote: "",
  progressNote: "",
  taskFixableCount: 0,
  hasSpecDefect: false,
  hasDeclinedBlocker: false,
  hasNonFixableBlocker: false,
  nextStageHasRun: false,
  clearingNote: "",
  dispatchModeEvidence: [],
  planItemsOpen: 0,
};

function plateau(context: Partial<EscalationPlateauContextV1>): string {
  return recommendedOf(
    buildEscalationDecisionV1("plateau", "impl-low-review", "plateau", TARGET, { ...PLATEAU, ...context })
  );
}

const HAND_OFF_PLAN = [
  "<!-- ensemble:implementation-checklist -->",
  "- [x] Build the thing.",
  "- [ ] Check it on your machine. <!-- ensemble:excluded -->",
  "- [ ] Check it in a real window.",
  "  <!-- ensemble:excluded -->",
  "",
].join("\n");

function partialScope(changedTotal: number): string {
  return recommendedOf(
    buildPartialScopeDecisionInputV1({
      taskFolderPath: TARGET.taskFolderPath,
      stage: "impl-low-review",
      scope: {
        missingCount: 5,
        summary: `Reviewed ${changedTotal - 5} of ${changedTotal} changed files`,
        hash: "h",
        files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"],
      },
      score: 9,
      threshold: 8,
    })
  );
}

function breaker(planItemsOpen: number, reviewAffirmsOpenItemsBuilt: boolean, unclaimedOpenItems: number): string {
  return recommendedOf({
    recommendation: recommendForBreakerCardV1(
      { zeroChangeRounds: 3, planItemsOpen, reviewAffirmsOpenItemsBuilt, unclaimedOpenItems },
      "Publish"
    ),
  });
}

async function cardsAfterImplementationWithOwedContinuation(): Promise<string> {
  const dir = path.join(ROOT, "owed");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "task-progress.json"),
    JSON.stringify({
      ensembleProgressVersion: 1,
      taskFolder: "owed",
      currentStage: "impl",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      ownership: fixtureOwnershipFor(dir),
      implRecovery: {
        sourceAttemptId: "impl-recovery-1",
        reason: "the provider returned no usable summary",
        trigger: "summaryRejected",
        mode: "unconstrained",
        dispatch: "pending",
        at: "2026-01-01T00:00:00.000Z",
      },
    }),
    "utf8"
  );
  const backing = new Map<string, unknown>();
  const memento = {
    keys: (): readonly string[] => [...backing.keys()],
    get: <T>(key: string, defaultValue?: T): T | undefined => (backing.has(key) ? (backing.get(key) as T) : defaultValue),
    update: (key: string, value: unknown): Thenable<void> => {
      backing.set(key, value);
      return Promise.resolve();
    },
  } as vscode.Memento;
  __extensionContextV1TestOnly.set({
    subscriptions: [],
    extensionUri: vscode.Uri.file(ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext);
  const fsBridge = vscode.workspace.fs as unknown as { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
  const previousReadFile = fsBridge.readFile;
  fsBridge.readFile = (uri): Promise<Uint8Array> => fs.promises.readFile(uri.fsPath).then((b) => new Uint8Array(b));
  try {
    await offerCompletedImplementationReviewInChatV1(vscode.Uri.file(dir), "task");
    return new WorkflowDecisionStoreV1(memento).listPending(dir).length === 0 ? "no card" : "card";
  } finally {
    fsBridge.readFile = previousReadFile;
  }
}

const TEST_ITEM = "Run `npm run test:docker` and record that it passes.";

const CASES: readonly RecommendationCaseV1[] = [
  {
    source: "T1 (bugs4 item 21, bugs8 item 3)",
    state: "all open items ticked and named as built by the review",
    recommended: () => plateau({ planItemsOpen: 4, provisionalTicks: 4, reviewAffirmsOpenItemsBuilt: true }),
    expected: "advance",
  },
  {
    source: "T2 related",
    state: "a round reports 'None.' under Plan deviations",
    recommended: () => (parsePlanDeviationsV1("## Plan deviations\n\nNone.\n").length === 0 ? "no card" : "card"),
    expected: "no card",
  },
  {
    source: "T3 (bugs4 item 30)",
    state: "only hand-offs are unticked, marked on the item line and on its own indented line",
    recommended: () => {
      const open = countChecklistProgressV1(HAND_OFF_PLAN)?.remaining;
      assert.equal(open, 0);
      return plateau({ planItemsOpen: open }) === "buildRemaining" ? "build" : "does not build";
    },
    expected: "does not build",
  },
  {
    source: "T4 (bugs4 item 22)",
    state: "task-fixable blockers that are narrowing",
    recommended: () => plateau({ taskFixableCount: 1, narrowedNote: " (down from 3)" }),
    expected: "keepIterating",
  },
  {
    source: "T5 (bugs5 item 10)",
    state: "a grouped blocker naming five or more unbuilt items",
    recommended: () =>
      plateau({ planItemsOpen: 13, taskFixableCount: 1, taskFixableIncludesUnbuiltWork: true, unbuiltItemsNamedCount: 13 }),
    expected: "buildRemaining",
  },
  {
    source: "T5 (bugs5 item 10)",
    state: "two Apply Reviews closed nothing",
    recommended: () =>
      plateau({ planItemsOpen: 3, taskFixableCount: 1, taskFixableIncludesUnbuiltWork: true, applyReviewRoundsClosedNone: 2 }),
    expected: "buildRemaining",
  },
  {
    source: "T6",
    state: "a partial review whose gap adding files can close",
    recommended: () => partialScope(20),
    expected: "addAndRereview",
  },
  {
    source: "T6",
    state: "a partial review of a change bigger than one review can take",
    recommended: () => partialScope(77),
    expected: "none",
  },
  {
    source: "T7 (bugs4 item 25)",
    state: "rounds changed no files and the open items are affirmed built",
    recommended: () => breaker(5, true, 0),
    expected: "advance",
  },
  {
    source: "T8 (bugs4 item 16)",
    state: "the only open item waits for a test report and the test command was refused",
    recommended: () => {
      const recommended = recommendedOf(
        buildOpenPlanItemsNeedDecisionCardInputV1({
          taskFolderPath: TARGET.taskFolderPath,
          taskCanonicalId: TARGET.canonicalId,
          stage: "impl",
          createdAt: "2026-01-01T00:00:00.000Z",
          items: [{ itemText: TEST_ITEM, reason: "" }],
          builtClaimedKeys: new Set([normalizeChecklistItemTextV1(TEST_ITEM)]),
          testsRefused: { commands: ["npm run test:docker"] },
        })
      );
      return recommended === "runTestingRound" ? "another round" : "no other round";
    },
    expected: "no other round",
  },
  {
    source: "T9 (bugs4 item 31)",
    state: "the fix round hit a quota limit",
    recommended: () => decideFixHandbackV1(undefined, "quota").recommended,
    expected: "chooseModel",
  },
  {
    source: "T9 (bugs4 item 31)",
    state: "the fix round could not sign in",
    recommended: () => decideFixHandbackV1(undefined, "auth").recommended,
    expected: "chooseModel",
  },
  {
    source: "T9 (bugs4 item 31)",
    state: "the fix round was cancelled with checks known to be failing",
    recommended: () => (cancelledFixHandbackV1("", true).leftFailing ? "left-failing card" : "run checks"),
    expected: "left-failing card",
  },
  {
    source: "T11 (bugs5 item 16)",
    state: "Implementation finished while a continuation is owed",
    recommended: cardsAfterImplementationWithOwedContinuation,
    expected: "no card",
  },
  {
    source: "T12 (bugs4 items 7 and 21)",
    state: "a passing review and only unverified items",
    recommended: () => breaker(3, false, 0),
    expected: "advance",
  },
  {
    source: "T15 (bugs10 item 3, recs1 item 5)",
    state: "the task-fixable blockers are all unbuilt plan work",
    recommended: () => plateau({ planItemsOpen: 6, taskFixableCount: 1, taskFixableAllUnbuiltWork: true }),
    expected: "buildRemaining",
  },
  {
    source: "bugs5 item 7",
    state: "Commit & Push interrupted after the checks passed",
    recommended: () =>
      planInterruptedRecoveryV1({
        label: "Commit & Push",
        kind: "commit-push",
        atPublish: true,
        checksState: "passedOnCurrentTree",
      }).primary?.command ?? "none",
    expected: "vs-code-ai-helper.commitAndPushTask",
  },
  {
    source: "v1 fixes item 5",
    state: "Publish Checks failed on tests only, in output that mentions ESLint",
    recommended: () =>
      planPublishChecksFixV1([{ command: "pnpm run verify", output: "ESLint ran\nAssertionError: nope" }]).recommended,
    expected: "backToImplementation",
  },
  {
    source: "v1 fixes item 5",
    state: "an interrupted run whose saved failure was tests only",
    recommended: () =>
      planInterruptedRecoveryV1({
        label: "Run Implementation",
        atPublish: true,
        checksState: "failed",
        failure: planPublishChecksFixV1([{ command: "pnpm run test", output: "AssertionError: nope" }]),
      }).primary?.command ?? "none",
    expected: "vs-code-ai-helper.setTaskStage",
  },
];

void describe("recommendation cases", () => {
  for (const row of CASES) {
    void it(`${row.source}: ${row.state}`, async () => {
      assert.equal(await row.recommended(), row.expected);
    });
  }
});
