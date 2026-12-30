import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FIX_REPLY_OPENINGS_V1 } from "../commands/openGeneralAssistant";
import { isAnswerOnlySendV1, isAssistantQuestionV1, selectTasksForQuestionV1 } from "../utils/globalAssistantQuestionV1";

const tasks = [
  { folderName: "2026-11-01_task_1", displayName: "ai1", status: "active" },
  { folderName: "2026-11-02_task_1", displayName: "ai10", status: "active" },
  { folderName: "2026-11-03_task_1", displayName: "review1", status: "paused", hasStopReason: true },
  { folderName: "2026-11-04_task_1", displayName: "idle", status: "paused" },
  { folderName: "2026-11-05_task_1", displayName: "done", status: "completed" },
  { folderName: "2026-11-06_task_1", displayName: "mine", status: "completed", isCurrent: true },
];

void describe("which tasks a Global Assistant message is about", () => {
  void it("picks the named task, by display name or folder name, ignoring case", () => {
    assert.deepStrictEqual(selectTasksForQuestionV1("Why is Review1 stopped?", [], tasks), ["2026-11-03_task_1"]);
    assert.deepStrictEqual(selectTasksForQuestionV1("look at 2026-11-05_task_1.", [], tasks), ["2026-11-05_task_1"]);
  });

  void it("keeps two similar names apart", () => {
    assert.deepStrictEqual(selectTasksForQuestionV1("is ai10 running?", [], tasks), ["2026-11-02_task_1"]);
    assert.deepStrictEqual(selectTasksForQuestionV1("is ai1 running?", [], tasks), ["2026-11-01_task_1"]);
  });

  void it("uses the task named most recently when a follow-up names none", () => {
    const conversation = ["Why is review1 stopped?", "review1 hit a limit; ai1 is fine."];
    assert.deepStrictEqual(selectTasksForQuestionV1("so what do I click?", conversation, tasks), ["2026-11-01_task_1"]);
  });

  void it("takes active, current and stuck paused tasks when nothing is named", () => {
    assert.deepStrictEqual(selectTasksForQuestionV1("is anything stuck?", [], tasks), [
      "2026-11-01_task_1",
      "2026-11-02_task_1",
      "2026-11-03_task_1",
      "2026-11-06_task_1",
    ]);
  });
});

void describe("replying to an offered fix", () => {
  const examples: Record<(typeof FIX_REPLY_OPENINGS_V1)[number], string> = {
    "turn on fallback": "turn on fallback for High-Level Code Review and retry review1",
    "turn off fallback": "turn off fallback for High-Level Code Review",
    "switch on": "switch on claude-cli:claude-opus for Implementation",
    "switch off": "switch off codex-cli:gpt-6 for Implementation",
    retry: "retry review1",
    "resume Fast Forward": "resume Fast Forward on review1",
    "open the card": "open the card review1 is waiting on",
  };

  void it("reads 'yes, do it' and every reply opening as a request", () => {
    for (const message of ["yes, do it", ...FIX_REPLY_OPENINGS_V1.map((opening) => examples[opening])]) {
      assert.strictEqual(isAssistantQuestionV1(message), false, message);
    }
  });

  void it("takes a bare 'yes' to mean the task named last in the conversation", () => {
    const conversation = ["Why is ai1 stopped?", "review1 is stopped. Reply 'retry review1'."];
    assert.deepStrictEqual(selectTasksForQuestionV1("yes", conversation, tasks), ["2026-11-03_task_1"]);
  });
});

void describe("question or request", () => {
  void it("reads questions", () => {
    for (const message of [
      "Why is review1 stopped?",
      "What do I do with this card",
      "Should I click Build the 69 open plan items",
      "Can you tell me why review1 stopped?",
      "Please check whether it is dead",
      "review1 again?",
      "Ok, so is it running or dead",
    ]) {
      assert.strictEqual(isAssistantQuestionV1(message), true, message);
    }
  });

  void it("reads an explaining verb as a question without a polite opening", () => {
    for (const message of ["Tell me why review1 stopped", "Explain why ai1 is stuck", "Check whether it is dead"]) {
      assert.strictEqual(isAssistantQuestionV1(message), true, message);
    }
    for (const message of ["Check off review1", "Show review1 as pinned"]) {
      assert.strictEqual(isAssistantQuestionV1(message), false, message);
    }
  });

  void it("makes every relayed send answer-only, requests included", () => {
    assert.strictEqual(isAnswerOnlySendV1("archive the completed tasks", true), true);
    assert.strictEqual(isAnswerOnlySendV1("archive the completed tasks", false), false);
    assert.strictEqual(isAnswerOnlySendV1("why?", false), true);
  });

  void it("reads requests", () => {
    for (const message of [
      "Can you pause review1?",
      "Could you please archive the completed tasks",
      "archive the completed tasks",
      "pause everything",
      "do it",
    ]) {
      assert.strictEqual(isAssistantQuestionV1(message), false, message);
    }
  });
});
