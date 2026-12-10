// The right panel of the session page: tabs for the panes that the session has. The logic is in lib/panel.ts.
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Activity, Circle, CircleCheck, CircleDot, Gauge, ListTodo, X } from "lucide-react";
import type { SessionStore } from "@sand/client-core/store.ts";
import {
  activityAvailable, availablePanes, contextFraction, latestTodo, selectPane, todoGroups, todoProgress, todosAvailable,
  type PaneMeta, type PaneSnapshot,
} from "@sand/client-core/panel.ts";
import { usageRows } from "@sand/client-core/usage.ts";
import { cn, fmtTokens } from "../lib/utils.ts";
import { SandboxActivity } from "./activity.tsx";
import { BackendLabel } from "./status.tsx";
import { Button } from "./ui/button.tsx";

/** A pane: the registry entry. A new pane is one entry in PANES and one component. */
export interface Pane extends PaneMeta {
  icon: ComponentType<{ className?: string }>;
  Component: ComponentType<{ snapshot: PaneSnapshot }>;
}

/**
 * The registry. The order is the order of the tabs.
 * Later panes go here: a file preview (opened from a path in the transcript, with the pane ID "file" and the path as
 * its state), a diff of the working tree, and so on. A pane needs only the snapshot; a pane with its own state
 * (the open file) takes it from the page through a prop of `SidePanel`, and then `available` hides the tab until the
 * person opens something.
 */
export const PANES: readonly Pane[] = [
  { id: "todos", label: "Todos", icon: ListTodo, available: todosAvailable, Component: TodosPane },
  { id: "activity", label: "Activity", icon: Activity, available: activityAvailable, Component: ActivityPane },
  { id: "context", label: "Context", icon: Gauge, Component: ContextPane },
];

/** The steps of the starts of the sandbox and its lifecycle (docs/web.md, "Activity of a sandbox"). */
function ActivityPane({ snapshot }: { snapshot: PaneSnapshot }) {
  const id = snapshot.session.sandboxId;
  return id ? <SandboxActivity sandboxId={id} /> : null;
}

/** The snapshot of the panes, from the live store. It changes with the meta part and with the latest todo list. */
export function usePaneSnapshot(store: SessionStore): PaneSnapshot {
  const ids = useSyncExternalStore(store.subscribeList, () => store.ids);
  useSyncExternalStore(store.subscribeMeta, () => store.metaVersion);
  const todoId = useMemo(() => latestTodo(ids, store.items)?.id, [ids, store]);
  const subscribeTodo = useCallback((cb: () => void) => (todoId ? store.subscribeItem(todoId, cb) : () => {}), [todoId, store]);
  const todoVersion = useSyncExternalStore(
    subscribeTodo,
    () => (todoId ? store.itemVersion(todoId) : 0),
  );
  const todo = todoId ? latestTodo([todoId], store.items) : undefined;
  return useMemo(
    () => ({ session: store.session, usage: store.usage, todo }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store.metaVersion, todo, todoVersion, store],
  );
}

/**
 * The phone sheet: a full-screen modal dialog. Focus moves into it and returns to the opener on close, Escape closes,
 * the rest of the page is inert and does not scroll. (The other sheets of the app do not use the history either.)
 */
export function PanelSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const node = ref.current!;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const behind = [...document.body.children].filter((el): el is HTMLElement => el instanceof HTMLElement && !el.contains(node));
    const was = behind.map((el) => el.inert);
    behind.forEach((el) => { el.inert = true; });
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    node.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      behind.forEach((el, i) => { el.inert = was[i]!; });
      document.body.style.overflow = overflow;
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return createPortal(
    <div ref={ref} role="dialog" aria-modal="true" aria-label="Session panel" tabIndex={-1} data-testid="side-panel-sheet"
      className="pt-safe pb-safe fixed inset-0 z-40 bg-background outline-none">
      {children}
    </div>,
    document.body,
  );
}

/** The tabs and the selected pane. `onSelect` stores the choice. */
export function SidePanel({ snapshot, selected, onSelect, onClose, modal }: { snapshot: PaneSnapshot; selected?: string; onSelect: (id: string) => void; onClose: () => void; modal?: boolean }) {
  const panes = availablePanes(PANES, snapshot);
  const pane = selectPane(panes, selected);
  return (
    <div className="flex h-full min-h-0 flex-col bg-muted/40" {...(modal ? {} : { role: "complementary", "aria-label": "Session panel" })}>
      <div className="flex h-11 shrink-0 items-center gap-1 px-2">
        <div className="flex min-w-0 flex-1 items-center gap-1" role="tablist">
          {panes.map((p) => (
            <button key={p.id} role="tab" aria-selected={p.id === pane?.id} onClick={() => onSelect(p.id)}
              className={cn("flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs", p.id === pane?.id ? "bg-foreground font-medium text-background" : "text-muted-foreground hover:bg-accent")}>
              <p.icon className="size-3.5" />{p.label}
            </button>
          ))}
        </div>
        <Button variant="ghost" size="iconSm" onClick={onClose} aria-label="Close the panel"><X /></Button>
      </div>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-2" role="tabpanel">
        {pane && <pane.Component snapshot={snapshot} />}
      </div>
    </div>
  );
}

function TodosPane({ snapshot }: { snapshot: PaneSnapshot }) {
  const todo = snapshot.todo;
  if (!todo || todo.entries.length === 0) return <p className="text-xs text-muted-foreground">The agent has no to-do list.</p>;
  const p = todoProgress(todo.entries);
  return (
    <div className="space-y-2" data-testid="todos-pane">
      <div className="rounded-xl bg-card p-3 shadow-xs ring-1 ring-border/40">
        <div className="mb-1 flex items-baseline justify-between text-xs">
          <span className="font-medium">{p.done}/{p.total} done</span>
          <span className="text-muted-foreground">{p.active > 0 ? `${p.active} in progress` : p.pending === 0 ? "All done" : `${p.pending} open`}</span>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-ok transition-[width]" style={{ width: `${p.ratio * 100}%` }} /></div>
      </div>
      <div className="space-y-2">
        {todoGroups(todo.entries).map((g, gi) => (
          <section key={gi} className="rounded-xl bg-card p-1 shadow-xs ring-1 ring-border/40">
            {g.group && <h3 className="px-2 pb-0.5 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{g.group}</h3>}
            <ul className="space-y-0.5">
              {g.entries.map((e, i) => (
                <li key={i} data-status={e.status} className={cn("flex items-start gap-2 rounded-lg px-2 py-1.5 text-[13px]", e.status === "in_progress" && "bg-accent", e.status === "completed" && "text-muted-foreground line-through", e.status === "in_progress" && "font-medium")}>
                  {e.status === "completed" ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-ok" /> : e.status === "in_progress" ? <CircleDot className="mt-0.5 size-3.5 shrink-0 text-warn" /> : <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
                  <span className="min-w-0 break-words">{e.text}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function ContextPane({ snapshot }: { snapshot: PaneSnapshot }) {
  const { session: s, usage: u } = snapshot;
  const frac = contextFraction(u);
  const has = (c: string) => s.capabilities.includes(c as never);
  const showTokens = has("usage.tokens") || u.source !== "none";
  const model = s.config.desiredModel ?? s.config.model;
  return (
    <div className="space-y-2 text-xs" data-testid="context-pane">
      {frac !== undefined && (
        <section className="rounded-xl bg-card p-3 shadow-xs ring-1 ring-border/40">
          <h3 className="mb-1.5 flex items-baseline justify-between"><span className="font-semibold">Context window</span><span className="text-muted-foreground">{Math.round(frac * 100)}%</span></h3>
          <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(frac * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div className={cn("h-full rounded-full", frac > 0.9 ? "bg-danger" : frac > 0.7 ? "bg-warn" : "bg-ok")} style={{ width: `${frac * 100}%` }} />
          </div>
          <div className="mt-1 text-muted-foreground">{fmtTokens(u.contextUsed ?? 0)} of {fmtTokens(u.contextSize ?? 0)} tokens</div>
        </section>
      )}
      {showTokens && (
        <Rows title="Usage (session total)" rows={usageRows(u)} />
      )}
      <Rows title="Agent" rows={[
        ["Harness", s.harnessLabel],
        ["Model", model ? <span className="font-mono">{model}</span> : "default"],
        ...(s.config.configStatus ? [["Model status", s.config.configStatus === "rejected" ? `rejected${s.config.configError ? `: ${s.config.configError}` : ""}` : s.config.configStatus] as [string, string]] : []),
        ["Approval mode", s.config.approvalMode === "ask" ? "Ask" : "Auto"],
        ...(s.config.approvalStatus === "pending" || s.config.approvalStatus === "rejected"
          ? [["Approval status", s.config.approvalStatus === "rejected" ? `rejected${s.config.approvalError ? `: ${s.config.approvalError}` : ""}` : "pending"] as [string, string]]
          : []),
        ...(s.config.mode ? [["Mode", s.config.mode] as [string, string]] : []),
        ...(s.config.thinking ? [["Thinking", s.config.thinking] as [string, string]] : []),
      ]} />
      <Rows title="Sandbox" rows={[
        ["Backend", <BackendLabel backend={s.backend} />],
        ["Sandbox", s.sandboxId ? <span className="font-mono">{s.sandboxId}</span> : "none now"],
        ["Status", s.status],
      ]} />
      <Rows title="Work" rows={[
        ["Project", s.project.name],
        ["Repositories", <span className="font-mono">{s.repos.join(", ") || "none"}</span>],
        ...(s.branch ? [["Branch", <span className="font-mono">{s.branch}</span>] as [string, React.ReactNode]] : []),
      ]} />
    </div>
  );
}

function Rows({ title, rows }: { title: string; rows: [string, React.ReactNode][] }) {
  return (
    <section className="rounded-xl bg-card p-3 shadow-xs ring-1 ring-border/40">
      <h3 className="mb-1.5 font-semibold">{title}</h3>
      <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1">
        {rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}
      </dl>
    </section>
  );
}
