// The session totals of the token usage (packages/client-core/src/usage.ts): the fold of the control plane for the
// snapshot and the fold of the client for the stream, and the rows of the Usage block of the Context pane.
import { describe, expect, test } from "bun:test";
import {
  addUsageEvent, emptyUsageTotals, formatUsageCost, isSubscriptionModel, sumUsageEvents, usageRows, usageView,
  type UsageEventData,
} from "@sand/client-core/usage.ts";
import { SessionConverter, type WireEvent, type WireSnapshot } from "@sand/client-core/wire.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";

const COPILOT = "github-copilot/gpt-6-luna";

/** Omp `message_end` usage of a Copilot model: most of the input comes from the cache (pi-ai reports it apart). */
const copilotCall = (input: number, cacheRead: number, output: number, costUsd = 0.004): UsageEventData => ({
  scope: "call", model: COPILOT, inputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: 0, outputTokens: output, costUsd,
});

describe("usage fold", () => {
  test("several requests add up; the cache reads count as input and show apart", () => {
    const totals = sumUsageEvents([
      { scope: "call", model: "anthropic/claude-haiku-5-5", inputTokens: 10, cacheReadTokens: 1000, cacheWriteTokens: 200, outputTokens: 50, costUsd: 0.01 },
      { scope: "call", model: "anthropic/claude-haiku-5-5", inputTokens: 5, cacheReadTokens: 1200, cacheWriteTokens: 0, outputTokens: 40, costUsd: 0.02 },
      { scope: "call", model: "anthropic/claude-haiku-5-5", inputTokens: 9, cacheReadTokens: 1300, outputTokens: 30, costUsd: 0.03 },
    ]);
    const view = usageView(totals);
    expect(view).toMatchObject({
      source: "requests", requests: 3, inputTokens: 10 + 5 + 9 + 1000 + 1200 + 1300 + 200, cachedInputTokens: 3500,
      cacheWriteTokens: 200, outputTokens: 120, subscriptionRequests: 0, unpricedRequests: 0,
    });
    expect(view.costUsd).toBeCloseTo(0.06, 10);
  });

  test("a long Copilot session: hundreds of thousands of input tokens, cost 0 as in sand usage", () => {
    // The bug: the panel showed the uncached input of the harness total (24 tokens) and the omp price ($0.03).
    const events = Array.from({ length: 120 }, (_, i) => copilotCall(i === 0 ? 24 : 0, 40_000 + i * 500, 65));
    events.push({ scope: "session", inputTokens: 24, cacheReadTokens: 1, outputTokens: 7800, costUsd: 0.03 });
    const view = usageView(sumUsageEvents(events));
    expect(view.source).toBe("requests");
    expect(view.requests).toBe(120);
    expect(view.inputTokens).toBe(24 + 120 * 40_000 + 500 * (119 * 120) / 2);
    expect(view.inputTokens!).toBeGreaterThan(100_000);
    expect(view.cachedInputTokens).toBe(view.inputTokens! - 24);
    expect(view.outputTokens).toBe(120 * 65);
    expect(view.costUsd).toBe(0);
    expect(view.subscriptionRequests).toBe(120);
    expect(formatUsageCost(view)).toBe("$0.00 (GitHub Copilot subscription: no list price)");
  });

  test("mixed providers: the list price of the priced requests, Copilot at 0, a request with no cost is named", () => {
    const view = usageView(sumUsageEvents([
      copilotCall(1, 100, 10),
      { scope: "call", model: "anthropic/claude-haiku-5-5", inputTokens: 10, outputTokens: 10, costUsd: 1.5 },
      { scope: "call", model: "openai/gpt-6-luna", inputTokens: 10, outputTokens: 10 },
    ]));
    expect(view).toMatchObject({ requests: 3, costUsd: 1.5, subscriptionRequests: 1, unpricedRequests: 1 });
    expect(formatUsageCost(view)).toBe("$1.50 at list price (1 Copilot subscription requests at $0; 1 requests with no cost reported)");
  });

  test("a harness total is a fallback only; context events keep the totals", () => {
    let totals = addUsageEvent(emptyUsageTotals(), { scope: "session", contextUsed: 900, contextSize: 2000 });
    expect(usageView(totals)).toEqual({ source: "none", requests: 0, subscriptionRequests: 0, unpricedRequests: 0, contextUsed: 900, contextSize: 2000 });
    totals = addUsageEvent(totals, { scope: "session", inputTokens: 74, cacheReadTokens: 85_676, cacheWriteTokens: 11_665, outputTokens: 1231, costUsd: 0.038 });
    expect(usageView(totals)).toMatchObject({ source: "harness", inputTokens: 74 + 85_676 + 11_665, cachedInputTokens: 85_676, outputTokens: 1231, costUsd: 0.038, contextUsed: 900 });
    totals = addUsageEvent(totals, { scope: "call", model: COPILOT, inputTokens: 5, outputTokens: 7 });
    expect(usageView(totals)).toMatchObject({ source: "requests", requests: 1, inputTokens: 5, outputTokens: 7, costUsd: 0 });
    expect(usageView(totals).cachedInputTokens).toBeUndefined();
  });

  test("numbers the harness did not report show as not reported", () => {
    const view = usageView(sumUsageEvents([{ scope: "turn", model: "x", outputTokens: 12 }]));
    expect(view).toMatchObject({ source: "requests", requests: 1, outputTokens: 12, unpricedRequests: 1 });
    expect(view.inputTokens).toBeUndefined();
    expect(Object.fromEntries(usageRows(view))).toEqual({
      Covers: "whole session, 1 model request", Input: "not reported", "Cached input": "not reported", Output: "12 tokens", Cost: "not reported",
    });
    expect(usageRows(usageView(emptyUsageTotals()))[0]).toEqual(["Covers", "no model request yet"]);
  });

  test("subscription providers", () => {
    expect(isSubscriptionModel(COPILOT)).toBe(true);
    expect(isSubscriptionModel("openai/gpt-6-luna")).toBe(false);
    expect(isSubscriptionModel("gpt-6-luna")).toBe(false);
    expect(isSubscriptionModel(undefined)).toBe(false);
  });
});

let n = 0;
const ev = (seq: number, data: UsageEventData): WireEvent => ({
  sessionId: "s", seq, id: `e${++n}`, type: "usage", itemId: null, promptId: null, actor: "x", data, createdAt: "2026-01-01T00:00:00Z",
});

describe("usage on the wire", () => {
  test("the snapshot has the totals of the full log; the stream adds to them", () => {
    const totals = sumUsageEvents([copilotCall(24, 50_000, 100), copilotCall(0, 60_000, 200)]);
    const c = new SessionConverter();
    const snap = c.snapshot({
      session: { id: "s", backend: "docker", harness: "omp", capabilities: [] }, queue: [], requests: [], items: [], drafts: [], config: null, bridge: false, lastSeq: 2, usage: totals,
    } as unknown as WireSnapshot);
    expect(snap.usage).toMatchObject({ requests: 2, inputTokens: 110_024, cachedInputTokens: 110_000, outputTokens: 300, costUsd: 0 });
    expect(c.event(ev(2, copilotCall(1, 1, 1)))).toBeUndefined(); // in the snapshot already
    expect(c.event(ev(3, copilotCall(1, 70_000, 50)))).toMatchObject({ type: "usage", usage: { requests: 3, inputTokens: 180_025, outputTokens: 350 } });
  });

  test("an older control plane with no usage in the snapshot starts from zero", () => {
    const c = new SessionConverter();
    const snap = c.snapshot({ session: { id: "s", backend: "docker", harness: "omp", capabilities: [] }, queue: [], requests: [], items: [], drafts: [], config: null, bridge: false, lastSeq: 0 } as unknown as WireSnapshot);
    expect(snap.usage).toEqual({ source: "none", requests: 0, subscriptionRequests: 0, unpricedRequests: 0 });
  });

  test("the session store folds the usage events of the log up to a seq", async () => {
    const store = await sqliteSessionStore();
    const session = await store.createSession({
      ownerUserId: "u", tenantId: "t", title: "usage", harness: "omp", backend: "docker", mode: "chat", source: "bridge", status: "idle",
    });
    const { events } = await store.bridgeEvents(session.id, [
      { bridgeSeq: 1, event: { type: "usage", ...copilotCall(24, 90_000, 400) } as { type: string } },
      { bridgeSeq: 2, event: { type: "usage", scope: "session", contextUsed: 91_000, contextSize: 400_000 } as { type: string } },
      { bridgeSeq: 3, event: { type: "usage", ...copilotCall(3, 95_000, 500) } as { type: string } },
    ]);
    const seqs = events.filter((e) => e.type === "usage").map((e) => e.seq);
    expect(seqs.length).toBe(3);
    const all = usageView(await store.usageTotals(session.id, seqs[2]!));
    expect(all).toMatchObject({ requests: 2, inputTokens: 185_027, cachedInputTokens: 185_000, outputTokens: 900, costUsd: 0, contextUsed: 91_000 });
    const first = usageView(await store.usageTotals(session.id, seqs[0]!));
    expect(first).toMatchObject({ requests: 1, inputTokens: 90_024 });
  });
});
