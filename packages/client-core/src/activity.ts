// The activity timeline of a sandbox (GET /v1/sandboxes/<id>/activity), with no framework code. The control plane
// writes the rows (src/control/activity.ts); this module groups them for the pane. Unit tests: test/web-activity.test.ts.

/** One row as the control plane sends it. A later version can add types: the view shows an unknown type as "other". */
export interface ActivityEvent {
  seq: number;
  at: string;
  type: string;
  data: Record<string, unknown>;
}

export interface ActivityPage {
  events: ActivityEvent[];
  /** The `after` of the next request: the last sequence number of the page, or the `after` of this request. */
  next: number;
}

export type StepState = "started" | "done" | "failed";

export interface StepView {
  step: string;
  label: string;
  state: StepState;
  /** The time of the first row of the step, in ms since 1970. */
  at: number;
  ms?: number;
  message?: string;
  lines: string[];
}

export interface RunView {
  kind: "run";
  runId: string;
  /** "create", "start", or "recreate". */
  run: string;
  label: string;
  state: "running" | "done" | "failed";
  at: number;
  /** The last sequence number of the run: the order in the timeline. */
  seq: number;
  steps: StepView[];
}

export interface LifecycleView {
  kind: "lifecycle";
  action: string;
  label: string;
  actor: string;
  automatic: boolean;
  message?: string;
  at: number;
  seq: number;
}

export interface OtherView {
  kind: "other";
  type: string;
  at: number;
  seq: number;
}

export type TimelineEntry = RunView | LifecycleView | OtherView;

const STEP_LABELS: Record<string, string> = {
  compute: "Make the compute",
  start: "Start the compute",
  connect: "Sandbox token and settings",
  network: "Sandbox network",
  "azure-login": "Azure sign-in",
  clone: "Clone the repositories",
  mcp: "MCP servers",
  instructions: "Harness instructions",
  "agent-setup": "Agent setup",
  link: "Connection program",
  bridge: "Chat bridge",
};

const RUN_LABELS: Record<string, string> = {
  create: "New sandbox",
  start: "Start",
  recreate: "New compute",
};

const LIFECYCLE_LABELS: Record<string, string> = {
  create: "Made",
  start: "Started",
  stop: "Stopped",
  retire: "Retired",
  recreate: "New compute made",
  remove: "Compute removed",
};

export const stepLabel = (step: string): string => STEP_LABELS[step] ?? step;

const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const time = (at: string): number => Date.parse(at) || 0;

/** Add a page to the rows that the view has: by sequence number, each row one time. */
export function mergeActivity(have: readonly ActivityEvent[], page: readonly ActivityEvent[]): ActivityEvent[] {
  if (page.length === 0) return have as ActivityEvent[];
  const bySeq = new Map(have.map((event) => [event.seq, event]));
  for (const event of page) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The entries of the timeline, the newest first. The steps of one start (one `runId`) are one entry, in their order;
 * a step has the state of its last row. A run is "running" if a step has only its `started` row (a failed step does
 * not stop a start), else "failed" if a step failed, else "done".
 */
export function activityTimeline(events: readonly ActivityEvent[]): TimelineEntry[] {
  const out: TimelineEntry[] = [];
  const runs = new Map<string, RunView>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const d = event.data;
    if (event.type === "startup.step" && text(d.runId) && text(d.step)) {
      const runId = text(d.runId)!;
      let run = runs.get(runId);
      if (!run) {
        const kind = text(d.run) ?? "start";
        run = { kind: "run", runId, run: kind, label: RUN_LABELS[kind] ?? kind, state: "running", at: time(event.at), seq: event.seq, steps: [] };
        runs.set(runId, run);
        out.push(run);
      }
      run.seq = event.seq;
      const name = text(d.step)!;
      const state: StepState = d.state === "done" || d.state === "failed" ? d.state : "started";
      let step = run.steps.find((s) => s.step === name && s.state === "started");
      if (!step || state === "started") {
        step = { step: name, label: stepLabel(name), state, at: time(event.at), lines: [] };
        run.steps.push(step);
      }
      step.state = state;
      if (typeof d.ms === "number") step.ms = d.ms;
      if (text(d.message)) step.message = text(d.message);
      if (Array.isArray(d.lines)) step.lines = d.lines.filter((line): line is string => typeof line === "string");
      continue;
    }
    if (event.type === "sandbox.lifecycle" && text(d.action)) {
      const action = text(d.action)!;
      out.push({
        kind: "lifecycle", action, label: LIFECYCLE_LABELS[action] ?? action, actor: text(d.actor) ?? "",
        automatic: d.automatic === true, ...(text(d.message) ? { message: text(d.message) } : {}), at: time(event.at), seq: event.seq,
      });
      continue;
    }
    out.push({ kind: "other", type: event.type, at: time(event.at), seq: event.seq });
  }
  for (const run of runs.values()) {
    run.state = run.steps.some((s) => s.state === "started") ? "running" : run.steps.some((s) => s.state === "failed") ? "failed" : "done";
  }
  return out.sort((a, b) => b.seq - a.seq);
}

/** True while a start runs: the view asks for new rows more often. */
export function activityRunning(entries: readonly TimelineEntry[]): boolean {
  return entries.some((entry) => entry.kind === "run" && entry.state === "running");
}

/** "1.2 s", "3 min 4 s". */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)} min ${s % 60} s`;
}
