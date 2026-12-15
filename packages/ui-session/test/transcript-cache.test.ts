import { expect, test } from "bun:test";
import { SessionStore } from "@sand/client-core/store.ts";
import type { StreamEvent } from "@sand/client-core/types.ts";
import {
  applyAllToSnapshot, applyToCachedSession, applyToSnapshot, loadedThisPage, mergeItems, nextLoad, patchSessionList, removeFromSessionList,
} from "../src/lib/transcript-cache.ts";
import { message, snapshot, summary, upsert } from "./fixtures-data.ts";

const ids = (items: { id: string }[]) => items.map((i) => i.id);

test("mergeItems replaces a known item in its place and appends new items in order", () => {
  const items = [message("a", "1"), message("b", "2")];
  const merged = mergeItems(items, [message("c", "3"), message("a", "1+"), message("d", "4")]);
  expect(ids(merged)).toEqual(["a", "b", "c", "d"]);
  expect(merged[0]).toEqual(message("a", "1+"));
  expect(ids(items)).toEqual(["a", "b"]);
});

test("mergeItems keeps one entry for an ID that comes twice: its first place, its last value", () => {
  const merged = mergeItems([], [message("a", "1"), message("b", "2"), message("a", "3")]);
  expect(ids(merged)).toEqual(["a", "b"]);
  expect(merged[0]).toEqual(message("a", "3"));
});

test("mergeItems with nothing new returns the same array", () => {
  const items = [message("a", "1")];
  expect(mergeItems(items, [])).toBe(items);
});

test("applyToSnapshot drops a repeat by seq and keeps the same object", () => {
  const snap = applyAllToSnapshot(snapshot("s1"), [upsert(1, message("a", "1")), upsert(2, message("b", "2"))]);
  expect(snap.lastSeq).toBe(2);
  expect(applyToSnapshot(snap, upsert(2, message("b", "changed")))).toBe(snap);
  expect(applyToSnapshot(snap, upsert(1, message("z", "old")))).toBe(snap);
});

test("applyToSnapshot ignores drafts and resync frames", () => {
  const snap = snapshot("s1", [message("a", "1")], 3);
  expect(applyToSnapshot(snap, { type: "draft", itemId: "a", kind: "assistant_message", text: "part" })).toBe(snap);
  expect(applyToSnapshot(snap, { type: "resync" })).toBe(snap);
});

test("applyToSnapshot keeps the snapshot when the status is the same, and changes it when it is not", () => {
  const snap = snapshot("s1");
  expect(applyToSnapshot(snap, { type: "status", status: "idle", attention: "none" })).toBe(snap);
  const next = applyToSnapshot(snap, { type: "status", status: "running", attention: "none" });
  expect(next.session.status).toBe("running");
  expect(next.lastSeq).toBe(0);
  expect(snap.session.status).toBe("idle");
});

test("the cached snapshot and the store agree after the same events, and a store made from the cache continues after its cursor", () => {
  const start = snapshot("s1", [message("a", "1")], 1);
  const events: StreamEvent[] = [
    upsert(2, message("b", "2")),
    { seq: 3, type: "request.opened", request: { id: "r1", kind: "permission", title: "Run?" } },
    upsert(4, message("a", "1 changed")),
    upsert(3, message("x", "a repeat")),
    { seq: 5, type: "request.closed", requestId: "r1", outcome: "allowed" },
    { seq: 6, type: "queue.changed", queue: [{ id: "p1", text: "next", intent: "queue", status: "queued" }] },
    { seq: 7, type: "session.changed", status: "running", attention: "none" },
    { seq: 8, type: "config", config: { model: "m2" } },
    { seq: 9, type: "saved", at: 42 },
  ];
  const store = new SessionStore(start);
  for (const event of events) store.apply(event);
  const cached = applyAllToSnapshot(start, events);
  expect(cached.lastSeq).toBe(store.lastSeq);
  expect(ids(cached.items)).toEqual(store.ids);
  expect(cached.items.map((i) => store.items.get(i.id))).toEqual(cached.items);
  expect(cached.requests).toEqual(store.requests);
  expect(cached.queue).toEqual(store.queue);
  expect(cached.session).toEqual(store.session);

  const again = new SessionStore(cached);
  expect(again.lastSeq).toBe(9);
  again.apply(upsert(9, message("y", "a repeat after the reconnect")));
  again.apply(upsert(10, message("c", "new")));
  expect(again.ids).toEqual(["a", "b", "c"]);
});

test("applyToCachedSession keeps the load and the object when nothing changes", () => {
  const cached = { snapshot: snapshot("s1", [], 2), load: "page:1" };
  expect(applyToCachedSession(cached, upsert(1, message("a", "x")))).toBe(cached);
  const next = applyToCachedSession(cached, upsert(3, message("a", "x")));
  expect(next).not.toBe(cached);
  expect(next?.load).toBe("page:1");
  expect(applyToCachedSession(null, upsert(3, message("a", "x")))).toBeNull();
});

test("a load of this page is known; a load from an earlier page (the persisted cache) is not", () => {
  const load = nextLoad();
  expect(nextLoad()).not.toBe(load);
  expect(loadedThisPage({ snapshot: snapshot("s1"), load })).toBe(true);
  expect(loadedThisPage({ snapshot: snapshot("s1"), load: "earlier:1" })).toBe(false);
});

test("patchSessionList and removeFromSessionList return the same array when nothing changes", () => {
  const list = [summary("s1"), summary("s2")];
  expect(patchSessionList(list, "s3", { status: "running" })).toBe(list);
  expect(patchSessionList(list, "s1", { status: "idle" })).toBe(list);
  const patched = patchSessionList(list, "s2", { status: "running" })!;
  expect(patched[1]!.status).toBe("running");
  expect(patched[0]).toBe(list[0]!);
  expect(removeFromSessionList(list, "s3")).toBe(list);
  expect(ids(removeFromSessionList(list, "s1")!)).toEqual(["s2"]);
});
