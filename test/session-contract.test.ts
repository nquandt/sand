import { describe, expect, test } from "bun:test";
import { AdapterEvent, BridgeUp, BridgeUpBatch, ImportBody, Item, PostPromptBody, RequestDecision } from "../src/contract/session.ts";

describe("session contract", () => {
  test("parses each item kind", () => {
    const items = [
      { kind: "user_message", id: "u1", text: "hi" },
      { kind: "assistant_message", id: "a1", text: "**hello**" },
      { kind: "reasoning", id: "r1", text: "think" },
      { kind: "tool_call", id: "t1", name: "bash", status: "completed", detail: { type: "shell", command: "ls", exitCode: 0 } },
      { kind: "todo", id: "d1", entries: [{ text: "a", status: "pending" }] },
      { kind: "subagent", id: "s1", status: "running", parentItemId: "t1" },
      { kind: "background_job", id: "b1", label: "sleep", status: "running" },
      { kind: "compaction", id: "c1", status: "completed" },
    ];
    for (const item of items) expect(Item.parse(item)).toEqual(item as Item);
  });

  test("refuses an unknown item kind and a bad tool status", () => {
    expect(Item.safeParse({ kind: "nope", id: "x" }).success).toBe(false);
    expect(Item.safeParse({ kind: "tool_call", id: "t", name: "x", status: "done", detail: { type: "read", path: "/a" } }).success).toBe(false);
  });

  test("parses adapter events and decisions", () => {
    expect(AdapterEvent.parse({ type: "turn.started", turnId: "1", origin: "prompt", promptId: "p" }).type).toBe("turn.started");
    expect(AdapterEvent.parse({ type: "runtime.exited", code: null }).type).toBe("runtime.exited");
    expect(RequestDecision.parse({ type: "answer", values: [["a"], ["b", "c"]] })).toEqual({ type: "answer", values: [["a"], ["b", "c"]] });
  });

  test("bridge batch: a draft gets the default kind; an empty batch is refused", () => {
    const batch = BridgeUpBatch.parse({ messages: [{ type: "heartbeat" }, { type: "draft", itemId: "a1", text: "he" }] });
    expect(batch.messages[1]).toEqual({ type: "draft", itemId: "a1", kind: "assistant", text: "he" });
    expect(BridgeUpBatch.safeParse({ messages: [] }).success).toBe(false);
    expect(BridgeUp.safeParse({ type: "event", bridgeSeq: 0, event: { type: "session.settled" } }).success).toBe(false);
  });

  test("REST bodies", () => {
    expect(PostPromptBody.parse({ clientRequestId: "req-00001", content: "x" }).intent).toBe("queue");
    expect(PostPromptBody.safeParse({ clientRequestId: "short", content: "x" }).success).toBe(false);
    expect(ImportBody.parse({ harness: "omp", nativeSessionId: "s", offset: 0, end: 10, events: [] }).events).toEqual([]);
  });
});
