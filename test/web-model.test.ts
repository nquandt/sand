// The web store and the wire converter for the model choice and the failure of a prompt (0.9.3).
import { describe, expect, test } from "bun:test";
import { SessionStore } from "@sand/client-core/store.ts";
import type { SessionSnapshot, SessionSummary } from "@sand/client-core/types.ts";
import { isExternalHref } from "@sand/ui-session/lib/links.ts";
import { SessionConverter, type WireEvent, type WireSnapshot } from "@sand/client-core/wire.ts";

let n = 0;
const ev = (seq: number, type: string, data: unknown, promptId: string | null = null): WireEvent => ({
  sessionId: "s", seq, id: `e${++n}`, type, itemId: null, promptId, actor: "x", data, createdAt: "2026-01-01T00:00:00Z",
});

function wireSnapshot(extra: Partial<WireSnapshot> = {}): WireSnapshot {
  return {
    session: {
      id: "s", projectId: "p", title: "t", ownerUserId: "u", visibility: "private", mode: "chat", source: "bridge", harness: "omp",
      status: "idle", statusVersion: 1, attention: "none", currentSandboxId: null, backend: "docker", capabilities: ["session.configure"],
      lastSeq: 0, lastReadSeq: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", archivedAt: null,
    },
    queue: [], requests: [], items: [], drafts: [], config: { model: "a/one", models: [] }, failure: null, bridge: true, lastSeq: 0, ...extra,
  };
}

/** The store as the page builds it: snapshot, then the frames of the stream through the converter. */
function open(extra: Partial<WireSnapshot> = {}) {
  const converter = new SessionConverter();
  const snap: SessionSnapshot = converter.snapshot(wireSnapshot(extra));
  const store = new SessionStore(snap);
  const push = (event: WireEvent) => {
    const e = converter.event(event);
    if (e) store.apply(e);
    return e;
  };
  return { store, push };
}

const config = (store: SessionStore): SessionSummary["config"] => store.session.config;

describe("the model choice in the store", () => {
  test("pending becomes applied without a reload, and the model list stays", () => {
    const { store, push } = open();
    push(ev(1, "config.choice", { desiredModel: "a/two", configStatus: "pending" }));
    expect(config(store)).toMatchObject({ model: "a/one", desiredModel: "a/two", configStatus: "pending" });
    // The harness answers: its own config event has the new model, and the choice event says "applied".
    push(ev(2, "config.changed", { config: { model: "a/two", models: [{ id: "a/two", label: "Two" }] } }));
    push(ev(3, "config.choice", { desiredModel: "a/two", configStatus: "applied" }));
    expect(config(store)).toMatchObject({ model: "a/two", desiredModel: "a/two", configStatus: "applied", models: [{ id: "a/two" }] });
  });

  test("a rejected choice keeps the error, and no event says applied", () => {
    const { store, push } = open();
    push(ev(1, "config.choice", { desiredModel: "a/bad", configStatus: "pending" }));
    push(ev(2, "config.choice", { desiredModel: "a/bad", configStatus: "rejected", configError: "unknown model" }));
    expect(config(store)).toMatchObject({ model: "a/one", configStatus: "rejected", configError: "unknown model" });
    // A new choice makes the old error void.
    push(ev(3, "config.choice", { desiredModel: "a/two", configStatus: "pending" }));
    expect(config(store).configError).toBeUndefined();
    expect(config(store).configStatus).toBe("pending");
  });

  test("a config.changed event of the harness does not erase the choice", () => {
    const { store, push } = open({ config: { model: "a/one", models: [], desiredModel: "a/two", configStatus: "pending" } });
    push(ev(1, "config.changed", { config: { model: "a/one", models: [], thinking: "high" } }));
    expect(config(store)).toMatchObject({ desiredModel: "a/two", configStatus: "pending", thinking: "high" });
  });
});

describe("the failure of a prompt", () => {
  const queued = (seq: number) => ev(seq, "prompt.queued", { promptId: "p1", content: "make it work", intent: "queue" }, "p1");

  test("turn.failed gives ONE UI event with the failure and the queue", () => {
    const converter = new SessionConverter();
    converter.snapshot(wireSnapshot());
    expect(converter.event(queued(1))).toMatchObject({ type: "queue.changed" });
    expect(converter.event(ev(2, "prompt.started", { promptId: "p1" }, "p1"))).toMatchObject({ type: "queue.changed" });
    const e = converter.event(ev(3, "turn.failed", { turnId: "t", message: "400 model_not_available: nope", code: "x" }, "p1"));
    expect(e).toMatchObject({
      seq: 3, type: "failure", queue: [],
      failure: { promptId: "p1", content: "make it work", error: "400 model_not_available: nope", model: "a/one" },
    });
    expect((e as { failure: { recovery: string } }).failure.recovery).toContain("different model");
  });

  test("the failure never carries a credential", () => {
    const converter = new SessionConverter();
    converter.snapshot(wireSnapshot());
    converter.event(queued(1));
    const e = converter.event(ev(2, "turn.failed", { turnId: "t", message: "401 authorization: Bearer ghu_abcdefghijklmnopqrstuvwxyz0123 token=abcdefghijkl" }, "p1"));
    const text = JSON.stringify(e);
    expect(text).not.toContain("ghu_abcdefghijkl");
    expect(text).toContain("[redacted]");
  });

  test("the store sets the failure, keeps it after status frames, and clears it when the retry is queued", () => {
    const { store, push } = open();
    push(queued(1));
    push(ev(2, "prompt.started", { promptId: "p1" }, "p1"));
    push(ev(3, "turn.failed", { turnId: "t", message: "boom" }, "p1"));
    expect(store.failure).toMatchObject({ promptId: "p1", content: "make it work", error: "boom" });
    expect(store.queue).toEqual([]);
    // A status frame (unread, attention, markRead) does not touch the failure.
    store.apply({ type: "status", status: "idle", attention: "none" });
    expect(store.failure).not.toBeNull();
    // The retry: the same prompt is queued again.
    push(ev(4, "prompt.queued", { promptId: "p2", content: "make it work", intent: "queue" }, "p2"));
    expect(store.failure).toBeNull();
    expect(store.queue).toHaveLength(1);
  });

  test("the snapshot gives the failure, and an unrelated prompt event keeps it", () => {
    const failure = { promptId: "p9", content: "x", error: "e", recovery: "r", model: "a/one" };
    const { store, push } = open({ failure });
    expect(store.failure).toEqual(failure);
    push(ev(1, "prompt.completed", { promptId: "other" }, "other"));
    expect(store.failure).toEqual(failure);
  });

  test("a turn.failed and its notice are one notice in the transcript", () => {
    const { store, push } = open();
    push(queued(1));
    const notice = { kind: "notice" as const, id: "notice_e3", level: "error" as const, text: "The prompt failed: boom" };
    push(ev(2, "turn.failed", { turnId: "t", message: "boom" }, "p1"));
    // The server derives the notice from the same failure; its second update has the same item ID.
    push(ev(3, "item.upsert", { item: notice }));
    push(ev(4, "item.upsert", { item: { ...notice, text: "The prompt failed: boom\n\nSelect Retry." } }));
    expect(store.ids.filter((id) => store.items.get(id)?.kind === "notice")).toEqual(["notice_e3"]);
    expect(store.failure).not.toBeNull();
  });
});

describe("the saved time", () => {
  test("the snapshot gives savedAt, and session.saved changes it", () => {
    const base = wireSnapshot();
    const { store, push } = open({ session: { ...base.session, savedAt: "2026-01-01T00:01:00Z" } });
    expect(store.session.savedAt).toBe(Date.parse("2026-01-01T00:01:00Z"));
    push(ev(1, "session.saved", { checkpointId: "ckp_1", at: "2026-01-01T00:05:00Z", bridgeSeq: 0 }));
    expect(store.session.savedAt).toBe(Date.parse("2026-01-01T00:05:00Z"));
  });

  test("an older control plane gives no savedAt", () => {
    const { store } = open();
    expect(store.session.savedAt).toBeUndefined();
  });
});

describe("links in the Markdown of the transcript", () => {
  test("a link to a different origin is external, the app and relative links are not", () => {
    const origin = "https://sand.example.com";
    expect(isExternalHref("https://github.com/o/r/pull/1", origin)).toBe(true);
    expect(isExternalHref("http://example.org/x", origin)).toBe(true);
    expect(isExternalHref("https://sand.example.com/app/s/1", origin)).toBe(false);
    expect(isExternalHref("/app/s/1", origin)).toBe(false);
    expect(isExternalHref("#top", origin)).toBe(false);
    expect(isExternalHref("mailto:a@b.c", origin)).toBe(false);
    expect(isExternalHref("javascript:alert(1)", origin)).toBe(false);
  });
});
