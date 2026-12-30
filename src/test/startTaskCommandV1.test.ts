import * as assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  currentNotificationTaskContextV1,
  recordRaisedNoticeV1,
  runWithNotificationTaskContextV1,
} from "../utils/notificationTaskContextV1";
import { recordStageActionRefusalReasonV1 } from "../utils/stageActionRefusalV1";
import { startTaskCommandV1, type StartTaskCommandResultV1 } from "../utils/startTaskCommandV1";
import { taskOperations, type TaskOperationHandle } from "../utils/taskOperations";
import { installFixHarnessV1, type FixHarnessV1 } from "./fixActionHarnessV1";

let h: FixHarnessV1;
let folder: string;
let count = 0;

beforeEach(() => {
  h = installFixHarnessV1();
  folder = h.makeTask({ taskFolder: `start-${++count}`, status: "active" }).taskFolderPath;
});
afterEach(() => h.restore());

const open = (label = "Review", kind?: "resume-task"): TaskOperationHandle =>
  taskOperations.begin(folder, { label, taskName: "stub", ...(kind ? { kind } : {}) })!;

const start = (run: () => Promise<unknown>, resumesTask = false): Promise<StartTaskCommandResultV1> =>
  startTaskCommandV1({ taskFolderPath: folder, run, resumesTask, waitMs: 30 });

/** A command that never returns on its own. */
const never = (): Promise<never> => new Promise(() => {});

/** A command that does its work at once and returns. */
const immediately = (work: () => void): (() => Promise<void>) => () => {
  work();
  return Promise.resolve();
};

void describe("saying whether a command started", () => {
  void it("says started, on which model, as soon as the operation reports one", async () => {
    let handle: TaskOperationHandle;
    const result = await start(() => {
      handle = open();
      handle.setModel!("claude-cli:claude-opus");
      return never();
    });
    taskOperations.end(handle!);
    assert.strictEqual(result.started, true);
    assert.match(result.message, /^Started on .*opus/i);
  });

  void it("says the model is only tried first when a backup may take over", async () => {
    for (const mayTakeOver of [true, false]) {
      const asked: string[] = [];
      let handle: TaskOperationHandle;
      const result = await startTaskCommandV1({
        taskFolderPath: folder,
        waitMs: 30,
        mayFallBack: (modelId) => {
          asked.push(modelId);
          return mayTakeOver;
        },
        run: () => {
          handle = open();
          handle.setModel!("claude-cli:claude-opus");
          return never();
        },
      });
      taskOperations.end(handle!);
      assert.deepStrictEqual(asked, ["claude-cli:claude-opus"]);
      assert.match(
        result.message,
        mayTakeOver
          ? /^Started: .*opus.* is tried first, and a backup takes over if it is out of usage\.$/i
          : /^Started on .*opus.*\.$/i
      );
    }
  });

  void it("says it is still checking when no model ran within the wait", async () => {
    let handle: TaskOperationHandle;
    const result = await start(() => {
      handle = open();
      return never();
    });
    taskOperations.end(handle!);
    assert.strictEqual(result.started, true);
    assert.match(result.message, /still doing its first checks/);
  });

  void it("says it is waiting for an answer rather than checking", async () => {
    let handle: TaskOperationHandle;
    const result = await start(() => {
      handle = open();
      handle.setWaitingForUser(true);
      return never();
    });
    taskOperations.end(handle!);
    assert.strictEqual(result.started, true);
    assert.match(result.message, /waiting for your answer/);
  });

  void it("starts the command outside the caller's notification context", async () => {
    let name: string | undefined;
    await runWithNotificationTaskContextV1("Global Assistant", "assistant", () =>
      start(() =>
        runWithNotificationTaskContextV1("review1", folder, () => {
          name = currentNotificationTaskContextV1()?.taskName;
          return Promise.resolve();
        })
      )
    );
    assert.strictEqual(name, "review1");
  });

  for (const [state, pattern] of [
    ["refused", /^Not started: the plan is missing\.$/],
    ["failed", /^Not started: it failed before any model ran: the plan is missing\.$/],
    ["cancelled", /^Not started: it was cancelled\.$/],
    ["succeeded", /^It ended without running a model: the plan is missing\.$/],
  ] as const) {
    void it(`reports an operation that ended as ${state} before a model`, async () => {
      const result = await start(immediately(() => taskOperations.end(open(), state, "the plan is missing")));
      assert.strictEqual(result.started, false);
      assert.match(result.message, pattern);
    });
  }

  void it("reads the reason from the command's notices, or says none was given", async () => {
    const noticed = await start(
      immediately(() => {
        taskOperations.end(open(), "refused");
        // What the notification router does for every warning and error.
        recordRaisedNoticeV1("No model is set");
      })
    );
    assert.match(noticed.message, /Not started: No model is set\./);
    const silent = await start(immediately(() => taskOperations.end(open(), "refused")));
    assert.strictEqual(silent.message, "Not started: no reason was given.");
  });

  void it("reports a command that threw", async () => {
    const result = await start(() => Promise.reject(new Error("disk full")));
    assert.strictEqual(result.message, "Not started: it failed before any model ran: disk full.");
  });

  void it("reports a command that ended without opening an operation, with the recorded refusal", async () => {
    const result = await start(immediately(() => recordStageActionRefusalReasonV1(folder, "the task is busy")));
    assert.strictEqual(result.message, "Not started: the task is busy.");
  });

  void it("says not started yet when nothing has opened and the command is still going", async () => {
    const result = await start(never);
    assert.strictEqual(result.started, false);
    assert.match(result.message, /^Not started yet/);
  });

  void it("ignores the short Resume Task step, and says when the task is left active with nothing running", async () => {
    const result = await start(immediately(() => taskOperations.end(open("Resume Task", "resume-task"))), true);
    assert.strictEqual(
      result.message,
      "Not started: no reason was given. The task was resumed and is now active with nothing running."
    );
  });

  void it("doesn't call a task active when the resuming command pauses it again after the operation ended", async () => {
    const task = h.makeTask({ taskFolder: `start-${++count}`, status: "active" });
    folder = task.taskFolderPath;
    const result = await start(async () => {
      taskOperations.end(open(), "refused", "the plan is missing");
      await new Promise((resolve) => setImmediate(resolve));
      h.writeProgress(task, { status: "paused" });
    }, true);
    assert.strictEqual(result.message, "Not started: the plan is missing.");
  });

  void it("catches a failure that arrives after the start was reported", async () => {
    let fail: (error: Error) => void = () => {};
    let handle: TaskOperationHandle;
    const result = await start(() => {
      handle = open();
      handle.setModel!("claude-cli:claude-opus");
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    });
    const warn = console.warn;
    const warned: unknown[] = [];
    console.warn = (...args: unknown[]) => warned.push(args);
    try {
      fail(new Error("later"));
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      console.warn = warn;
      taskOperations.end(handle!);
    }
    assert.strictEqual(result.started, true);
    assert.strictEqual(warned.length, 1);
  });
});
