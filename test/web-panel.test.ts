// The logic of the right panel of the session page (packages/client-core/src/panel.ts).
import { describe, expect, test } from "bun:test";
import { SessionStore } from "@sand/client-core/store.ts";
import {
  activityAvailable, availablePanes, contextFraction, latestTodo, panelOpen, parsePrefs, selectPane, todoGroups, todoProgress, todoSummary, todosAvailable,
  type PaneMeta, type PaneSnapshot,
} from "@sand/client-core/panel.ts";
import type { Item, SessionSnapshot, SessionSummary, TodoEntry, Usage } from "@sand/client-core/types.ts";
import { EMPTY_USAGE } from "@sand/client-core/usage.ts";

const session = {
  id: "s", title: "t", project: { id: "p", name: "P", kind: "personal" }, repos: [], harness: "omp", harnessLabel: "OMP",
  backend: { id: "b", kind: "docker", label: "x", state: "online" }, mode: "chat", status: "idle", attention: "none", unread: false,
  createdAt: 0, updatedAt: 0, capabilities: [], config: { models: [] },
} as SessionSummary;
const usage: Usage = { ...EMPTY_USAGE };
const e = (status: TodoEntry["status"], text = "x", group?: string): TodoEntry => ({ text, status, ...(group ? { group } : {}) });
const todo = (id: string, entries: TodoEntry[], parentItemId?: string): Item => ({ kind: "todo", id, entries, ...(parentItemId ? { parentItemId } : {}) });
const msg = (id: string): Item => ({ kind: "assistant_message", id, text: "hi" });
const snap = (items: Item[]): SessionSnapshot => ({ session, items, requests: [], queue: [], usage, failure: null, lastSeq: 0 });

describe("latestTodo", () => {
  test("no todo item: no list", () => {
    const s = new SessionStore(snap([msg("a")]));
    expect(latestTodo(s.ids, s.items)).toBeUndefined();
  });

  test("the last todo item wins, and an upsert of the same ID changes the list", () => {
    const s = new SessionStore(snap([todo("t1", [e("pending")]), msg("a"), todo("t2", [e("pending"), e("pending")])]));
    expect(latestTodo(s.ids, s.items)?.id).toBe("t2");
    s.apply({ seq: 1, type: "item.upsert", item: todo("t2", [e("completed"), e("in_progress")]) });
    expect(latestTodo(s.ids, s.items)?.entries.map((x) => x.status)).toEqual(["completed", "in_progress"]);
  });

  test("a new todo item that arrives live replaces the older list", () => {
    const s = new SessionStore(snap([todo("t1", [e("pending")])]));
    s.apply({ seq: 1, type: "item.upsert", item: todo("t3", [e("completed")]) });
    expect(latestTodo(s.ids, s.items)?.id).toBe("t3");
  });

  test("the todo list of a subagent is not the list of the session", () => {
    const s = new SessionStore(snap([todo("t1", [e("pending")]), { kind: "subagent", id: "sa", status: "running" }, todo("t2", [e("completed")], "sa")]));
    expect(latestTodo(s.ids, s.items)?.id).toBe("t1");
  });
});

describe("todo progress", () => {
  test("counts done, active, and pending", () => {
    const entries = [e("completed"), e("completed"), e("in_progress"), e("pending"), e("pending")];
    expect(todoProgress(entries)).toEqual({ done: 2, active: 1, pending: 2, total: 5, ratio: 0.4 });
    expect(todoSummary(entries)).toBe("2/5 done");
  });

  test("an empty list has ratio 0, not NaN", () => {
    expect(todoProgress([])).toEqual({ done: 0, active: 0, pending: 0, total: 0, ratio: 0 });
  });

  test("groups keep the order of first appearance; no group is one unnamed group", () => {
    const g = todoGroups([e("pending", "a", "Plan"), e("pending", "b", "Build"), e("completed", "c", "Plan")]);
    expect(g.map((x) => [x.group, x.entries.map((y) => y.text)])).toEqual([["Plan", ["a", "c"]], ["Build", ["b"]]]);
    expect(todoGroups([e("pending")]).map((x) => x.group)).toEqual([undefined]);
  });
});

describe("panes", () => {
  const ps = (t?: Item): PaneSnapshot => ({ session, usage, todo: t && t.kind === "todo" ? t : undefined });
  const panes: PaneMeta[] = [{ id: "todos", label: "Todos", available: todosAvailable }, { id: "context", label: "Context" }];

  test("the todo pane needs a list with entries; the context pane is always there", () => {
    expect(availablePanes(panes, ps()).map((p) => p.id)).toEqual(["context"]);
    expect(availablePanes(panes, ps(todo("t", []))).map((p) => p.id)).toEqual(["context"]);
    expect(availablePanes(panes, ps(todo("t", [e("pending")]))).map((p) => p.id)).toEqual(["todos", "context"]);
  });

  test("the activity pane needs a session with a sandbox", () => {
    expect(activityAvailable(ps())).toBe(false);
    expect(activityAvailable({ ...ps(), session: { ...session, sandboxId: "sbx_1" } })).toBe(true);
  });

  test("selectPane falls back to the first available pane", () => {
    const av = availablePanes(panes, ps());
    expect(selectPane(av, "todos")?.id).toBe("context");
    expect(selectPane(av, "context")?.id).toBe("context");
    expect(selectPane([], "context")).toBeUndefined();
  });
});

describe("context and prefs", () => {
  test("contextFraction needs both numbers and is clamped", () => {
    expect(contextFraction(usage)).toBeUndefined();
    expect(contextFraction({ ...usage, contextUsed: 50 })).toBeUndefined();
    expect(contextFraction({ ...usage, contextUsed: 50, contextSize: 200 })).toBe(0.25);
    expect(contextFraction({ ...usage, contextUsed: 500, contextSize: 200 })).toBe(1);
    expect(contextFraction({ ...usage, contextUsed: 0, contextSize: 0 })).toBeUndefined();
  });

  test("parsePrefs ignores bad data; panelOpen defaults to open when there are todos", () => {
    expect(parsePrefs(null)).toEqual({});
    expect(parsePrefs("not json")).toEqual({});
    expect(parsePrefs('{"open":"yes","tab":3}')).toEqual({});
    expect(parsePrefs('{"open":false,"tab":"context"}')).toEqual({ open: false, tab: "context" });
    expect(panelOpen({}, true)).toBe(true);
    expect(panelOpen({}, false)).toBe(false);
    expect(panelOpen({ open: false }, true)).toBe(false);
    expect(panelOpen({ open: true }, false)).toBe(true);
  });
});
