import { createSignal, For, Match, onSettled, Show, Switch, type Accessor } from "solid-js";
import { render } from "@solidjs/web";
import { TranscriptStore } from "../../shared/store.ts";
import { attachFollow } from "../../shared/follow.ts";
import { bootBench } from "../../shared/bench.ts";
import { estimateHeight } from "../../shared/estimate.ts";
import type { Item } from "../../shared/types.ts";
import { createVirtualList } from "./virtual.ts";
import { Markdown } from "./markdown.tsx";
import "../../shared/app.css";

// The store is outside the components (section 12). The components subscribe to it.
const store = new TranscriptStore();
const open = new Set<string>(); // which tool calls are open; it stays when a row leaves the virtual window

/** A signal that changes when the store changes the item. */
function useItem(id: string): Accessor<Item> {
  const [ver, setVer] = createSignal(store.itemVersion(id));
  onSettled(() => {
    setVer(store.itemVersion(id));
    return store.subscribeItem(id, () => setVer(store.itemVersion(id)));
  });
  return () => (ver(), store.items.get(id)!);
}

type ToolItem = Extract<Item, { kind: "tool_call" }>;

function Diff(props: { patch: string }) {
  // @pierre/diffs has a framework-free FileDiff class. Load it only when a person opens an edit.
  const mount = (el: HTMLElement) => {
    void import("@pierre/diffs").then(({ FileDiff, getSingularPatch }) => {
      const view = new FileDiff({ diffStyle: "unified" });
      el.textContent = "";
      view.render({ fileDiff: getSingularPatch(props.patch), containerWrapper: el });
    });
  };
  return <div ref={mount}><pre>{props.patch}</pre></div>;
}

function ToolCall(props: { item: ToolItem }) {
  const [isOpen, setOpen] = createSignal(open.has(props.item.id));
  const toggle = () => { const id = props.item.id; isOpen() ? open.delete(id) : open.add(id); setOpen(!isOpen()); };
  const label = () => {
    const d = props.item.detail;
    return d.type === "shell" ? d.command : d.type === "search" ? d.query : d.type === "fetch" ? d.url : d.type === "other" ? d.title ?? props.item.name : d.path;
  };
  const d = () => props.item.detail;
  return (
    <div class="tool">
      <button data-tool-toggle aria-expanded={isOpen() ? "true" : "false"} onClick={toggle}>
        <span class={"status-" + props.item.status}>{props.item.status === "running" ? "…" : props.item.status === "failed" ? "✗" : "✓"}</span>
        <b>{props.item.name}</b><span>{label()}</span>
      </button>
      <Show when={isOpen()}>
        <div class="tool-body" data-tool-body>
          <Show when={props.item.error}><div class="status-failed">{props.item.error}</div></Show>
          <Switch>
            <Match when={d().type === "shell" && (d() as Extract<ToolItem["detail"], { type: "shell" }>)}>
              {(s) => <pre class="out">{s().output ?? ""}{s().exitCode !== undefined ? `\n[exit ${s().exitCode}]` : ""}</pre>}
            </Match>
            <Match when={d().type === "edit" && (d() as Extract<ToolItem["detail"], { type: "edit" }>).diff}>
              {(p) => <Diff patch={p()} />}
            </Match>
            <Match when={d().type === "other" && (d() as Extract<ToolItem["detail"], { type: "other" }>)}>
              {(o) => <pre>{JSON.stringify({ input: o().input, output: o().output }, null, 2)}</pre>}
            </Match>
            <Match when={d().type === "search" && (d() as Extract<ToolItem["detail"], { type: "search" }>)}>
              {(q) => <div>{q().resultCount ?? 0} results</div>}
            </Match>
          </Switch>
        </div>
      </Show>
    </div>
  );
}

function Child(props: { id: string }) {
  const it = useItem(props.id);
  return <Show when={it().kind === "tool_call"}><ToolCall item={it() as ToolItem} /></Show>;
}

function Subagent(props: { item: Extract<Item, { kind: "subagent" }> }) {
  const [isOpen, setOpen] = createSignal(open.has(props.item.id));
  const kids = () => store.children.get(props.item.id) ?? [];
  const toggle = () => { const id = props.item.id; isOpen() ? open.delete(id) : open.add(id); setOpen(!isOpen()); };
  return (
    <div class="sub">
      <button data-tool-toggle aria-expanded={isOpen() ? "true" : "false"} onClick={toggle}>
        <b>{props.item.title ?? "Subagent"}</b><span>{kids().length} tool calls · {props.item.status}</span>
      </button>
      <Show when={isOpen()}><div data-tool-body><For each={kids()}>{(k) => <Child id={k} />}</For></div></Show>
    </div>
  );
}

function Row(props: { id: string }) {
  const it = useItem(props.id);
  const as = <K extends Item["kind"]>(k: K) => () => (it().kind === k ? (it() as Extract<Item, { kind: K }>) : undefined);
  const todo = as("todo"), tool = as("tool_call"), sub = as("subagent"), compaction = as("compaction");
  return (
    <Switch>
      <Match when={it().kind === "user_message"}><div class="user"><Markdown text={(it() as { text: string }).text} streaming={false} /></div></Match>
      <Match when={it().kind === "assistant_message"}>
        <div class="assistant"><Markdown text={(it(), store.text(props.id))} streaming={(it(), store.isDraft(props.id))} /></div>
      </Match>
      <Match when={it().kind === "reasoning"}><details class="reasoning"><summary>Thinking</summary>{(it() as { text: string }).text}</details></Match>
      <Match when={tool()}>{(t) => <ToolCall item={t()} />}</Match>
      <Match when={todo()}>{(t) => <ul class="todo"><For each={t().entries}>{(e) => <li class={e.status}>{e.text}</li>}</For></ul>}</Match>
      <Match when={sub()}>{(s) => <Subagent item={s()} />}</Match>
      <Match when={compaction()}>{(c) => <div class="compaction">Context compacted ({c().status})</div>}</Match>
    </Switch>
  );
}

let scroller: HTMLDivElement | undefined;
let follow: ReturnType<typeof attachFollow> | undefined;

function Transcript() {
  const [el, setEl] = createSignal<HTMLDivElement>();
  let content!: HTMLDivElement;
  const list = createVirtualList({
    count: () => store.ids.length,
    scroller: el,
    estimateSize: (i) => estimateHeight(store.items.get(store.ids[i]!)),
    getItemKey: (i) => store.ids[i]!,
  });
  onSettled(() => {
    setEl(scroller);
    follow = attachFollow(scroller!, content);
    list.sync(store.ids.length);
    return store.subscribeList(() => list.sync(store.ids.length));
  });
  return (
    <div ref={(e) => (scroller = e)} class="scroller">
      <div ref={(e) => (content = e)} style={{ height: `${list.totalSize()}px`, position: "relative" }}>
        <div style={{ position: "absolute", top: "0", left: "0", width: "100%", transform: `translateY(${list.items()[0]?.start ?? 0}px)` }}>
          <For each={list.items()} keyed={(r) => r.key}>
            {(r) => (
              <div data-index={r().index} data-id={r().key as string} ref={list.measure} class="row">
                <Row id={r().key as string} />
              </div>
            )}
          </For>
        </div>
      </div>
    </div>
  );
}

function Composer() {
  const [text, setText] = createSignal("");
  const send = (e: Event) => {
    e.preventDefault();
    if (!text().trim()) return;
    store.apply({ seq: store.lastSeq + 1, type: "item.upsert", item: { kind: "user_message", id: "local_" + Date.now(), text: text() } });
    setText("");
  };
  return (
    <form class="composer" onSubmit={send}>
      <textarea value={text()} onInput={(e) => setText(e.currentTarget.value)} placeholder="Prompt" aria-label="Prompt" />
      <button type="submit">Send</button>
    </form>
  );
}

render(() => (
  <div class="app">
    <Transcript />
    <Composer />
  </div>
), document.getElementById("root")!);
bootBench(store, () => scroller!, () => follow?.state.following ?? false);
