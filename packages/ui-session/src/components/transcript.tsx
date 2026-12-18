// The transcript: a virtual list over the session store (from spikes/web-stack/react/src/main.tsx).
import { createContext, lazy, memo, Suspense, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown, Ban, Bot, Brain, Check, ChevronRight, Circle, CircleCheck, CircleDot, FileDiff, FilePen, FileText, Globe, Layers,
  CircleAlert, Footprints, Info, ListTodo, Loader2, Search, SquareTerminal, Timer, Wrench, X,
} from "lucide-react";
import { Markdown } from "../lib/markdown.tsx";
import { CopyButton } from "./copy-button.tsx";
import type { SessionStore } from "@sand/client-core/store.ts";
import { attachFollow } from "../lib/follow.ts";
import { estimateHeight } from "../lib/estimate.ts";
import type { Item, ToolDetail } from "@sand/client-core/types.ts";
import { useTheme } from "../lib/theme.ts";
import { cn } from "../lib/utils.ts";
import { buildRows, useDensity, type Density, type RowSpec } from "../lib/density.ts";
import { describeTool, toolSummary, type ToolView } from "../lib/tool-display.ts";

const PatchDiff = lazy(() => import("@pierre/diffs/react").then((m) => ({ default: m.PatchDiff })));

const StoreCtx = createContext<SessionStore>(null!);
/** Opens a pane of the side panel by its ID. No value: the page has no side panel, and the transcript shows the full to-do list. */
const OpenPaneCtx = createContext<((paneId: string) => void) | undefined>(undefined);
/** Which rows are open or closed, for each density. It stays when a row leaves the virtual window. */
const openState: Record<Density, Map<string, boolean>> = { compact: new Map(), detailed: new Map(), verbose: new Map() };
const DensityCtx = createContext<Density>("detailed");

function useItem(store: SessionStore, id: string) {
  useSyncExternalStore((cb) => store.subscribeItem(id, cb), () => store.itemVersion(id));
  return store.items.get(id)!;
}

export function Transcript({ store, focusId, className, onOpenPane, before }: { store: SessionStore; focusId?: string; className?: string; onOpenPane?: (paneId: string) => void; before?: ReactNode }) {
  const ids = useSyncExternalStore(store.subscribeList, () => store.ids);
  const [density] = useDensity();
  const specs = useMemo(() => buildRows(ids, (id) => store.items.get(id)?.kind, density), [ids, store, density]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followRef = useRef<ReturnType<typeof attachFollow>>(undefined);
  const [atBottom, setAtBottom] = useState(true);
  const [flashId, setFlashId] = useState<string>();
  const v = useVirtualizer({
    count: specs.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => specs[i]!.steps ? 36 : estimateHeight(store.items.get(specs[i]!.ids[0]!), Math.min(scrollRef.current?.clientWidth ?? 800, 820)),
    getItemKey: (i) => specs[i]!.key,
    overscan: 6,
    paddingStart: 12,
    paddingEnd: 16,
  });

  useEffect(() => {
    const el = scrollRef.current!, content = contentRef.current!;
    const f = attachFollow(el, content);
    followRef.current = f;
    const onScroll = () => setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 40);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => { f.dispose(); el.removeEventListener("scroll", onScroll); };
  }, []);

  // A link from the search: open the parents, scroll to the item, and flash it.
  useLayoutEffect(() => {
    if (!focusId) return;
    const top = ids[store.indexOf(focusId)];
    const idx = top === undefined ? -1 : specs.findIndex((r) => r.ids.includes(top));
    if (idx < 0) return;
    for (const a of store.ancestors(focusId)) openState[density].set(a, true);
    if (specs[idx]!.steps) openState[density].set(specs[idx]!.key, true);
    if (followRef.current) followRef.current.state.following = false;
    setFlashId(specs[idx]!.key);
    const go = () => v.scrollToIndex(idx, { align: "center" });
    go();
    const t1 = setTimeout(go, 80), t2 = setTimeout(go, 300), t3 = setTimeout(() => setFlashId(undefined), 2600);
    return () => { clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId]);

  const rows = v.getVirtualItems();
  return (
    <StoreCtx.Provider value={store}>
      <DensityCtx.Provider value={density}>
      <OpenPaneCtx.Provider value={onOpenPane}>
      <div className={cn("relative flex min-h-0 flex-1 flex-col", className)}>
        {before}
        <div ref={scrollRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]" data-testid="transcript">
          <div ref={contentRef} style={{ height: v.getTotalSize(), position: "relative" }}>
            <div style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${rows[0]?.start ?? 0}px)` }}>
              {rows.map((r) => (
                <div key={r.key} data-index={r.index} data-id={specs[r.index]!.ids[0]} ref={v.measureElement} className="mx-auto max-w-[820px] px-3 py-1 sm:px-5">
                  <div className={cn(flashId === specs[r.index]!.key && "flash")}>
                    {specs[r.index]!.steps ? <Steps spec={specs[r.index]!} /> : <Row id={specs[r.index]!.ids[0]!} />}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        {!atBottom && (
          <button onClick={() => { if (followRef.current) { followRef.current.state.following = true; followRef.current.pin(); } v.scrollToIndex(specs.length - 1, { align: "end" }); }}
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-border bg-card px-3 py-1 text-xs shadow-md hover:bg-accent">
            <ArrowDown className="size-3.5" /> Latest
          </button>
        )}
      </div>
      </OpenPaneCtx.Provider>
      </DensityCtx.Provider>
    </StoreCtx.Provider>
  );
}

const Row = memo(function Row({ id }: { id: string }) {
  const store = useContext(StoreCtx);
  const it = useItem(store, id);
  return <ItemView it={it} />;
});

function ItemView({ it }: { it: Item }) {
  const store = useContext(StoreCtx);
  switch (it.kind) {
    case "user_message":
      return (
        <div className="flex justify-end py-1.5">
          <div className="min-w-0 max-w-[88%] rounded-2xl rounded-br-md bg-user px-3.5 py-2 text-[14px]"><Markdown text={it.text} streaming={false} /></div>
        </div>
      );
    case "assistant_message": {
      const draft = store.isDraft(it.id);
      return <AssistantMessage text={store.text(it.id)} draft={draft} />;
    }
    case "reasoning": return <Reasoning id={it.id} />;
    case "tool_call": return <ToolCall item={it} />;
    case "subagent": return <Subagent item={it} />;
    case "todo": return <Todo item={it} />;
    case "background_job":
      return (
        <div className="flex items-center gap-2 rounded-md border border-dashed border-border px-2.5 py-1.5 text-xs text-muted-foreground">
          <StatusIcon status={it.status} />
          <Timer className="size-3.5 shrink-0" /> <span className="shrink-0 whitespace-nowrap font-medium text-foreground">Background job</span>
          <span className="min-w-0 truncate font-mono">{it.label}</span>
        </div>
      );
    case "compaction":
      return (
        <div className="flex items-center gap-3 py-2 text-[11px] text-muted-foreground">
          <div className="h-px flex-1 bg-border" />
          <Layers className="size-3.5" /> {it.status === "running" ? "Compacting the context…" : "Context compacted. Earlier items stay here, the agent sees a summary."}
          <div className="h-px flex-1 bg-border" />
        </div>
      );
    case "notice":
      return (
        <div className={cn("flex items-center gap-2 py-1 text-xs", it.level === "error" ? "text-destructive" : "text-muted-foreground")} role="status">
          {it.level === "error" ? <CircleAlert className="size-3.5 shrink-0" /> : <Info className="size-3.5 shrink-0" />}
          <span>{it.text}</span>
        </div>
      );
  }
}

/**
 * An agent message. Under a finished message, a button copies its Markdown source (the text of the item, not the
 * rendered text); it shows on hover and keyboard focus, and always on a touch screen.
 */
export function AssistantMessage({ text, draft }: { text: string; draft: boolean }) {
  return (
    <div className="group py-1.5 text-[14px]">
      <div className={cn(draft && "draft-caret")}><Markdown text={text} streaming={draft} /></div>
      {!draft && text.trim() !== "" && (
        <div className="mt-0.5 -ml-1.5 flex opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
          <CopyButton text={text} label="Copy message" />
        </div>
      )}
    </div>
  );
}

/** Whether a row is open: what the person chose in this density, else open in verbose mode only. */
function useOpen(id: string) {
  const density = useContext(DensityCtx);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const open = openState[density].get(id) ?? density === "verbose";
  const toggle = () => { openState[density].set(id, !open); rerender(); };
  return [open, toggle] as const;
}

/** Compact mode: a run of tool calls, thoughts and subagents in one line, which opens to the steps in detailed form. */
function Steps({ spec }: { spec: RowSpec }) {
  const store = useContext(StoreCtx);
  const ids = spec.ids;
  useSyncExternalStore(
    (cb) => { const offs = ids.map((id) => store.subscribeItem(id, cb)); return () => offs.forEach((off) => off()); },
    () => ids.map((id) => store.itemVersion(id)).join(","),
  );
  const [open, toggle] = useOpen(spec.key);
  const items = ids.map((id) => store.items.get(id)).filter((it): it is Item => !!it);
  const status = items.some((it) => "status" in it && it.status === "running") ? "running"
    : items.some((it) => "status" in it && it.status === "failed") ? "failed" : "completed";
  const calls = items.filter((it) => it.kind === "tool_call" || it.kind === "subagent");
  const names = [...new Set(calls.map((it) => it.kind === "tool_call" ? describeTool(it.name, it.detail).tool : "subagent"))];
  const last = calls.at(-1);
  const now = status === "running" && last?.kind === "tool_call" ? toolSummary(describeTool(last.name, last.detail)) : undefined;
  const thoughts = items.length - calls.length;
  const count = calls.length > 0 ? `${calls.length} ${calls.length === 1 ? "step" : "steps"}` : `${thoughts} ${thoughts === 1 ? "thought" : "thoughts"}`;
  return (
    <div className="py-0.5">
      <button onClick={toggle} aria-expanded={open} data-tool-toggle className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-1 text-left text-xs text-muted-foreground hover:bg-accent">
        <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        {status === "running" ? <StatusIcon status="running" /> : status === "failed" ? <StatusIcon status="failed" /> : <Footprints className="size-3.5 shrink-0" />}
        <span className="shrink-0 font-medium text-foreground">{count}</span>
        <span className="min-w-0 truncate font-mono opacity-80">{now ?? names.join(", ")}</span>
      </button>
      {open && (
        <div className="mt-1 ml-[9px] space-y-1.5 border-l-2 border-border pl-2.5">
          {ids.map((id) => <Child key={id} id={id} />)}
        </div>
      )}
    </div>
  );
}

function Reasoning({ id }: { id: string }) {
  const store = useContext(StoreCtx);
  useItem(store, id);
  const [open, toggle] = useOpen(id);
  const text = store.text(id);
  const draft = store.isDraft(id);
  return (
    <div className="py-0.5">
      <button onClick={toggle} aria-expanded={open} className="flex max-w-full items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted-foreground hover:bg-accent">
        <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
        <Brain className="size-3.5 shrink-0" />
        <span className="font-medium">{draft ? "Thinking…" : "Thought"}</span>
        {!open && <span className="min-w-0 truncate opacity-70">{text.split("\n").filter(Boolean).at(-1)}</span>}
      </button>
      {open && <div className="mt-1 ml-[9px] border-l-2 border-border pl-3 text-[13px] text-muted-foreground italic"><Markdown text={text} streaming={draft} /></div>}
    </div>
  );
}

function StatusIcon({ status }: { status: "running" | "completed" | "failed" | "canceled" }) {
  if (status === "running") return <Loader2 className="size-3.5 shrink-0 animate-spin text-warn" aria-label="Running" />;
  if (status === "failed") return <X className="size-3.5 shrink-0 text-danger" aria-label="Failed" />;
  if (status === "canceled") return <Ban className="size-3.5 shrink-0 text-muted-foreground" aria-label="Canceled" />;
  return <Check className="size-3.5 shrink-0 text-ok" aria-label="Completed" />;
}

function toolIcon(d: ToolDetail) {
  switch (d.type) {
    case "shell": return SquareTerminal;
    case "read": return FileText;
    case "edit": return FileDiff;
    case "write": return FilePen;
    case "search": return Search;
    case "fetch": return Globe;
    default: return Wrench;
  }
}
function diffStat(diff?: string) {
  if (!diff) return undefined;
  let add = 0, del = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) add++;
    else if (l.startsWith("-") && !l.startsWith("---")) del++;
  }
  return { add, del };
}

function ToolCall({ item, nested }: { item: Extract<Item, { kind: "tool_call" }>; nested?: boolean }) {
  const store = useContext(StoreCtx);
  const [open, toggle] = useOpen(item.id);
  const d = item.detail;
  const kids = store.children.get(item.id) ?? [];
  const sub = kids.map((k) => store.items.get(k)).find((x) => x?.kind === "subagent");
  // A tool call that started a subagent shows as the subagent.
  if (sub && sub.kind === "subagent") return <Subagent item={sub} tool={item} nested={nested} />;
  const view = describeTool(item.name, d);
  const Icon = toolIcon(view.detail);
  const stat = d.type === "edit" ? diffStat(d.diff) : undefined;
  const summary = toolSummary(view);
  return (
    <div className={cn("rounded-md border border-border bg-card", item.status === "failed" && "border-danger/40")}>
      <button onClick={toggle} aria-expanded={open} data-tool-toggle title={view.fullName}
        className="flex min-h-9 w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent">
        <StatusIcon status={item.status} />
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="max-w-[55%] shrink-0 truncate font-mono font-semibold">
          {view.server && <span className="font-normal text-muted-foreground">{view.server} · </span>}{view.tool}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{summary}</span>
        {stat && <span className="shrink-0 font-mono text-[11px]"><span className="text-ok">+{stat.add}</span> <span className="text-danger">−{stat.del}</span></span>}
        {d.type === "shell" && d.exitCode !== undefined && d.exitCode !== 0 && <span className="shrink-0 font-mono text-[11px] text-danger">exit {d.exitCode}</span>}
        {d.type === "search" && d.resultCount !== undefined && <span className="shrink-0 text-[11px] text-muted-foreground">{d.resultCount} hits</span>}
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
      </button>
      {item.status === "running" && d.type === "shell" && !open && d.output && (
        <pre className="max-h-[4.5em] overflow-hidden border-t border-border px-2.5 py-1 font-mono text-[11px] leading-[1.5em] whitespace-pre-wrap text-muted-foreground">{d.output.split("\n").slice(-3).join("\n")}</pre>
      )}
      {open && <div className="border-t border-border" data-tool-body><ToolBody item={item} view={view} kids={kids} /></div>}
    </div>
  );
}

const STATUS_TEXT = { running: "Running", completed: "Completed", failed: "Failed", canceled: "Canceled" } as const;

/** The card of a tool call: what was called, how, and with what. */
function ToolMeta({ item, view }: { item: Extract<Item, { kind: "tool_call" }>; view: ToolView }) {
  const d = view.detail;
  const target = d.type === "read" || d.type === "write" || d.type === "edit" ? d.path : undefined;
  const intent = d.type === "other" ? d.title : undefined;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 px-1 text-[11.5px]">
      <dt className="text-muted-foreground">Tool</dt>
      <dd className="flex min-w-0 items-center gap-1 font-mono"><span className="min-w-0 break-all">{view.fullName}</span><CopyButton text={view.fullName} label="Copy the tool name" /></dd>
      {view.server && <><dt className="text-muted-foreground">Server</dt><dd className="font-mono">{view.server}</dd></>}
      {view.via && <><dt className="text-muted-foreground">Called through</dt><dd>{view.via === "gateway" ? `the MCP gateway (${item.name === view.fullName ? "call_tool" : item.name})` : `an omp device (write xd://${view.fullName})`}</dd></>}
      <dt className="text-muted-foreground">Status</dt><dd>{STATUS_TEXT[item.status]}</dd>
      {intent && <><dt className="text-muted-foreground">Intent</dt><dd>{intent}</dd></>}
      {target && <><dt className="text-muted-foreground">Path</dt><dd className="font-mono break-all">{target}</dd></>}
    </dl>
  );
}

function Json({ label, value }: { label: string; value: unknown }) {
  if (value === undefined) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text || text === "{}") return null;
  return (
    <div className="overflow-hidden rounded border border-border bg-code">
      <div className="flex items-center justify-between border-b border-border px-2 py-0.5 text-[11px] text-muted-foreground">
        <span>{label}</span><CopyButton text={text} label={`Copy the ${label.toLowerCase()}`} />
      </div>
      <pre className="scrollbar-thin max-h-80 overflow-auto px-2 py-1.5 font-mono text-[11.5px] leading-[1.45] whitespace-pre-wrap break-words">{text}</pre>
    </div>
  );
}

function ToolBody({ item, view, kids }: { item: Extract<Item, { kind: "tool_call" }>; view: ToolView; kids: string[] }) {
  const d = view.detail;
  const { resolved } = useTheme();
  return (
    <div className="space-y-2 p-2">
      <ToolMeta item={item} view={view} />
      {item.error && <div className="rounded bg-danger-bg px-2 py-1 text-xs text-danger">{item.error}</div>}
      {d.type === "shell" && (
        <div className="overflow-hidden rounded border border-border bg-code">
          <div className="flex items-center gap-2 border-b border-border px-2 py-1 font-mono text-[11px] text-muted-foreground">
            <span className="truncate">{d.cwd ?? ""} $ {d.command}</span>
            {d.exitCode !== undefined && <span className={cn("ml-auto shrink-0", d.exitCode === 0 ? "text-ok" : "text-danger")}>exit {d.exitCode}</span>}
          </div>
          <pre className="scrollbar-thin max-h-80 overflow-auto px-2 py-1.5 font-mono text-[11.5px] leading-[1.45]">{d.output || (item.status === "running" ? "…" : "(no output)")}</pre>
        </div>
      )}
      {d.type === "edit" && d.diff && (
        <div className="overflow-hidden rounded border border-border text-[12px]">
          <Suspense fallback={<pre className="overflow-auto p-2 font-mono text-[11px]">{d.diff}</pre>}>
            <PatchDiff patch={d.diff} options={{ diffStyle: "unified", themeType: resolved, theme: { light: "github-light", dark: "github-dark" }, overflow: "wrap" }} />
          </Suspense>
        </div>
      )}
      {d.type === "search" && <div className="px-1 text-xs text-muted-foreground">{d.resultCount ?? 0} matches for <code className="font-mono">{d.query}</code>. The full list loads on demand (mock).</div>}
      {d.type === "fetch" && <a href={d.url} target="_blank" rel="noreferrer" className="block truncate px-1 text-xs text-info underline">{d.url}</a>}
      {d.type === "other" && <><Json label="Arguments" value={d.input} /><Json label="Result" value={d.output} /></>}
      {kids.length > 0 && <div className="space-y-1.5">{kids.map((k) => <Child key={k} id={k} />)}</div>}
    </div>
  );
}

function Child({ id }: { id: string }) {
  const store = useContext(StoreCtx);
  const it = useItem(store, id);
  if (it.kind === "tool_call") return <ToolCall item={it} nested />;
  return <ItemView it={it} />;
}

function Subagent({ item, tool, nested }: { item: Extract<Item, { kind: "subagent" }>; tool?: Extract<Item, { kind: "tool_call" }>; nested?: boolean }) {
  const store = useContext(StoreCtx);
  useItem(store, item.id);
  const [open, toggle] = useOpen(item.id);
  const kids = store.children.get(item.id) ?? [];
  const calls = kids.filter((k) => store.items.get(k)?.kind === "tool_call").length;
  const prompt = tool?.detail.type === "other" ? (tool.detail.input as { prompt?: string } | undefined)?.prompt : undefined;
  return (
    <div className={cn("rounded-md border border-violet/30 bg-card", nested && "ml-1")}>
      <button onClick={toggle} aria-expanded={open} data-tool-toggle className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-accent">
        <StatusIcon status={item.status} />
        <Bot className="size-3.5 shrink-0 text-violet" />
        <span className="shrink-0 font-semibold">Subagent{item.agent ? ` · ${item.agent}` : ""}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{item.title}</span>
        <span className="shrink-0 text-[11px] text-muted-foreground">{calls} calls</span>
        <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <div className="space-y-1.5 border-t border-border p-2 pl-3" data-tool-body>
          {prompt && <div className="rounded bg-muted px-2 py-1 text-xs text-muted-foreground"><span className="font-medium text-foreground">Prompt: </span>{prompt}</div>}
          <div className="space-y-1.5 border-l-2 border-violet/30 pl-2.5">
            {kids.map((k) => <Child key={k} id={k} />)}
          </div>
        </div>
      )}
    </div>
  );
}

function Todo({ item }: { item: Extract<Item, { kind: "todo" }> }) {
  const openPane = useContext(OpenPaneCtx);
  const done = item.entries.filter((e) => e.status === "completed").length;
  // With a side panel the list is there; the transcript has one line that opens it.
  if (openPane && !item.parentItemId) {
    return (
      <button type="button" onClick={() => openPane("todos")} title="Open the to-do list"
        className="flex w-full items-center gap-2 rounded-xl bg-card px-3 py-2 text-left text-xs shadow-xs ring-1 ring-border/40 hover:bg-accent">
        <ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">Updated the todo list</span>
        <span className="text-muted-foreground">· {done}/{item.entries.length} done</span>
        <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground" />
      </button>
    );
  }
  return (
    <div className="rounded-xl bg-card px-3 py-2 shadow-xs ring-1 ring-border/40">
      <div className="mb-1.5 flex items-center gap-2 text-xs font-medium">
        <ListTodo className="size-3.5 text-muted-foreground" /> To-do
        <span className="text-muted-foreground">{done}/{item.entries.length}</span>
        <div className="ml-auto h-1 w-20 overflow-hidden rounded bg-muted"><div className="h-full bg-ok" style={{ width: `${(done / Math.max(1, item.entries.length)) * 100}%` }} /></div>
      </div>
      <ul className="space-y-0.5">
        {item.entries.map((e, i) => (
          <li key={i} className={cn("flex items-start gap-2 text-[13px]", e.status === "completed" && "text-muted-foreground line-through", e.status === "in_progress" && "font-medium")}>
            {e.status === "completed" ? <CircleCheck className="mt-0.5 size-3.5 shrink-0 text-ok" /> : e.status === "in_progress" ? <CircleDot className="mt-0.5 size-3.5 shrink-0 text-warn" /> : <Circle className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />}
            <span>{e.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
