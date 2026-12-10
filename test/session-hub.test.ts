import { expect, test } from "bun:test";
import { Hub, sseResponse } from "../src/control/sessions/hub.ts";

const draft = (hub: Hub, sessionId: string, itemId: string, text: string) =>
  hub.emitSession(sessionId, { kind: "draft", promptId: null, itemId, itemKind: "assistant_message", text });

function retainedDraftBytes(hub: Hub, sessionId: string): number {
  return hub.draftsOf(sessionId).reduce(
    (bytes, item) => bytes + (item.text.length + item.itemId.length + (item.promptId?.length ?? 0)) * 2 + 128,
    0,
  );
}


test("draft snapshots stay within item, per-session byte, and process-wide budgets", () => {
  const perSession = new Hub();
  for (let index = 0; index < 100; index++) draft(perSession, "one", `large-${index}`, "x".repeat(4000));
  expect(perSession.draftsOf("one").length).toBe(32);
  expect(retainedDraftBytes(perSession, "one")).toBeLessThanOrEqual(256 * 1024);


  for (let index = 0; index < 100; index++) draft(perSession, "many", `small-${index}`, "");
  expect(perSession.draftsOf("many").length).toBe(64);

  draft(perSession, "oversize", "one", "x".repeat(256 * 1024));
  draft(perSession, "oversize-id", "z".repeat(128 * 1024), "");
  expect(perSession.draftsOf("oversize")).toEqual([]);
  expect(perSession.draftsOf("oversize-id")).toEqual([]);

  perSession.clearDrafts("one");
  expect(perSession.draftsOf("one")).toEqual([]);

  const acrossSessions = new Hub();
  const fullDraft = "y".repeat(128 * 1024 - 100);
  for (let index = 0; index < 16; index++) draft(acrossSessions, `session-${index}`, "item", fullDraft);
  let totalBytes = 0;
  for (let index = 0; index < 16; index++) totalBytes += retainedDraftBytes(acrossSessions, `session-${index}`);
  expect(totalBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(acrossSessions.draftsOf("session-0")).toEqual([]);
  expect(acrossSessions.draftsOf("session-15")).toHaveLength(1);

  for (let index = 0; index < 256; index++) draft(acrossSessions, `empty-${index}`, "item", "");
  expect(acrossSessions.draftsOf("empty-0")).toEqual([]);
  expect(acrossSessions.draftsOf("empty-255")).toHaveLength(1);
});

test("closing an SSE response releases its listener and oversized frame queue", async () => {
  const hub = new Hub();
  let deliveries = 0;
  let cleanupCalls = 0;
  const response = sseResponse((_send, _close) => {
    const unlisten = hub.onSession("session", () => deliveries++);
    return () => {
      cleanupCalls++;
      unlisten();
    };
  }, 60_000);
  const reader = response.body!.getReader();
  await reader.cancel();
  hub.emitSession("session", { kind: "status", status: "idle", attention: "none", statusVersion: 1 });
  expect(cleanupCalls).toBe(1);
  expect(deliveries).toBe(0);

  let send: ((frame: { event: string; data: unknown }) => void) | undefined;
  let overflowCleanup = 0;
  const overflow = sseResponse((write) => {
    send = write;
    return () => overflowCleanup++;
  }, 60_000);
  send!({ event: "draft", data: { text: "x".repeat(1024 * 1024) } });
  expect(overflowCleanup).toBe(1);
  expect(await overflow.body!.getReader().read()).toEqual({ value: undefined, done: true });
});
