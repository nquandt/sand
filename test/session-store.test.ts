import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AdapterEvent } from "../src/contract/session.ts";
import { openTestStores, storeKinds } from "./test-db.ts";
import { attentionOf, Transcript } from "../src/control/sessions/reducer.ts";
import { ftsQuery, type SessionStore } from "../src/control/sessions/store.ts";

const A = "user-a";
const B = "user-b";
const T = "tenant-1";
const ev = (event: AdapterEvent, promptId?: string) => ({ type: event.type, data: event, actor: "bridge", promptId });

/** The file store, the store over Db on a local SQLite database, and with SAND_TEST_SQLITELESS_URL sqliteless (test-db.ts). */
const stores: [string, () => Promise<SessionStore>][] = storeKinds.map((kind) => [kind, async () => (await openTestStores(kind, { reset: true })).sessions()]);

for (const [name, open] of stores) {
  describe(`session store: ${name}`, () => {
    let store: SessionStore;
    beforeAll(async () => {
      store = await open();
    });
    afterAll(async () => {
      await store.db.close();
    });

    test("a session has a personal project and only the owner can read it", async () => {
      const session = await store.createSession({ ownerUserId: A, tenantId: T, title: "first", harness: "omp", backend: "docker", mode: "chat", source: "bridge" });
      expect(session.status).toBe("starting");
      expect(session.lastSeq).toBe(1);
      expect(await store.approvalModeChoice(session.id)).toEqual({ approvalMode: "auto", status: "pending" });
      expect(await store.personalProject(A, T)).toBe(session.projectId);
      expect(await store.getSession(B, session.id)).toBeNull();
      expect((await store.listSessions(A)).map((s) => s.id)).toContain(session.id);
      expect(await store.listSessions(B)).toEqual([]);
    });

    test("a full turn: queue, start, request, answer, end, read", async () => {
      const s = await store.createSession({ ownerUserId: A, tenantId: T, title: "turn", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle" });
      const one = await store.queuePrompt(s.id, { clientRequestId: "client-req-1", content: "list the files", intent: "queue", author: A });
      const again = await store.queuePrompt(s.id, { clientRequestId: "client-req-1", content: "list the files", intent: "queue", author: A });
      expect(again.created).toBe(false);
      expect(again.prompt.id).toBe(one.prompt.id);
      expect((await store.queue(s.id)).length).toBe(1);

      const started = await store.startNextPrompt(s.id);
      expect(started?.prompt.status).toBe("processing");
      expect(started?.events.map((e) => e.type)).toEqual(["prompt.started", "item.upsert"]);
      expect(await store.startNextPrompt(s.id)).toBeNull();

      const p = one.prompt.id;
      await store.append(s.id, [
        ev({ type: "turn.started", turnId: "t1", origin: "prompt", promptId: p }, p),
        ev({ type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "running", detail: { type: "shell", command: "ls -la" } } }, p),
        ev({ type: "request.opened", request: { id: "r1", kind: "permission", title: "Run ls -la?", toolCallItemId: "tc1" } }, p),
      ]);
      let now = (await store.getSession(A, s.id))!;
      expect(now.status).toBe("running");
      expect(now.attention).toBe("approval");
      expect((await store.openRequests(s.id)).map((r) => r.request.id)).toEqual(["r1"]);

      expect(await store.resolveRequest(s.id, "r1", A, { type: "allow_once" })).not.toBeNull();
      expect(await store.resolveRequest(s.id, "r1", A, { type: "allow_once" })).toBeNull();
      expect((await store.getSession(A, s.id))!.attention).toBe("none");

      await store.append(s.id, [
        ev({ type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "completed", detail: { type: "shell", command: "ls -la", output: "notes.txt\nzebra-unique-word", exitCode: 0 } } }, p),
        ev({ type: "item.upsert", item: { kind: "assistant_message", id: "a1", text: "There is one file." } }, p),
        ev({ type: "turn.completed", turnId: "t1", stopReason: "end" }, p),
      ]);
      now = (await store.getSession(A, s.id))!;
      expect(now.status).toBe("idle");
      expect(now.attention).toBe("review");
      expect((await store.queue(s.id)).length).toBe(0);

      const items = await store.items(s.id);
      expect(items.map((i) => i.item.id)).toEqual([`u_${p}`, "tc1", "a1"]);
      expect(items[1]!.item).toMatchObject({ status: "completed" });

      const events = await store.eventsAfter(s.id, 0);
      expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
      const transcript = new Transcript();
      for (const event of events) transcript.apply(event);
      expect(transcript.list().map((i) => i.id)).toEqual([`u_${p}`, "tc1", "a1"]);
      expect(transcript.status).toBe("idle");

      await store.markRead(A, s.id, now.lastSeq);
      now = (await store.getSession(A, s.id))!;
      expect(now.attention).toBe("none");
      expect(now.lastReadSeq).toBe(now.lastSeq);

      const hits = await store.search(A, "zebra-unique-word");
      expect(hits.map((h) => h.itemId)).toEqual(["tc1"]);
      expect(hits[0]!.snippet).toContain("zebra");
      expect(await store.search(B, "zebra-unique-word")).toEqual([]);
    });

    test("an end event cancels open requests and the failed turn gives the attention error", async () => {
      const s = await store.createSession({ ownerUserId: A, tenantId: T, title: "fail", harness: "claude", backend: "azure", mode: "chat", source: "bridge", status: "idle" });
      await store.queuePrompt(s.id, { clientRequestId: "client-req-2", content: "x", intent: "queue", author: A });
      const started = (await store.startNextPrompt(s.id))!;
      await store.append(s.id, [
        ev({ type: "turn.started", turnId: "t", origin: "prompt" }),
        ev({ type: "request.opened", request: { id: "q1", kind: "question", title: "Which?", questions: [{ id: "a", text: "Which?", options: ["x", "y"], multiSelect: false }] } }),
      ]);
      expect((await store.getSession(A, s.id))!.attention).toBe("input");
      await store.append(s.id, [ev({ type: "turn.failed", turnId: "t", message: "boom" })]);
      const now = (await store.getSession(A, s.id))!;
      expect(now.status).toBe("failed");
      expect(now.attention).toBe("error");
      expect(await store.openRequests(s.id)).toEqual([]);
      const queue = await store.queue(s.id);
      expect(queue.find((q) => q.id === started.prompt.id)).toBeUndefined();
    });

    test("import: the same part two times adds nothing; the session is paused and searchable", async () => {
      const body = {
        harness: "claude", nativeSessionId: "native-123", offset: 0, end: 500, title: "local work",
        events: [
          { type: "turn.started", turnId: "t", origin: "prompt" },
          { type: "item.text.delta", itemId: "a", kind: "assistant", text: "par" },
          { type: "item.upsert", item: { kind: "assistant_message", id: "a", text: "parsed the quokka config" } },
          { type: "turn.completed", turnId: "t", stopReason: "end" },
        ] as AdapterEvent[],
      };
      const first = await store.importPart(A, T, body);
      const second = await store.importPart(A, T, body);
      expect(first.applied).toBe(true);
      expect(first.events).toBe(3);
      expect(second.applied).toBe(false);
      expect(second.session.id).toBe(first.session.id);
      expect(second.session.source).toBe("capture");
      expect(second.session.status).toBe("paused");
      expect((await store.items(first.session.id)).length).toBe(1);
      const next = await store.importPart(A, T, { ...body, offset: 500, end: 900, events: [{ type: "item.upsert", item: { kind: "user_message", id: "u2", text: "more" } }] });
      expect(next.applied).toBe(true);
      expect((await store.items(first.session.id)).length).toBe(2);
      expect((await store.search(A, "quokka")).map((h) => h.sessionId)).toEqual([first.session.id]);
    });

    test("service status events are durable, scoped, resumable, and text-free", async () => {
      const labels = { "planner.dispatch": "dispatch-a" };
      const session = await store.createSession({
        ownerUserId: A,
        tenantId: T,
        title: "private session title",
        harness: "omp",
        backend: "docker",
        mode: "chat",
        source: "bridge",
        status: "idle",
        via: "service-a",
        labels,
      });
      const queued = await store.queuePrompt(session.id, {
        clientRequestId: "service-event-prompt-1",
        content: "private prompt marker",
        intent: "queue",
        author: A,
        via: "service-a",
      });
      await store.startNextPrompt(session.id);
      await store.append(session.id, [{ type: "turn.completed", actor: "bridge", data: { type: "turn.completed", turnId: "turn-a", stopReason: "end" } }]);
      await store.setRuntime(session.id, { status: "paused" });

      const page = await store.serviceEventsAfter("service-a", 0, labels);
      expect(page.events.map((event) => event.type)).toEqual([
        "session.created", "prompt.queued", "prompt.started", "prompt.done", "session.stopped",
      ]);
      expect(page.events[2]).toMatchObject({ promptId: queued.prompt.id, status: "processing" });
      expect(JSON.stringify(page.events)).not.toContain("private prompt marker");
      expect(JSON.stringify(page.events)).not.toContain("private session title");
      const empty = await store.serviceEventsAfter("service-a", page.cursor, labels);
      expect(empty.events).toEqual([]);
      expect(empty.cursor).toBe(page.cursor);

      await store.patchSession(A, session.id, { archived: true });
      const resumed = await store.serviceEventsAfter("service-a", page.cursor, labels);
      expect(resumed.events.map((event) => event.type)).toEqual(["session.deleted"]);
      expect(resumed.cursor).toBeGreaterThan(page.cursor);
      expect((await store.serviceEventsAfter("service-b", 0, {})).events).toEqual([]);
    });

    test("archive hides the session from the default list", async () => {
      const s = await store.createSession({ ownerUserId: A, tenantId: T, title: "old", harness: "omp", backend: "docker", mode: "terminal", source: "bridge", status: "idle" });
      await store.patchSession(A, s.id, { archived: true });
      expect((await store.listSessions(A)).map((x) => x.id)).not.toContain(s.id);
      expect((await store.listSessions(A, { includeArchived: true })).map((x) => x.id)).toContain(s.id);
      expect((await store.getSession(A, s.id))!.status).toBe("archived");
    });

    test("parallel prompts: only one is in progress", async () => {
      const s = await store.createSession({ ownerUserId: A, tenantId: T, title: "race", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle" });
      for (let i = 0; i < 5; i++) await store.queuePrompt(s.id, { clientRequestId: `client-race-${i}`, content: `p${i}`, intent: "queue", author: A });
      const results = await Promise.all([1, 2, 3, 4].map(() => store.startNextPrompt(s.id)));
      expect(results.filter(Boolean).length).toBe(1);
    });

    test("checkpoints in the same millisecond: the last one saved is the latest, and the prune keeps the newest", async () => {
      const own = await open();
      own.now = () => "2026-12-16T10:00:00.000Z";
      const s = await own.createSession({ ownerUserId: A, tenantId: T, title: "ckp", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle" });
      const manifest = (bridgeSeq: number) => ({ version: 1 as const, at: "2026-12-16T10:00:00.000Z", bridgeSeq, native: [], repos: [], files: [], excluded: [], excludedMore: 0, rebuildable: [], harnessVersion: null, image: null });
      const ids: string[] = [];
      for (let i = 1; i <= 12; i++) {
        ids.push((await own.saveCheckpoint(s.id, { manifest: manifest(i), sandboxId: null, keep: 5 })).id);
        expect((await own.latestCheckpoint(s.id))!.id).toBe(ids.at(-1)!);
      }
      expect((await own.latestCheckpoint(s.id))!.manifest.bridgeSeq).toBe(12);
    });

    test("prompts in the same millisecond keep their arrival order: the queue, the start and the last prompt", async () => {
      const own = await open();
      own.now = () => "2026-12-11T10:00:00.000Z";
      const s = await own.createSession({ ownerUserId: A, tenantId: T, title: "fifo", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle" });
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) ids.push((await own.queuePrompt(s.id, { clientRequestId: `client-fifo-${i}`, content: `p${i}`, intent: "queue", author: A })).prompt.id);
      expect((await own.queue(s.id)).map((prompt) => prompt.id)).toEqual(ids);
      const started: string[] = [];
      for (let i = 0; i < 4; i++) {
        started.push((await own.startNextPrompt(s.id))!.prompt.id);
        await own.db.run("UPDATE prompts SET status = 'completed' WHERE session_id = ? AND status = 'processing'", s.id);
      }
      expect(started).toEqual(ids.slice(0, 4));
      await own.db.run("UPDATE prompts SET status = 'failed', error = 'x' WHERE id = ?", ids[7]);
      expect((await own.lastFailure(s.id))?.promptId).toBe(ids[7]);
      await own.db.close();
    });
  });
}

describe("reducer", () => {
  test("attention order", () => {
    expect(attentionOf({ status: "running", openRequestKinds: ["question", "permission"], lastTurnEndSeq: 0, lastReadSeq: 0 })).toBe("approval");
    expect(attentionOf({ status: "running", openRequestKinds: ["choice"], lastTurnEndSeq: 0, lastReadSeq: 0 })).toBe("input");
    expect(attentionOf({ status: "idle", openRequestKinds: [], lastTurnEndSeq: 5, lastReadSeq: 4 })).toBe("review");
    expect(attentionOf({ status: "failed", openRequestKinds: [], lastTurnEndSeq: 5, lastReadSeq: 4 })).toBe("error");
    expect(attentionOf({ status: "archived", openRequestKinds: ["permission"], lastTurnEndSeq: 5, lastReadSeq: 0 })).toBe("none");
  });
  test("fts query quotes each word", () => {
    expect(ftsQuery(`ls -la "x" AND`)).toBe(`"ls" "-la" "x" "AND"`);
  });
});
