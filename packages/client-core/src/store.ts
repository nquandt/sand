// The session store: a reducer over stream events, with no framework code.
// It comes from spikes/web-stack/shared/store.ts. A later phase moves it to `client-runtime`.
// A view subscribes to the list, to one item, or to the meta part (status, requests, queue).
import type { AgentRequest, Item, PromptFailure, QueuedPrompt, SessionSnapshot, SessionSummary, StreamEvent, Usage } from "./types.ts";

type Listener = () => void;

export class SessionStore {
  /** Top-level item ids, in order. Items with `parentItemId` are in `children`. */
  ids: string[] = [];
  items = new Map<string, Item>();
  children = new Map<string, string[]>();
  drafts = new Map<string, string>();
  lastSeq = 0;

  session: SessionSummary;
  requests: AgentRequest[] = [];
  queue: QueuedPrompt[] = [];
  usage: Usage;
  /** The last prompt, if it failed. Not tied to the unread state: it stays until the retried prompt runs. */
  failure: PromptFailure | null;
  /** Changes for each change of session, requests, queue or usage. */
  metaVersion = 0;

  private itemVersions = new Map<string, number>();
  private listListeners = new Set<Listener>();
  private metaListeners = new Set<Listener>();
  private itemListeners = new Map<string, Set<Listener>>();
  private pendingItems = new Set<string>();
  private pendingList = false;
  private pendingMeta = false;

  constructor(snap: SessionSnapshot) {
    this.session = snap.session;
    this.requests = snap.requests;
    this.queue = snap.queue;
    this.usage = snap.usage;
    this.failure = snap.failure;
    for (const it of snap.items) this.insert(it);
    this.lastSeq = snap.lastSeq;
    this.pendingList = false;
  }

  apply(e: StreamEvent) {
    if (e.type === "draft") {
      if (!this.items.has(e.itemId)) this.insert({ kind: e.kind, id: e.itemId, text: "" });
      this.drafts.set(e.itemId, e.text);
      this.touch(e.itemId);
      this.flush();
      return;
    }
    if (e.type === "resync") return;
    if (e.type === "status") {
      if (e.status === this.session.status && e.attention === this.session.attention) return;
      this.session = { ...this.session, status: e.status, attention: e.attention };
      this.pendingMeta = true;
      this.flush();
      return;
    }
    if (e.seq <= this.lastSeq) return; // a repeat after a reconnect
    this.lastSeq = e.seq;
    switch (e.type) {
      case "item.upsert": {
        const it = e.item;
        if (!this.items.has(it.id)) this.insert(it);
        else this.items.set(it.id, it);
        this.drafts.delete(it.id);
        this.touch(it.id);
        if (it.parentItemId) this.touch(it.parentItemId);
        break;
      }
      case "request.opened":
        this.requests = [...this.requests.filter((r) => r.id !== e.request.id), e.request];
        this.pendingMeta = true;
        break;
      case "request.closed":
        this.requests = this.requests.filter((r) => r.id !== e.requestId);
        this.pendingMeta = true;
        break;
      case "session.changed":
        this.session = { ...this.session, status: e.status, attention: e.attention, ...(e.backend ? { backend: e.backend } : {}) };
        this.pendingMeta = true;
        break;
      case "saved":
        this.session = { ...this.session, savedAt: e.at };
        this.pendingMeta = true;
        break;
      case "turn.completed":
        this.queue = e.queue;
        this.pendingMeta = true;
        break;
      case "queue.changed":
        this.queue = e.queue;
        // A prompt in the queue: the retry (or a new prompt) runs, thus the old failure is over.
        if (e.queue.length > 0) this.failure = null;
        this.pendingMeta = true;
        break;
      case "config":
        // A merge: the event of the harness has no choice fields, and the event of the choice has no model list.
        this.session = { ...this.session, config: { ...this.session.config, ...e.config } };
        this.pendingMeta = true;
        break;
      case "failure":
        this.failure = e.failure;
        this.queue = e.queue;
        this.pendingMeta = true;
        break;
      case "usage":
        this.usage = e.usage;
        this.pendingMeta = true;
        break;
    }
    this.flush();
  }

  text(id: string): string {
    const d = this.drafts.get(id);
    if (d !== undefined) return d;
    const it = this.items.get(id);
    return it && "text" in it ? it.text : "";
  }
  isDraft(id: string) { return this.drafts.has(id); }
  itemVersion(id: string) { return this.itemVersions.get(id) ?? 0; }
  indexOf(id: string): number {
    // An item can be a child: find its top-level ancestor.
    let cur = this.items.get(id);
    while (cur?.parentItemId) cur = this.items.get(cur.parentItemId);
    return cur ? this.ids.indexOf(cur.id) : -1;
  }
  /** The chain of parents of an item, the nearest first. */
  ancestors(id: string): string[] {
    const out: string[] = [];
    let cur = this.items.get(id);
    while (cur?.parentItemId) { out.push(cur.parentItemId); cur = this.items.get(cur.parentItemId); }
    return out;
  }

  subscribeList = (l: Listener) => { this.listListeners.add(l); return () => void this.listListeners.delete(l); };
  subscribeMeta = (l: Listener) => { this.metaListeners.add(l); return () => void this.metaListeners.delete(l); };
  subscribeItem(id: string, l: Listener) {
    let s = this.itemListeners.get(id);
    if (!s) this.itemListeners.set(id, (s = new Set()));
    s.add(l);
    return () => void s!.delete(l);
  }

  private insert(it: Item) {
    this.items.set(it.id, it);
    if (it.parentItemId) {
      const c = this.children.get(it.parentItemId) ?? [];
      c.push(it.id);
      this.children.set(it.parentItemId, c);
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
    if (this.pendingList) {
      this.ids = this.ids.slice();
      this.pendingList = false;
      for (const l of this.listListeners) l();
    }
    if (this.pendingMeta) {
      this.metaVersion++;
      this.pendingMeta = false;
      for (const l of this.metaListeners) l();
    }
    for (const id of this.pendingItems) this.itemListeners.get(id)?.forEach((l) => l());
    this.pendingItems.clear();
  }
}
