/**
 * A viewer's action buttons forward to the runner (viewerForwardingV1.ts);
 * in every other host the wrapper is transparent.
 */
import * as assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { configureEnsembleHostRoleForTestV1 } from "../state/hostRoleV1";
import { CHAT_HISTORY_FILENAME } from "../utils/chatHistoryConstants";
import { chatIdentityForFileV1, resolveGlobalChatTargetOrDefaultV1 } from "../utils/globalChatTargetV1";
import { normalizePath } from "../utils/taskRoot";
import { deactivateNotificationRouter, initNotificationRouter } from "../utils/notificationRouter";
import {
  configureViewerCommandForwarderV1,
  decodeRelayedCommandArgV1,
  forwardInViewerV1,
  forwardToRunnerV1,
  VIEWER_DECISION_EFFECT_COMMANDS_V1,
  RELAYABLE_COMMAND_IDS_V1,
  taskFolderPathFromCommandArgV1,
  isTasklessRelayCommandV1,
  planRelayedInvocationV1,
  sendGlobalAssistantFromViewerV1,
  VIEWER_ASSISTANT_NOT_DELIVERED_V1,
  VIEWER_ASSISTANT_STILL_WORKING_V1,
} from "../services/viewerForwardingV1";

void describe("viewerForwardingV1", () => {
  afterEach(() => {
    configureEnsembleHostRoleForTestV1(undefined);
    configureViewerCommandForwarderV1(undefined);
  });

  void it("is transparent in a standalone or runner host: the real handler runs with its arguments", () => {
    for (const role of ["standalone", "runner"] as const) {
      configureEnsembleHostRoleForTestV1(role);
      const seen: unknown[] = [];
      const wrapped = forwardInViewerV1("vs-code-ai-helper.runReviewWithAI", (arg?: { taskFolderPath?: string }) => {
        seen.push(arg);
        return "ran";
      });
      assert.equal(wrapped({ taskFolderPath: "/w/.ensemble/t1" }), "ran");
      assert.deepEqual(seen, [{ taskFolderPath: "/w/.ensemble/t1" }]);
    }
  });

  void it("in a viewer host the handler never runs: the command id and its task go to the forwarder", async () => {
    configureEnsembleHostRoleForTestV1("viewer");
    const forwarded: Array<[string, string | undefined]> = [];
    configureViewerCommandForwarderV1((commandId, taskFolderPath) => {
      forwarded.push([commandId, taskFolderPath]);
      return Promise.resolve({ ok: true });
    });
    let ran = false;
    const wrapped = forwardInViewerV1("vs-code-ai-helper.runReviewWithAI", (_arg?: unknown) => {
      ran = true;
    });
    // A tree row's argument shape.
    await wrapped({ task: { folderUri: { fsPath: "/w/.ensemble/t1" } } });
    // A bare (command palette) invocation: the forwarder falls back to the current task.
    await wrapped(undefined);
    assert.equal(ran, false);
    assert.deepEqual(forwarded, [
      ["vs-code-ai-helper.runReviewWithAI", "/w/.ensemble/t1"],
      ["vs-code-ai-helper.runReviewWithAI", undefined],
    ]);
  });

  void it("forwards Recover Last AI Response with the current task to the runner", async () => {
    configureEnsembleHostRoleForTestV1("viewer");
    const forwarded: Array<[string, string | undefined]> = [];
    configureViewerCommandForwarderV1((commandId, taskFolderPath) => {
      forwarded.push([commandId, taskFolderPath]);
      return Promise.resolve({ ok: true });
    });
    let ranInViewer = false;
    const wrapped = forwardInViewerV1(
      "vs-code-ai-helper.recoverLastAiResponse",
      (_arg?: { readonly taskFolderPath?: string }) => { ranInViewer = true; }
    );
    await wrapped({ taskFolderPath: "/w/.ensemble/current-task" });
    assert.equal(ranInViewer, false);
    assert.deepEqual(forwarded, [[
      "vs-code-ai-helper.recoverLastAiResponse",
      "/w/.ensemble/current-task",
    ]]);
  });

  void it("reads the task from every argument shape the workflow's commands receive", () => {
    assert.equal(taskFolderPathFromCommandArgV1({ task: { folderUri: { fsPath: "/a" } } }), "/a");
    assert.equal(taskFolderPathFromCommandArgV1({ taskFolderPath: "/b" }), "/b");
    assert.equal(taskFolderPathFromCommandArgV1({ canonicalId: "/c" }), "/c");
    for (const junk of [undefined, null, "x", 7, {}, { task: {} }, { taskFolderPath: "" }]) {
      assert.equal(taskFolderPathFromCommandArgV1(junk), undefined);
    }
  });

  void it("forwards one invocation directly, with the extra command argument (a chat send)", async () => {
    // With no runner connection it REPORTS and resolves false — it must never
    // reject, since a rejection from a webview handler is VS Code's raw
    // "Error running command" toast.
    const warnings: string[] = [];
    initNotificationRouter({ addEntry: (message) => void warnings.push(message) });
    try {
      assert.deepEqual(await forwardToRunnerV1("vs-code-ai-helper.chatWithStage", "/t"), { ok: false });
      assert.match(warnings[0] ?? "", /no connection to the runner/);
    } finally {
      deactivateNotificationRouter();
    }
    const forwarded: unknown[] = [];
    configureViewerCommandForwarderV1((commandId, taskFolderPath, commandArg) => {
      forwarded.push([commandId, taskFolderPath, commandArg]);
      return Promise.resolve({ ok: true });
    });
    assert.deepEqual(await forwardToRunnerV1("vs-code-ai-helper.chatWithStage", "/t", { stage: "plan", message: "why?" }), { ok: true });
    assert.deepEqual(forwarded, [["vs-code-ai-helper.chatWithStage", "/t", { stage: "plan", message: "why?" }]]);
    await assert.rejects(forwardToRunnerV1("vs-code-ai-helper.commitAndPushTask", "/t"), /RELAYABLE_COMMAND_IDS_V1/);
  });

  void it("only the fields a relayed command defines cross the boundary", () => {
    // The runner used to spread this straight into the command argument, so a
    // relay writer could set internal provenance fields.
    assert.deepEqual(
      decodeRelayedCommandArgV1("vs-code-ai-helper.chatWithStage", {
        message: "why?",
        stage: "impl-low-review",
        taskName: "Spacing",
        automationDispatch: true,
        admissionHandoffTokenV1: "stolen",
        task: { folderUri: { fsPath: "/elsewhere" } },
      }),
      { message: "why?", stage: "impl-low-review", taskName: "Spacing" }
    );
    // bugs2 finding 8: a viewer's send identity crosses the boundary — and only
    // when it is a well-formed 128-bit hex id.
    assert.deepEqual(
      decodeRelayedCommandArgV1("vs-code-ai-helper.chatWithStage", {
        message: "why?",
        sendId: "0123456789abcdef0123456789abcdef",
      }),
      { message: "why?", sendId: "0123456789abcdef0123456789abcdef" }
    );
    assert.deepEqual(
      decodeRelayedCommandArgV1("vs-code-ai-helper.chatWithStage", { message: "why?", sendId: "../../etc/passwd" }),
      { message: "why?" }
    );
    assert.deepEqual(decodeRelayedCommandArgV1("vs-code-ai-helper.chatWithStage", { stage: "not-a-stage", message: "" }), {});
    assert.deepEqual(
      decodeRelayedCommandArgV1("vs-code-ai-helper.runImplementationWithAI", { automationDispatch: true, message: "x" }),
      {},
      "every other command takes nothing but its task"
    );
    for (const junk of [undefined, null, "x", 7, []]) {
      assert.deepEqual(decodeRelayedCommandArgV1("vs-code-ai-helper.chatWithStage", junk), {});
    }
  });

  void it("the commit message command is relayable, carries only safe files and leaves the runner's task alone", () => {
    const write = "vs-code-ai-helper.writeCommitMessage";
    assert.ok(RELAYABLE_COMMAND_IDS_V1.has(write));
    assert.equal(RELAYABLE_COMMAND_IDS_V1.has("vs-code-ai-helper.commitAndPushTask"), false);
    assert.deepEqual(
      decodeRelayedCommandArgV1(write, {
        files: [
          "src/a.ts",
          "src/[...slug].tsx",
          "",
          ".",
          "./",
          "./.",
          "*.ts",
          "src/*",
          "/etc/passwd",
          "C:\\secrets",
          "\\\\server\\share",
          "../outside",
          "src/../../outside",
          "-n",
          ":(top)",
          "a".repeat(1025),
          7,
        ],
        automationDispatch: true,
      }),
      { files: ["src/a.ts", "src/[...slug].tsx"] }
    );
    // An over-long list is dropped whole, never shortened.
    assert.deepEqual(decodeRelayedCommandArgV1(write, { files: new Array<string>(501).fill("src/a.ts") }), {});
    assert.equal(
      (decodeRelayedCommandArgV1(write, { files: new Array<string>(500).fill("src/a.ts") }).files as string[]).length,
      500
    );
    const planned = planRelayedInvocationV1(write, "/w/.ensemble/t1", { files: ["src/a.ts"] });
    assert.equal(planned.currentTask, undefined, "the runner's current task must not change");
    assert.deepEqual(planned.commandArg, {
      files: ["src/a.ts"],
      taskFolderPath: "/w/.ensemble/t1",
      canonicalId: "/w/.ensemble/t1",
    });
  });

  void it("Commit & Push is not relayable, and its decision effect runs where the user is", () => {
    assert.equal(RELAYABLE_COMMAND_IDS_V1.has("vs-code-ai-helper.commitAndPushTask"), false);
    assert.equal(VIEWER_DECISION_EFFECT_COMMANDS_V1.has("vs-code-ai-helper.commitAndPushTask"), true);
    assert.equal(VIEWER_DECISION_EFFECT_COMMANDS_V1.has("vs-code-ai-helper.openAiModels"), true);
    assert.equal(
      VIEWER_DECISION_EFFECT_COMMANDS_V1.has("vs-code-ai-helper.resumeAndApplyCurrentStageAction"),
      false,
      "workflow work stays on the runner"
    );
  });

  void it("forwardInViewerV1 preserves forwarder boolean result and returns false when disconnected or indeterminate", async () => {
    configureEnsembleHostRoleForTestV1("viewer");
    const warnings: string[] = [];
    initNotificationRouter({ addEntry: (message) => void warnings.push(message) });
    try {
      const wrapped = forwardInViewerV1(
        "vs-code-ai-helper.runReviewWithAI",
        (_arg?: { taskFolderPath?: string }) => "ran"
      );
      // Disconnected: returns false
      assert.equal(await wrapped({ taskFolderPath: "/w/.ensemble/t1" }), false);
      assert.match(warnings[0] ?? "", /no connection to the runner/);

      // Connected with ok: true -> returns true
      configureViewerCommandForwarderV1(() => Promise.resolve({ ok: true }));
      assert.equal(await wrapped({ taskFolderPath: "/w/.ensemble/t1" }), true);

      // Connected with ok: false -> returns false
      configureViewerCommandForwarderV1(() => Promise.resolve({ ok: false }));
      assert.equal(await wrapped({ taskFolderPath: "/w/.ensemble/t1" }), false);

      // Connected with indeterminate: true -> returns false
      configureViewerCommandForwarderV1(() => Promise.resolve({ ok: true, indeterminate: true }));
      assert.equal(await wrapped({ taskFolderPath: "/w/.ensemble/t1" }), false);
    } finally {
      deactivateNotificationRouter();
    }
  });

  void it("refuses to wrap a command the runner would not run", () => {
    assert.throws(() => forwardInViewerV1("workbench.action.terminal.sendSequence", () => undefined), /RELAYABLE_COMMAND_IDS_V1/);
    assert.ok(RELAYABLE_COMMAND_IDS_V1.has("vs-code-ai-helper.runReviewWithAI"));
    assert.ok(RELAYABLE_COMMAND_IDS_V1.has("vs-code-ai-helper.recoverLastAiResponse"));
    assert.equal(RELAYABLE_COMMAND_IDS_V1.has("vs-code-ai-helper.commitAndPushTask"), false, "it confirms with a modal nobody can click on the runner");
  });
});

void describe("viewerForwardingV1: Global Assistant sends", () => {
  afterEach(() => {
    configureEnsembleHostRoleForTestV1(undefined);
    configureViewerCommandForwarderV1(undefined);
  });

  const command = "vs-code-ai-helper.globalAssistantSend";

  void it("reports a chat file the runner wrote under the identity the viewer's panel holds", async () => {
    const root = path.join(os.tmpdir(), "ensemble-viewer-chat", ".ensemble");
    const panel = await resolveGlobalChatTargetOrDefaultV1(root);
    assert.deepEqual(chatIdentityForFileV1(path.join(panel.taskFolderPath, CHAT_HISTORY_FILENAME)), {
      taskFolderPath: panel.taskFolderPath,
      canonicalId: panel.canonicalId,
    });
    const task = normalizePath(path.join(root, "t1"));
    assert.deepEqual(chatIdentityForFileV1(path.join(task, CHAT_HISTORY_FILENAME)), { taskFolderPath: task, canonicalId: task });
  });

  void it("lets only the message cross", () => {
    assert.ok(RELAYABLE_COMMAND_IDS_V1.has(command));
    assert.deepEqual(
      decodeRelayedCommandArgV1(command, { message: "why?", answerOnly: false, relayed: false, taskFolderPath: "/x" }),
      { message: "why?" }
    );
  });

  void it("is run without a task, leaves the runner's current task alone and is marked relayed by the runner", () => {
    assert.ok(isTasklessRelayCommandV1(command));
    assert.deepEqual(planRelayedInvocationV1(command, "/w/.ensemble/t1", { message: "why?", answerOnly: false }), {
      commandArg: { message: "why?", relayed: true },
    });
    assert.deepEqual(planRelayedInvocationV1("vs-code-ai-helper.runReviewWithAI", "/t", {}), {
      currentTask: "/t",
      commandArg: { taskFolderPath: "/t", canonicalId: "/t" },
    });
  });

  void it("writes one viewer line for a silent runner or an unfinished reply, and none once delivered", async () => {
    const run = async (result: { ok: boolean; indeterminate?: boolean }): Promise<string[]> => {
      const seen: unknown[] = [];
      configureViewerCommandForwarderV1((commandId, taskFolderPath, commandArg) => {
        seen.push([commandId, taskFolderPath, commandArg]);
        return Promise.resolve(result);
      });
      const lines: string[] = [];
      await sendGlobalAssistantFromViewerV1("why?", (line) => {
        lines.push(line);
        return Promise.resolve();
      });
      assert.deepEqual(seen, [[command, undefined, { message: "why?" }]]);
      return lines;
    };
    assert.deepEqual(await run({ ok: true }), []);
    assert.deepEqual(await run({ ok: false }), [VIEWER_ASSISTANT_NOT_DELIVERED_V1]);
    assert.deepEqual(await run({ ok: false, indeterminate: true }), [VIEWER_ASSISTANT_STILL_WORKING_V1]);
  });
});
