import { lazy, memo, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Markdown } from "#markdown";
import { TranscriptStore } from "../../shared/store.ts";
import { attachFollow } from "../../shared/follow.ts";
import { bootBench } from "../../shared/bench.ts";
import { estimateHeight } from "../../shared/estimate.ts";
import type { Item } from "../../shared/types.ts";
import "../../shared/app.css";

// The store is outside the components (section 12). The components subscribe to it.
const store = new TranscriptStore();
const open = new Set<string>(); // which tool calls are open; it stays when a row leaves the virtual window

const PatchDiff = lazy(() => import("@pierre/diffs/react").then((m) => ({ default: m.PatchDiff })));

function useItem(id: string) {
  useSyncExternalStore((cb) => store.subscribeItem(id, cb), () => store.itemVersion(id));
  return store.items.get(id)!;
}


function ToolCall({ item }: { item: Extract<Item, { kind: "tool_call" }> }) {
  const [isOpen, setOpen] = useState(open.has(item.id));
  const toggle = () => { isOpen ? open.delete(item.id) : open.add(item.id); setOpen(!isOpen); };
  const d = item.detail;
  const label = d.type === "shell" ? d.command : d.type === "search" ? d.query : d.type === "fetch" ? d.url
    : d.type === "other" ? d.title ?? item.name : d.path;
  return (
    <div className="tool">
      <button data-tool-toggle aria-expanded={isOpen} onClick={toggle}>
        <span className={"status-" + item.status}>{item.status === "running" ? "…" : item.status === "failed" ? "✗" : "✓"}</span>
        <b>{item.name}</b><span>{label}</span>
      </button>
      {isOpen && (
        <div className="tool-body" data-tool-body>
          {item.error && <div className="status-failed">{item.error}</div>}
          {d.type === "shell" && <pre className="out">{d.output ?? ""}{d.exitCode !== undefined ? `\n[exit ${d.exitCode}]` : ""}</pre>}
          {d.type === "edit" && d.diff && <Suspense fallback={<pre>{d.diff}</pre>}><PatchDiff patch={d.diff} options={{ diffStyle: "unified" }} /></Suspense>}
          {d.type === "other" && <pre>{JSON.stringify({ input: d.input, output: d.output }, null, 2)}</pre>}
          {d.type === "search" && <div>{d.resultCount ?? 0} results</div>}
        </div>
      )}
    </div>
  );
}

function Subagent({ item }: { item: Extract<Item, { kind: "subagent" }> }) {
  const [isOpen, setOpen] = useState(open.has(item.id));
  const kids = store.children.get(item.id) ?? [];
  return (
    <div className="sub">
      <button data-tool-toggle aria-expanded={isOpen} onClick={() => { isOpen ? open.delete(item.id) : open.add(item.id); setOpen(!isOpen); }}>
        <b>{item.title ?? "Subagent"}</b><span>{kids.length} tool calls · {item.status}</span>
      </button>
      {isOpen && <div data-tool-body>{kids.map((k) => <Child key={k} id={k} />)}</div>}
    </div>
  );
}
function Child({ id }: { id: string }) {
  const it = useItem(id);
  return it.kind === "tool_call" ? <ToolCall item={it} /> : null;
}

const Row = memo(function Row({ id }: { id: string }) {
  const it = useItem(id);
  switch (it.kind) {
    case "user_message": return <div className="user"><Markdown text={it.text} streaming={false} /></div>;
    case "assistant_message": return <div className="assistant"><Markdown text={store.text(id)} streaming={store.isDraft(id)} /></div>;
    case "reasoning": return <details className="reasoning"><summary>Thinking</summary>{it.text}</details>;
    case "tool_call": return <ToolCall item={it} />;
    case "todo": return <ul className="todo">{it.entries.map((e, i) => <li key={i} className={e.status}>{e.text}</li>)}</ul>;
    case "subagent": return <Subagent item={it} />;
    case "compaction": return <div className="compaction">Context compacted ({it.status})</div>;
  }
});

function Transcript({ onScroller }: { onScroller: (el: HTMLDivElement, content: HTMLDivElement) => void }) {
  const ids = useSyncExternalStore(store.subscribeList.bind(store), () => store.ids);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const v = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => estimateHeight(store.items.get(ids[i]!)),
    getItemKey: (i) => ids[i]!,
    overscan: 6,
  });
  useEffect(() => onScroller(scrollRef.current!, contentRef.current!), []);
  const rows = v.getVirtualItems();
  return (
    <div ref={scrollRef} className="scroller">
      <div ref={contentRef} style={{ height: v.getTotalSize(), position: "relative" }}>
        <div style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${rows[0]?.start ?? 0}px)` }}>
          {rows.map((r) => (
            <div key={r.key} data-index={r.index} data-id={ids[r.index]} ref={v.measureElement} className="row">
              <Row id={ids[r.index]!} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Composer() {
  const [text, setText] = useState("");
  const send = () => {
    if (!text.trim()) return;
    store.apply({ seq: store.lastSeq + 1, type: "item.upsert", item: { kind: "user_message", id: "local_" + Date.now(), text } });
    setText("");
  };
  return (
    <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Prompt" aria-label="Prompt" />
      <button type="submit">Send</button>
    </form>
  );
}

let follow: ReturnType<typeof attachFollow> | undefined;
let scroller: HTMLElement | undefined;
function App() {
  return (
    <div className="app">
      <Transcript onScroller={(el, content) => { scroller = el; follow = attachFollow(el, content); }} />
      <Composer />
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
bootBench(store, () => scroller!, () => follow?.state.following ?? false);
