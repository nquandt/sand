// The transcript of a session in the query cache: the snapshot, kept current by the stream.
// A page loads the full snapshot once; after that, the stream gives only the events after the last cursor (`lastSeq`),
// and each durable event goes into the cached snapshot with the same rules as the store (@sand/client-core/store.ts).
// No React and no client code: the tests of the repository import this file directly.
import type { Item, SessionSnapshot, SessionSummary, StreamEvent } from "@sand/client-core/types.ts";

/**
 * A session in the cache. `load` names the full load of the snapshot. It changes only when the page gets a new full
 * snapshot (the first load, a resync); the stream keeps it. A view makes a new store when `load` changes.
 */
export interface CachedSession {
  snapshot: SessionSnapshot;
  load: string;
}

/** This page load. A cached snapshot from an earlier page load (the persisted cache) needs one full load. */
const PAGE = Math.random().toString(36).slice(2, 10);
let loads = 0;

export function nextLoad(): string {
  loads += 1;
  return `${PAGE}:${loads}`;
}

/**
 * True when this page load fetched the snapshot. The client keeps the state of the stream (the queue, the usage
 * totals) from that fetch; a snapshot from the persisted cache has none, thus it shows at once and loads again.
 */
export function loadedThisPage(cached: CachedSession): boolean {
  return cached.load.startsWith(`${PAGE}:`);
}

/**
 * The items with `incoming` merged: an item with a known ID takes the place of the old one (the order stays), a new
 * item goes at the end. An ID that comes twice in `incoming` keeps its first place and its last value.
 */
export function mergeItems(items: readonly Item[], incoming: readonly Item[]): Item[] {
  if (incoming.length === 0) return items as Item[];
  const at = new Map<string, number>();
  const out = items.slice();
  out.forEach((item, index) => at.set(item.id, index));
  for (const item of incoming) {
    const index = at.get(item.id);
    if (index === undefined) {
      at.set(item.id, out.length);
      out.push(item);
    } else {
      out[index] = item;
    }
  }
  return out;
}

/**
 * The snapshot after one stream event. The same object when the event changes nothing: a draft (not durable; the
 * stream sends the drafts again at each connect), a resync, a repeat (`seq` at or below `lastSeq`), or a status that
 * the snapshot has already.
 */
export function applyToSnapshot(snap: SessionSnapshot, event: StreamEvent): SessionSnapshot {
  if (event.type === "draft" || event.type === "resync") return snap;
  if (event.type === "status") {
    if (event.status === snap.session.status && event.attention === snap.session.attention) return snap;
    return { ...snap, session: { ...snap.session, status: event.status, attention: event.attention } };
  }
  if (event.seq <= snap.lastSeq) return snap;
  const next: SessionSnapshot = { ...snap, lastSeq: event.seq };
  switch (event.type) {
    case "item.upsert":
      next.items = mergeItems(snap.items, [event.item]);
      break;
    case "request.opened":
      next.requests = [...snap.requests.filter((r) => r.id !== event.request.id), event.request];
      break;
    case "request.closed":
      next.requests = snap.requests.filter((r) => r.id !== event.requestId);
      break;
    case "session.changed":
      next.session = { ...snap.session, status: event.status, attention: event.attention, ...(event.backend ? { backend: event.backend } : {}) };
      break;
    case "saved":
      next.session = { ...snap.session, savedAt: event.at };
      break;
    case "turn.completed":
      next.queue = event.queue;
      break;
    case "queue.changed":
      next.queue = event.queue;
      if (event.queue.length > 0) next.failure = null;
      break;
    case "config":
      next.session = { ...snap.session, config: { ...snap.session.config, ...event.config } };
      break;
    case "failure":
      next.failure = event.failure;
      next.queue = event.queue;
      break;
    case "usage":
      next.usage = event.usage;
      break;
  }
  return next;
}

/** The snapshot after several events, in their order. */
export function applyAllToSnapshot(snap: SessionSnapshot, events: readonly StreamEvent[]): SessionSnapshot {
  return events.reduce(applyToSnapshot, snap);
}

/** The cached session after one stream event. The same object when nothing changes. */
export function applyToCachedSession(cached: CachedSession | null | undefined, event: StreamEvent): CachedSession | null | undefined {
  if (!cached) return cached;
  const snapshot = applyToSnapshot(cached.snapshot, event);
  return snapshot === cached.snapshot ? cached : { ...cached, snapshot };
}

/** What a list row of the session takes from a stream event: the status, the attention, and the backend. */
export function summaryPatchOf(event: StreamEvent): Partial<Pick<SessionSummary, "status" | "attention" | "backend">> | null {
  if (event.type === "status") return { status: event.status, attention: event.attention };
  if (event.type === "session.changed") return { status: event.status, attention: event.attention, ...(event.backend ? { backend: event.backend } : {}) };
  return null;
}

/** A session list with one row changed. The same array when the list has no such row or the row has the values. */
export function patchSessionList(list: SessionSummary[] | undefined, id: string, patch: Partial<SessionSummary>): SessionSummary[] | undefined {
  if (!list) return list;
  const index = list.findIndex((s) => s.id === id);
  if (index < 0) return list;
  const row = list[index]!;
  if ((Object.keys(patch) as (keyof SessionSummary)[]).every((key) => row[key] === patch[key])) return list;
  const out = list.slice();
  out[index] = { ...row, ...patch };
  return out;
}

/** A session list without one row. The same array when the list has no such row. */
export function removeFromSessionList(list: SessionSummary[] | undefined, id: string): SessionSummary[] | undefined {
  if (!list || !list.some((s) => s.id === id)) return list;
  return list.filter((s) => s.id !== id);
}
