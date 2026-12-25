/**
 * Stage-owner surfacing of an exhausted provider chain (plan Part 3,
 * 2026-08-13 finding 4): round 018 of "more workflow bugs" left a 60-byte
 * `Status: unavailable (providerModeUnavailable)` run file, no provider
 * named, task still `active` — indistinguishable from a round still
 * thinking. These tests pin the two halves of the fix at the stage-owner
 * layer:
 *
 *  - `pauseTaskForExhaustedChainV1`: the task is set `paused` with a
 *    `pausedReason` naming the stage and the exhausted chain, and
 *    `updatedAt` is bumped (the durable state now says WHY nothing runs);
 *  - `writeReviewRunLogV1`: the run record is enriched with the exhausted
 *    chain and per-candidate reasons instead of the bare status line;
 *  - `updateTaskStatus`/`pauseTaskWithReason`: the reason survives only
 *    while the task is paused — resuming retires it.
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vscode from "vscode";

import {
  pauseTaskForExhaustedChainV1,
  runReviewWithAI,
  writeReviewRunLogV1,
} from "../commands/reviewActions";
import { resumeAndRerunReviewV1 } from "../commands/resumeTask";
import { TaskInventory } from "../state/taskInventory";
import { CurrentTaskStore } from "../utils/currentTaskStore";
import { DISCLAIMER_VERSION } from "../legal/disclaimerVersion";
import { copyPromptResources } from "./helpers/copyPromptResources";
import {
  clearQuotaParkV1,
  pauseTaskWithReason,
  updateTaskStatus,
} from "../utils/taskProgressTransforms";
import { QuotaParkRecordV1 } from "../types/taskProgress";
import {
  initNotificationRouter,
  deactivateNotificationRouter,
} from "../utils/notificationRouter";
import { StatusTreeProvider } from "../views/statusView";
import { ChatViewProvider } from "../views/chatView";
import { decodeTaskProgressTextV1 } from "../services/taskProgressDecoderV1";
import { TaskProgress } from "../types/taskProgress";
import { ProviderChainExhaustionV1 } from "../types/taskActionOutcomeV1";
import { __extensionContextV1TestOnly } from "../utils/extensionContextV1";
import { WorkflowDecisionStoreV1 } from "../state/workflowDecisionStoreV1";
import { ActionCorrelationV1, allocateHex128IdV1 } from "../types/actionCorrelationV1";
import { describeModelWithProviderV1 } from "../runners/providers";
import { __testOnly as modelSelectionTestOnly } from "../utils/modelSelection";

/* eslint-disable @typescript-eslint/no-var-requires */
const runnerRegistryModule = require("../runners/runnerRegistry") as Record<string, unknown>;
const promptTemplatesModule = require("../utils/promptTemplates") as Record<string, unknown>;
const runLogModule = require("../utils/runLog") as Record<string, unknown>;
const contextPackModule = require("../utils/contextPack") as Record<string, unknown>;
/* eslint-enable @typescript-eslint/no-var-requires */

function fakeCompletedCorrelation(): ActionCorrelationV1 {
  return {
    taskBindingId: allocateHex128IdV1(),
    chatDocumentId: allocateHex128IdV1(),
    actionKey: "review.v1",
    operationId: allocateHex128IdV1(),
    attemptId: allocateHex128IdV1(),
  };
}

const REAL_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-chain-exhaustion-"));

/** The round-018 configuration: three candidates, none acquirable. */
const EXHAUSTION: ProviderChainExhaustionV1 = {
  stage: "impl-high-review",
  candidates: [
    {
      storedModelId: "cline-cli:kimi-k3",
      providerLabel: "Cline CLI",
      runnerId: "cline-cli",
      reason: "the CLI is not installed",
    },
    {
      storedModelId: "kimi-cli:k3",
      providerLabel: "Kimi CLI",
      runnerId: "kimi-cli",
      reason: "authentication failure: not logged in",
    },
  ],
};

function makeTaskFolder(name: string): { folderPath: string; folderUri: vscode.Uri } {
  const folderPath = path.join(REAL_ROOT, "plans", name);
  fs.mkdirSync(folderPath, { recursive: true });
  const progress: TaskProgress = {
    taskFolder: name,
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ownership: {
      metaRoot: path.join(REAL_ROOT, "plans"),
      projectRoot: REAL_ROOT,
      workspaceRoot: REAL_ROOT,
      boundAt: "2026-01-01T00:00:00.000Z",
    },
  };
  fs.writeFileSync(
    path.join(folderPath, "task-progress.json"),
    JSON.stringify(progress, null, 2),
    "utf8"
  );
  return { folderPath, folderUri: vscode.Uri.file(folderPath) };
}

function installFsBridge(): { restore: () => void } {
  const target = vscode.workspace.fs as unknown as Record<string, unknown>;
  const orig = { ...target };
  target.readFile = (uri: vscode.Uri): Promise<Uint8Array> =>
    fs.promises.readFile(uri.fsPath).then((buf) => new Uint8Array(buf));
  target.writeFile = async (uri: vscode.Uri, content: Uint8Array): Promise<void> => {
    await fs.promises.mkdir(path.dirname(uri.fsPath), { recursive: true });
    await fs.promises.writeFile(uri.fsPath, content);
  };
  target.rename = async (
    source: vscode.Uri,
    dest: vscode.Uri,
    _options?: { overwrite?: boolean }
  ): Promise<void> => {
    await fs.promises.rm(dest.fsPath, { force: true });
    await fs.promises.rename(source.fsPath, dest.fsPath);
  };
  target.delete = (uri: vscode.Uri): Promise<void> =>
    fs.promises.rm(uri.fsPath, { force: true, recursive: true });
  target.createDirectory = (uri: vscode.Uri): Promise<void> =>
    fs.promises.mkdir(uri.fsPath, { recursive: true }).then(() => undefined);
  target.readDirectory = async (uri: vscode.Uri): Promise<[string, number][]> => {
    const entries = await fs.promises.readdir(uri.fsPath, { withFileTypes: true });
    return entries.map((entry) => [entry.name, entry.isDirectory() ? 2 : 1]);
  };
  target.stat = async (
    uri: vscode.Uri
  ): Promise<{ type: number; size: number; ctime: number; mtime: number }> => {
    const stat = await fs.promises.stat(uri.fsPath);
    return {
      type: stat.isDirectory() ? 2 : 1,
      size: stat.size,
      ctime: stat.ctimeMs,
      mtime: stat.mtimeMs,
    };
  };
  return {
    restore: (): void => {
      for (const key of [
        "readFile",
        "writeFile",
        "rename",
        "delete",
        "createDirectory",
        "readDirectory",
        "stat",
      ]) {
        target[key] = orig[key];
      }
    },
  };
}

function readProgress(folderPath: string): TaskProgress {
  const text = fs.readFileSync(path.join(folderPath, "task-progress.json"), "utf8");
  const decoded = decodeTaskProgressTextV1(text, {
    expectedTaskFolder: path.basename(folderPath),
  });
  assert.ok(
    decoded.ok,
    `persisted task-progress.json must strict-decode: ${decoded.ok ? "" : decoded.reason}`
  );
  return decoded.decoded.progress;
}

async function withHarness(run: () => Promise<void>): Promise<void> {
  const provider = new StatusTreeProvider();
  initNotificationRouter(provider);
  const fsBridge = installFsBridge();
  try {
    await run();
  } finally {
    fsBridge.restore();
    provider.dispose();
    deactivateNotificationRouter();
  }
}

const ISO_TIMESTAMP = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** Every piece of a decision card's text that a person reads. */
function cardText(decision: ReturnType<WorkflowDecisionStoreV1["listPending"]>[number]): string {
  return [
    decision.whatHappened,
    decision.whyUserNeeded,
    ...decision.options.flatMap((option) => [option.label, option.consequence]),
    decision.recommendation.reasoning,
    decision.gating?.detail,
  ].join("\n");
}

function makeExtensionContext(): vscode.ExtensionContext {
  const backing = new Map<string, unknown>();
  const memento = {
    keys: (): readonly string[] => [...backing.keys()],
    get: <T>(key: string, defaultValue?: T): T | undefined =>
      backing.has(key) ? (backing.get(key) as T) : defaultValue,
    update: (key: string, value: unknown): Thenable<void> => {
      if (value === undefined) { backing.delete(key); } else { backing.set(key, value); }
      return Promise.resolve();
    },
  };
  return {
    subscriptions: [] as vscode.Disposable[],
    extensionUri: vscode.Uri.file(REAL_ROOT),
    workspaceState: memento,
    globalState: memento,
  } as unknown as vscode.ExtensionContext;
}

/** A chain exhausted because the primary candidate hit a quota block. */
const QUOTA_EXHAUSTION: ProviderChainExhaustionV1 = {
  stage: "impl-high-review",
  candidates: [
    {
      storedModelId: "claude-cli:sonnet",
      providerLabel: "Claude Code",
      runnerId: "claude-cli",
      reason: "You've hit your session limit · resets 12:10am (Asia/Jerusalem)",
    },
    {
      storedModelId: "kimi-cli:k3",
      providerLabel: "Kimi CLI",
      runnerId: "kimi-cli",
      reason: "authentication failure: not logged in",
    },
  ],
};

/** A chain where EVERY candidate was quota-blocked — a pure deferral, not exhaustion. */
const ALL_QUOTA_EXHAUSTION: ProviderChainExhaustionV1 = {
  stage: "impl-high-review",
  candidates: [
    {
      storedModelId: "claude-cli:sonnet",
      providerLabel: "Claude Code",
      runnerId: "claude-cli",
      reason: "You've hit your session limit · resets 12:10am (Asia/Jerusalem)",
      deferredFailureKind: "quota",
    },
    {
      storedModelId: "kimi-cli:k3",
      providerLabel: "Kimi CLI",
      runnerId: "kimi-cli",
      reason: "You've hit your usage limit. Try again at 4:12 PM.",
      deferredFailureKind: "quota",
    },
  ],
};

/**
 * 2026-09-15 post-freeze findings, item 4, requirement 4: a chain where TWO
 * ranked candidates were both quota-blocked, with different reset times, and
 * the first-ranked one (Claude Code) is NOT the one that reopens soonest —
 * proves the park record names the earliest reset across the whole chain,
 * not merely the first quota-shaped candidate encountered in ranked order.
 * Relative-duration phrasing ("resets in Nh") is used rather than clock-time
 * phrasing so the ordering between the two candidates' resolved reset
 * instants (`now + duration`) is invariant to the real wall-clock time the
 * test happens to run at — the ordering between two `now`-relative durations
 * never flips depending on `now`, unlike two fixed clock times.
 */
const MULTI_QUOTA_EXHAUSTION: ProviderChainExhaustionV1 = {
  stage: "impl-high-review",
  candidates: [
    {
      storedModelId: "claude-cli:sonnet",
      providerLabel: "Claude Code",
      runnerId: "claude-cli",
      reason: "You've hit your session limit, resets in 5h",
    },
    {
      storedModelId: "codex-cli:gpt-5.6-sol",
      providerLabel: "OpenAI Codex",
      runnerId: "codex-cli",
      reason: "You've hit your usage limit, resets in 1h",
    },
  ],
};

void describe("provider chain exhaustion (stage owner)", () => {
  void it("pauses the task with a reason naming the stage and exhausted chain, bumping updatedAt", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_pause");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.match(
      persisted.pausedReason ?? "",
      /No configured provider for impl-high-review is available/
    );
    assert.match(persisted.pausedReason ?? "", /Cline CLI → Kimi CLI/);
    assert.notEqual(
      persisted.updatedAt,
      "2026-01-01T00:00:00.000Z",
      "updatedAt must be bumped so the task stops presenting as freshly active"
    );
  });

  void it("names every model the chain tried, why each failed, and where to change the list in one message", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_names_each_model");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", MULTI_QUOTA_EXHAUSTION, "candidatesExhausted");
    });

    const reason = readProgress(folderPath).pausedReason ?? "";
    for (const candidate of MULTI_QUOTA_EXHAUSTION.candidates) {
      assert.ok(
        reason.includes(`${describeModelWithProviderV1(candidate.storedModelId)} — ${candidate.reason}`),
        `the message must name ${candidate.storedModelId} and its reason`
      );
    }
    assert.match(reason, /Change the model in AI Models/);
    assert.doesNotMatch(reason, /See the run log/);
  });

  void it("records a durable quotaParkRecord when a candidate's reason was a quota block", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_quota_park");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", QUOTA_EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.ok(persisted.quotaParkRecord, "expected a quotaParkRecord to be persisted");
    assert.equal(persisted.quotaParkRecord?.modelId, "claude-cli:sonnet");
    assert.equal(persisted.quotaParkRecord?.providerId, "claude-cli");
    assert.equal(persisted.quotaParkRecord?.failureKind, "quota");
    assert.ok(
      persisted.quotaParkRecord?.resetAt,
      "the 12:10am reset phrase should have parsed to a resetAt"
    );
  });

  void it("picks the EARLIEST reset across multiple quota-blocked candidates, not merely the first ranked one", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_multi_quota_earliest");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", MULTI_QUOTA_EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.ok(persisted.quotaParkRecord, "expected a quotaParkRecord to be persisted");
    assert.equal(
      persisted.quotaParkRecord?.providerId,
      "codex-cli",
      "the SECOND-ranked candidate reopens sooner (1h vs 5h) and must be the one parked on"
    );
    assert.equal(persisted.quotaParkRecord?.modelId, "codex-cli:gpt-5.6-sol");
  });

  void it("leaves quotaParkRecord unset when no candidate's reason was quota/entitlement-shaped", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_no_quota_park");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.equal(persisted.quotaParkRecord, undefined);
  });

  void it("reports a captured HTTP 402 as payment required without inventing a reset or park", async () => {
    const paymentOnly: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [{
        storedModelId: "opencode-cli:opencode/glm-5.3-flash",
        providerLabel: "OpenCode Zen",
        runnerId: "opencode-cli",
        reason: "HTTP 402: Upstream request failed: Insufficient account funds",
      }],
    };
    const { folderPath, folderUri } = makeTaskFolder("exhausted_payment_402");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    modelSelectionTestOnly.setModelSelectionTestOverrides({
      getAvailableCopilotModels: () => Promise.resolve([]),
      cliCommandExists: () => Promise.resolve(true),
      getDiscoveredCliModels: (def) => Promise.resolve(def.id === "opencode-cli"
        ? [{ model: "opencode/glm-5.3-flash-free", name: "GLM Flash Free" }]
        : []),
    });
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", paymentOnly, "candidatesExhausted");
      });
      const progress = readProgress(folderPath);
      assert.equal(progress.quotaParkRecord, undefined);
      assert.match(progress.pausedReason ?? "", /HTTP 402 payment required/);
      assert.match(progress.pausedReason ?? "", /opencode-cli:opencode\/glm-5.3-flash/);
      assert.match(progress.pausedReason ?? "", /add credits or choose a free model/i);
      assert.match(progress.pausedReason ?? "", /choose opencode-cli:opencode\/glm-5\.3-flash-free for the free model/i);
      assert.doesNotMatch(progress.pausedReason ?? "", /reset|parked until/i);
    } finally {
      modelSelectionTestOnly.clearModelSelectionTestOverrides();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("keeps payment guidance separate from a backup quota reset in a mixed chain", async () => {
    const chain: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [
        { storedModelId: "opencode-cli:opencode/glm-5.3-flash", providerLabel: "OpenCode Zen", runnerId: "opencode-cli", reason: "HTTP 402: Insufficient account funds" },
        { storedModelId: "copilot:kimi-k3", providerLabel: "Copilot", runnerId: "copilot", reason: "ChatQuotaExceeded: resets September 1, 2099 at 3:00 AM" },
      ],
    };
    const { folderPath, folderUri } = makeTaskFolder("exhausted_mixed_payment_quota");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", chain, "candidatesExhausted");
      });
      const progress = readProgress(folderPath);
      assert.equal(progress.quotaParkRecord?.providerId, "copilot", "only the quota backup supplies the park");
      assert.equal(progress.quotaParkRecord?.modelId, "copilot:kimi-k3");
      assert.match(progress.pausedReason ?? "", /HTTP 402 payment required/);
      assert.match(progress.pausedReason ?? "", /add credits or choose a free model/i);
      const backupReset = new Date(2099, 8, 1, 3, 0).toLocaleString();
      assert.ok(progress.pausedReason?.includes(`resets ${backupReset}`), progress.pausedReason);
      assert.doesNotMatch(progress.pausedReason ?? "", ISO_TIMESTAMP);
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("prefers a candidate's typed deferredFailureKind/deferredResetAt over re-classifying its reason text", async () => {
    // 2026-09-15 post-freeze findings, item 4: `enrichChainExhaustionWithAttemptOutcomesV1`
    // stamps `deferredFailureKind`/`deferredResetAt` at the point a candidate's
    // failure detail is known. This fixture's `reason` text alone (plain
    // "temporarily unavailable" wording) would NOT classify as quota under
    // `classifyFailure`, proving the typed field — not a re-parse of `reason`
    // — is what drives the park decision.
    const TYPED_DEFERRED_EXHAUSTION: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [
        {
          storedModelId: "claude-cli:sonnet",
          providerLabel: "Claude Code",
          runnerId: "claude-cli",
          reason: "invoked, but the request failed - some other text",
          deferredFailureKind: "quota",
          deferredResetAt: "2099-01-01T00:00:00.000Z",
        },
      ],
    };
    const { folderPath, folderUri } = makeTaskFolder("exhausted_typed_deferred");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", TYPED_DEFERRED_EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.ok(persisted.quotaParkRecord, "the typed deferredFailureKind must drive the park decision");
    assert.equal(persisted.quotaParkRecord?.failureKind, "quota");
    assert.equal(persisted.quotaParkRecord?.resetAt, "2099-01-01T00:00:00.000Z");
    assert.equal(persisted.quotaParkRecord?.modelId, "claude-cli:sonnet");
  });

  void it("leads with the highest-ranked candidate's failure and reads the backup's displayed reset", async () => {
    const chainWithBackupQuota: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [
        { storedModelId: "codex-cli:gpt-5.6-sol", providerLabel: "OpenAI Codex", runnerId: "codex-cli", reason: "cliExit.1: exited 1; stderr 662 byte(s)" },
        { storedModelId: "copilot:kimi-k3", providerLabel: "Copilot", runnerId: "copilot", reason: "ChatQuotaExceeded: quota exhausted, resets September 1, 2099 at 3:00 AM" },
      ],
    };
    const { folderUri } = makeTaskFolder("exhausted_primary_leads");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", chainWithBackupQuota, "candidatesExhausted");
      });
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .find((d) => d.decisionKey === "providerChainExhausted");
      assert.ok(decision);
      assert.match(decision.whatHappened, /highest-ranked model, OpenAI Codex, failed: cliExit/);
      assert.match(decision.whatHappened, /Lower-ranked backups were already unavailable: Copilot/);
      assert.ok(decision.options.some((o) => o.optionId === "wait"), "a parsed reset must offer Wait");
      assert.equal(decision.recommendation.kind, "none");
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("keeps a quota-blocked primary as the headline when a backup resets sooner", async () => {
    const backupReset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const primaryReset = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const chain: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [
        {
          storedModelId: "codex-cli:gpt-6.1-sol",
          providerLabel: "OpenAI Codex",
          runnerId: "codex-cli",
          reason: "usage limit reached",
          deferredFailureKind: "quota",
          deferredResetAt: primaryReset,
        },
        {
          storedModelId: "copilot:kimi-k3",
          providerLabel: "Copilot",
          runnerId: "copilot",
          reason: "ChatQuotaExceeded: quota exhausted",
          deferredFailureKind: "quota",
          deferredResetAt: backupReset,
        },
      ],
    };
    const { folderUri } = makeTaskFolder("exhausted_primary_quota_leads");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", chain, "candidatesExhausted");
      });
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .find((d) => d.decisionKey === "providerChainExhausted");
      assert.ok(decision);
      assert.match(decision.whatHappened, /highest-ranked model, OpenAI Codex, was blocked by a quota/);
      assert.doesNotMatch(decision.whatHappened, /Lower-ranked backups were already unavailable: OpenAI Codex/);
      assert.match(decision.whatHappened, /Lower-ranked backups were already unavailable: Copilot/);
      assert.equal(decision.recommendation.kind, "option");
      assert.equal(decision.recommendation.optionId, "wait");
      assert.ok(
        decision.options
          .find((option) => option.optionId === "wait")
          ?.consequence.includes(new Date(backupReset).toLocaleString())
      );
      assert.doesNotMatch(cardText(decision), ISO_TIMESTAMP);
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  // The chain recorded in .ensemble/2026-12-24_task_1/runs/020-review-v1-publish.md.
  const claudeOnly = {
    storedModelId: "claude-cli:claude-sonnet-5-6@high",
    providerLabel: "Claude Code",
    runnerId: "claude-cli",
    reason:
      "invoked, but the request failed - cliExit.1: Claude Code CLI failed: You've hit your 5-hour limit · resets 2:30am (Asia/Jerusalem)",
  } as const;
  const antigravityBackup = {
    storedModelId: "antigravity-cli:claude-sonnet-5-5-high",
    providerLabel: "Antigravity CLI",
    runnerId: "antigravity-cli",
    reason:
      "invoked, but the request failed - cliExit.3: Antigravity CLI failed: error: Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 138h21m54s.",
  } as const;

  const postedCard = async (name: string, candidates: ProviderChainExhaustionV1["candidates"]) => {
    const { folderPath, folderUri } = makeTaskFolder(name);
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "publish", { stage: "publish", candidates }, "candidatesDeferred");
      });
      const decision = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .find((d) => d.decisionKey === "providerChainExhausted");
      assert.ok(decision);
      return { decision, progress: readProgress(folderPath) };
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  };

  for (const [label, candidates] of [
    ["with Antigravity's 138-hour limit behind it", [claudeOnly, antigravityBackup]],
    ["with only Claude configured", [claudeOnly]],
  ] as const) {
    void it(`recommends waiting for Claude's 02:30 reset ${label}`, async (t) => {
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-24T23:05:00.000Z") });
      const { decision } = await postedCard(`exhausted_claude_limit_${candidates.length}`, candidates);
      assert.equal(decision.recommendation.kind, "option");
      assert.equal(decision.recommendation.optionId, "wait");
      const wait = decision.options[0];
      assert.equal(wait?.optionId, "wait", "the recommended option is listed first");
      assert.equal(wait?.effect.kind, "command");
      if (wait?.effect.kind === "command") {
        assert.equal((wait.effect.args?.[0] as { resetAtIso?: string }).resetAtIso, "2026-12-25T00:30:00.000Z");
      }
      assert.ok(wait?.consequence.includes(new Date("2026-12-25T00:30:00.000Z").toLocaleString()));
      assert.doesNotMatch(cardText(decision), ISO_TIMESTAMP);
    });
  }

  void it("parks a weekly limit without a reset time, and offers no 'Wait for reset'", async () => {
    const { decision, progress } = await postedCard("exhausted_claude_weekly", [
      {
        ...claudeOnly,
        reason: "invoked, but the request failed - cliExit.1: Claude Code CLI failed: You've hit your weekly limit",
      },
    ]);
    assert.equal(progress.quotaParkRecord?.failureKind, "quota");
    assert.equal(progress.quotaParkRecord?.resetAt, undefined);
    assert.ok(!decision.options.some((option) => option.optionId === "wait"));
  });

  void it("posts a WorkflowDecisionV1 enumerating retry/adjust/stay with a 'no basis' recommendation when nothing is quota-shaped", async () => {
    const { folderUri } = makeTaskFolder("exhausted_decision_no_quota");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", EXHAUSTION);
      });
      const store = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = store
        .listPending(folderUri.fsPath)
        .find((d) => d.decisionKey === "providerChainExhausted");
      assert.ok(decision, "a decision must be posted");
      const optionIds = decision.options.map((o) => o.optionId);
      assert.deepEqual(
        optionIds.sort(),
        ["adjustSettings", "retry", "stay"].sort(),
        "no quotaParkRecord means no 'wait' option should be offered"
      );
      for (const option of decision.options) {
        assert.ok(option.consequence.length > 0, `option "${option.optionId}" must state its consequence`);
      }
      assert.equal(
        decision.recommendation.kind,
        "none",
        "no quota/entitlement signal means the system has no basis to recommend one option over another"
      );
      // Opening AI Models does not itself resume or continue automation.
      const adjustSettings = decision.options.find((o) => o.optionId === "adjustSettings");
      assert.ok(adjustSettings, "expected an adjustSettings option");
      assert.equal(adjustSettings?.label, "Change the model in AI Models");
      assert.equal(adjustSettings?.resumeKind, "unpause");
      assert.deepEqual(adjustSettings?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openAiModels",
        args: ["impl-high-review"],
      });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  for (const [optionId, expected] of [["retry", "vs-code-ai-helper.resumeAndRerunReview"], ["wait", undefined]] as const) {
    void it(`'Change the model' keeps the usage-limit card, the pause and the retry, and '${optionId}' still works`, async () => {
      const { folderUri } = makeTaskFolder(`exhausted_change_model_${optionId}`);
      const context = makeExtensionContext();
      __extensionContextV1TestOnly.set(context);
      const commands = vscode.commands as unknown as Record<string, unknown>;
      const original = commands.executeCommand;
      const ran: string[] = [];
      let chat: ChatViewProvider | undefined;
      try {
        await withHarness(async () => {
          await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", QUOTA_EXHAUSTION);
        });
        chat = new ChatViewProvider(context.workspaceState);
        const card = chat.workflowDecisionStore
          .listPending(folderUri.fsPath)
          .find((d) => d.decisionKey === "providerChainExhausted");
        assert.ok(card);
        commands.executeCommand = (id: string): Promise<unknown> => {
          ran.push(id);
          return Promise.resolve(undefined);
        };
        const progressPath = path.join(folderUri.fsPath, "task-progress.json");
        const before = fs.readFileSync(progressPath, "utf8");
        await chat.resolveWorkflowDecision(card.decisionId, "adjustSettings");
        assert.equal(chat.workflowDecisionStore.get(card.decisionId)?.state, "pending");
        assert.equal(fs.readFileSync(progressPath, "utf8"), before, "pause and scheduled retry are unchanged");
        await chat.resolveWorkflowDecision(card.decisionId, optionId);
        assert.notEqual(chat.workflowDecisionStore.get(card.decisionId)?.state, "pending");
        if (expected) assert.ok(ran.includes(expected), JSON.stringify(ran));
      } finally {
        commands.executeCommand = original;
        chat?.dispose();
        __extensionContextV1TestOnly.reset();
      }
    });
  }

  void it("'Retry now' starts the review with the model saved after the card was raised", async () => {
    const stage = "impl-high-review";
    const { folderPath, folderUri } = makeTaskFolder("exhausted_retry_new_model");
    fs.writeFileSync(path.join(folderPath, "task.md"), "# Task\n\nDo the thing.\n");
    fs.writeFileSync(path.join(folderPath, "plan.md"), "# Plan\n\n1. Do the thing.\n");
    fs.writeFileSync(path.join(folderPath, "plan-final.md"), "# Implementation\n\nDone.\n");
    fs.writeFileSync(
      path.join(folderPath, "impl-summary.md"),
      "## Files Changed\n\n- `a.ts`\n\n## Verification\n\n- ok\n"
    );
    fs.writeFileSync(path.join(REAL_ROOT, "a.ts"), "export {};\n");
    const progressPath = path.join(folderPath, "task-progress.json");
    const progress = JSON.parse(fs.readFileSync(progressPath, "utf8")) as TaskProgress;
    fs.writeFileSync(progressPath, JSON.stringify({ ...progress, implReviewFiles: ["a.ts"] }, null, 2));
    copyPromptResources(REAL_ROOT);

    const context = makeExtensionContext();
    await context.workspaceState.update(`aiHelper.consent.v${DISCLAIMER_VERSION}`, {
      acceptedAt: "2026-01-01T00:00:00.000Z",
      version: DISCLAIMER_VERSION,
    });
    __extensionContextV1TestOnly.set(context);

    const config = (vscode.workspace as unknown as { _configOverrides: Map<string, unknown> })._configOverrides;
    const saveModel = (primary: string): void => {
      config.set("modelSettings", { [stage]: { primary } });
    };
    const task = {
      canonicalId: folderPath,
      taskFolderPath: folderPath,
      folderName: path.basename(folderPath),
      sourceScopeKey: folderPath,
      get progress(): TaskProgress {
        return readProgress(folderPath);
      },
    };
    const inventory = Object.create(TaskInventory.prototype) as TaskInventory;
    Object.assign(inventory, {
      refresh: (): Promise<void> => Promise.resolve(),
      getTasks: () => [task],
      getTaskById: () => task,
      getTaskByPath: () => task,
      getVisibleTaskForSuppressedId: () => undefined,
      getVisibleTaskForSuppressedPath: () => undefined,
    });
    const currentStore = Object.create(CurrentTaskStore.prototype) as CurrentTaskStore;
    Object.assign(currentStore, {
      get: () => undefined,
      set: () => Promise.resolve(),
      clear: () => Promise.resolve(),
    });

    const startedWith: (string | undefined)[] = [];
    const commands = vscode.commands as unknown as Record<string, unknown>;
    const workspace = vscode.workspace as unknown as Record<string, unknown>;
    const originalCommand = commands.executeCommand;
    const originalFolders = workspace.workspaceFolders;
    const originals: [Record<string, unknown>, string, unknown][] = [];
    const patch = (module: Record<string, unknown>, name: string, replacement: unknown): void => {
      originals.push([module, name, module[name]]);
      module[name] = replacement;
    };
    patch(runnerRegistryModule, "preflightStageChainAvailabilityV1", () => Promise.resolve({ kind: "dispatchable" }));
    patch(
      runnerRegistryModule,
      "createV1RunnerSelectionOpener",
      (options: { resolveStagePrimaryModel: (s: string) => { modelId: string | undefined } }) => () => ({
        reserveNext: () => {
          startedWith.push(options.resolveStagePrimaryModel(stage).modelId);
          return { kind: "noneRemaining", code: "providerModeUnavailable" };
        },
      })
    );
    patch(promptTemplatesModule, "renderPromptTemplate", () => Promise.resolve("stub prompt"));
    patch(runLogModule, "writeRunLog", () => Promise.resolve(undefined));
    patch(contextPackModule, "writeContextPack", () =>
      Promise.resolve(vscode.Uri.file(path.join(folderPath, "task.md"))));
    workspace.workspaceFolders = [{ uri: vscode.Uri.file(REAL_ROOT), name: "root", index: 0 }];

    let chat: ChatViewProvider | undefined;
    try {
      saveModel("claude-cli:sonnet");
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, stage, QUOTA_EXHAUSTION);
        chat = new ChatViewProvider(context.workspaceState);
        const card = chat.workflowDecisionStore
          .listPending(folderUri.fsPath)
          .find((d) => d.decisionKey === "providerChainExhausted");
        assert.ok(card);
        commands.executeCommand = (id: string, arg?: unknown): Promise<unknown> => {
          if (id === "vs-code-ai-helper.openAiModels") {
            saveModel("codex-cli:gpt-5.6-sol");
          } else if (id === "vs-code-ai-helper.resumeAndRerunReview") {
            return resumeAndRerunReviewV1(inventory, currentStore, arg as { taskFolderPath: string });
          } else if (id === "vs-code-ai-helper.runReviewWithAI") {
            return runReviewWithAI(vscode.Uri.file(REAL_ROOT), context, arg as { taskFolderPath: string });
          }
          return Promise.resolve(undefined);
        };
        await chat.resolveWorkflowDecision(card.decisionId, "adjustSettings");
        await chat.resolveWorkflowDecision(card.decisionId, "retry");
      });
      assert.deepEqual(startedWith, ["codex-cli:gpt-5.6-sol"]);
    } finally {
      commands.executeCommand = originalCommand;
      workspace.workspaceFolders = originalFolders;
      for (const [module, name, original] of originals.reverse()) { module[name] = original; }
      config.delete("modelSettings");
      chat?.dispose();
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("offers stage-specific AI Models recovery for an exhausted Antigravity model-not-found chain", async () => {
    const { folderUri } = makeTaskFolder("exhausted_antigravity_model_not_found");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    const missingModel = "antigravity-cli:gemini-retired-model";
    const exhaustion: ProviderChainExhaustionV1 = {
      stage: "impl-high-review",
      candidates: [{
        storedModelId: missingModel,
        providerLabel: "Antigravity CLI",
        runnerId: "antigravity-cli",
        reason: `${missingModel} was not found for this account or CLI version (NOT_FOUND 404)`,
        deferredFailureKind: "model-entitlement",
      }],
    };
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", exhaustion, "candidatesExhausted");
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", exhaustion, "candidatesExhausted");
      });
      const decisions = new WorkflowDecisionStoreV1(context.workspaceState)
        .listPending(folderUri.fsPath)
        .filter((d) => d.decisionKey === "providerChainExhausted");
      assert.equal(decisions.length, 1, "repeated terminal reporting updates one recovery card");
      const decision = decisions[0];
      assert.ok(decision);
      assert.match(decision.whatHappened, /gemini-retired-model/);
      assert.match(decision.whatHappened, /NOT_FOUND 404/);
      assert.match(decision.whatHappened, /not found for this account or CLI version/);
      assert.match(decision.whatHappened, /AI Models/);
      assert.deepEqual(decision.options.map((option) => option.optionId), ["adjustSettings", "retry", "stay"]);
      assert.equal(decision.recommendation.kind === "option" ? decision.recommendation.optionId : undefined, "adjustSettings");
      const settings = decision.options[0];
      assert.ok(settings);
      assert.equal(settings.label, "Change the model in AI Models");
      assert.match(settings.consequence, /does not|opens AI Models/i);
      assert.deepEqual(settings.effect, {
        kind: "command",
        command: "vs-code-ai-helper.openAiModels",
        args: ["impl-high-review"],
      });
      assert.deepEqual(decision.options[1]?.effect, {
        kind: "command",
        command: "vs-code-ai-helper.resumeAndRerunReview",
        args: [{ taskFolderPath: folderUri.fsPath }],
      });
      assert.deepEqual(decision.options[2]?.effect, { kind: "doNothing" });
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("posts a WorkflowDecisionV1 that recommends 'wait' when the quota reset is imminent", async () => {
    const { folderUri } = makeTaskFolder("exhausted_decision_quota_wait");
    const context = makeExtensionContext();
    __extensionContextV1TestOnly.set(context);
    try {
      await withHarness(async () => {
        await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", QUOTA_EXHAUSTION);
      });
      const store = new WorkflowDecisionStoreV1(context.workspaceState);
      const decision = store
        .listPending(folderUri.fsPath)
        .find((d) => d.decisionKey === "providerChainExhausted");
      assert.ok(decision, "a decision must be posted");
      const optionIds = decision.options.map((o) => o.optionId);
      assert.deepEqual(
        optionIds.sort(),
        ["adjustSettings", "retry", "stay", "wait"].sort(),
        "a known near-term reset must add the 'wait' option to the base three"
      );
      assert.equal(decision.recommendation.kind, "option");
      if (decision.recommendation.kind === "option") {
        assert.equal(decision.recommendation.optionId, "wait");
        assert.ok(decision.recommendation.reasoning.length > 0);
      }
      // Pre-1.0.0 fixes register, Part 3 Step 2 inventory: "wait" is
      // classified `resumeKind: "unpause"` because the option's own
      // consequence text says the task "stays paused until then" even
      // though it DOES dispatch a command (scheduling the automatic rerun) —
      // it does not itself resume/continue the task. Assert the actual
      // effect directly, so a future change that made it resume the task
      // would break this test rather than pass silently.
      const wait = decision.options.find((o) => o.optionId === "wait");
      assert.ok(wait, "expected a wait option when a near-term reset is known");
      assert.equal(wait?.resumeKind, "unpause");
      assert.equal(wait?.effect.kind, "command");
      if (wait?.effect.kind === "command") {
        assert.equal(wait.effect.command, "vs-code-ai-helper.scheduleQuotaResumeV1");
      }
    } finally {
      __extensionContextV1TestOnly.reset();
    }
  });

  void it("writes an enriched run record naming the exhausted chain and per-candidate reasons", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_runlog");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        {
          kind: "unavailable",
          code: "providerModeUnavailable",
          chainExhaustion: EXHAUSTION,
        },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-1",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs
      .readdirSync(runsDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(runsDir, name), "utf8"));
    assert.equal(logs.length, 1);
    // The bare 60-byte record is gone: the status line remains, but the
    // enrichment names the stage, every candidate, and every reason.
    assert.match(logs[0]!, /Status: unavailable \(providerModeUnavailable\)/);
    assert.match(logs[0]!, /Review round: attempt-1/);
    assert.match(logs[0]!, /## Provider chain exhausted/);
    assert.match(logs[0]!, /No provider could be acquired for impl-high-review/);
    assert.match(logs[0]!, /Cline CLI .*— the CLI is not installed/);
    assert.match(logs[0]!, /Kimi CLI .*— authentication failure: not logged in/);
  });

  void it("a bare unavailable outcome (no evidence) still writes the plain status line", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_bare");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        { kind: "unavailable", code: "providerModeUnavailable" },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-1",
        }
      );
    });
    const runsDir = path.join(folderPath, "runs");
    const logs = fs.readdirSync(runsDir).map((name) =>
      fs.readFileSync(path.join(runsDir, name), "utf8")
    );
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0]!, /## Provider chain exhausted/);
  });

  // wf10 continuation item 12, Part 1 step 4: the run log is the durable,
  // per-round record of a review's outcome — it must carry the same
  // reviewer/mechanical blocker split every other blocker-count surface
  // (Fast Forward's closing notice, decidePostReviewActionV1's reason text,
  // the tree tooltip) already shows, via the same describeTaskFixableBlockersV1
  // helper, or this is the one place left where a mechanically-synthesized
  // blocker stays indistinguishable from one the reviewer actually raised.
  void it("a completed review's run log states the reviewer/mechanical blocker split", async () => {
    const { folderPath, folderUri } = makeTaskFolder("completed_runlog_blocker_split");
    fs.writeFileSync(
      path.join(folderPath, "task-progress.json"),
      JSON.stringify(
        {
          taskFolder: "completed_runlog_blocker_split",
          currentStage: "impl-high-review",
          status: "active",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
          ownership: {
            metaRoot: path.join(REAL_ROOT, "plans"),
            projectRoot: REAL_ROOT,
            workspaceRoot: REAL_ROOT,
            boundAt: "2026-01-01T00:00:00.000Z",
          },
          reviewScoreHistory: [
            {
              stage: "impl-high-review",
              score: 9,
              attemptId: "attempt-published",
              at: "2026-08-26T10:00:00.000Z",
              blockerCount: 3,
              taskFixableCount: 3,
              blockers: [
                { subject: "a", resolver: "task-fixable", category: "completion", origin: "reviewer" },
                { subject: "b", resolver: "task-fixable", category: "completion", origin: "mechanical" },
                { subject: "c", resolver: "task-fixable", category: "completion", origin: "mechanical" },
              ],
            },
          ],
        },
        null,
        2
      ),
      "utf8"
    );

    await withHarness(async () => {
      await writeReviewRunLogV1(
        { kind: "completed", code: "completed", correlation: fakeCompletedCorrelation() },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-published",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs
      .readdirSync(runsDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(runsDir, name), "utf8"));
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /Status: completed \(completed\)/);
    assert.match(logs[0]!, /Blockers: 3 problem\(s\) \(1 reviewer-reported, 2 mechanical\)/);
  });

  void it("a completed review's run log with no matching history entry omits the Blockers line", async () => {
    const { folderPath, folderUri } = makeTaskFolder("completed_runlog_no_history");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        { kind: "completed", code: "completed", correlation: fakeCompletedCorrelation() },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-unmatched",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs.readdirSync(runsDir).map((name) =>
      fs.readFileSync(path.join(runsDir, name), "utf8")
    );
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0]!, /Blockers:/);
  });

  // workflow 3 continuation (third item): `candidatesExhausted` (every
  // candidate was reserved, invoked, and failed) is the opposite condition
  // from `providerModeUnavailable` (nothing was ever reserved) — the pause
  // reason and the run-record headline must say which actually happened.
  void it("pauses with 'tried and failed' wording for a candidatesExhausted code, never 'no provider available'", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_pause_tried");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", EXHAUSTION, "candidatesExhausted");
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.match(
      persisted.pausedReason ?? "",
      /Every configured model for impl-high-review was tried and failed/
    );
    assert.doesNotMatch(persisted.pausedReason ?? "", /No configured provider/);
  });

  // Item 5 (2026-08-17..19 workflow-defects batch): a monthly/hard
  // billing-limit block (Copilot's "monthly credit limit", a devpass
  // premium-tier weekly ceiling) previously folded into the same generic
  // "tried and failed" sentence as an ordinary transport/code fault, costing
  // real spend across several rounds before the actual cause was legible.
  // When a candidate's reason classifies as quota/entitlement, the pause
  // reason must name that plainly instead of the generic wording.
  void it("names the quota/credit-limit block plainly instead of the generic 'tried and failed' wording", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_pause_quota_named");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", QUOTA_EXHAUSTION, "candidatesExhausted");
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.match(
      persisted.pausedReason ?? "",
      /blocked by a quota\/credit-limit restriction on Claude Code/
    );
    assert.doesNotMatch(
      persisted.pausedReason ?? "",
      /Every configured model for impl-high-review was tried and failed/
    );
  });

  // 2026-09-15 post-freeze findings, item 4, requirement: a chain where
  // EVERY candidate is quota-blocked is deferred, not exhausted — the pause
  // reason must say so, never "was tried and failed".
  void it("pauses with 'deferred, not exhausted' wording for a candidatesDeferred code", async () => {
    const { folderPath, folderUri } = makeTaskFolder("deferred_pause_quota");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", ALL_QUOTA_EXHAUSTION, "candidatesDeferred");
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.match(persisted.pausedReason ?? "", /is currently blocked by a/);
    assert.match(persisted.pausedReason ?? "", /Deferred, not exhausted/);
    assert.doesNotMatch(persisted.pausedReason ?? "", /was tried, but the chain was blocked/);
    assert.doesNotMatch(persisted.pausedReason ?? "", /Every configured model for impl-high-review was tried and failed/);
    assert.ok(persisted.quotaParkRecord, "a candidatesDeferred pause must still park with a quotaParkRecord");
  });

  void it("writes an enriched run record with 'deferred' wording for candidatesDeferred", async () => {
    const { folderPath, folderUri } = makeTaskFolder("deferred_runlog_quota");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        {
          kind: "unavailable",
          code: "candidatesDeferred",
          chainExhaustion: ALL_QUOTA_EXHAUSTION,
        },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-1",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs
      .readdirSync(runsDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(runsDir, name), "utf8"));
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /Status: unavailable \(candidatesDeferred\)/);
    assert.match(logs[0]!, /currently quota\/entitlement-limited — deferred, not tried-and-failed/);
    assert.doesNotMatch(logs[0]!, /was tried and failed for impl-high-review/);
    assert.match(
      logs[0]!,
      /\*\*Quota\/credit-limit block detected\*\*/
    );
  });

  void it("pauses with the legacy 'no provider available' wording when no code is passed (back-compat)", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_pause_default");
    await withHarness(async () => {
      await pauseTaskForExhaustedChainV1(folderUri, "impl-high-review", EXHAUSTION);
    });

    const persisted = readProgress(folderPath);
    assert.equal(persisted.status, "paused");
    assert.match(
      persisted.pausedReason ?? "",
      /No configured provider for impl-high-review is available/
    );
  });

  void it("writes an enriched run record with 'tried and failed' wording for candidatesExhausted", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_runlog_tried");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        {
          kind: "unavailable",
          code: "candidatesExhausted",
          chainExhaustion: EXHAUSTION,
        },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-1",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs
      .readdirSync(runsDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(runsDir, name), "utf8"));
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /Status: unavailable \(candidatesExhausted\)/);
    assert.match(logs[0]!, /## Provider chain exhausted/);
    assert.match(logs[0]!, /Every configured model was tried and failed for impl-high-review/);
    assert.doesNotMatch(logs[0]!, /No provider could be acquired/);
  });

  // 2026-09-15 post-freeze findings, item 4, requirement 3: the run log must
  // name a quota/entitlement block plainly rather than leaving the reader
  // with only the bare "Status: unavailable (candidatesExhausted)" line —
  // the same "stderr 0 byte(s)"-style dead end this finding was filed
  // against, one layer up.
  void it("names the quota/credit-limit block in the run log, not just the paused reason", async () => {
    const { folderPath, folderUri } = makeTaskFolder("exhausted_runlog_quota_named");
    await withHarness(async () => {
      await writeReviewRunLogV1(
        {
          kind: "unavailable",
          code: "candidatesExhausted",
          chainExhaustion: QUOTA_EXHAUSTION,
        },
        {
          extensionUri: vscode.Uri.file(REAL_ROOT),
          folderUri,
          workspaceUri: vscode.Uri.file(REAL_ROOT),
          currentStage: "impl",
          targetStage: "impl-high-review",
          reviewUri: vscode.Uri.file(path.join(folderPath, "impl-high-review.md")),
          variables: {},
          reviewAttemptId: "attempt-1",
        }
      );
    });

    const runsDir = path.join(folderPath, "runs");
    const logs = fs
      .readdirSync(runsDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(runsDir, name), "utf8"));
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /Status: unavailable \(candidatesExhausted\)/);
    assert.match(
      logs[0]!,
      /\*\*Quota\/credit-limit block detected\*\* on Claude Code — this chain was blocked by a provider account limit, not a transport or code fault\./
    );
    assert.match(logs[0]!, /parked with this reset time rather than left as a bare failure/);
  });
});

void describe("pausedReason lifecycle (transforms)", () => {
  const BASE: TaskProgress = {
    taskFolder: "t",
    currentStage: "impl-high-review",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  void it("pauseTaskWithReason sets paused + reason and bumps updatedAt", () => {
    const paused = pauseTaskWithReason(BASE, "no configured provider for impl-high-review is available");
    assert.equal(paused.status, "paused");
    assert.equal(
      paused.pausedReason,
      "no configured provider for impl-high-review is available"
    );
    assert.notEqual(paused.updatedAt, BASE.updatedAt);
  });

  void it("resuming (any non-paused status) retires the reason", () => {
    const paused = pauseTaskWithReason(BASE, "reason");
    const resumed = updateTaskStatus(paused, "active");
    assert.equal(resumed.status, "active");
    assert.equal(resumed.pausedReason, undefined);
  });

  void it("a user pause without a reason leaves pausedReason absent", () => {
    const paused = updateTaskStatus(BASE, "paused");
    assert.equal(paused.pausedReason, undefined);
  });

  const PARK_RECORD: QuotaParkRecordV1 = {
    modelId: "claude-cli:sonnet",
    providerId: "claude-cli",
    failureKind: "quota",
    observedAt: "2026-01-01T00:00:00.000Z",
  };

  void it(
    "review completion blocker: resuming a quota-parked task (paused -> active) does NOT clear quotaParkRecord — resume is not fresh evidence the block resolved",
    () => {
      const paused = pauseTaskWithReason(BASE, "quota exhausted", PARK_RECORD);
      const resumed = updateTaskStatus(paused, "active");
      assert.equal(resumed.status, "active");
      assert.deepEqual(resumed.quotaParkRecord, PARK_RECORD);
    }
  );

  void it(
    "a later, unrelated pause with no record of its own clears a stale quotaParkRecord from an earlier pause",
    () => {
      const paused = pauseTaskWithReason(BASE, "quota exhausted", PARK_RECORD);
      const resumed = updateTaskStatus(paused, "active");
      const repaused = pauseTaskWithReason(resumed, "unrelated: no provider available");
      assert.equal(repaused.quotaParkRecord, undefined);
    }
  );

  void it("clearQuotaParkV1 is the only mechanism that retires a record while the task stays active", () => {
    const paused = pauseTaskWithReason(BASE, "quota exhausted", PARK_RECORD);
    const resumed = updateTaskStatus(paused, "active");
    assert.deepEqual(resumed.quotaParkRecord, PARK_RECORD);
    const cleared = clearQuotaParkV1(resumed);
    assert.equal(cleared.quotaParkRecord, undefined);
  });

  void it(
    "review completion blocker: clearQuotaParkV1 leaves a record in place when the given identity's model/provider does not match it",
    () => {
      const paused = pauseTaskWithReason(BASE, "quota exhausted", PARK_RECORD);
      const resumed = updateTaskStatus(paused, "active");
      const untouched = clearQuotaParkV1(resumed, {
        providerId: "codex-cli",
        modelId: "codex-cli:gpt-5.6-sol",
      });
      assert.deepEqual(untouched.quotaParkRecord, PARK_RECORD);
    }
  );

  void it("clearQuotaParkV1 clears when the given identity's provider and model match the record", () => {
    const paused = pauseTaskWithReason(BASE, "quota exhausted", PARK_RECORD);
    const resumed = updateTaskStatus(paused, "active");
    const cleared = clearQuotaParkV1(resumed, {
      providerId: PARK_RECORD.providerId,
      modelId: PARK_RECORD.modelId,
    });
    assert.equal(cleared.quotaParkRecord, undefined);
  });

  void it(
    "clearQuotaParkV1 leaves a record in place when accountKey is known on both sides and differs",
    () => {
      const recordWithAccount: QuotaParkRecordV1 = { ...PARK_RECORD, accountKey: "account-a" };
      const paused = pauseTaskWithReason(BASE, "quota exhausted", recordWithAccount);
      const resumed = updateTaskStatus(paused, "active");
      const untouched = clearQuotaParkV1(resumed, {
        providerId: recordWithAccount.providerId,
        modelId: recordWithAccount.modelId,
        accountKey: "account-b",
      });
      assert.deepEqual(untouched.quotaParkRecord, recordWithAccount);
    }
  );
});
