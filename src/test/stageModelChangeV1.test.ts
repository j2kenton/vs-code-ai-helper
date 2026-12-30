import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ModelSettings } from "../utils/modelFallback";
import { planStageModelChangeV1, type StageModelChangePlanV1 } from "../utils/stageModelChangeV1";

const OPUS = "claude-cli:claude-opus";
const GPT = "codex-cli:gpt-6";
const OTHER_GPT = "devpass-cli:gpt-6";
const SONNET = "claude-cli:claude-sonnet";

const base = (): ModelSettings => ({
  desc: { primary: SONNET, strategy: "never-switch" },
  "impl-high-review": { primary: GPT, backups: [OPUS], strategy: "never-switch" },
  impl: { primary: SONNET, backups: [GPT], backupsEnabled: [false], strategy: "never-switch" },
});

const allOn = (): boolean => true;

const changed = (plan: StageModelChangePlanV1): Extract<StageModelChangePlanV1, { kind: "change" }> => {
  if (plan.kind !== "change") assert.fail(plan.reason);
  return plan;
};

const refusal = (plan: StageModelChangePlanV1): string => {
  if (plan.kind !== "refused") assert.fail("expected a refusal");
  return plan.reason;
};

void describe("planning a stage model change", () => {
  void it("turns fallback on, with the before and after lines, without touching the input or other stages", () => {
    const settings = base();
    const copy = structuredClone(settings);
    const plan = changed(planStageModelChangeV1("impl-high-review", { fallback: true }, settings, allOn));
    assert.strictEqual(plan.settings["impl-high-review"]!.strategy, "switch-to-backup");
    assert.strictEqual(plan.fallbackTurnedOn, true);
    assert.match(plan.before, /High-Level Code Review: primary codex-cli:gpt-6.*Fall back to backup models: off/);
    assert.match(plan.after, /Fall back to backup models: on/);
    assert.deepStrictEqual(settings, copy);
    assert.deepStrictEqual(plan.settings.desc, copy.desc);
    assert.deepStrictEqual(plan.settings.impl, copy.impl);
  });

  void it("turns fallback off", () => {
    const settings = base();
    settings["impl-high-review"]!.strategy = "switch-to-backup";
    const plan = changed(planStageModelChangeV1("impl-high-review", { fallback: false }, settings, allOn));
    assert.strictEqual(plan.settings["impl-high-review"]!.strategy, "never-switch");
    assert.strictEqual(plan.fallbackTurnedOn, false);
  });

  void it("switches a backup on, by its bare name", () => {
    const plan = changed(planStageModelChangeV1("impl", { switchOn: "gpt-6" }, base(), allOn));
    assert.strictEqual(plan.settings.impl!.backupsEnabled, undefined);
    assert.deepStrictEqual(plan.switchedOn, [GPT]);
    assert.match(plan.before, /switched off: codex-cli:gpt-6/);
    assert.match(plan.after, /backups codex-cli:gpt-6/);
  });

  void it("switches the primary and a backup off", () => {
    const primary = changed(planStageModelChangeV1("impl-high-review", { switchOff: GPT }, base(), allOn));
    assert.strictEqual(primary.settings["impl-high-review"]!.primaryEnabled, false);
    const backup = changed(planStageModelChangeV1("impl-high-review", { switchOff: OPUS }, base(), allOn));
    assert.deepStrictEqual(backup.settings["impl-high-review"]!.backupsEnabled, [false]);
  });

  void it("skips what is already in place and makes the rest", () => {
    const plan = changed(planStageModelChangeV1("impl", { switchOff: GPT, switchOn: SONNET, fallback: false }, {
      ...base(),
      impl: { primary: SONNET, backups: [GPT], strategy: "never-switch" },
    }, allOn));
    assert.deepStrictEqual(plan.settings.impl!.backupsEnabled, [false]);
    assert.deepStrictEqual(plan.switchedOn, []);
  });

  void it("refuses when everything asked for is already set", () => {
    const plan = planStageModelChangeV1("impl", { switchOff: GPT, fallback: false }, base(), allOn);
    assert.match(refusal(plan), /already set/);
    assert.ok(plan.kind === "refused" && plan.alreadySet);
  });

  void it("refuses a model that isn't in the stage's list", () => {
    assert.match(refusal(planStageModelChangeV1("impl", { switchOn: OPUS }, base(), allOn)), /isn't in the Implementation list/);
  });

  void it("refuses a name that fits two rows and lists the full ids", () => {
    const settings: ModelSettings = { impl: { primary: GPT, backups: [OTHER_GPT], strategy: "never-switch" } };
    const reason = refusal(planStageModelChangeV1("impl", { switchOff: "gpt-6" }, settings, allOn));
    assert.ok(reason.includes(GPT) && reason.includes(OTHER_GPT), reason);
    assert.strictEqual(planStageModelChangeV1("impl", { switchOff: GPT }, settings, allOn).kind, "change");
  });

  void it("refuses a model whose provider is off", () => {
    const reason = refusal(planStageModelChangeV1("impl", { switchOn: GPT }, base(), (id) => id !== GPT));
    assert.match(reason, /Provider Selection/);
  });

  void it("refuses turning fallback on with no switched-on backup", () => {
    assert.match(refusal(planStageModelChangeV1("impl", { fallback: true }, base(), allOn)), /no switched-on backup/);
    assert.match(
      refusal(planStageModelChangeV1("impl-high-review", { fallback: true }, base(), (id) => id !== OPUS)),
      /Provider Selection/
    );
  });

  void it("refuses a fallback change on a stage that borrows the general model and names the stage to change", () => {
    const reason = refusal(planStageModelChangeV1("plan", { fallback: true }, base(), allOn));
    assert.match(reason, /Task Description stage \(desc\)/);
  });

  void it("refuses a change that would leave no usable model at all", () => {
    const settings: ModelSettings = { desc: { primary: SONNET, strategy: "never-switch" } };
    assert.match(refusal(planStageModelChangeV1("desc", { switchOff: SONNET }, settings, allOn)), /no usable model/);
  });

  void it("allows switching off the last model when the stage then borrows the general one, and says so", () => {
    const settings: ModelSettings = {
      desc: { primary: SONNET, strategy: "never-switch" },
      plan: { primary: GPT, strategy: "never-switch" },
    };
    const plan = changed(planStageModelChangeV1("plan", { switchOff: GPT }, settings, allOn));
    assert.match(plan.after, /borrows the general model/);
  });
});
