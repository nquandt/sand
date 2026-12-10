import { describe, expect, test } from "bun:test";
import { activityRunning, activityTimeline, fmtDuration, mergeActivity, type ActivityEvent } from "../packages/client-core/src/activity.ts";

/** The grouping of the activity rows for the Activity pane (packages/client-core/src/activity.ts). */

let seq = 0;
const at = (s: number) => `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const step = (runId: string, name: string, state: string, extra: Record<string, unknown> = {}): ActivityEvent =>
  ({ seq: ++seq, at: at(seq), type: "startup.step", data: { runId, run: "create", step: name, source: "control", state, ...extra } });
const life = (action: string, extra: Record<string, unknown> = {}): ActivityEvent =>
  ({ seq: ++seq, at: at(seq), type: "sandbox.lifecycle", data: { action, actor: "user:a", ...extra } });

describe("activityTimeline", () => {
  test("groups the steps of a run, the newest entry first", () => {
    seq = 0;
    const events = [
      step("r1", "compute", "started"), step("r1", "compute", "done", { ms: 1200, lines: ["Making"] }),
      life("create"),
      step("r1", "clone", "started"), step("r1", "clone", "failed", { ms: 40, message: "no access", lines: ["fatal: x"] }),
      life("stop"), life("retire", { automatic: true, message: "checkpoint c1" }),
      { seq: ++seq, at: at(seq), type: "git.push", data: {} },
    ];
    const entries = activityTimeline(events);
    // A run has the place of its last row: after the row "create" that came during it.
    expect(entries.map((e) => e.kind)).toEqual(["other", "lifecycle", "lifecycle", "run", "lifecycle"]);
    const run = entries[3]!;
    if (run.kind !== "run") throw new Error("not a run");
    expect(run).toMatchObject({ runId: "r1", label: "New sandbox", state: "failed", seq: 5 });
    expect(run.steps.map((s) => [s.label, s.state, s.ms])).toEqual([["Make the compute", "done", 1200], ["Clone the repositories", "failed", 40]]);
    expect(run.steps[1]).toMatchObject({ message: "no access", lines: ["fatal: x"] });
    expect(entries[1]).toMatchObject({ kind: "lifecycle", label: "Retired", automatic: true, message: "checkpoint c1" });
    expect(activityRunning(entries)).toBe(false);
  });

  test("a step with only its started row is running; the same step again is a new row", () => {
    seq = 0;
    const entries = activityTimeline([step("r2", "mcp", "started"), step("r2", "mcp", "done"), step("r2", "mcp", "started"), step("r2", "link", "started")]);
    const run = entries[0]!;
    if (run.kind !== "run") throw new Error("not a run");
    expect(run.state).toBe("running");
    expect(run.steps.map((s) => s.state)).toEqual(["done", "started", "started"]);
    expect(activityRunning(entries)).toBe(true);
  });

  test("mergeActivity keeps each row once, in order", () => {
    seq = 0;
    const a = step("r", "x", "started");
    const b = step("r", "x", "done");
    expect(mergeActivity([a], [a, b]).map((e) => e.seq)).toEqual([1, 2]);
    const have = [a];
    expect(mergeActivity(have, [])).toBe(have);
  });

  test("fmtDuration", () => {
    expect(fmtDuration(320)).toBe("320 ms");
    expect(fmtDuration(1234)).toBe("1.2 s");
    expect(fmtDuration(42_000)).toBe("42 s");
    expect(fmtDuration(184_000)).toBe("3 min 4 s");
  });
});
