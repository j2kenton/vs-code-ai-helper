/**
 * chat2 Steps 4 and 9: status lines grouped into one collapsed row per run. The line formats are the
 * ones saved chats hold; the text is made up.
 */
import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildStatusGroupsV1,
  describeRunStandingV1,
  parseRunEndingV1,
  statusLineSummaryV1,
  type StatusEntryV1,
  type StatusGroupViewV1,
  type StatusGroupsContextV1,
  type StatusTimelineItemV1,
} from "../views/chatStatusGroupsV1";

type Item = StatusTimelineItemV1<StatusEntryV1, { decisionId: string }>;

const BASE = Date.parse("2026-12-25T10:00:00.000Z");
const at = (minutes: number): string => new Date(BASE + minutes * 60_000).toISOString();

function line(minutes: number, text: string, extra: Partial<StatusEntryV1> = {}): Item {
  return { type: "message", value: { role: "assistant", text, at: at(minutes), ...extra } };
}
const activity = (minutes: number, text: string, extra: Partial<StatusEntryV1> = {}): Item =>
  line(minutes, text, { kind: "activity", ...extra });
const outcome = (minutes: number, text: string, extra: Partial<StatusEntryV1> = {}): Item =>
  line(minutes, text, { kind: "outcome", ...extra });
const auto = (minutes: number, intentId: string): Item =>
  activity(minutes, "_Auto-starting: auto-review after advancing (controlled by `ensemble.autoAdvanceEnabled`)._", {
    intentId,
  });
const started = (minutes: number, label: string, stage = "High-Level Code Review"): Item =>
  activity(minutes, `Started ${label} — ${stage} at 10:00.`);
const ended = (minutes: number, label: string, state = "succeeded"): Item =>
  outcome(minutes, `Ended ${label} — ${state}.`);
const round = (minutes: number, roundId: string, tail: string, step = "Review (High-Level Code Review)"): Item =>
  outcome(
    minutes,
    `_Ended: ${step} — ${tail} — reads the work and records findings; it does not edit anything — model Claude Code (claude-cli:x@high)_`,
    { roundId }
  );
const user = (minutes: number, text = "what happened?"): Item => ({
  type: "message",
  value: { role: "user", text, at: at(minutes) },
});
const card = (decisionId: string): Item => ({ type: "decision", value: { decisionId } });

const build = (items: Item[], context: StatusGroupsContextV1 = {}) => buildStatusGroupsV1(items, context);
const groups = (items: Item[], context: StatusGroupsContextV1 = {}): StatusGroupViewV1[] =>
  build(items, context).flatMap((item) => (item.type === "statusGroup" ? [item.value] : []));
const summaries = (items: Item[], context: StatusGroupsContextV1 = {}): string[] =>
  groups(items, context).map((group) => group.summary);
const live = (minutes: number): StatusGroupsContextV1 => ({ liveStartedAt: BASE + minutes * 60_000 });

void describe("finding runs and grouping them", () => {
  void it("9.1 one automatic start closes many rounds by id; late withdrawn lines are their own row", () => {
    const items = [
      auto(0, "start-1"),
      ...[1, 2, 3, 4, 5].map((n) => round(n * 2, `r${n}`, "completed — score 7 · 0 reviewer / 0 mechanical blocker(s)")),
      round(12, "start-1", "completed — score 8 · 0 reviewer / 0 mechanical blocker(s)"),
      outcome(90, "Withdrawn: the round continued."),
      outcome(91, "Withdrawn: the round continued."),
    ];
    const rows = summaries(items);
    assert.equal(rows.length, 2);
    assert.match(rows[0]!, /^Review .*review 8\/10 · finished \(7 lines\)$/);
    assert.match(rows[1]!, /^2 cards withdrawn .*\(2 lines\)$/);
  });

  void it("9.2 end lines only give one row each, named after the step, with the ledger's start time", () => {
    const items = [
      round(20, "r1", "completed", "Review (High-Level Review (Plan))"),
      round(25, "r2", "completed", "Apply Review (High-Level Code Review)"),
    ];
    const rows = summaries(items, { roundStartTimes: new Map([["r1", at(3)]]) });
    assert.equal(rows.length, 2);
    assert.match(rows[0]!, /^Review \d.*–.* · finished \(1 line\)$/);
    assert.match(rows[1]!, /^Apply Review \d[^–]* · finished \(1 line\)$/);
  });

  void it("9.3 differing start and end labels still close one run", () => {
    for (const [startLabel, endLabel] of [
      ["Run Implementation", "Run Implementation"],
      ["Applying Low-Level Code Review findings (Implementation model)", "Applying implementation review"],
    ]) {
      const rows = summaries([started(0, startLabel!), ended(5, endLabel!)]);
      assert.equal(rows.length, 1);
      assert.match(rows[0]!, /finished \(2 lines\)$/);
    }
  });

  void it("9.4 nested runs are one row named by the outermost start", () => {
    const rows = summaries([
      started(0, "Fast Forward Review"),
      round(2, "r1", "completed"),
      started(3, "Applying High-Level Code Review findings (Implementation model)"),
      round(5, "r2", "completed", "Apply Review (High-Level Code Review)"),
      ended(6, "Applying implementation review"),
      started(7, "Re-running review"),
      round(9, "r3", "completed"),
      ended(10, "Re-running review"),
      ended(11, "Fast Forward Review"),
    ]);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!, /^Fast Forward Review .* finished \(9 lines\)$/);
  });

  void it("9.5 a matched run stays one row over a quiet hour; an unmatched start does not absorb later lines", () => {
    assert.equal(summaries([started(0, "Run Review"), ended(75, "Run Review")]).length, 1);
    const rows = summaries([started(0, "Run Review"), outcome(45, "Ensemble noted something.")]);
    assert.equal(rows.length, 2);
    assert.match(rows[0]!, /no ending recorded/);
    assert.match(rows[1]!, /^Ensemble notes/);
  });

  void it("9.6 a message splits a run, and the auto-update warning does not", () => {
    const split = summaries([started(0, "Fast Forward Review"), user(1), ended(5, "Fast Forward Review")]);
    assert.equal(split.length, 2);
    assert.match(split[0]!, /continues below/);
    assert.match(split[1]!, /finished/);

    const warning = line(
      1,
      "VS Code may update Ensemble during this run, which stops it. To prevent that, turn off Auto Update for Ensemble in the Extensions view."
    );
    const out = build([auto(0, "s"), warning, round(5, "s", "completed")]);
    assert.deepEqual(out.map((item) => item.type), ["message", "statusGroup"]);
  });

  void it("9.7 a live operation with no line yet marks nothing as running", () => {
    const failed = summaries(
      [started(0, "Run Review"), outcome(2, "Ended Run Review — failed: the model returned nothing.")],
      live(30)
    );
    assert.match(failed[0]!, /failed: the model returned nothing/);
    assert.doesNotMatch(failed[0]!, /running/);
    const lone = summaries([round(2, "r1", "failed — no output")], live(30));
    assert.match(lone[0]!, /failed: no output/);
    assert.doesNotMatch(lone[0]!, /running/);
  });

  void it("9.8 only the live operation's own start runs", () => {
    const running = summaries(
      [started(0, "Fast Forward Review"), round(40, "r1", "completed"), round(80, "r2", "completed")],
      live(0)
    );
    assert.equal(running.length, 1);
    assert.match(running[0]!, /running \(3 lines\)$/);
    const lost = summaries([started(0, "Run Review"), started(50, "Run Implementation")], live(50));
    assert.match(lost[0]!, /no ending recorded/);
    assert.match(lost[1]!, /running/);
  });

  void it("never shows a quickly failed run as running when a later operation is live", () => {
    const failed = [started(0, "Run Review"), round(0.2, "r1", "failed — quota reached")];
    const next = summaries([...failed, started(0.5, "Run Implementation", "Implementation")], live(0.5));
    assert.equal(next.length, 2);
    assert.match(next[0]!, /^Run Review .* failed: quota reached \(2 lines\)$/);
    assert.match(next[1]!, /^Run Implementation .* running \(1 line\)$/);

    const silent = summaries(failed, live(0.5));
    assert.equal(silent.length, 1);
    assert.match(silent[0]!, /^Run Review .* failed: quota reached \(2 lines\)$/);

    const announced = summaries(
      [auto(0, "s"), ...failed, started(0.5, "Run Implementation", "Implementation")],
      live(0.5)
    );
    assert.equal(announced.length, 2);
    assert.match(announced[0]!, /failed: quota reached \(3 lines\)$/);
    assert.match(announced[1]!, /^Run Implementation .* running/);

    const visible = summaries(
      [
        started(0, "Run Review"),
        line(0.2, "The review failed: quota reached.", { roundId: "r1" }),
        started(0.5, "Run Implementation", "Implementation"),
      ],
      live(0.5)
    );
    assert.match(visible[0]!, /^Run Review .* ended, see the message below/);
    assert.match(visible[1]!, /^Run Implementation .* running/);
  });

  void it("keeps a quick retry's start line after a round recorded its own ending", () => {
    for (const [label, step] of [
      ["Run Review", "Review (High-Level Code Review)"],
      ["Applying High-Level Code Review findings (Implementation model)", "Apply Review (High-Level Code Review)"],
      ["Run Implementation", "Implementation"],
      ["Generate Plan", "Plan"],
    ]) {
      const retry = [started(0, label!), round(1 / 6, "r1", "failed — quota reached", step), started(0.5, label!)];
      const running = summaries(retry, live(0.5));
      assert.equal(running.length, 2, label);
      assert.match(running[0]!, /failed: quota reached \(2 lines\)$/);
      assert.match(running[1]!, /running \(1 line\)$/);

      const finished = summaries([...retry, round(3, "r2", "completed", step)]);
      assert.equal(finished.length, 2, label);
      assert.match(finished[0]!, /failed: quota reached \(2 lines\)$/);
      assert.match(finished[1]!, /finished \(2 lines\)$/);
      assert.ok(finished[1]!.startsWith(`${label} `), finished[1]);
    }
    const visible = summaries(
      [
        started(0, "Run Review"),
        line(1 / 6, "The review failed: quota reached.", { roundId: "r1" }),
        started(0.5, "Run Review"),
      ],
      live(0.5)
    );
    assert.equal(visible.length, 2);
    assert.match(visible[1]!, /^Run Review .* running \(1 line\)$/);

    const otherKind = groups([
      started(0, "Run Review"),
      round(1 / 6, "r0", "completed", "Apply Review (High-Level Code Review)"),
      started(0.25, "Run Review"),
    ]);
    assert.equal(otherKind.flatMap((group) => group.lines).length, 2, "still one start line");
  });

  void it("counts a failure reported by both the round and its operation once", () => {
    const rows = summaries([
      started(0, "Fast Forward Review"),
      started(1, "Applying High-Level Code Review findings (Implementation model)"),
      round(2, "r1", "failed — no output", "Apply Review (High-Level Code Review)"),
      ended(3, "Applying implementation review", "failed: no output"),
      round(5, "r2", "completed"),
      ended(6, "Fast Forward Review"),
    ]);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!, /finished · 1 earlier round didn't finish/);
  });

  void it("does not throw on an ending line that lost its closing underscore", () => {
    const rows = summaries([outcome(0, "_Ended: Review — failed — cut off", { roundId: "r1" })]);
    assert.equal(rows.length, 1);
    assert.doesNotMatch(rows[0]!, /finished/);
  });

  void it("never lets a later run's success stand for an earlier failed run", () => {
    const rows = summaries([
      started(0, "Run Review"),
      outcome(2, "Ended Run Review — failed: the model returned nothing."),
      round(10, "r2", "completed", "Apply Review (High-Level Code Review)"),
    ]);
    assert.equal(rows.length, 2);
    assert.match(rows[0]!, /^Run Review .* failed: the model returned nothing \(2 lines\)$/);
    assert.match(rows[1]!, /^Apply Review .* finished \(1 line\)$/);
    const orphanFailure = summaries([
      outcome(0, "Ended Run Review — failed: the model returned nothing."),
      round(8, "r2", "completed", "Apply Review (High-Level Code Review)"),
    ]);
    assert.equal(orphanFailure.length, 2);
    assert.match(orphanFailure[0]!, /failed: the model returned nothing/);
  });

  void it("counts an earlier failed round on a row that hands over to a later one", () => {
    const split = summaries([
      started(0, "Fast Forward Review"),
      round(2, "r1", "failed — no output"),
      round(4, "r2", "completed"),
      user(5),
      ended(8, "Fast Forward Review"),
    ]);
    assert.equal(split.length, 2);
    assert.match(split[0]!, /continues below · 1 earlier round didn't finish/);
    assert.match(split[1]!, /finished \(1 line\)$/);
    const visible = summaries([
      auto(0, "s"),
      round(2, "r1", "failed — no output"),
      round(4, "r2", "completed"),
      line(6, "_Ended: Plan — failed — see above_", { roundId: "s" }),
    ]);
    assert.match(visible[0]!, /ended, see the message below · 1 earlier round didn't finish/);
  });

  void it("gives an Ended line with no start its own row, named after its operation", () => {
    const commitFailed = outcome(5, "Ended Commit & Push — failed: checks failed.");
    const twoFailures = summaries([outcome(0, "Ended Run Review — failed: no output."), commitFailed]);
    assert.equal(twoFailures.length, 2);
    assert.match(twoFailures[0]!, /^Run Review \d.* failed: no output \(1 line\)$/);
    assert.match(twoFailures[1]!, /^Commit & Push \d.* failed: checks failed \(1 line\)$/);
    for (const review of [
      [started(0, "Run Review"), ended(2, "Run Review")],
      [round(2, "r1", "completed")],
      [outcome(2, "Ended Run Review — succeeded.")],
    ]) {
      const rows = summaries([...review, commitFailed]);
      assert.equal(rows.length, 2);
      assert.match(rows[0]!, /Review .* finished \(/);
      assert.match(rows[1]!, /^Commit & Push .* failed: checks failed \(1 line\)$/);
    }
    const lost = summaries([started(0, "Run Review"), started(1, "Run Implementation"), commitFailed]);
    assert.doesNotMatch(lost[1]!, /checks failed/);
    assert.match(lost[2]!, /^Commit & Push .* failed: checks failed/);
  });

  void it("keeps a round and its own kind of Ended line in one row, and does not split at Resume Task", () => {
    const own = summaries([round(0, "r1", "failed — no output"), ended(1, "Run Review")]);
    assert.equal(own.length, 1);
    assert.match(own[0]!, /^Review .* failed: no output \(2 lines\)$/);
    const resumed = summaries([round(0, "r1", "completed", "Implementation"), ended(1, "Resume Task")]);
    assert.equal(resumed.length, 1);
    assert.match(resumed[0]!, /^Implementation .* finished \(2 lines\)$/);
    const answered = summaries([outcome(0, "Recorded: your answer was submitted."), ended(1, "Resume Task")]);
    assert.match(answered[0]!, /^Answered 1 card \d[^·]* \(2 lines\)$/);
  });

  void it("never shows a lost run's name as running", () => {
    const rows = summaries([started(0, "Run Review"), started(5, "Run Implementation")], live(5));
    assert.equal(rows.length, 2);
    assert.match(rows[0]!, /^Run Review .* no ending recorded/);
    assert.match(rows[1]!, /^Run Implementation .* running/);
  });

  void it("closes a start by its round's line when the operation's Ended line was left out", () => {
    for (const [label, step] of [
      ["Run Review", "Review (High-Level Code Review)"],
      ["Applying High-Level Code Review findings (Implementation model)", "Apply Review (High-Level Code Review)"],
      ["Run Implementation", "Implementation"],
    ]) {
      const rows = summaries([started(0, label!), round(2, "r1", "completed", step)]);
      assert.equal(rows.length, 1, label);
      assert.match(rows[0]!, /finished \(2 lines\)$/);
    }
    const otherKind = summaries([started(0, "Run Review"), round(8, "r1", "completed", "Apply Review (Publish)")]);
    assert.equal(otherKind.length, 2);
    assert.match(otherKind[0]!, /no ending recorded/);
  });

  void it("reads a label that holds a colon, and drops a start's detail", () => {
    const publish = summaries([
      started(0, "Publish, part 2 of 2: AI review", "Publish"),
      ended(3, "Publish, part 2 of 2: AI review"),
    ]);
    assert.equal(publish.length, 1);
    assert.match(publish[0]!, /^Publish, part 2 of 2: AI review .* finished \(2 lines\)$/);
    const detailed = summaries([started(0, "Run Implementation", "Implementation: starting"), ended(3, "Run Implementation")]);
    assert.match(detailed[0]!, /^Run Implementation \d.* finished \(2 lines\)$/);
  });

  void it("keeps an automatic start in the row of the start it announces", () => {
    const rows = summaries([auto(0, "unmatched"), started(0.1, "Run Review"), ended(3, "Run Review")]);
    assert.equal(rows.length, 1);
    assert.match(rows[0]!, /^Run Review .* finished \(3 lines\)$/);
  });

  void it("9.9 a stop before the start stays a full message with neither line in a row", () => {
    const stop =
      "Commit & Push stopped before it started, so nothing ran. The notification above says why; choose it again when that is resolved.";
    const out = build([
      activity(0, "Commit & Push is starting — wait here; progress appears below."),
      activity(2, "Commit & Push is still starting (1.5 min)."),
      activity(3, stop),
    ]);
    assert.deepEqual(out.map((item) => item.type), ["message"]);
  });

  void it("drops an 'is starting' line overtaken by its Started line, and merges duplicate starts (4.6, 4.7)", () => {
    const rows = groups([
      activity(0, "Run Review is starting — wait here; progress appears below."),
      started(0.2, "Run Review"),
      started(0.25, "Run Review"),
      ended(3, "Run Review"),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.lines.length, 2);
  });

  void it("9.10 says finished only for a recorded success, and words every other ending", () => {
    const standing = (state: string): string | undefined =>
      describeRunStandingV1({ rounds: [parseRunEndingV1(`_Ended: Review — ${state} — because_`)!], hasRun: true }).text;
    assert.equal(standing("completed"), "finished");
    assert.equal(standing("succeeded"), "finished");
    assert.equal(standing("failed"), "failed: because");
    assert.equal(standing("cancelled"), "cancelled: because");
    assert.equal(standing("rejected"), "result rejected: because");
    assert.equal(standing("quota-blocked"), "stopped by a usage limit: because");
    assert.equal(standing("interrupted"), "interrupted: because");
    assert.equal(standing("dropped"), "did not start: because");
    assert.equal(standing("refused"), "did not start: because");
    assert.equal(standing("stopped"), "stopped: because");
    assert.equal(standing("mangled"), "mangled: because");
    assert.equal(describeRunStandingV1({ rounds: [], hasRun: true }).text, "no ending recorded");
    assert.equal(
      describeRunStandingV1({ rounds: [], hasRun: true, visibleEndingBelow: true }).text,
      "ended, see the message below"
    );
    assert.equal(
      parseRunEndingV1("Ended Run Review — refused — it did not start: the task is busy.")?.reason,
      "the task is busy"
    );
  });

  void it("9.10 keeps the owed parts of a completed round", () => {
    assert.match(
      summaries([round(0, "r", "completed — type-check failed — a continuation is owed")])[0]!,
      /finished, but type-check failed and a continuation is owed/
    );
    assert.match(
      summaries([
        round(0, "r", "completed — 2 file(s) changed — Review the changes or run another Implementation round if automatic review does not start."),
      ])[0]!,
      /finished · Review the changes or run another Implementation round/
    );
  });

  void it("shows the message below when a visible ending closes the run", () => {
    const rows = summaries([auto(0, "s"), line(3, "_Ended: Plan — failed — see above_", { roundId: "s" })]);
    assert.match(rows[0]!, /ended, see the message below/);
  });

  void it("finds a visible ending behind a message, and keeps a finished row's own ending", () => {
    const later = summaries([auto(0, "s"), user(1), line(3, "_Ended: Plan — failed — see above_", { roundId: "s" })]);
    assert.match(later[0]!, /ended, see the message below/);
    const own = summaries([
      started(0, "Run Review"),
      ended(1, "Run Review"),
      line(3, "_Ended: Plan — failed — another round_", { roundId: "other" }),
    ]);
    assert.match(own[0]!, /finished/);
  });

  void it("9.11 reads the real reason", () => {
    const reason = (text: string): string | undefined => parseRunEndingV1(text)?.reason;
    assert.equal(
      reason("_Ended: Apply Review (High-Level Code Review) — rejected — continuation of the round started earlier — the report was empty — edits code to address the review's findings_"),
      "the report was empty"
    );
    assert.equal(reason("_Ended: Apply Review — failed — no output — mode apply-review_"), "no output");
    assert.equal(
      reason("_Ended: Review (High-Level Review (Plan)) — failed — quota — try later — reads the work and records findings; it does not edit anything_"),
      "quota — try later"
    );
    assert.equal(
      reason("_Ended: Plan — failed — writes or revises plan.md; it does not edit code — model X — a note_"),
      undefined
    );
    assert.equal(parseRunEndingV1("_Ended: Review (High-Level Review (Plan)) — completed_")?.step, "Review (High-Level Review (Plan))");
    assert.match(summaries([round(0, "r", "failed", "Plan")])[0]!, /^Plan .* failed \(1 line\)$/);
  });

  void it("9.12 picks the ending that matters", () => {
    const run = (first: string, second: string): string =>
      summaries([
        started(0, "Fast Forward Review"),
        round(1, "r1", first),
        round(2, "r1", second),
        ended(3, "Fast Forward Review"),
      ])[0]!;
    assert.match(run("failed — x", "completed"), /finished · 1 earlier round didn't finish/);
    assert.match(run("completed", "failed — y"), /failed: y/);
    assert.match(
      summaries([started(0, "Run Review"), round(1, "r1", "failed — z"), ended(2, "Run Review")])[0]!,
      /failed: z/
    );
  });

  void it("9.13 keeps each ending's reason beside an open card, and puts cards after their row", () => {
    const open = { openDecisionIds: new Set(["d1", "d2"]) };
    const out = build([started(0, "Run Review"), card("d1"), ended(2, "Run Review")], open);
    assert.deepEqual(out.map((item) => item.type), ["statusGroup", "decision"]);
    assert.match(summaries([round(0, "r", "completed"), card("d1")], open)[0]!, /stopped, choose on the card below/);
    assert.match(
      summaries([round(0, "r", "completed"), card("d1"), card("d2")], open)[0]!,
      /stopped, choose on the 2 cards below/
    );
    assert.match(
      summaries([round(0, "r", "failed — no output"), card("d1")], open)[0]!,
      /failed: no output · choose on the card below/
    );
    assert.match(
      summaries([started(0, "Run Review"), card("d1")], { ...open, ...live(0) })[0]!,
      /running · 1 card below/
    );
    for (const [state, words] of [
      ["cancelled", "cancelled"],
      ["rejected", "result rejected"],
      ["quota-blocked", "stopped by a usage limit"],
      ["interrupted", "interrupted"],
      ["dropped", "did not start"],
      ["refused", "did not start"],
      ["stopped", "stopped"],
      ["mangled", "mangled"],
    ]) {
      const row = summaries([round(0, "r", `${state} — no output`), card("d1")], open)[0]!;
      assert.ok(row.includes(` · ${words}: no output · choose on the card below (`), `${state}: ${row}`);
    }
    assert.match(
      summaries([started(0, "Run Review"), card("d1")], open)[0]!,
      /no ending recorded · choose on the card below/
    );
  });

  void it("9.14 reads both score formats and does not cut a sentence at plan-final.md", () => {
    assert.equal(parseRunEndingV1("_Ended: Review — completed — score 7 · 0 reviewer_")?.score, "7");
    assert.equal(parseRunEndingV1("_Ended: Review — completed — score 7/10, read 4 of 11 changed files · 1 reviewer_")?.score, "7");
    assert.equal(
      statusLineSummaryV1("_Ticked 2 items in plan-final.md. Fast Forward counts them._"),
      "Ticked 2 items in plan-final.md."
    );
    assert.equal(statusLineSummaryV1("x".repeat(150)).length, 100);
  });

  void it("9.15 a run1-sized window reads as a few rows, the cards and the owner's own messages", () => {
    const items: Item[] = [auto(0, "s1"), started(0.1, "Fast Forward Review"), started(0.15, "Fast Forward Review")];
    for (let n = 1; n <= 8; n++) {
      items.push(
        round(n * 3, `r${n}`, "completed — score 6 · 1 reviewer / 0 mechanical blocker(s)"),
        outcome(n * 3 + 1, "Recorded: your answer was submitted."),
        activity(n * 3 + 2, "Review scope: using the 3 files already tracked.")
      );
    }
    items.push(
      card("d1"),
      card("d2"),
      ended(30, "Fast Forward Review"),
      user(31, "why twice?"),
      started(32, "Run Review"),
      ended(35, "Run Review"),
      user(36, "ok")
    );
    const out = build(items, { openDecisionIds: new Set(["d1", "d2"]) });
    assert.ok(out.filter((item) => item.type === "statusGroup").length <= 6);
    assert.equal(out.filter((item) => item.type === "decision").length, 2);
    assert.deepEqual(
      out.flatMap((item) => (item.type === "message" ? [item.value.text] : [])),
      ["why twice?", "ok"]
    );
  });

  void it("gives rows and lines stable ids and marks the saved expanded ones (4.8)", () => {
    const items = [started(0, "Run Review"), ended(0, "Run Review")];
    const first = groups(items)[0]!;
    const again = groups([...items, outcome(1, "Ensemble noted something.")])[0]!;
    assert.equal(again.id, first.id);
    assert.notEqual(first.lines[0]!.id, first.lines[1]!.id);
    const opened = groups(items, { expandedIds: new Set([first.id, first.lines[0]!.id]) })[0]!;
    assert.equal(opened.expanded, true);
    assert.deepEqual(opened.lines.map((l) => l.expanded), [true, false]);
  });
});

void describe("old saved plan-deviation lines (9.22)", () => {
  const problem = "**Step 24 built in a different place.** The plan says one thing and the round did another.";
  const anchor = (id: string, text: string): Item =>
    line(2, `Decision raised: ${text}`, { kind: "decision", decisionId: id });
  const old = line(
    3,
    `Apply Review completed with plan deviation(s): ${problem}. Decision card(s) raised for owner approval.`
  );

  void it("shortens the line, stripping the prefix and ignoring an unrelated nearby card", () => {
    const [group] = groups([anchor("d1", problem), anchor("d2", "An unrelated card about something else."), old]);
    assert.equal(group!.lines[0]!.summary, "Apply Review completed · 1 decision below");
    assert.equal(group!.lines[0]!.text, "Apply Review completed · 1 decision below");
    assert.equal(group!.lines[0]!.expandable, false);
    assert.equal(group!.lines.length, 1, "anchors are never lines");
  });

  void it("shortens the older wording that counts the decisions and says when a run starts", () => {
    const counted = line(
      3,
      `Apply Review completed with plan deviation(s): ${problem}. 3 decisions from this round: card(s) raised for owner approval. A run that one of your answers starts waits until they are all answered, or until you choose Run now.`
    );
    const [group] = groups([anchor("d1", problem), counted]);
    assert.equal(group!.lines[0]!.text, "Apply Review completed · 1 decision below");
  });

  void it("keeps the full text when no card matches", () => {
    const [group] = groups([old]);
    assert.equal(group!.lines[0]!.summary, "Apply Review completed with plan deviations");
    assert.match(group!.lines[0]!.text, /Step 24 built in a different place/);
    assert.equal(group!.lines[0]!.expandable, true);
  });
});
