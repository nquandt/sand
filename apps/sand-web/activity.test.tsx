import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { activityTimeline, type ActivityEvent } from "@sand/client-core/activity.ts";
import { ActivityList } from "@sand/ui-session/components/activity.tsx";

const now = Date.parse("2026-01-01T00:05:00.000Z");
const row = (seq: number, type: string, data: Record<string, unknown>): ActivityEvent => ({ seq, at: "2026-01-01T00:00:00.000Z", type, data });
const step = (seq: number, step: string, state: string, extra: Record<string, unknown> = {}) =>
  row(seq, "startup.step", { runId: "r1", run: "start", step, source: "control", state, ...extra });
const render = (events: ActivityEvent[] | undefined, error: string | null = null) =>
  renderToStaticMarkup(createElement(ActivityList, { entries: events && activityTimeline(events), error, now }));

describe("the Activity pane", () => {
  test("shows the steps of a start; a failed step is open with its message and lines", () => {
    const html = render([
      row(1, "sandbox.lifecycle", { action: "start", actor: "user:a" }),
      step(2, "start", "started"), step(3, "start", "done", { ms: 2100 }),
      step(4, "clone", "started"), step(5, "clone", "failed", { ms: 300, message: "Repository not found", lines: ["fatal: repository not found"] }),
      step(6, "link", "started"),
    ]);
    expect(html).toContain("Start the compute");
    expect(html).toContain("2.1 s");
    expect(html).toContain('data-step="clone" data-state="failed"><details open=""');
    expect(html).toContain("Repository not found");
    expect(html).toContain("fatal: repository not found");
    expect(html).toContain('data-step="link" data-state="started"');
    // A step runs: the run runs, with the failed step in it.
    expect(html).toContain('data-testid="activity-run" data-state="running"');
    expect(html).toContain("Started");
    expect(html).toContain("5m ago");
  });

  test("a done step with lines is closed", () => {
    const html = render([step(1, "mcp", "started"), step(2, "mcp", "done", { ms: 5, lines: ["github: ok"] })]);
    expect(html).toContain("<details>");
    expect(html).toContain("github: ok");
  });

  test("empty, loading, and error", () => {
    expect(render([])).toContain("No activity of this sandbox yet");
    expect(render(undefined)).not.toContain("No activity");
    expect(render(undefined, "boom")).toContain("The activity did not load: boom");
  });
});
