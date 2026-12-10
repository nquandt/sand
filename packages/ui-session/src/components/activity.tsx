// The activity timeline of a sandbox: how it started (the steps of each start, with their log lines folded), and its
// lifecycle (made, started, stopped, retired). The chat view shows it as the "Activity" pane; the Sandboxes page shows
// it under a sandbox. The logic is in @sand/client-core/activity.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, CircleCheck, History, LoaderCircle } from "lucide-react";
import {
  activityRunning, activityTimeline, fmtDuration, mergeActivity,
  type ActivityEvent, type LifecycleView, type RunView, type StepView, type TimelineEntry,
} from "@sand/client-core/activity.ts";
import { startPoll } from "@sand/client-core/page-activity.ts";
import { useSandApi } from "../context.tsx";
import { useNow } from "../lib/hooks.ts";
import { pageActivity } from "../lib/page-activity.ts";
import { cn, relTime } from "../lib/utils.ts";
import { ErrorState, LoadingState } from "./app-state.tsx";

/** The time between two requests: shorter while a start runs (decision: a poll, not a stream, in slice 1). */
const POLL_MS = 5_000;
const POLL_RUNNING_MS = 2_000;

/** The rows of a sandbox, with a poll for new rows. The poll stops while the page is out of use (lib/page-activity.ts). */
export function useSandboxActivity(sandboxId: string): { entries: TimelineEntry[] | undefined; error: string | null } {
  const api = useSandApi();
  const [events, setEvents] = useState<ActivityEvent[]>();
  const [error, setError] = useState<string | null>(null);
  const next = useRef(0);
  const entries = useMemo(() => (events ? activityTimeline(events) : undefined), [events]);
  const running = entries ? activityRunning(entries) : false;
  useEffect(() => {
    setEvents(undefined);
    setError(null);
    next.current = 0;
  }, [sandboxId]);
  useEffect(() => {
    let live = true;
    const stop = startPoll(pageActivity, async () => {
      try {
        const page = await api.getSandboxActivity(sandboxId, next.current);
        if (!live) return;
        next.current = page.next;
        setEvents((have) => mergeActivity(have ?? [], page.events));
        setError(null);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    }, () => (running ? POLL_RUNNING_MS : POLL_MS));
    return () => { live = false; stop(); };
  }, [api, sandboxId, running]);
  return { entries, error };
}

/** The timeline of one sandbox, with its own poll. */
export function SandboxActivity({ sandboxId, className }: { sandboxId: string; className?: string }) {
  const { entries, error } = useSandboxActivity(sandboxId);
  return <ActivityList entries={entries} error={error} className={className} />;
}

/** The view with no data access (tests render it with fixed entries). */
export function ActivityList({ entries, error, className, now: fixedNow }: { entries: TimelineEntry[] | undefined; error?: string | null; className?: string; now?: number }) {
  const clock = useNow(15_000);
  const now = fixedNow ?? clock;
  return (
    <div className={cn("space-y-2 text-xs", className)} data-testid="activity">
      {error && <ErrorState>The activity did not load: {error}</ErrorState>}
      {!entries && !error && <LoadingState />}
      {entries?.length === 0 && <p className="text-muted-foreground">No activity of this sandbox yet. A start of the sandbox shows its steps here.</p>}
      {entries?.map((entry) =>
        entry.kind === "run" ? <RunCard key={entry.runId} run={entry} now={now} />
          : entry.kind === "lifecycle" ? <LifecycleRow key={entry.seq} row={entry} now={now} />
            : <p key={entry.seq} className="px-1 text-muted-foreground">{entry.type} · {relTime(entry.at, now)} ago</p>,
      )}
    </div>
  );
}

function RunCard({ run, now }: { run: RunView; now: number }) {
  const total = run.steps.reduce((sum, step) => sum + (step.ms ?? 0), 0);
  return (
    <section className="rounded-xl bg-card p-2 shadow-xs ring-1 ring-border/40" data-testid="activity-run" data-state={run.state}>
      <h3 className="flex items-center gap-1.5 px-1 pb-1">
        <StateIcon state={run.state === "running" ? "started" : run.state} />
        <span className="font-semibold">{run.label}</span>
        <span className="text-muted-foreground">
          {run.state === "running" ? "running" : run.state === "failed" ? "with a failed step" : total > 0 ? `in ${fmtDuration(total)}` : "done"}
        </span>
        <span className="ml-auto text-muted-foreground" title={new Date(run.at).toLocaleString()}>{relTime(run.at, now) === "now" ? "now" : `${relTime(run.at, now)} ago`}</span>
      </h3>
      <ol className="space-y-0.5">
        {run.steps.map((step, i) => <StepRow key={`${step.step}-${i}`} step={step} />)}
      </ol>
    </section>
  );
}

function StepRow({ step }: { step: StepView }) {
  const head = (
    <span className="flex min-w-0 items-center gap-1.5">
      <StateIcon state={step.state} />
      <span className={cn("min-w-0 flex-1 truncate", step.state === "failed" && "font-medium text-danger")}>{step.label}</span>
      {step.ms !== undefined && <span className="shrink-0 text-muted-foreground">{fmtDuration(step.ms)}</span>}
    </span>
  );
  const detail = step.lines.length > 0 || step.message;
  if (!detail) return <li className="rounded-lg px-1 py-1" data-step={step.step} data-state={step.state}>{head}</li>;
  return (
    <li className="rounded-lg px-1 py-1" data-step={step.step} data-state={step.state}>
      {/* A failed step is open: its message is the reason of the failure. */}
      <details open={step.state === "failed"}>
        <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">{head}</summary>
        {step.message && step.state === "failed" && <p className="mt-1 break-words pl-5 text-danger">{step.message}</p>}
        {step.lines.length > 0 && (
          <pre className="mt-1 ml-5 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted px-2 py-1 font-mono text-[11px] leading-4 text-muted-foreground">{step.lines.join("\n")}</pre>
        )}
      </details>
    </li>
  );
}

function LifecycleRow({ row, now }: { row: LifecycleView; now: number }) {
  return (
    <div className="flex items-start gap-1.5 px-1 py-0.5 text-muted-foreground" data-testid="activity-lifecycle" data-action={row.action}>
      <History className="mt-0.5 size-3.5 shrink-0" />
      <span className="min-w-0 flex-1 break-words">
        <span className="font-medium text-foreground">{row.label}</span>
        {row.automatic ? " automatically" : ""}
        {row.message ? ` · ${row.message}` : ""}
      </span>
      <span className="shrink-0" title={new Date(row.at).toLocaleString()}>{relTime(row.at, now) === "now" ? "now" : `${relTime(row.at, now)} ago`}</span>
    </div>
  );
}

function StateIcon({ state }: { state: StepView["state"] }) {
  if (state === "done") return <CircleCheck className="size-3.5 shrink-0 text-ok" aria-label="done" />;
  if (state === "failed") return <CircleAlert className="size-3.5 shrink-0 text-danger" aria-label="failed" />;
  return <LoaderCircle className="size-3.5 shrink-0 animate-spin text-warn" aria-label="running" />;
}
