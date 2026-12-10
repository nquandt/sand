// The transcript store: a reducer over stream events, with no framework code (the "client-runtime" of section 12).
// Both views use this file. A view subscribes to the list or to one item.
import type { Item, StreamEvent } from "./types.ts";

type Listener = () => void;

export class TranscriptStore {
  /** Top-level item ids, in order. Children (tool calls with parentItemId) are not in this list. */
  ids: string[] = [];
  items = new Map<string, Item>();
  children = new Map<string, string[]>();
  drafts = new Map<string, string>();
  lastSeq = 0;
  /** Changes when `ids` changes (a new array each time, so a view can compare it). */
  listVersion = 0;
  private itemVersions = new Map<string, number>();
  private listListeners = new Set<Listener>();
  private itemListeners = new Map<string, Set<Listener>>();
  private pendingItems = new Set<string>();
  private pendingList = false;
  private batching = 0;

  apply(e: StreamEvent) {
    if (e.type === "draft") {
      // A draft frame has the full text; it replaces the previous frame. It is not durable.
      if (!this.items.has(e.itemId)) this.insert({ kind: e.kind, id: e.itemId, text: "" });
      this.drafts.set(e.itemId, e.text);
      this.touch(e.itemId);
    } else {
      if (e.seq <= this.lastSeq) return; // a repeat after a reconnect
      this.lastSeq = e.seq;
      const it = e.item;
      if (!this.items.has(it.id)) this.insert(it);
      else this.items.set(it.id, it);
      this.drafts.delete(it.id); // the durable text replaces the draft
      this.touch(it.id);
      const parent = it.kind === "tool_call" ? it.parentItemId : undefined;
      if (parent) this.touch(parent);
    }
    this.flush();
  }

  applyMany(events: StreamEvent[]) {
    this.batching++;
    for (const e of events) this.apply(e);
    this.batching--;
    this.flush();
  }

  /** The text to show: the draft while it grows, else the durable text. */
  text(id: string): string {
    const d = this.drafts.get(id);
    if (d !== undefined) return d;
    const it = this.items.get(id);
    return it && "text" in it ? it.text : "";
  }
  isDraft(id: string) { return this.drafts.has(id); }
  itemVersion(id: string) { return this.itemVersions.get(id) ?? 0; }

  subscribeList(l: Listener) { this.listListeners.add(l); return () => void this.listListeners.delete(l); }
  subscribeItem(id: string, l: Listener) {
    let s = this.itemListeners.get(id);
    if (!s) this.itemListeners.set(id, (s = new Set()));
    s.add(l);
    return () => void s!.delete(l);
  }

  private insert(it: Item) {
    this.items.set(it.id, it);
    const parent = it.kind === "tool_call" ? it.parentItemId : undefined;
    if (parent) {
      const c = this.children.get(parent) ?? [];
      c.push(it.id);
      this.children.set(parent, c);
    } else {
      this.ids.push(it.id);
      this.pendingList = true;
    }
  }
  private touch(id: string) {
    this.itemVersions.set(id, this.itemVersion(id) + 1);
    this.pendingItems.add(id);
  }
  private flush() {
    if (this.batching) return;
    if (this.pendingList) {
      this.ids = this.ids.slice();
      this.listVersion++;
      this.pendingList = false;
      for (const l of this.listListeners) l();
    }
    for (const id of this.pendingItems) this.itemListeners.get(id)?.forEach((l) => l());
    this.pendingItems.clear();
  }
}

export async function fetchEvents(url: string): Promise<StreamEvent[]> {
  const text = await (await fetch(url)).text();
  const out: StreamEvent[] = [];
  for (const line of text.split("\n")) if (line) out.push(JSON.parse(line));
  return out;
}
