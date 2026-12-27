/**
 * bugs5 Step 22-24: Owner decisions needed parser, card generator, command execution,
 * plan deviations, and agent-gatherable evidence routing.
 */
import * as assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import * as vscode from "vscode";
import { describe, it, afterEach, after } from "node:test";
import {
  parseOwnerDecisionsNeededV1,
  parsePlanDeviationsV1,
  parseReviewBlockersDetailed,
} from "../utils/reviewReadiness";
import {
  applyPlanDeviationAdviceV1,
  describePlanDeviationRoundEndV1,
  raisePlanDeviationCardsV1,
  executeOwnerPlanDecisionLockedV1,
  formatOpenPlanDeviationCardsV1,
  postOwnerOnlyBlockersCardV1,
  postOwnerPlanDecisionCardV1,
  raiseOwnerDecisionCardsFromReviewV1,
  RECORD_OWNER_PLAN_DECISION_COMMAND_V1,
} from "../commands/ownerPlanDecisionCommandV1";
import { decodeMirroredDecisionV1 } from "../services/hostDecisionMirrorV1";
import { buildEscalationDecisionV1, classifyEnvironmentalBlockerV1, isOwnerDecisionBlockerV1 } from "../utils/reviewEscalation";
import { decideReviewRoute } from "../utils/reviewRouting";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { normalizePath } from "../utils/taskRoot";
import { isOwnerEvidenceBlockerV1 } from "../utils/stageAdvanceOverrideV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { formatOwnerDecisionsVariableV1 } from "../utils/reviewEvidenceNormalizerV1";
import type { TaskProgress } from "../types/taskProgress";
import {
  countChecklistEvidenceProgressV1,
  getPlanRevisionV1,
  normalizeChecklistItemTextV1,
} from "../utils/implementationChecklist";
import {
  clearApplyReviewFocusV1,
  formatApplyReviewFocusBlockV1,
  peekApplyReviewFocusV1,
  setApplyReviewFocusV1,
} from "../utils/applyReviewFocusV1";

class FakeMemento {
  private readonly values = new Map<string, unknown>();
  get<T>(key: string, defaultValue: T): T {
    return (this.values.has(key) ? this.values.get(key) : defaultValue) as T;
  }
  update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
    return Promise.resolve();
  }
}

function makeExtensionContext(): vscode.ExtensionContext {
  const memento = new FakeMemento();
  return {
    workspaceState: memento as unknown as vscode.Memento,
    globalState: memento as unknown as vscode.Memento & { setKeysForSync(keys: readonly string[]): void },
    subscriptions: [],
  } as unknown as vscode.ExtensionContext;
}

const ROOT = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ensemble-owner-decision-test-"));
after(() => {
  nodeFs.rmSync(ROOT, { recursive: true, force: true });
});

const STEP_6_REVIEW = [
  "Readiness: 6/10",
  "",
  "## Owner decisions needed",
  "",
  "### Step 6 admission-token owner decision",
  "- id: step-6-admission",
  "- what this part of the plan is for: Token hand-off during form submission.",
  "- what is undecided or went wrong: Simpler design built instead of token hand-off.",
  "- options:",
  "  - approve: Approve the simpler design (Recommended) — trade-off: simpler code.",
  "  - buildToken: Require token hand-off — trade-off: matches original plan.",
  "- recommendation: approve — simpler design.",
  "- technical details: In Step 6, the token hand-off was designed to avoid concurrent submit races.",
].join("\n");

void describe("bugs5 Step 23: Owner decisions needed parser and card generator", () => {
  afterEach(() => {
    __extensionContextV1TestOnly.reset();
  });

  void it("parses structured ## Owner decisions needed section into blocks", () => {
    const blocks = parseOwnerDecisionsNeededV1(STEP_6_REVIEW);
    assert.strictEqual(blocks.length, 1);
    const block = blocks[0]!;
    assert.strictEqual(block.id, "step-6-admission");
    assert.strictEqual(block.planPurpose, "Token hand-off during form submission.");
    assert.strictEqual(block.problem, "Simpler design built instead of token hand-off.");
    assert.ok(block.technicalDetails?.includes("Step 6, the token hand-off was designed"));
    assert.strictEqual(block.options.length, 2);
    assert.strictEqual(block.options[0]?.id, "approve");
    assert.ok(block.options[0]?.label.includes("Approve the simpler design"));
    assert.ok(!block.options[0]?.label.includes("Recommended"), "the (Recommended) marker is not part of the label");
    assert.strictEqual(block.options[1]?.id, "buildToken");
    assert.strictEqual(block.options[1]?.rejects, true, "an option that requires the plan as written rejects the change");
    assert.strictEqual(block.recommendation?.optionId, "approve");
    assert.strictEqual(block.recommendation?.reason, "simpler design.");
    assert.ok(block.rawContentHash.length > 0);
  });

  void it("keeps hyphenated words intact and splits a label from its trade-offs only at a spaced dash", () => {
    const blocks = parseOwnerDecisionsNeededV1(
      [
        "## Owner decisions needed",
        "### token-choice",
        "Plan purpose: Hand-off between the form and the round.",
        "Problem: The round built a marker instead of a token hand-off.",
        "Options:",
        "- Keep the marker — simpler, but a second form can still race",
        "- Use the token hand-off: one extra step per submit",
        "Recommendation: Keep the marker - it is already built and tested.",
      ].join("\n")
    );
    assert.strictEqual(blocks.length, 1);
    const [keep, token] = blocks[0]!.options;
    assert.strictEqual(keep?.label, "Keep the marker");
    assert.strictEqual(keep?.consequence, "simpler, but a second form can still race");
    assert.strictEqual(token?.label, "Use the token hand-off");
    assert.strictEqual(token?.consequence, "one extra step per submit");
    assert.strictEqual(blocks[0]!.recommendation?.optionId, keep?.id);
    assert.strictEqual(blocks[0]!.id, "token-choice");
  });

  void it("returns every block when the section holds several ### sub-blocks", () => {
    const blocks = parseOwnerDecisionsNeededV1(
      [
        "## Owner decisions needed",
        "### first",
        "- Problem: One.",
        "- Options:",
        "  - Approve it — fine",
        "  - Reject it — keep the plan",
        "### second",
        "- Problem: Two.",
        "- Options:",
        "  - Approve it — fine",
        "## Verified Complete",
        "- nothing",
      ].join("\n")
    );
    assert.deepStrictEqual(
      blocks.map((b) => b.id),
      ["first", "second"]
    );
    assert.strictEqual(blocks[0]!.problem, "One.");
    assert.notStrictEqual(blocks[0]!.rawContentHash, blocks[1]!.rawContentHash);
  });

  void it("returns nothing for a missing section or a 'None' section", () => {
    assert.deepStrictEqual(parseOwnerDecisionsNeededV1("Readiness: 9/10"), []);
    assert.deepStrictEqual(parseOwnerDecisionsNeededV1("## Owner decisions needed\n\nNone.\n"), []);
  });

  void it("carries the plan items an [exclude] option settles", () => {
    const blocks = parseOwnerDecisionsNeededV1(
      [
        "## Owner decisions needed",
        "### token-items",
        "Problem: The token items were not built.",
        "Plan items: `Mint the admission token` and `Adopt the admission token`",
        "Options:",
        "- Approve the simpler design [exclude] — the two token items are dropped",
        "- Reject it — build the token hand-off",
      ].join("\n")
    );
    const [approve, reject] = blocks[0]!.options;
    assert.deepStrictEqual(approve?.planAction, {
      kind: "exclude",
      items: ["Mint the admission token", "Adopt the admission token"],
    });
    assert.ok(!approve?.label.includes("[exclude]"));
    assert.strictEqual(reject?.planAction, undefined);
  });

  void it("reads each quoted plan item whole, backticks and all", () => {
    const items = (...planLines: string[]): readonly string[] | undefined =>
      parseOwnerDecisionsNeededV1(
        ["## Owner decisions needed", "### x", "Problem: p", ...planLines, "Options:", "- Drop [exclude] — dropped"].join("\n")
      )[0]!.options[0]!.planAction?.items;
    const full = "Add the rows for the renamed fix option to `decisionOptionResumeKindTableV1.test.ts`.";
    assert.deepStrictEqual(items(`Plan items: \`${full}\``), [full]);
    assert.deepStrictEqual(items(`Plan items: \`${full}\`.`), [full]);
    assert.deepStrictEqual(items("Plan items: `A` and `B`"), ["A", "B"]);
    assert.deepStrictEqual(items("Plan items: `A` (Step 3) and `B`"), ["A", "B"]);
    assert.deepStrictEqual(items("Plan items: `Run `pnpm test` and `pnpm lint`` (Step 3)."), [
      "Run `pnpm test` and `pnpm lint`",
    ]);
    assert.deepStrictEqual(items(`Plan items: \`\` ${full} \`\``), [full]);
    assert.deepStrictEqual(items("Plan items: `` Edit `a.ts` `` and `` B ``"), ["Edit `a.ts`", "B"]);
    assert.deepStrictEqual(items("Plan items: `Edit `foo.ts``"), ["Edit `foo.ts`"]);
    assert.deepStrictEqual(items("Plan items: `Update `a.ts`, `b.ts``"), ["Update `a.ts`, `b.ts`"]);
    assert.deepStrictEqual(items("Plan items: `Update `a.ts``, `Delete `b.ts``"), ["Update `a.ts`", "Delete `b.ts`"]);
    assert.deepStrictEqual(items("Plan items:", "- `Edit `a.ts``", "- `Edit `b.ts``"), ["Edit `a.ts`", "Edit `b.ts`"]);
  });

  void it("parses ## Plan deviations bullets, and skips 'None'", () => {
    const deviations = parsePlanDeviationsV1(
      [
        "# Summary",
        "## Plan deviations",
        "- Used in-memory cache instead of Redis because Redis dependency was unavailable.",
        "- Excluded legacy fallback option in favor of simpler handler.",
        "## Verification",
      ].join("\n")
    );
    assert.strictEqual(deviations.length, 2);
    assert.ok(deviations[0]?.problem.includes("Used in-memory cache instead of Redis"));
    assert.ok(deviations[1]?.problem.includes("Excluded legacy fallback"));
    assert.notStrictEqual(deviations[0]?.id, deviations[1]?.id);
    assert.strictEqual(deviations[0]?.options[1]?.rejects, true);

    assert.deepStrictEqual(parsePlanDeviationsV1("## Plan deviations\nNone.\n## Files Changed"), []);
    assert.deepStrictEqual(parsePlanDeviationsV1("## Plan deviations\n- None\n## Files Changed"), []);
  });

  void it("posts owner plan decision card with details in the collapsible section", async () => {
    __extensionContextV1TestOnly.set(makeExtensionContext());
    const block = parseOwnerDecisionsNeededV1(STEP_6_REVIEW)[0]!;

    const card = await postOwnerPlanDecisionCardV1({
      taskFolderPath: nodePath.join(ROOT, ".ensemble", "card-task"),
      stage: "impl-high-review",
      block,
    });

    assert.ok(card);
    assert.strictEqual(card.decisionKey, "ownerPlanDecision:step-6-admission");
    assert.strictEqual(card.whatHappened, "Simpler design built instead of token hand-off.");
    assert.strictEqual(card.whyUserNeeded, "Token hand-off during form submission.");
    assert.strictEqual(card.options.length, 2);
    const recommendation = card.recommendation;
    assert.strictEqual(recommendation.kind, "option");
    if (recommendation.kind === "option") {
      assert.ok(card.options.some((o) => o.optionId === recommendation.optionId), "the recommendation names a real option");
    }
    for (const option of card.options) {
      assert.strictEqual(option.effect.kind, "command");
      if (option.effect.kind === "command") {
        assert.strictEqual(option.effect.command, RECORD_OWNER_PLAN_DECISION_COMMAND_V1);
      }
    }
    // Technical details sit behind the "Details" label, which the chat card renders collapsed.
    assert.ok(card.evidence?.some((e) => e.label === "Details" && e.detail.includes("concurrent submit races")));
  });
});

function makeTask(name: string, plan: string): string {
  const folder = nodePath.join(ROOT, ".ensemble", name);
  nodeFs.mkdirSync(folder, { recursive: true });
  nodeFs.writeFileSync(nodePath.join(folder, "plan-final.md"), plan, "utf8");
  const progress = {
    taskFolder: name,
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  } as TaskProgress;
  nodeFs.writeFileSync(nodePath.join(folder, "task-progress.json"), JSON.stringify(progress, undefined, 2), "utf8");
  return folder;
}

function readPlan(folder: string): string {
  return nodeFs.readFileSync(nodePath.join(folder, "plan-final.md"), "utf8");
}

function readProgress(folder: string): TaskProgress {
  return JSON.parse(nodeFs.readFileSync(nodePath.join(folder, "task-progress.json"), "utf8")) as TaskProgress;
}

void describe("bugs5 Step 23: the owner-decision command records the answer without file edits", () => {
  const fsApi = vscode.workspace.fs as unknown as { readFile: unknown };
  const origReadFile = fsApi.readFile;

  function patchReadFile(): void {
    fsApi.readFile = async (uri: vscode.Uri): Promise<Uint8Array> =>
      new TextEncoder().encode(await nodeFs.promises.readFile(uri.fsPath, "utf8"));
  }

  afterEach(() => {
    fsApi.readFile = origReadFile;
    __extensionContextV1TestOnly.reset();
  });

  const PLAN = [
    "# Plan",
    "- [ ] Mint the admission token",
    "- [ ] Adopt the admission token",
    "- [ ] Final verification",
  ].join("\n");

  async function decideAndReadChat(plan: string, name: string, items: string[]): Promise<{ plan: string; chat: string }> {
    patchReadFile();
    const folder = makeTask(name, plan);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const chatStore = require("../utils/chatHistoryStore") as Record<string, unknown>;
    const originalAppend = chatStore["appendChatMessageV1"];
    const messages: string[] = [];
    chatStore["appendChatMessageV1"] = (_folder: string, message: { text: string }) => {
      messages.push(message.text);
      return Promise.resolve();
    };
    try {
      await executeOwnerPlanDecisionLockedV1({
        taskFolderPath: folder,
        stage: "impl",
        blockerId: "renamed-fix-option-row",
        optionId: "accept",
        optionLabel: "Accept that no row is needed",
        planAction: { kind: "exclude", items },
      });
    } finally {
      chatStore["appendChatMessageV1"] = originalAppend;
    }
    return { plan: readPlan(folder), chat: messages.join("\n") };
  }

  const ROW_ITEM = "Add the rows for the renamed fix option to `decisionOptionResumeKindTableV1.test.ts`.";

  void it("excludes a ticked item the owner drops, keeping its tick", async () => {
    const result = await decideAndReadChat(`# Plan\n- [x] ${ROW_ITEM}\n- [ ] Other`, "exec-ticked", [ROW_ITEM]);
    const line = result.plan.split("\n").find((l) => l.includes(ROW_ITEM));
    assert.ok(line?.startsWith("- [x] ") && line.includes("<!-- ensemble:excluded -->"), line);
    assert.match(result.chat, /Excluded 1 plan item/);
  });

  void it("says which named item was not found, beside the one it excluded", async () => {
    const result = await decideAndReadChat(PLAN, "exec-partly", ["Mint the admission token", "No such item"]);
    assert.match(result.chat, /Excluded 1 plan item/);
    assert.match(result.chat, /"No such item" was not found in plan-final\.md, so it was not dropped and still counts/);
  });

  void it("never describes a missing item as excluded", async () => {
    const result = await decideAndReadChat(PLAN, "exec-missing", ["No such item"]);
    assert.match(result.chat, /was not dropped and still counts/);
    assert.ok(!result.chat.includes("Excluded"), result.chat);
  });

  void it("excludes the named items with a dated owner note, and records the supersession for both implementation reviews", async () => {
    patchReadFile();
    const folder = makeTask("exec-exclude", PLAN);

    await executeOwnerPlanDecisionLockedV1({
      taskFolderPath: folder,
      stage: "impl",
      blockerId: "step-6-admission",
      optionId: "approve",
      optionLabel: "Approve the simpler design",
      planAction: { kind: "exclude", items: ["Mint the admission token", "Adopt the admission token"] },
    });

    const plan = readPlan(folder);
    const lines = plan.split("\n");
    for (const item of ["Mint the admission token", "Adopt the admission token"]) {
      const line = lines.find((l) => l.includes(item));
      assert.ok(line?.includes("<!-- ensemble:excluded -->"), `${item} is marked excluded`);
      assert.match(line ?? "", /Owner decision \d{4}-\d{2}-\d{2}: Approve the simpler design/);
    }
    assert.ok(!lines.find((l) => l.includes("Final verification"))?.includes("excluded"), "other items are untouched");

    const progress = readProgress(folder);
    assert.deepStrictEqual(
      (progress.blockerSupersessions ?? []).map((s) => s.stage).sort(),
      ["impl-high-review", "impl-low-review"]
    );
    assert.strictEqual(progress.planItemOwnerDecisions?.length, 2);
    assert.ok(progress.planItemOwnerDecisions?.every((d) => d.decision === "exclude"));
    const shown = formatOwnerDecisionsVariableV1("impl-high-review", progress.blockerSupersessions);
    assert.ok(shown.includes('the owner chose "Approve the simpler design"'), "the reviewer sees the owner's answer");
  });

  void it("writes an Owner Decisions note when no item is named, once", async () => {
    patchReadFile();
    const folder = makeTask("exec-note", PLAN);
    const arg = {
      taskFolderPath: folder,
      stage: "impl-high-review" as const,
      blockerId: "plan-deviation-ab12cd34",
      optionId: "approve-deviation",
      optionLabel: "Approve plan deviation",
      planAction: { kind: "approveDeviation" as const },
    };
    await executeOwnerPlanDecisionLockedV1(arg);
    await executeOwnerPlanDecisionLockedV1(arg);

    const plan = readPlan(folder);
    assert.strictEqual(plan.match(/## Owner Decisions/g)?.length, 1);
    assert.strictEqual(plan.match(/plan-deviation-ab12cd34/g)?.length, 1, "the same note is not written twice");
    assert.ok(plan.includes("- [ ] Final verification"), "the checklist is untouched");
    // A plan deviation is answered for both code reviews, whichever one its card sits on.
    assert.deepStrictEqual(
      readProgress(folder).blockerSupersessions?.map((s) => s.stage).sort(),
      ["impl-high-review", "impl-low-review"]
    );
  });

  void it("a rejecting option notes the decision but neither excludes items nor sets the blocker aside", async () => {
    patchReadFile();
    const folder = makeTask("exec-reject", PLAN);

    await executeOwnerPlanDecisionLockedV1({
      taskFolderPath: folder,
      stage: "impl-high-review",
      blockerId: "step-6-admission",
      optionId: "buildToken",
      optionLabel: "Require token hand-off",
      planAction: undefined,
      rejects: true,
    });

    const plan = readPlan(folder);
    assert.ok(!plan.includes("ensemble:excluded"));
    assert.ok(plan.includes("plan kept as written"));
    assert.strictEqual(readProgress(folder).blockerSupersessions, undefined);
  });

  // bugs6 item 12 (1.18 backport): the answer's note changes the plan revision; the reviewer's verifications of
  // the items it did not touch must still count afterwards (the task fell from 45 of 48 settled to 15).
  for (const rejects of [false, true]) {
    void it(`answering a deviation card keeps the reviewer's verifications${rejects ? " (rejecting answer)" : ""}`, async () => {
      patchReadFile();
      const ticked = ["# Plan", "- [x] Mint the admission token", "- [x] Adopt the admission token", "- [ ] Final verification"].join("\n");
      const folder = makeTask(`exec-keep-evidence-${rejects ? "reject" : "approve"}`, ticked);
      const revision = getPlanRevisionV1(ticked);
      const progress = readProgress(folder);
      const seeded = {
        ...progress,
        planItemEvidence: ["Mint the admission token", "Adopt the admission token"].map((itemText) => ({
          planRevision: revision,
          itemKey: normalizeChecklistItemTextV1(itemText),
          itemText,
          claims: [{ source: "implementation", at: "2026-11-02T00:00:00.000Z", roundId: "r1" }],
          verifications: [{ at: "2026-11-02T01:00:00.000Z", roundId: "rev1", evidence: "src/a.ts:1" }],
        })),
      };
      nodeFs.writeFileSync(nodePath.join(folder, "task-progress.json"), JSON.stringify(seeded, undefined, 2), "utf8");
      const count = (plan: string, p: TaskProgress) =>
        countChecklistEvidenceProgressV1(plan, p.planItemEvidence ?? [], p.planItemOwnerDecisions ?? [])?.verified;
      assert.strictEqual(count(ticked, seeded as TaskProgress), 2);

      await executeOwnerPlanDecisionLockedV1({
        taskFolderPath: folder,
        stage: "impl-high-review",
        blockerId: "plan-deviation-ab12cd34",
        optionId: rejects ? "reject-deviation" : "approve-deviation",
        optionLabel: rejects ? "Reject plan deviation" : "Approve plan deviation",
        planAction: rejects ? undefined : { kind: "approveDeviation" as const },
        ...(rejects ? { rejects: true } : {}),
      });

      const plan = readPlan(folder);
      assert.notStrictEqual(getPlanRevisionV1(plan), revision, "the note changed the plan revision");
      const after = readProgress(folder);
      assert.strictEqual(count(plan, after), 2, "both verifications still count");
      assert.ok(after.planItemEvidence?.every((row) => row.planRevision === getPlanRevisionV1(plan)));
    });
  }

  // v1f4 item 4: the written line says what was approved or rejected.
  for (const rejects of [false, true]) {
    void it(`names the deviation in plan-final.md, once, keeping verified items (${rejects ? "reject" : "approve"})`, async () => {
      patchReadFile();
      const ticked = "# Plan\n- [x] Mint the admission token\n- [ ] Final verification";
      const folder = makeTask(`exec-named-${rejects ? "reject" : "approve"}`, ticked);
      const itemText = "Mint the admission token";
      const revision = getPlanRevisionV1(ticked);
      nodeFs.writeFileSync(
        nodePath.join(folder, "task-progress.json"),
        JSON.stringify({
          ...readProgress(folder),
          planItemEvidence: [{
            planRevision: revision,
            itemKey: normalizeChecklistItemTextV1(itemText),
            itemText,
            claims: [{ source: "implementation", at: "2026-11-02T00:00:00.000Z", roundId: "r1" }],
            verifications: [{ at: "2026-11-02T01:00:00.000Z", roundId: "rev1", evidence: "src/a.ts:1" }],
          }],
        }),
        "utf8"
      );
      const [block] = parsePlanDeviationsV1("## Plan deviations\n\n- **Used a helper** instead of the named file\n");
      assert.equal(block!.description, "Used a helper instead of the named file");
      const option = block!.options[rejects ? 1 : 0]!;
      const arg = {
        taskFolderPath: folder,
        stage: "impl-high-review" as const,
        blockerId: block!.id,
        optionId: option.id,
        optionLabel: option.label,
        planAction: option.planAction,
        description: block!.description,
        ...(rejects ? { rejects: true } : {}),
      };
      await executeOwnerPlanDecisionLockedV1(arg);
      await executeOwnerPlanDecisionLockedV1(arg);

      const plan = readPlan(folder);
      const named = `: ${option.label}: 'Used a helper instead of the named file' (${block!.id}`;
      assert.equal(plan.split(named).length - 1, 1, plan);
      const after = readProgress(folder);
      assert.equal(
        countChecklistEvidenceProgressV1(plan, after.planItemEvidence ?? [], after.planItemOwnerDecisions ?? [])?.verified,
        1
      );
      if (!rejects) {
        const shown = after.blockerSupersessions?.[0]?.blockerDescription ?? "";
        assert.equal(shown, `${block!.id}: the owner chose "${option.label}" for 'Used a helper instead of the named file'`);
      }
    });
  }
});

void describe("an open deviation card follows the latest review's advice (v1f4 item 4)", () => {
  afterEach(() => __extensionContextV1TestOnly.reset());

  const [block] = parsePlanDeviationsV1("## Plan deviations\n\n- Kept the quoted-text choice.\n");
  const reviewSaying = (line: string): string => `Readiness: 7/10\n\n## Plan deviation advice\n\n${line}\n`;

  async function postedCard() {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folder = makeTask(`advice-${Math.random().toString(36).slice(2)}`, "# Plan\n- [ ] One");
    const post = (route?: "round" | "review") =>
      postOwnerPlanDecisionCardV1({ taskFolderPath: folder, stage: "impl", block: block!, ...(route ? { route } : {}) });
    await post();
    const read = () => new WorkflowDecisionStoreV1(context.workspaceState).listPending(normalizePath(folder))[0]!;
    return { folder, post, read };
  }

  void it("asks the review about each open card", async () => {
    const { folder } = await postedCard();
    const text = formatOpenPlanDeviationCardsV1(folder);
    assert.ok(text.includes(`- ${block!.id}: Kept the quoted-text choice.`), text);
    assert.match(text, /## Plan deviation advice/);
    assert.equal(formatOpenPlanDeviationCardsV1(makeTask("advice-none", "# Plan")), "");
  });

  void it("'advise against' removes the recommendation and quotes the reason; 'approve' restores it", async () => {
    const { folder, read } = await postedCard();
    const original = read();
    await applyPlanDeviationAdviceV1(folder, reviewSaying(`- ${block!.id}: advise against - it refuses truthful reports`));
    const against = read();
    assert.equal(against.recommendation.kind, "none");
    assert.match(against.recommendation.reasoning, /advises against approving this: it refuses truthful reports/);
    assert.equal(against.decisionId, original.decisionId);
    assert.equal(against.createdAt, original.createdAt);
    assert.deepEqual(against.options, original.options);

    await applyPlanDeviationAdviceV1(folder, reviewSaying(`- ${block!.id}: approve - reasonable`));
    const approved = read();
    assert.equal(approved.recommendation.kind === "option" && approved.recommendation.optionId, "approve-deviation");
    assert.equal(approved.createdAt, original.createdAt);
  });

  void it("leaves the card alone with no line, an unclear line or an unknown id", async () => {
    const { folder, read } = await postedCard();
    const original = read().recommendation;
    for (const line of [
      "None.",
      `- ${block!.id}: not sure about this one`,
      `- ${block!.id}: approve only if the tests change`,
      "- plan-deviation-00000000: advise against - another card",
    ]) {
      await applyPlanDeviationAdviceV1(folder, reviewSaying(line));
      assert.deepEqual(read().recommendation, original, line);
    }
    await applyPlanDeviationAdviceV1(folder, "Readiness: 7/10\n");
    assert.deepEqual(read().recommendation, original);
  });

  void it("keeps the card's current recommendation when a later round reports the same deviation", async () => {
    const { folder, post, read } = await postedCard();
    await applyPlanDeviationAdviceV1(folder, reviewSaying(`- ${block!.id}: advise against - no`));
    const before = read();
    await post("round");
    assert.deepEqual(read().recommendation, before.recommendation);
    assert.equal(read().decisionId, before.decisionId);
  });
});

void describe("bugs5 Step 22: only blockers the owner must settle stop Fast Forward", () => {
  void it("a task-fixable blocker is never owner-only, whatever words it contains", () => {
    assert.strictEqual(
      isOwnerDecisionBlockerV1({ description: "Step 6 hand-off is unbuilt", resolver: "task-fixable" }),
      false
    );
    assert.strictEqual(
      isOwnerDecisionBlockerV1({ description: "Step 6 hand-off needs a human gate", resolver: "environmental" }),
      true
    );
    assert.strictEqual(isOwnerDecisionBlockerV1("Owner evidence needed: the laptop's .gitignore"), true);
    assert.strictEqual(isOwnerDecisionBlockerV1("Agent can gather (cost: $0.10): stream sample"), false);
  });

  void it("a blocker named by an owner-decision block is owner-only", () => {
    const blocks = parseOwnerDecisionsNeededV1(STEP_6_REVIEW);
    assert.strictEqual(
      isOwnerDecisionBlockerV1({ description: "Unapproved deviation (step-6-admission): no owner approval", resolver: "environmental" }, blocks),
      true
    );
  });
});

void describe("bugs5 Step 22: routing and card dedupe", () => {
  afterEach(() => {
    __extensionContextV1TestOnly.reset();
  });

  void it("decideReviewRoute escalates, running no Apply Review, when every blocker holding the score needs the owner", () => {
    const blockers = [
      { category: "completion", resolver: "environmental", description: "Owner evidence needed: the laptop's .gitignore" },
    ] as const;
    const decision = decideReviewRoute({
      score: 6,
      threshold: 9,
      blockers: [...blockers],
      plateaued: false,
      secondOpinionTriedThisPlateau: false,
      allBlockersNeedOwnerDecision: true,
    });
    assert.equal(decision.route, "escalate");
    const mixed = decideReviewRoute({
      score: 6,
      threshold: 9,
      blockers: [
        ...blockers,
        { category: "completion", resolver: "task-fixable", description: "Step 27 is not built" },
      ],
      plateaued: false,
      secondOpinionTriedThisPlateau: false,
      allBlockersNeedOwnerDecision: false,
    });
    assert.notEqual(mixed.route, "escalate", "a task-fixable blocker among them keeps the loop going");
  });

  void it("posting the same owner-decision block twice leaves one card; changed content is a new card", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folder = nodePath.join(ROOT, ".ensemble", "dedupe-task");
    const block = parseOwnerDecisionsNeededV1(STEP_6_REVIEW)[0]!;

    await postOwnerPlanDecisionCardV1({ taskFolderPath: folder, stage: "impl-high-review", block });
    await postOwnerPlanDecisionCardV1({ taskFolderPath: folder, stage: "impl-high-review", block });
    const store = new WorkflowDecisionStoreV1(context.workspaceState);
    const pending = store.listPending(normalizePath(folder)).filter((d) => d.decisionKey === "ownerPlanDecision:step-6-admission");
    assert.equal(pending.length, 1);

    const changed = parseOwnerDecisionsNeededV1(STEP_6_REVIEW.replace("Simpler design built", "A different design built"))[0]!;
    assert.notEqual(changed.rawContentHash, block.rawContentHash);
  });
});

void describe("bugs5 Step 22: owner-only blockers with no decision block", () => {
  void it("raises one card naming the blockers, with a settle option and Not now, once per set of blockers", async () => {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const folder = nodePath.join(ROOT, ".ensemble", "owner-only-task");
    const blockerDescriptions = ["Step 6 owner decision: token hand-off versus the simpler design"];

    const first = await postOwnerOnlyBlockersCardV1({ taskFolderPath: folder, stage: "impl-high-review", blockerDescriptions });
    await postOwnerOnlyBlockersCardV1({ taskFolderPath: folder, stage: "impl-high-review", blockerDescriptions });
    assert.ok(first);
    assert.deepEqual(first.options.map((o) => o.optionId), ["settleItem", "notNow"]);
    assert.match(first.whyUserNeeded ?? "", /Step 6 owner decision/);
    const store = new WorkflowDecisionStoreV1(context.workspaceState);
    const pending = store.listPending(normalizePath(folder)).filter((d) => d.decisionKey.startsWith("ownerOnlyBlockers:"));
    assert.equal(pending.length, 1);

    assert.equal(
      await postOwnerOnlyBlockersCardV1({ taskFolderPath: folder, stage: "impl-high-review", blockerDescriptions: [] }),
      undefined
    );
  });
});

void describe("bugs5 Step 24: Agent-gatherable evidence routing", () => {
  void it("the escalation card offers 'Let the AI gather it (about <cost>)' for an agent-gatherable blocker, and only then", () => {
    const description = "Agent can gather (cost: $0.10): Claude Code CLI edit-mode stream sample";
    const input = {
      blockersCount: 1,
      primaryBlockerDescription: description,
      allBlockerDescriptions: [description],
      narrowedNote: "",
      progressNote: "",
      taskFixableCount: 1,
      hasSpecDefect: false,
      hasDeclinedBlocker: false,
      hasNonFixableBlocker: false,
      nextStageHasRun: false,
      clearingNote: "",
      dispatchModeEvidence: [],
      planItemsOpen: 3,
    };
    const target = { canonicalId: "c", taskFolderPath: "/t" };
    const gather = buildEscalationDecisionV1("plateau", "impl-high-review", "plateau", target, input).options.find(
      (o) => o.optionId === "aiGatherEvidence"
    );
    assert.equal(gather?.label, "Let the AI gather it (about $0.10)");
    assert.equal(gather?.effect.kind, "command");

    const owner = "Owner evidence needed: the owner's laptop file";
    const none = buildEscalationDecisionV1("plateau", "impl-high-review", "plateau", target, {
      ...input,
      primaryBlockerDescription: owner,
      allBlockerDescriptions: [owner],
    }).options.find((o) => o.optionId === "aiGatherEvidence");
    assert.equal(none, undefined);
  });

  void it("two agent-gatherable blockers give two options with distinct ids", () => {
    const a = "Agent can gather (cost: $0.10): stream sample";
    const b = "Agent can gather (cost: $0.20): second sample";
    const decision = buildEscalationDecisionV1(
      "plateau",
      "impl-high-review",
      "plateau",
      { canonicalId: "c", taskFolderPath: "/t" },
      {
        blockersCount: 2,
        primaryBlockerDescription: a,
        allBlockerDescriptions: [a, b],
        narrowedNote: "",
        progressNote: "",
        taskFixableCount: 2,
        hasSpecDefect: false,
        hasDeclinedBlocker: false,
        hasNonFixableBlocker: false,
        nextStageHasRun: false,
        clearingNote: "",
        dispatchModeEvidence: [],
        planItemsOpen: 3,
      }
    );
    const ids = decision.options.map((o) => o.optionId);
    assert.equal(new Set(ids).size, ids.length);
    const gathers = decision.options.filter((o) => o.label.startsWith("Let the AI gather it"));
    assert.equal(gathers.length, 2);
    // bugs5 Step 24: each button works on its own blocker, and the labels tell them apart.
    assert.notEqual(gathers[0]?.label, gathers[1]?.label);
    const focusOf = (o: (typeof gathers)[number] | undefined): unknown =>
      o?.effect.kind === "command" ? (o.effect.args?.[0] as { focusBlocker?: string }).focusBlocker : undefined;
    assert.equal(focusOf(gathers[0]), a);
    assert.equal(focusOf(gathers[1]), b);
  });

  void it("a focused Apply Review carries only its blocker, and an unfocused one is unchanged", () => {
    const task = "/tmp/task-x";
    assert.equal(formatApplyReviewFocusBlockV1(peekApplyReviewFocusV1(task)), "");
    setApplyReviewFocusV1(task, "  Agent can gather (cost: $0.10): stream sample ");
    const block = formatApplyReviewFocusBlockV1(peekApplyReviewFocusV1(task));
    assert.match(block, /Blocker: Agent can gather \(cost: \$0\.10\): stream sample/);
    assert.match(block, /ONLY that blocker/);
    clearApplyReviewFocusV1(task);
    assert.equal(peekApplyReviewFocusV1(task), undefined);
  });

  void it("classifyEnvironmentalBlockerV1 identifies agent-gatherable blocker", () => {
    const desc = "Agent can gather (cost: $0.10): Claude Code CLI edit-mode stream test";
    assert.strictEqual(classifyEnvironmentalBlockerV1(desc), "agent-gatherable");
    assert.strictEqual(classifyEnvironmentalBlockerV1("Owner evidence needed: manual check on laptop"), "owner-evidence");
  });

  void it("parseReviewBlockersDetailed routes agent-gatherable blocker as task-fixable", () => {
    const content = [
      "Readiness: 6/10",
      "<!-- blockers:start -->",
      "- [environmental] Agent can gather (cost: $0.10): Claude Code CLI edit-mode stream test",
      "- [environmental] Owner evidence needed: manual test on laptop",
      "<!-- blockers:end -->",
    ].join("\n");

    const parsed = parseReviewBlockersDetailed(content);
    assert.strictEqual(parsed.blockers.length, 2);
    assert.strictEqual(parsed.blockers[0]?.resolver, "task-fixable", "routed as task-fixable");
    assert.strictEqual(parsed.blockers[1]?.resolver, "environmental", "owner evidence stays environmental");
  });

  void it("isOwnerEvidenceBlockerV1 returns false for agent-gatherable blocker", () => {
    assert.strictEqual(isOwnerEvidenceBlockerV1({ description: "Agent can gather (cost: $0.10): stream test" }), false);
    assert.strictEqual(isOwnerEvidenceBlockerV1({ description: "Owner evidence needed: laptop file" }), true);
  });
});

const f6Fixture = (name: string): string =>
  nodeFs.readFileSync(nodePath.join(process.cwd(), "src", "test", "fixtures", "f6-2026-12-26", name), "utf8");

const deviationSummary = (...lines: string[]): string => `## Plan deviations\n\n${lines.join("\n")}\n`;

function deviationHarness(name: string) {
  const context = makeExtensionContext();
  __extensionContextV1TestOnly.set(context);
  const folder = makeTask(`${name}-${Math.random().toString(36).slice(2)}`, "# Plan\n- [x] One");
  const store = new WorkflowDecisionStoreV1(context.workspaceState);
  return {
    folder,
    store,
    open: () => store.listPending(normalizePath(folder)),
    raise: (summary: string, stage: "impl" | "impl-high-review" = "impl") =>
      raisePlanDeviationCardsV1(folder, stage, summary),
    review: (content: string, announceRejected = false) =>
      raiseOwnerDecisionCardsFromReviewV1(folder, "impl-low-review", content, { announceRejected }),
    answer: async (optionId: string) => {
      const card = store.listPending(normalizePath(folder))[0]!;
      assert.equal((await store.resolve(card.decisionId, optionId)).kind, "resolved");
    },
  };
}

const reviewBlock = (id: string, options: string[], recommendation?: string): string =>
  [
    "## Owner decisions needed",
    "",
    `### ${id}`,
    "Plan purpose: A row should say how it ended.",
    "Problem: The round did something else.",
    "Options:",
    ...options.map((option) => `- ${option}`),
    ...(recommendation ? [`Recommendation: ${recommendation}`] : []),
  ].join("\n");

const KEEP_OR_APPROVE = ["Keep the plan — build it as written.", "Approve the deviation — accept it."];
const QUOTED_LINE = "- Kept the quoted-text choice in the parser module.";

async function captureChat(run: () => Promise<unknown>): Promise<string[]> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const chatStore = require("../utils/chatHistoryStore") as Record<string, unknown>;
  const original = chatStore["appendChatMessageV1"];
  const messages: string[] = [];
  chatStore["appendChatMessageV1"] = (_folder: string, message: { text: string }) => {
    messages.push(message.text);
    return Promise.resolve();
  };
  try {
    await run();
  } finally {
    chatStore["appendChatMessageV1"] = original;
  }
  return messages;
}

void describe("f6 item 1: one card per deviation, whoever repeats it", () => {
  afterEach(() => __extensionContextV1TestOnly.reset());

  void it("links all eight recorded rewordings to their originals", async () => {
    for (const [originals, rewordings, total] of [
      ["v1f5-implementation-run.md", "v1f5-apply-review-summary.md", 6],
      ["chat2-implementation-run.md", "chat2-apply-review-run.md", 7],
    ] as const) {
      const h = deviationHarness("rewordings");
      const first = await h.raise(f6Fixture(originals));
      const second = await h.raise(f6Fixture(rewordings), "impl-high-review");
      const carried = second.filter((result) => result.deviation.carriedOver);
      assert.equal(carried.length, 4, rewordings);
      assert.deepEqual(carried.map((result) => result.repeat), ["open", "open", "open", "open"], rewordings);
      const originalIds = new Set(first.map((result) => result.decision!.decisionId));
      assert.ok(carried.every((result) => originalIds.has(result.decision!.decisionId)));
      assert.equal(new Set(carried.map((result) => result.decision!.decisionId)).size, 4);
      assert.equal(second.length, total);
      assert.equal(h.open().length, first.length + total - 4);
    }
  });

  void it("raises a card for an unrelated or too-short carried-over line", async () => {
    const h = deviationHarness("unrelated");
    await h.raise(deviationSummary(QUOTED_LINE));
    await h.raise(
      deviationSummary("- Carried from the last round:", "  - The export button now downloads a spreadsheet.")
    );
    assert.equal(h.open().length, 2);
    await h.raise(deviationSummary("- Carried from the last round:", "  - Kept quoted text."));
    assert.equal(h.open().length, 3);
  });

  void it("raises none for a reworded repeat of an answered card", async () => {
    const h = deviationHarness("reworded-answered");
    await h.raise(deviationSummary(QUOTED_LINE));
    await h.answer("approve-deviation");
    const results = await h.raise(
      deviationSummary("- Carried from the last round:", "  - The parser module kept the quoted-text choice.")
    );
    assert.equal(h.open().length, 0);
    assert.equal(results[0]!.repeat, "answered");
  });

  void it("keeps one card, with its first createdAt, when a moved deviation is repeated by an Apply Review", async () => {
    const h = deviationHarness("moved");
    await h.raise(deviationSummary(QUOTED_LINE));
    const first = h.open()[0]!;
    await h.store.setPendingStage(first.decisionId, "impl-high-review");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const results = await h.raise(deviationSummary(QUOTED_LINE), "impl-high-review");
    assert.deepEqual(h.open().map((c) => [c.decisionId, c.createdAt]), [[first.decisionId, first.createdAt]]);
    assert.deepEqual(describePlanDeviationRoundEndV1("Apply Review", results), [
      { text: "Apply Review completed · 1 decision from earlier rounds still open", kind: "outcome" },
    ]);
  });

  void it("updates the open card in place with the review's options, saying nothing new", async () => {
    const h = deviationHarness("review-repeat");
    await h.raise(deviationSummary(QUOTED_LINE));
    const first = h.open()[0]!;
    const id = first.decisionKey.slice("ownerPlanDecision:".length);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const chat = await captureChat(() => h.review(reviewBlock(id, KEEP_OR_APPROVE)));
    assert.deepEqual(chat, []);
    assert.equal(h.open().length, 1);
    const card = h.open()[0]!;
    assert.equal(card.decisionId, first.decisionId);
    assert.equal(card.createdAt, first.createdAt);
    assert.equal(card.stage, "impl-low-review");
    assert.deepEqual(card.options.map((o) => o.optionId).sort(), ["approve-the-deviation", "keep-the-plan"]);
  });

  void it("raises no card for a round repeat of a deviation approved on the review's form", async () => {
    const h = deviationHarness("approved-on-review-form");
    await h.raise(deviationSummary(QUOTED_LINE));
    const id = h.open()[0]!.decisionKey.slice("ownerPlanDecision:".length);
    await h.review(reviewBlock(id, KEEP_OR_APPROVE));
    await h.answer("approve-the-deviation");
    await h.raise(deviationSummary(QUOTED_LINE));
    assert.equal(h.open().length, 0);
  });

  void it("raises no card for a review repeat of a deviation answered on the round's form", async () => {
    const h = deviationHarness("answered-on-round-form");
    await h.raise(deviationSummary(QUOTED_LINE));
    const id = h.open()[0]!.decisionKey.slice("ownerPlanDecision:".length);
    await h.answer("approve-deviation");
    await h.review(reviewBlock(id, KEEP_OR_APPROVE));
    assert.equal(h.open().length, 0);
  });

  void it("raises a card for a repeat of one withdrawn unanswered", async () => {
    const h = deviationHarness("withdrawn");
    await h.raise(deviationSummary(QUOTED_LINE));
    await h.store.withdraw(h.open()[0]!.decisionId, "retired by the task moving on, not answered");
    await h.raise(deviationSummary(QUOTED_LINE));
    assert.equal(h.open().length, 1);
  });

  void it("names a rejected deviation that is still reported, and raises no card", async () => {
    const h = deviationHarness("rejected");
    await h.raise(deviationSummary(QUOTED_LINE));
    const id = h.open()[0]!.decisionKey.slice("ownerPlanDecision:".length);
    await h.review(reviewBlock(id, KEEP_OR_APPROVE));
    await h.answer("keep-the-plan");
    const results = await h.raise(deviationSummary(QUOTED_LINE));
    assert.equal(h.open().length, 0);
    const lines = describePlanDeviationRoundEndV1("Apply Review", results).map((line) => line.text);
    assert.ok(lines.some((line) => /you rejected is still reported: "Kept the quoted-text choice/.test(line)), lines.join("\n"));
    const chat = await captureChat(() => h.review(reviewBlock(id, KEEP_OR_APPROVE), true));
    assert.equal(chat.filter((line) => line.includes("you rejected is still reported")).length, 1);
    assert.equal(h.open().length, 0);
  });
});

void describe("f6 item 4: 'None beyond the open card' raises no card", () => {
  const SENTENCE = "None beyond the open deviation card.";
  const section = (body: string): string => `## Owner decisions needed\n\n${body}\n`;
  const block = "Id: pick-a-store\nProblem: Two stores fit.\nOptions:\n- Use one — simple\n- Use two — safer";

  void it("raises nothing for the sentence alone", () => {
    assert.deepEqual(parseOwnerDecisionsNeededV1(section(SENTENCE)), []);
    for (const body of ["None.", "No new ones.", "No owner decisions.", "Nothing new."]) {
      assert.deepEqual(parseOwnerDecisionsNeededV1(section(body)), [], body);
    }
  });

  void it("raises one card for a real block after the sentence, with or without a heading", () => {
    for (const body of [`${SENTENCE}\n\n### pick-a-store\n${block}`, `${SENTENCE}\n\n${block}`]) {
      assert.deepEqual(parseOwnerDecisionsNeededV1(section(body)).map((b) => b.id), ["pick-a-store"], body);
    }
  });

  void it("still raises a card when the sentence goes on to ask for one", () => {
    for (const body of ["None, but decide whether to keep the cache.", "None of the above are settled.", "None so far?"]) {
      assert.equal(parseOwnerDecisionsNeededV1(section(body)).length, 1, body);
    }
  });

  void it("raises a card when 'No decision' opens a sentence that asks for one", () => {
    const asks = "No decision is recorded for narrowing step 6, so you must choose whether to keep it.";
    assert.equal(parseOwnerDecisionsNeededV1(section(asks)).length, 1);
    for (const body of ["No decision needed.", "No owner decisions are needed.", "No new decisions this round.", "**No owner decisions**."]) {
      assert.deepEqual(parseOwnerDecisionsNeededV1(section(body)), [], body);
    }
  });

  void it("raises nothing for 'No owner decisions' or 'No new decisions', however the sentence goes on", () => {
    for (const body of [
      "No owner decisions remain.",
      "No owner decisions are open.",
      "No owner decisions at this stage.",
      "No owner decisions for this round.",
      "No new owner decisions arise from this review.",
      "No new decisions were raised.",
      "Nothing is needed from you.",
    ]) {
      assert.deepEqual(parseOwnerDecisionsNeededV1(section(body)), [], body);
    }
    for (const body of [
      "No owner decisions remain, but choose a store.",
      "No owner decisions are open. However, pick a store.",
      "Nothing is needed for the cache, so say whether to remove it.",
    ]) {
      assert.equal(parseOwnerDecisionsNeededV1(section(body)).length, 1, body);
    }
  });
});

void describe("f6 item 8: a card only recommends a button it has", () => {
  afterEach(() => __extensionContextV1TestOnly.reset());
  const BUILT_IN = "Reject and require implementation as planned";

  void it("recommends 'Approve the deviation' on chat2's two open cards, and a viewer can decode both", async () => {
    const h = deviationHarness("chat2-1833");
    const review = f6Fixture("chat2-low-review-1833.md");
    await h.review(review);
    await applyPlanDeviationAdviceV1(h.folder, review);
    assert.equal(h.open().length, 2);
    for (const card of h.open()) {
      assert.equal(card.recommendation.kind === "option" && card.recommendation.optionId, "approve-the-deviation");
      assert.ok(decodeMirroredDecisionV1(card));
    }
  });

  void it("keeps 'Approve plan deviation' recommended on a card from a round's summary", async () => {
    const h = deviationHarness("round-card");
    await h.raise(deviationSummary(QUOTED_LINE));
    const id = h.open()[0]!.decisionKey.slice("ownerPlanDecision:".length);
    await applyPlanDeviationAdviceV1(h.folder, `## Plan deviation advice\n\n- ${id}: approve - fine\n`);
    const recommendation = h.open()[0]!.recommendation;
    assert.equal(recommendation.kind === "option" && recommendation.optionId, "approve-deviation");
  });

  void it("reads 'Approve the deviation, because X' and marks nothing for an unknown or conditional name", () => {
    const read = (recommendation: string) =>
      parseOwnerDecisionsNeededV1(reviewBlock("x", KEEP_OR_APPROVE, recommendation))[0]!;
    assert.equal(read("Approve the deviation, because X").recommendation?.optionId, "approve-the-deviation");
    assert.equal(read("Approve the deviation; it is small.").recommendation?.optionId, "approve-the-deviation");
    for (const text of ["something else", "Approve the deviation, but only after the tests pass."]) {
      assert.equal(read(text).recommendation, undefined, text);
      assert.equal(read(text).unmatchedRecommendation, text);
    }
  });

  void it("marks no button when 'approve' advice has no clearly approving option", async () => {
    const h = deviationHarness("no-approving");
    await h.review(reviewBlock("plan-deviation-0000aaaa", ["Undo the change — back", "Keep the plan — as written"]));
    assert.equal(h.open()[0]!.recommendation.kind, "none");
    await applyPlanDeviationAdviceV1(h.folder, "## Plan deviation advice\n\n- plan-deviation-0000aaaa: approve - ok\n");
    const recommendation = h.open()[0]!.recommendation;
    assert.equal(recommendation.kind, "none");
    assert.match(recommendation.reasoning, /advises approving/);
  });

  void it("records no supersession for the built-in reject option, marked or not", async () => {
    const h = deviationHarness("built-in-reject");
    await h.review("## Owner decisions needed\n\n### pick\nProblem: Two ways.\n");
    const option = h.open()[0]!.options.find((o) => o.optionId === "reject")!;
    const args = (option.effect.kind === "command" ? option.effect.args![0] : undefined) as Parameters<
      typeof executeOwnerPlanDecisionLockedV1
    >[0];
    assert.equal(args.rejects, true);
    const { rejects: _rejects, ...old } = args;
    for (const arg of [args, { ...old, optionLabel: BUILT_IN }]) {
      await executeOwnerPlanDecisionLockedV1(arg);
      assert.equal(readProgress(h.folder).blockerSupersessions, undefined);
    }
  });

  void it("the owner-only stop card says to answer the open cards first", async () => {
    const h = deviationHarness("owner-only-first");
    await h.review(reviewBlock("plan-deviation-72dbbfad", KEEP_OR_APPROVE));
    const card = await postOwnerOnlyBlockersCardV1({
      taskFolderPath: h.folder,
      stage: "impl-low-review",
      blockerDescriptions: ["Unapproved plan deviation plan-deviation-72dbbfad needs an owner decision"],
    });
    assert.match(card!.whatHappened, /^Answer the open decision card first; it settles these blockers\./);
    assert.equal(card!.recommendation.kind, "none");
  });
});

void describe("chat2 Step 3: the round-end line after plan deviations", () => {
  afterEach(() => __extensionContextV1TestOnly.reset());

  const summary = "## Plan deviations\n\n- Kept the quoted-text choice.\n- Moved the check into the parser.\n";

  function raise(prepare?: (context: vscode.ExtensionContext) => void) {
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    prepare?.(context);
    const folder = makeTask(`round-end-${Math.random().toString(36).slice(2)}`, "# Plan\n- [ ] One");
    return { context, run: () => raisePlanDeviationCardsV1(folder, "impl", summary) };
  }

  /** Make the decision store's `nth` write (and every later one) fail. */
  const failFromWrite = (nth: number) => (context: vscode.ExtensionContext) => {
    const memento = context.workspaceState as unknown as { update(key: string, value: unknown): Promise<void> };
    const original = memento.update.bind(memento);
    let writes = 0;
    memento.update = (key, value) =>
      key === "workflowDecisions" && ++writes >= nth ? Promise.reject(new Error("disk full")) : original(key, value);
  };

  const resolveFirstPending = async (context: vscode.ExtensionContext): Promise<void> => {
    const store = new WorkflowDecisionStoreV1(context.workspaceState);
    const card = store.listPending()[0]!;
    await store.resolve(card.decisionId, card.options[0]!.optionId);
  };

  void it("counts the pending cards without repeating their text", async () => {
    const { run } = raise();
    assert.deepEqual(describePlanDeviationRoundEndV1("Apply Review", await run()), [
      { text: "Apply Review completed · 2 decisions below", kind: "outcome" },
    ]);
  });

  void it("counts only pending cards beside answered ones, and words the all-answered case", async () => {
    const { context, run } = raise();
    await run();
    await resolveFirstPending(context);
    assert.deepEqual(describePlanDeviationRoundEndV1("Implementation", await run()), [
      { text: "Implementation completed · 1 decision from earlier rounds still open", kind: "outcome" },
    ]);
    await resolveFirstPending(context);
    assert.deepEqual(describePlanDeviationRoundEndV1("Implementation", await run()), [
      { text: "Implementation completed; its plan deviations were already answered.", kind: "outcome" },
    ]);
  });

  void it("names every deviation without a card when posting throws on the first one", async () => {
    const { run } = raise(failFromWrite(1));
    const lines = describePlanDeviationRoundEndV1("Apply Review", await run());
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.kind, undefined, "stays a full message");
    assert.match(lines[0]!.text, /could not raise a card for 2 plan deviation\(s\)/);
    assert.match(lines[0]!.text, /quoted-text choice.*check into the parser/);
    assert.doesNotMatch(lines[0]!.text, /already answered/);
  });

  void it("keeps the card already raised when posting throws on a later one", async () => {
    const { run } = raise(failFromWrite(2));
    const lines = describePlanDeviationRoundEndV1("Apply Review", await run());
    assert.equal(lines[0]!.text, "Apply Review completed · 1 decision below");
    assert.match(lines[1]!.text, /could not raise a card for 1 plan deviation\(s\).*check into the parser/);
    assert.ok(!lines.some((line) => line.text.includes("already answered")));
  });

  void it("names every deviation when there is no extension context to post through", async () => {
    const folder = makeTask("round-end-no-context", "# Plan\n- [ ] One");
    const lines = describePlanDeviationRoundEndV1(
      "Implementation",
      await raisePlanDeviationCardsV1(folder, "impl", summary)
    );
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.text, /could not raise a card for 2 plan deviation\(s\)/);
    assert.doesNotMatch(lines[0]!.text, /already answered/);
  });
});
