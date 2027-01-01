import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import * as vscode from "vscode";
import { renderPromptTemplate } from "../utils/promptTemplates";
import { meetsAutoAdvanceThreshold, parseReadiness } from "../utils/reviewReadiness";
import { REVIEW_RUBRIC_BLOCKER_SCORE_CAP } from "../utils/reviewRouting";

const PROMPTS_DIR = path.resolve(__dirname, "../../resources/prompts");
const RUBRIC_PLACEHOLDER = "{{reviewScoringRubric}}";

/** All ten review templates that must share the scoring rubric. */
const REVIEW_TEMPLATES = [
  "review-plan-high.md",
  "review-plan-low.md",
  "review-plan-high-rereview.md",
  "review-plan-low-rereview.md",
  "review-impl-high.md",
  "review-impl-low.md",
  "review-impl-high-rereview.md",
  "review-impl-low-rereview.md",
  "review-publish.md",
  "review-publish-rereview.md",
];

const IMPLEMENTATION_REVIEW_TEMPLATES = [
  "review-impl-high.md",
  "review-impl-low.md",
  "review-impl-high-rereview.md",
  "review-impl-low-rereview.md",
];

const PLAN_REVIEW_TEMPLATES = [
  "review-plan-high.md",
  "review-plan-low.md",
  "review-plan-high-rereview.md",
  "review-plan-low-rereview.md",
];

const PUBLISH_REVIEW_TEMPLATES = ["review-publish.md", "review-publish-rereview.md"];

void describe("review scoring rubric", () => {
  const workspace = vscode.workspace as unknown as {
    fs: { readFile: (uri: vscode.Uri) => Promise<Uint8Array> };
  };
  let originalReadFile: (uri: vscode.Uri) => Promise<Uint8Array>;

  before(() => {
    // The stub vscode's workspace.fs.readFile is notImplemented; back it with
    // the real filesystem so renderPromptTemplate reads the actual templates.
    originalReadFile = workspace.fs.readFile;
    workspace.fs.readFile = (uri: vscode.Uri): Promise<Uint8Array> =>
      fs.promises.readFile(uri.fsPath);
  });

  after(() => {
    workspace.fs.readFile = originalReadFile;
  });

  const extensionUri = vscode.Uri.file(path.resolve(__dirname, "../.."));
  const rubricText = fs
    .readFileSync(path.join(PROMPTS_DIR, "review-scoring-rubric.md"), "utf8")
    .trim();

  void describe("template placeholders", () => {
    for (const templateFile of REVIEW_TEMPLATES) {
      void it(`${templateFile} contains the shared rubric placeholder`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.ok(
          raw.includes(RUBRIC_PLACEHOLDER),
          `${templateFile} is missing ${RUBRIC_PLACEHOLDER}`
        );
      });

      void it(`${templateFile} has no conflicting local score definition`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        // Inline band definitions like "8-10 = ready to proceed" must live
        // only in the shared fragment.
        assert.doesNotMatch(raw, /8\s*-\s*10\s*=/);
        assert.doesNotMatch(raw, /5\s*-\s*7\s*=/);
        assert.doesNotMatch(raw, /0\s*-\s*4\s*=/);
        assert.doesNotMatch(raw, /needs minor changes/i);
      });
    }
  });

  void describe("implementation plan-contract prompts", () => {
    for (const templateFile of IMPLEMENTATION_REVIEW_TEMPLATES) {
      void it(`${templateFile} rejects unapproved material plan deviations`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /unapproved (?:reduction|substitute)/i);
        assert.match(raw, /Material plan deviations/);
        assert.match(raw, /acceptance criteria/i);
      });
    }

    void it("gives an implementation-review fix both the approved plan and implementation notes", async () => {
      const rendered = await renderPromptTemplate(
        extensionUri,
        "apply-impl-review-code.md",
        {
          contextPack: "CONTEXT PACK",
          approvedPlan: "APPROVED PLAN",
          implementation: "IMPLEMENTATION NOTES",
          review: "IMPLEMENTATION REVIEW",
        }
      );

      assert.match(rendered, /## Approved Plan \(plan\.md\)/);
      assert.match(rendered, /## Implementation Notes \(plan-final\.md\)/);
      assert.ok(rendered.includes("APPROVED PLAN"));
      assert.ok(rendered.includes("IMPLEMENTATION NOTES"));
      assert.ok(rendered.includes("IMPLEMENTATION REVIEW"));
      assert.ok(!rendered.includes("{{approvedPlan}}"));
      assert.ok(!rendered.includes("{{implementation}}"));
    });
  });

  void describe("review prompt behavior contracts", () => {
    void it("sweeps the whole plan for owner facts and round-assigned checks in every plan review", () => {
      for (const templateFile of PLAN_REVIEW_TEMPLATES) {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /Whole-plan owner\/toolchain sweep:.*inspect the entire plan in this same review/s);
        assert.match(raw, /move those build\/test\/live-CLI steps to the Publish Checks hand-off or Owner checks/);
      }
      assert.match(rubricText, /Whole-plan owner\/toolchain sweep:/);
    });

    void it("keeps owner hand-offs owed without treating their pending checks as blockers", () => {
      for (const templateFile of [...IMPLEMENTATION_REVIEW_TEMPLATES, ...PUBLISH_REVIEW_TEMPLATES]) {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /excluded five-element owner check/);
        assert.match(raw, /list it in the verdict as owed by the owner/);
        assert.match(raw, /An exclusion that hides unfinished round work remains a completion blocker/);
      }
    });

    void it("requires the final response to be the review and start with Readiness in every review prompt", () => {
      for (const templateFile of REVIEW_TEMPLATES) {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /final response must be the review itself and begin with the required `Readiness: N\/10` line/);
        assert.match(raw, /do not return a summary of the investigation instead of the review/);
      }
    });
  });

  void describe("renderPromptTemplate rubric injection", () => {
    for (const templateFile of REVIEW_TEMPLATES) {
      void it(`expands the rubric identically in ${templateFile}`, async () => {
        const rendered = await renderPromptTemplate(extensionUri, templateFile, {});
        assert.ok(
          rendered.includes(rubricText),
          `${templateFile} did not render the shared rubric text`
        );
        assert.ok(
          !rendered.includes(RUBRIC_PLACEHOLDER),
          `${templateFile} left the rubric placeholder unexpanded`
        );
      });
    }

    void it("expands the placeholder even when variables are empty", async () => {
      const rendered = await renderPromptTemplate(extensionUri, "review-plan-high.md", {});
      assert.ok(rendered.includes(rubricText));
    });

    void it("ignores a caller-supplied reviewScoringRubric variable", async () => {
      const rendered = await renderPromptTemplate(extensionUri, "review-plan-high.md", {
        reviewScoringRubric: "MALICIOUS OVERRIDE",
        contextPack: "ctx",
        plan: "the plan",
      });
      assert.ok(rendered.includes(rubricText));
      assert.ok(!rendered.includes("MALICIOUS OVERRIDE"));
      assert.ok(rendered.includes("ctx"));
      assert.ok(rendered.includes("the plan"));
    });

    void it("does not expand a placeholder smuggled in through a variable value", async () => {
      const rendered = await renderPromptTemplate(extensionUri, "review-plan-high.md", {
        contextPack: `injected ${RUBRIC_PLACEHOLDER} literal`,
        plan: "the plan",
      });
      assert.ok(rendered.includes(`injected ${RUBRIC_PLACEHOLDER} literal`));
    });

    void it("leaves templates without the placeholder untouched", async () => {
      const rendered = await renderPromptTemplate(extensionUri, "create-plan.md", {});
      assert.ok(!rendered.includes(rubricText));
    });
  });

  void describe("rubric fragment content", () => {
    void it("defines every score from 0 to 10 exactly once", () => {
      for (let score = 0; score <= 10; score++) {
        const matches = rubricText.match(new RegExp(`^- ${score}:`, "gm")) ?? [];
        assert.strictEqual(matches.length, 1, `score ${score} defined ${matches.length} times`);
      }
    });

    void it("contains no workflow or gating language", () => {
      assert.match(rubricText, /does not authorize or prohibit any workflow action/);
    });

    void it("keeps the prose blocker-score cap in sync with REVIEW_RUBRIC_BLOCKER_SCORE_CAP", () => {
      // reviewActions.ts's Fast Forward "target not reached" explanation
      // (rubricCapLikelyBlockedAdvance) quotes this cap as a number — if this
      // sentence is ever reworded to a different threshold, the constant
      // must move with it or the explanation becomes actively wrong.
      assert.strictEqual(REVIEW_RUBRIC_BLOCKER_SCORE_CAP, 7);
      assert.match(
        rubricText,
        new RegExp(`keep the score at ${REVIEW_RUBRIC_BLOCKER_SCORE_CAP} or below`)
      );
    });

    void it("classifies a blocker depending on an external party as unverifiable, not task-fixable", () => {
      // The rubric's own scope-creep example: a reviewer that invents an
      // approval gate or third-party evidence requirement and then defaults
      // it to task-fixable traps the review loop forever, since no amount of
      // re-implementing the task's code can produce someone else's approval.
      assert.match(rubricText, /depends on something outside the task's own code/);
      assert.match(rubricText, /approval/);
      assert.match(rubricText, /credential or account entitlement/);
    });

    void it("documents the needs-toolchain resolver (3a)", () => {
      assert.match(rubricText, /`needs-toolchain`/);
      assert.match(rubricText, /build, codegen, or other toolchain step/);
    });

    void it("tells a reviewer to classify a declined removal as environmental, not task-fixable (RC2 item 7)", () => {
      // Otherwise the reviewer keeps re-raising the SAME removal the
      // implementer already declined under rule 7, and neither side can
      // ever resolve it (RC2 item 7's reported defect).
      assert.match(rubricText, /declined: needs a human decision/);
      assert.match(rubricText, /is `environmental` here too, not `task-fixable`/);
      assert.match(rubricText, /## Task Description/);
    });
  });

  // RC4 item 4: evidence only the owner can gather is an owner decision.
  void describe("owner evidence is an owner decision (RC4 item 4)", () => {
    const planTemplates = [
      "review-plan-high.md",
      "review-plan-low.md",
      "review-plan-high-rereview.md",
      "review-plan-low-rereview.md",
    ];
    for (const templateFile of [...planTemplates, ...IMPLEMENTATION_REVIEW_TEMPLATES]) {
      void it(`${templateFile} files missing owner evidence as an environmental "Owner evidence needed" blocker`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /Owner evidence needed/);
        assert.match(raw, /\[environmental\]/);
      });
    }
    for (const templateFile of planTemplates) {
      void it(`${templateFile} never blocks on an excluded "Verified by Publish Checks" item (RC10 item 2)`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /Verified by Publish Checks/);
        assert.match(raw, /never file a blocker because such an item is excluded/);
        assert.match(raw, /claims a run the selected command does not cover/);
        assert.match(raw, /rests on an unconfirmed setting/);
        assert.match(raw, /single-folder/);
      });
    }
    void it("the rubric classifies owner evidence as environmental, not needs-toolchain", () => {
      assert.match(rubricText, /Owner evidence needed:/);
    });
    for (const templateFile of IMPLEMENTATION_REVIEW_TEMPLATES) {
      void it(`${templateFile} files a narrowing as an environmental "Narrowing needs an owner decision" blocker`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /Narrowing needs an owner decision/);
        assert.match(raw, /never `task-fixable`/);
      });
    }
    void it("the rubric classifies a plan-item narrowing as an environmental owner decision", () => {
      assert.match(rubricText, /Narrowing needs an owner decision:/);
    });
    void it("create-plan.md still carries no rubric", () => {
      const raw = fs.readFileSync(path.join(PROMPTS_DIR, "create-plan.md"), "utf8");
      assert.doesNotMatch(raw, /\{\{reviewScoringRubric\}\}/);
    });
  });

  void describe("staged-plan scoring exception mirrored into low-level review (4a)", () => {
    for (const templateFile of ["review-impl-low.md", "review-impl-low-rereview.md"]) {
      void it(`${templateFile} scores staged plans by executable-order progress, not raw completeness`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /executable order/);
        // Item 10: not-yet-reached items are not defects in what landed, but
        // they are still named in ONE completion blocker.
        assert.match(raw, /not defects in the code that landed/);
        assert.match(raw, /exactly ONE `- \[completion\] \[task-fixable\]` blocker/);
      });
    }
  });

  void describe("off-track verdict must name its cause (4c)", () => {
    for (const templateFile of ["review-impl-high.md", "review-impl-high-rereview.md"]) {
      void it(`${templateFile} requires an "off track" verdict to name the cause inline`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /must name the actual cause inline/);
      });
    }
  });

  void describe("plan reviews can demand restructuring, not just more detail (4d)", () => {
    for (const templateFile of ["review-plan-low.md", "review-plan-high.md"]) {
      void it(`${templateFile} offers a blocking "needs restructuring" verdict`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /needs restructuring/);
        assert.match(raw, /wrong shape/);
      });
    }
  });

  void describe("implementation claims are structurally checkable (4b)", () => {
    for (const templateFile of ["run-implementation.md", "apply-impl-review-code.md"]) {
      void it(`${templateFile} requires a per-plan-item checklist with evidence`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /## Plan Item Checklist/);
        assert.match(raw, /done \/ deferred \/ not reached/);
      });
    }
  });

  // RC2 item 7, Step 27/30: a removal named in the owner's own `## Task
  // Description` (not the AI-drafted sections, and not the plan) is the
  // owner's approval; a plan step or review alone is not. Both templates must
  // say so, and must tell a declining round how to record it so the next
  // review can recognize the decline instead of re-raising it as task-fixable.
  void describe("owner-approved removals (RC2 item 7)", () => {
    for (const templateFile of ["run-implementation.md", "apply-impl-review-code.md"]) {
      void it(`${templateFile} treats the owner's Task Description as approval for a named removal, and a plan step alone as not`, () => {
        const raw = fs.readFileSync(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(raw, /## Task Description/);
        assert.match(raw, /IS the owner's approval/);
        assert.match(raw, /is NOT approval on its own/);
        assert.match(raw, /declined: needs a human decision/);
        assert.match(raw, /## Remaining Blockers/);
      });
    }
  });

  void describe("parseReadiness", () => {
    void it("parses every score 0-10 into its numeric score and label", () => {
      for (let score = 0; score <= 10; score++) {
        const result = parseReadiness(`Readiness: ${score}/10\nBody`);
        assert.strictEqual(result.score, score);
        assert.strictEqual(result.label, `${score}/10`);
      }
    });

    void it("parses a one-decimal score (staged-plan reviews)", () => {
      const result = parseReadiness("Readiness: 3.1/10\nBody");
      assert.strictEqual(result.score, 3.1);
      assert.strictEqual(result.label, "3.1/10");
    });

    void it("normalizes to one decimal and clamps to [0,10]", () => {
      assert.strictEqual(parseReadiness("Readiness: 3.14/10").score, 3.1);
      assert.strictEqual(parseReadiness("Readiness: 9.75/10").score, 9.8);
      // A completed staged review may write the decimal perfect form.
      assert.strictEqual(parseReadiness("Readiness: 10.0/10").score, 10);
      assert.strictEqual(parseReadiness("Readiness: 10.0/10").label, "10/10");
    });

    void it("still returns null when no readiness line is present", () => {
      assert.strictEqual(parseReadiness("No score here").score, null);
    });

    void describe("tolerated grammar forms", () => {
      void it("accepts arbitrary preamble before the canonical line", () => {
        const result = parseReadiness("Some intro text.\nMore prose.\nReadiness: 6/10\nBody");
        assert.strictEqual(result.score, 6);
        assert.strictEqual(result.label, "6/10");
      });

      void it("accepts Markdown-bold-wrapped readiness (deepseek-v4-flash@xhigh, 2026-08-14)", () => {
        const result = parseReadiness("**Readiness: 4/10**\nBody");
        assert.strictEqual(result.score, 4);
        assert.strictEqual(result.label, "4/10");
      });

      void it("accepts a Markdown heading prefix", () => {
        const result = parseReadiness("### Readiness: 7/10\nBody");
        assert.strictEqual(result.score, 7);
        assert.strictEqual(result.label, "7/10");
      });

      void it("accepts the legacy 'Overall readiness N/10' phrasing", () => {
        const result = parseReadiness("Overall readiness 5/10 based on analysis");
        assert.strictEqual(result.score, 5);
        assert.strictEqual(result.label, "5/10");
      });

      void it("accepts the legacy phrasing case-insensitively", () => {
        const result = parseReadiness("OVERALL READINESS 8/10");
        assert.strictEqual(result.score, 8);
      });
    });

    void describe("rejected/ambiguous forms", () => {
      void it("rejects a bare 'Readiness' with no score at all", () => {
        assert.strictEqual(parseReadiness("Readiness: unknown\nBody").score, null);
      });

      void it("rejects an out-of-range score (11/10 is not a valid N)", () => {
        assert.strictEqual(parseReadiness("Readiness: 11/10\nBody").score, null);
      });

      void it("rejects a score out of /10 (e.g. N/5)", () => {
        assert.strictEqual(parseReadiness("Readiness: 4/5\nBody").score, null);
      });

      void it("a missing Readiness line is null, never a silently-assumed score", () => {
        const withoutReadiness = "## Summary\nEverything looks fine, ship it.";
        assert.strictEqual(parseReadiness(withoutReadiness).score, null);
        assert.strictEqual(parseReadiness(withoutReadiness).label, "no score");
      });
    });
  });

  void describe("unbuilt plan steps are one completion blocker (post-1.0 item 10)", () => {
    void it("every implementation review template files ONE [completion] [task-fixable] blocker for steps that are not built", async () => {
      for (const templateFile of IMPLEMENTATION_REVIEW_TEMPLATES) {
        const source = await fs.promises.readFile(path.join(PROMPTS_DIR, templateFile), "utf8");
        assert.match(source, /exactly ONE `- \[completion\] \[task-fixable\]` blocker/, templateFile);
        assert.match(source, /not built/, templateFile);
        assert.match(source, /built but not ticked/, templateFile);
        assert.match(source, /Ensemble holds the stage instead of advancing/, templateFile);
        assert.doesNotMatch(source, /must not hold the score down/, templateFile);
      }
    });

    void it("the shared rubric says the unbuilt-steps blocker keeps the score at 7 or below and built-but-unticked is never a blocker", async () => {
      const rubric = await fs.promises.readFile(path.join(PROMPTS_DIR, "review-scoring-rubric.md"), "utf8");
      assert.match(rubric, /not built \(as opposed to built but not ticked\) are filed as one `\[completion\]` blocker/);
      assert.match(rubric, /keeps the score at 7 or below/);
      assert.match(rubric, /Built-but-unticked items are never a blocker/);
    });
  });

  void describe("meetsAutoAdvanceThreshold", () => {
    void it("advances on a score equal to a low threshold", () => {
      assert.strictEqual(meetsAutoAdvanceThreshold(4, 4), true);
      assert.strictEqual(meetsAutoAdvanceThreshold(5, 5), true);
    });

    void it("advances on any score at or above the threshold", () => {
      assert.strictEqual(meetsAutoAdvanceThreshold(10, 4), true);
      assert.strictEqual(meetsAutoAdvanceThreshold(7, 5), true);
    });

    void it("does not advance below the threshold", () => {
      assert.strictEqual(meetsAutoAdvanceThreshold(3, 4), false);
      assert.strictEqual(meetsAutoAdvanceThreshold(4, 5), false);
      assert.strictEqual(meetsAutoAdvanceThreshold(9, 10), false);
    });

    void it("never advances on an unparseable score", () => {
      assert.strictEqual(meetsAutoAdvanceThreshold(null, 1), false);
    });
  });
});
