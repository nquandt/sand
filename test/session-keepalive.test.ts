import { afterEach, expect, test, vi } from "bun:test";
import { KEEP_ALIVE_MS } from "../src/control/keep-alive.ts";
import { SessionApi } from "../src/control/sessions/api.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";

const stores: SessionStore[] = [];
const apis: SessionApi[] = [];
const OWNER = "keepalive-owner";
let nextSandbox = 0;

async function fixture(backend: string) {
  const store = await sqliteSessionStore();
  stores.push(store);
  const sandboxId = `sbx_keepalive_${++nextSandbox}`;
  const session = await store.createSession({
    ownerUserId: OWNER,
    tenantId: "tenant",
    title: "keep alive",
    harness: "omp",
    backend,
    mode: "chat",
    source: "bridge",
    status: "idle",
    currentSandboxId: sandboxId,
  });
  return { store, sandboxId, sessionId: session.id };
}

async function activePrompt(store: SessionStore, sessionId: string, process = false) {
  const { prompt } = await store.queuePrompt(sessionId, {
    clientRequestId: crypto.randomUUID(),
    content: "keep this turn running",
    intent: "queue",
    author: OWNER,
  });
  if (process) {
    await store.startNextPrompt(sessionId);
    await store.append(sessionId, [{
      type: "turn.started",
      actor: "bridge",
      promptId: prompt.id,
      data: { type: "turn.started", turnId: `turn_${prompt.id}`, origin: "prompt", promptId: prompt.id },
    }]);
  }
  return prompt;
}

function calls() {
  const ids: string[] = [];
  const waiters = new Map<number, () => void>();
  return {
    ids,
    keepAlive: async (_userId: string, sandboxId: string) => {
      ids.push(sandboxId);
      for (const [count, resolve] of waiters) {
        if (ids.length >= count) {
          waiters.delete(count);
          resolve();
        }
      }
    },
    waitFor(count: number) {
      if (ids.length >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      waiters.set(count, resolve);
      return promise;
    },
  };
}

function api(
  store: SessionStore,
  now: () => number,
  keepAlive: (userId: string, sandboxId: string) => Promise<void>,
  sweepIntervalMs = KEEP_ALIVE_MS,
) {
  const instance = new SessionApi(store, {
    keepAliveBackend: "azure",
    keepAlive,
    keepAliveIntervalMs: KEEP_ALIVE_MS,
    keepAliveSweepIntervalMs: sweepIntervalMs,
    keepAliveNow: now,
    recoveryIntervalMs: 60 * 60 * 1000,
  });
  apis.push(instance);
  return instance;
}

afterEach(async () => {
  for (const instance of apis.splice(0)) instance.stopRecovery();
  for (const store of stores.splice(0)) await store.db.close();
  vi.useRealTimers();
});

test("an active prompt keeps its cloud sandbox alive every four minutes and stops after completion", async () => {
  vi.useFakeTimers();
  const { store, sandboxId, sessionId } = await fixture("azure");
  const prompt = await activePrompt(store, sessionId, true);
  const cloud = calls();
  let now = 10_000_000;
  api(store, () => now, cloud.keepAlive);

  await cloud.waitFor(1);
  expect(cloud.ids).toEqual([sandboxId]);

  now += KEEP_ALIVE_MS - 1;
  vi.advanceTimersByTime(KEEP_ALIVE_MS - 1);
  expect(cloud.ids).toHaveLength(1);
  now += 1;
  vi.advanceTimersByTime(1);
  await cloud.waitFor(2);
  expect(cloud.ids).toEqual([sandboxId, sandboxId]);

  await store.append(sessionId, [{
    type: "turn.completed",
    actor: "bridge",
    promptId: prompt.id,
    data: { type: "turn.completed", turnId: `turn_${prompt.id}`, stopReason: "end" },
  }]);
  expect((await store.prompt(sessionId, prompt.id))?.status).toBe("completed");
  expect(await store.activeCloudSandboxes("azure")).toEqual([]);
  now += KEEP_ALIVE_MS * 2;
  vi.advanceTimersByTime(KEEP_ALIVE_MS * 2);
  expect(cloud.ids).toHaveLength(2);
});

test("Docker sessions are not kept alive by the cloud sweep", async () => {
  vi.useFakeTimers();
  const { store, sessionId } = await fixture("docker");
  await activePrompt(store, sessionId);
  const cloud = calls();
  api(store, () => 10_000_000, cloud.keepAlive);

  vi.advanceTimersByTime(KEEP_ALIVE_MS);
  expect(await store.activeCloudSandboxes("azure")).toEqual([]);
  expect(cloud.ids).toEqual([]);
});

test("a restarted control plane resumes active prompts and replicas share durable claims", async () => {
  vi.useFakeTimers();
  const { store, sandboxId, sessionId } = await fixture("azure");
  await activePrompt(store, sessionId);
  const cloud = calls();
  let now = 20_000_000;

  const first = api(store, () => now, cloud.keepAlive);
  await cloud.waitFor(1);
  first.stopRecovery();

  now += KEEP_ALIVE_MS;
  vi.advanceTimersByTime(KEEP_ALIVE_MS);
  api(store, () => now, cloud.keepAlive);
  await cloud.waitFor(2);
  expect(cloud.ids).toEqual([sandboxId, sandboxId]);

  now += KEEP_ALIVE_MS;
  const claims = await Promise.all([
    store.claimCloudSandboxKeepAlive(OWNER, sandboxId, "azure", now, KEEP_ALIVE_MS),
    store.claimCloudSandboxKeepAlive(OWNER, sandboxId, "azure", now, KEEP_ALIVE_MS),
  ]);
  expect(claims.filter(Boolean)).toHaveLength(1);
});
