/**
 * chat1 Step 2: the transcript shows conversation only. Every entry shape that bugs5's
 * `chat-v1.json` holds is covered: owner messages, questions, untyped replies and the machine status
 * lines the chat used to render as turns.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chatEntryWeightV1,
  isConversationEntryV1,
  isLegacyStatusLineV1,
  type TranscriptFilterEntryV1,
} from "../views/chatTranscriptFilterV1";

function reply(text: string, extra: Partial<TranscriptFilterEntryV1> = {}): TranscriptFilterEntryV1 {
  return { role: "assistant", text, ...extra };
}

void describe("isConversationEntryV1", () => {
  void it("always shows the owner's messages and questions", () => {
    assert.equal(isConversationEntryV1({ role: "user", text: "Progress: please look at this." }), true);
    assert.equal(isConversationEntryV1({ role: "question", text: "Started or Ended?" }), true);
    // Even a user message that happens to look like a status line.
    assert.equal(isConversationEntryV1({ role: "user", text: "Started Apply Review at 13:58." }), true);
  });

  void it("shows an untyped assistant reply", () => {
    assert.equal(isConversationEntryV1(reply("I changed the parser and ran the tests.")), true);
    assert.equal(isConversationEntryV1(reply("Here is the plan.\nProgress: 3 of 5 items are done.")), true);
  });

  void it("shows a reply that only mentions a status word mid-text", () => {
    assert.equal(isConversationEntryV1(reply("Your last Progress: update was clear, thanks.")), true);
    assert.equal(isConversationEntryV1(reply("The run Started 5 minutes ago and has not Ended.")), true);
    assert.equal(isConversationEntryV1(reply("I Recorded: nothing new today.\nSee below.")), true);
  });

  void it("shows an entry whose kind it does not know", () => {
    assert.equal(isConversationEntryV1(reply("Something new", { kind: "futureKind" })), true);
  });

  void it("hides activity and outcome entries", () => {
    assert.equal(isConversationEntryV1(reply("_Auto-starting: x (not setting-driven)._", { kind: "activity" })), false);
    assert.equal(isConversationEntryV1(reply("_Ended: Apply Review — failed_", { kind: "outcome" })), false);
  });

  void it("hides an Ended line by the operation it closes, even without a kind", () => {
    assert.equal(isConversationEntryV1(reply("anything", { endedOperationId: "op-1" })), false);
  });

  void it("never shows a decision anchor, whether or not its card is rendered", () => {
    const anchor = reply("Decision raised: x", { kind: "decision", decisionId: "d1" });
    assert.equal(isConversationEntryV1(anchor), false);
    assert.equal(chatEntryWeightV1(anchor), "anchor");
    assert.equal(chatEntryWeightV1(reply("Decision raised: x", { kind: "decision" })), "conversation");
  });

  void it("collapses every status line format saved without a kind", () => {
    for (const text of [
      "Implementation completed with plan deviation(s): **Step 2** built elsewhere. Decision card(s) raised for owner approval.",
      "Review scope: using the 3 files already tracked; the round history couldn't confirm a complete list. 2 changed files are not included.",
      "Accepted the partial scope (2 changed file(s) not reviewed). Running the review again so its score can count.",
      "Added 2 changed file(s) to this review's scope. Running the review again.",
      "Publish review passed — Commit & Push is next.",
      "Using the Publish Checks that passed at 10:00 on this code.",
      "Apply Review reported no plan deviations. Noted: nothing changed.",
      "Ticked 2 items (verified by High-Level Code Review): one; two",
      "Ticked 2 items in plan-final.md; Fast Forward's next round counts them.",
      "Reviewing High-Level Code Review again before applying fixes: the files changed. Apply Review follows this review.",
      "Reviewing High-Level Code Review again before applying fixes: a test run was counted after that review. Apply Review follows if anything is left to fix.",
      "Implementation completed with plan deviation(s): **Step 2** built elsewhere.\nAnd **Step 3** too.. 7 decisions from this round: card(s) raised for owner approval. A run that one of your answers starts waits until they are all answered, or until you choose Run now.",
      "Apply Review completed with plan deviation(s): **Step 2** built elsewhere. Decision card(s) raised for owner approval. A run that one of your answers starts waits until they are all answered, or until you choose Run now.",
      "Reviewed: 3 of 9 changed files. The rest follow.",
      "Reviewed: 34 of 34 changed files.",
      "Reviewing in 3 parts (large change set): part 1 of 3",
      "Part 2 of 3 of High-Level Code Review is reviewed; part 3 follows.",
      "The review's file list changed (two files added), so High-Level Code Review runs again.",
      "Reviewing High-Level Code Review first: the plan or task description changed after the last review, so it is stale.",
      'Recorded: "Apply 2 Reviewer-Verified Ticks and resume the task" — applying now. Ticks these 2 item(s):\n- ☐ one\n- ☐ two',
    ]) {
      assert.equal(chatEntryWeightV1(reply(text)), "status", text);
    }
  });

  void it("keeps as conversation what asks the owner to act, visible endings and near misses", () => {
    const stopped =
      "Commit & Push stopped before it started, so nothing ran. The notification above says why; choose it again when that is resolved.";
    for (const entry of [
      reply(stopped),
      reply(stopped, { kind: "activity" }),
      reply("Ticked 2 items. Fast Forward has ended; click Fast Forward to continue."),
      reply("VS Code may update Ensemble during this run, which stops it. To prevent that, turn off Auto Update for Ensemble in the Extensions view."),
      reply("Ended Apply Review — failed.", { roundId: "r1" }),
      reply("The review scope: is wider than I expected."),
      reply("I ticked 2 items in plan-final.md for you."),
      reply("Publish review passed, so I would commit."),
      reply("Reviewed: 3 of 9 changed files.py is the one to read."),
      reply("Recorded: here is what I noted.\n- Which one do you want?"),
      reply("Apply Review completed with plan deviation(s): **Step 2**. Decision card(s) raised for owner approval. Tell me which you prefer."),
    ]) {
      assert.equal(chatEntryWeightV1(entry), "conversation", entry.text);
    }
  });

  void describe("untyped status lines written before they carried a kind", () => {
    const lines = [
      "Started Re-running review — High-Level Code Review at 13:58.",
      "Started Apply Review — High-Level Code Review at 2026-11-01.",
      "Resumed Apply Review — High-Level Code Review.",
      "Progress: Apply Review — High-Level Code Review: 2 checks running · pnpm run lint (+1) · 0/12 complete.",
      "Progress: Apply Review — High-Level Code Review: starting.",
      "Ended Apply Review — High-Level Code Review — succeeded.",
      "Ended Implementation — Implementation — failed: the model returned nothing.",
      'Recorded: "Apply 2 Reviewer-Verified Ticks" — applying now. Ticks the two items.',
      "Recorded: your answer was submitted. Resuming…",
      'Dismissed "This task\'s plan checklist is flagged unreliable". Nothing was run and task.md was not changed.',
      "Dismissed “Commit Everything Together”. Nothing was run and task.md was not changed.",
      'Dismissed: "Run Publish Checks" was waiting on a run that a reload ended, so it can no longer be answered.',
      "Withdrawn: the continuation started, so this card no longer applies.",
      "Commit & Push is starting — wait here; progress appears below.",
      "Commit & Push is still starting (1.5 min).",
    ];
    for (const text of lines) {
      void it(`hides: ${text.slice(0, 60)}`, () => {
        assert.equal(isLegacyStatusLineV1(reply(text)), true);
        assert.equal(isConversationEntryV1(reply(text)), false);
      });
    }

    void it("does not hide the same text when it is typed (a typed entry is never guessed at)", () => {
      assert.equal(isConversationEntryV1(reply("Progress: Apply Review: starting.", { kind: "futureKind" })), true);
    });

    void it("does not hide a multi-line reply that starts like a status line", () => {
      assert.equal(isConversationEntryV1(reply("Progress: here is where I am.\nNext I will run the tests.")), true);
    });
  });
});
