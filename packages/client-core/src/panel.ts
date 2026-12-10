// The logic of the right panel of the session page, with no framework code (unit tests: test/web-panel.test.ts).
// The components are in components/panel.tsx.
import type { Item, SessionSummary, TodoEntry, Usage } from "./types.ts";

export type TodoItem = Extract<Item, { kind: "todo" }>;

/**
 * The latest todo list of the session. Both harnesses send one item with a fixed ID that they upsert (OMP: "todo",
 * Claude Code: "todo-<session>"), so the list is the last top-level todo item in the order of the transcript.
 * An item with a parent (a todo list of a subagent) is not the list of the session.
 */
export function latestTodo(ids: readonly string[], items: ReadonlyMap<string, Item>): TodoItem | undefined {
  for (let i = ids.length - 1; i >= 0; i--) {
    const it = items.get(ids[i]!);
    if (it && it.kind === "todo" && !it.parentItemId) return it;
  }
  return undefined;
}

export interface TodoProgress { done: number; active: number; pending: number; total: number; ratio: number }

export function todoProgress(entries: readonly TodoEntry[]): TodoProgress {
  let done = 0, active = 0;
  for (const e of entries) {
    if (e.status === "completed") done++;
    else if (e.status === "in_progress") active++;
  }
  const total = entries.length;
  return { done, active, pending: total - done - active, total, ratio: total === 0 ? 0 : done / total };
}

/** "3/7 done". */
export function todoSummary(entries: readonly TodoEntry[]): string {
  const p = todoProgress(entries);
  return `${p.done}/${p.total} done`;
}

/** The entries by group (OMP has phases), in the order of first appearance. Entries without a group are in one group with no name. */
export function todoGroups(entries: readonly TodoEntry[]): { group: string | undefined; entries: TodoEntry[] }[] {
  const out: { group: string | undefined; entries: TodoEntry[] }[] = [];
  for (const e of entries) {
    let g = out.find((x) => x.group === e.group);
    if (!g) out.push((g = { group: e.group, entries: [] }));
    g.entries.push(e);
  }
  return out;
}

/** What a pane gets: the part of the session snapshot that the panes show. It follows the live store. */
export interface PaneSnapshot {
  session: SessionSummary;
  usage: Usage;
  /** The latest todo list. No value: the session has none. */
  todo: TodoItem | undefined;
}

/** The parts of a pane that need no component. The registry of the page adds the icon and the component. */
export interface PaneMeta {
  id: string;
  label: string;
  /** No value: the pane is always available. */
  available?: (s: PaneSnapshot) => boolean;
}

export const todosAvailable = (s: PaneSnapshot): boolean => (s.todo?.entries.length ?? 0) > 0;

/** The activity of the sandbox (its start steps and lifecycle): only a session with a sandbox has one. */
export const activityAvailable = (s: PaneSnapshot): boolean => Boolean(s.session.sandboxId);

export function availablePanes<T extends PaneMeta>(panes: readonly T[], s: PaneSnapshot): T[] {
  return panes.filter((p) => !p.available || p.available(s));
}

/** The selected pane: `wanted` if it is available, else the first one. */
export function selectPane<T extends PaneMeta>(available: readonly T[], wanted?: string): T | undefined {
  return available.find((p) => p.id === wanted) ?? available[0];
}

/** The part of the context window that is in use, from 0 to 1. No value: the harness did not send both numbers. */
export function contextFraction(u: Usage): number | undefined {
  if (u.contextUsed === undefined || !u.contextSize || u.contextSize <= 0) return undefined;
  return Math.min(1, Math.max(0, u.contextUsed / u.contextSize));
}

/** What the browser remembers about the panel. No value in a field: the person did not choose. */
export interface PanelPrefs { open?: boolean; tab?: string }

export function parsePrefs(raw: string | null | undefined): PanelPrefs {
  if (!raw) return {};
  try {
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object") return {};
    const o = v as Record<string, unknown>;
    return { ...(typeof o.open === "boolean" ? { open: o.open } : {}), ...(typeof o.tab === "string" ? { tab: o.tab } : {}) };
  } catch {
    return {};
  }
}

/** The panel is open when the person chose so; with no choice it is open if the session has a todo list. */
export function panelOpen(prefs: PanelPrefs, hasTodos: boolean): boolean {
  return prefs.open ?? hasTodos;
}
