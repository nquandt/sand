import { describe, expect, test } from "bun:test";
import { readSse } from "@sand/client-core/sse.ts";
import { SessionConverter, type WireEvent } from "@sand/client-core/wire.ts";
import { promptLabel, waitingPrompts } from "@sand/client-core/queue.ts";
import type { StreamEvent } from "@sand/client-core/types.ts";

let n = 0;
const ev = (seq: number, type: string, data: unknown): WireEvent => ({
  sessionId: "s", seq, id: `e${++n}`, type, itemId: null, promptId: null, actor: "x", data, createdAt: "2026-01-01T00:00:00Z",
});

describe("SessionConverter", () => {
  test("usage: calls add; with calls, a session total of the harness does not replace them", () => {
    const c = new SessionConverter();
    c.event(ev(1, "usage", { scope: "call", inputTokens: 10, outputTokens: 2, costUsd: 0.5 }));
    const two = c.event(ev(2, "usage", { scope: "call", inputTokens: 5, cacheReadTokens: 100, outputTokens: 1 }));
    expect(two).toMatchObject({ type: "usage", usage: { requests: 2, inputTokens: 115, cachedInputTokens: 100, outputTokens: 3, costUsd: 0.5, unpricedRequests: 1 } });
    const ctx = c.event(ev(3, "usage", { scope: "session", contextUsed: 900, contextSize: 2000 }));
    expect(ctx).toMatchObject({ usage: { inputTokens: 115, outputTokens: 3, contextUsed: 900, contextSize: 2000 } });
    const total = c.event(ev(4, "usage", { scope: "session", inputTokens: 100 }));
    expect(total).toMatchObject({ usage: { inputTokens: 115, outputTokens: 3, contextUsed: 900 } });
  });

  test("an old seq gives nothing; a resolved request closes with its outcome; the queue follows the prompts", () => {
    const c = new SessionConverter();
    expect(c.event(ev(1, "prompt.queued", { promptId: "p1", intent: "queue", content: "hi" }))).toMatchObject({
      type: "queue.changed", queue: [{ id: "p1", text: "hi", status: "queued" }],
    });
    expect(c.event(ev(1, "prompt.queued", { promptId: "p1" }))).toBeUndefined();
    expect(c.event(ev(2, "prompt.started", { promptId: "p1" }))).toMatchObject({ queue: [{ id: "p1", status: "processing" }] });
    expect(c.event(ev(3, "request.resolved", { requestId: "r1", resolution: { type: "deny" } }))).toEqual({
      seq: 3, type: "request.closed", requestId: "r1", outcome: "denied",
    });
    expect(c.event(ev(4, "turn.completed", { turnId: "t" }))).toEqual({ seq: 4, type: "turn.completed", queue: [] });
    expect(c.event(ev(5, "turn.started", { turnId: "t2" }))).toBeUndefined();
    expect(c.frame({ event: "status", data: { status: "running", attention: "none", statusVersion: 3 } })).toEqual({
      type: "status", status: "running", attention: "none",
    });
  });
  test("session creation and approval choices update the live config without clearing model settings", () => {
    const c = new SessionConverter();
    expect(c.event(ev(1, "session.created", { approvalMode: "auto" }))).toMatchObject({
      seq: 1, type: "config", config: { approvalMode: "auto", approvalStatus: "applied" },
    });
    const ask = c.event(ev(2, "config.choice", { approvalMode: "ask", approvalStatus: "pending" }));
    expect(ask).toMatchObject({ type: "config", config: { approvalMode: "ask", approvalStatus: "pending" } });
    const model = c.event(ev(3, "config.choice", { desiredModel: "fake/model", configStatus: "applied" }));
    expect(model).toMatchObject({ type: "config", config: { desiredModel: "fake/model", configStatus: "applied" } });
    expect((model as Extract<StreamEvent, { type: "config" }>).config).not.toHaveProperty("approvalMode");
  });
});

describe("readSse", () => {
  test("frames split across chunks, CRLF, comments, and data that is not JSON", async () => {
    const chunks = ["id: 7\r\nevent: item.upsert\r\ndata: {\"a\":", "1}\r\n\r\n: comment\n\nevent: heartbeat\ndata: hi\n\n"];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
    });
    const frames: unknown[] = [];
    await readSse(body, (f) => frames.push(f));
    expect(frames).toEqual([
      { id: "7", event: "item.upsert", data: { a: 1 } },
      { event: "heartbeat", data: "hi" },
    ]);
  });
});

describe("the view of the queue", () => {
  const queueOf = (e: StreamEvent | undefined) => (e && "queue" in e ? e.queue : []);

  test("a queued prompt waits; once started it is the running turn and no longer waits", () => {
    const c = new SessionConverter();
    const queued = queueOf(c.event(ev(1, "prompt.queued", { promptId: "p1", intent: "queue", content: "first" })));
    expect(waitingPrompts(queued).map((p) => p.id)).toEqual(["p1"]);
    expect(promptLabel(queued[0]!)).toBe("queued");
    c.event(ev(2, "prompt.queued", { promptId: "p2", intent: "queue", content: "second" }));
    const started = queueOf(c.event(ev(3, "prompt.started", { promptId: "p1" })));
    expect(started.find((p) => p.id === "p1")?.status).toBe("processing");
    expect(waitingPrompts(started).map((p) => p.id)).toEqual(["p2"]);
    expect(promptLabel(started.find((p) => p.id === "p1")!)).toBe("running");
  });

  test("a steer that the running turn received is delivered, not queued", () => {
    const c = new SessionConverter();
    c.event(ev(1, "prompt.queued", { promptId: "p1", intent: "queue", content: "run" }));
    c.event(ev(2, "prompt.started", { promptId: "p1" }));
    const steer = queueOf(c.event(ev(3, "prompt.queued", { promptId: "s1", intent: "steer", content: "steer" })));
    expect(waitingPrompts(steer).map((p) => p.id)).toEqual(["s1"]);
    const delivered = queueOf(c.event(ev(4, "prompt.started", { promptId: "s1" })));
    expect(waitingPrompts(delivered)).toEqual([]);
    expect(delivered.map(promptLabel)).toEqual(["running", "delivered"]);
    expect(queueOf(c.event(ev(5, "turn.completed", {})))).toEqual([]);
  });
});
