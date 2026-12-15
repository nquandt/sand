import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge } from "../src/bridge/bridge.ts";
import { Spool } from "../src/bridge/spool.ts";
import type { BridgeUp } from "../src/contract/session.ts";

/**
 * R13: the bridge reports the repositories of the workspace again at the end of a turn, when the list changed, and
 * only to a control plane whose `welcome` says that it accepts the `repos` message. A scripted control plane: no
 * network, no timers to wait for.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function rig(welcome: Record<string, unknown>) {
  const folder = mkdtempSync(join(tmpdir(), "sand-bridge-repos-"));
  const posted: BridgeUp[] = [];
  const waiters: { match: (m: BridgeUp) => boolean; resolve: (m: BridgeUp) => void }[] = [];
  const next = (match: (m: BridgeUp) => boolean): Promise<BridgeUp> => {
    const found = posted.find(match);
    if (found) return Promise.resolve(found);
    return new Promise((resolve) => waiters.push({ match, resolve }));
  };
  const encoder = new TextEncoder();
  let workspace: string[] = [];
  let discoveries = 0;
  const bridge = new Bridge({
    baseUrl: "http://control.test",
    token: "sbt_test",
    sessionId: "ses_1",
    spool: Spool.open(join(folder, "spool")),
    log: () => {},
    repos: async () => {
      discoveries += 1;
      return [...workspace];
    },
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/commands")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`event: welcome\ndata: ${JSON.stringify({ type: "welcome", ackedBridgeSeq: 0, ...welcome })}\n\n`));
            request.signal.addEventListener("abort", () => controller.close());
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      const { messages } = (await request.json()) as { messages: BridgeUp[] };
      for (const message of messages) {
        posted.push(message);
        for (const waiter of waiters.filter((w) => w.match(message))) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
      return Response.json({});
    },
  });
  bridge.adapter = { harness: "fake", capabilities: [], harnessVersion: undefined, native: () => undefined, processNumber: 1 } as never;
  const running = bridge.run();
  cleanups.push(async () => {
    bridge.stop();
    await running.catch(() => {});
    rmSync(folder, { recursive: true, force: true });
  });
  let turn = 0;
  const endTurn = async () => {
    turn += 1;
    bridge.events([
      { promptId: null, event: { type: "turn.started", turnId: `t${turn}`, origin: "prompt" } },
      { promptId: null, event: { type: "turn.completed", turnId: `t${turn}`, stopReason: "end" } },
    ]);
    // The discovery of this turn end (the bridge runs one at a time).
    await bridge.reportRepos();
  };
  const reposMessages = () => posted.filter((m) => m.type === "repos").map((m) => (m as { repos: string[] }).repos);
  return { bridge, posted, next, endTurn, reposMessages, setWorkspace: (repos: string[]) => (workspace = repos), discoveries: () => discoveries };
}

function deferred<T = void>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
}

function controlledBridge(fetch: (request: Request) => Promise<Response>, repos?: () => Promise<string[]>) {
  const folder = mkdtempSync(join(tmpdir(), "sand-bridge-stop-"));
  const bridge = new Bridge({
    baseUrl: "http://control.test",
    token: null,
    sessionId: "ses_1",
    spool: Spool.open(join(folder, "spool")),
    fetch,
    ...(repos ? { repos } : {}),
    log: () => {},
  });
  bridge.adapter = { harness: "fake", capabilities: [], harnessVersion: undefined, native: () => undefined, processNumber: 1 } as never;
  const running = bridge.run();
  cleanups.push(async () => {
    bridge.stop();
    await running;
    rmSync(folder, { recursive: true, force: true });
  });
  return { bridge, running };
}

function commandResponse(repos = true): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`event: welcome\ndata: ${JSON.stringify({ type: "welcome", ackedBridgeSeq: 0, repos })}\n\n`));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("at the end of a turn the bridge sends the list again when it changed, and only then", async () => {
  const r = rig({ repos: true });
  // Set before the bridge connects (the connection starts with an awaited fetch): the hello has it.
  r.setWorkspace(["nquandt/sand"]);
  const hello = (await r.next((m) => m.type === "hello")) as { repos?: string[] };
  expect(hello.repos).toEqual(["nquandt/sand"]);

  // The agent cloned a repository in this turn.
  r.setWorkspace(["nquandt/sand", "dev.azure.com/acme/Platform/api"]);
  await r.endTurn();
  await r.next((m) => m.type === "repos");
  // The same list at the next turn end: no message.
  await r.endTurn();
  // A folder went away.
  r.setWorkspace(["dev.azure.com/acme/Platform/api"]);
  await r.endTurn();
  await r.next((m) => m.type === "repos" && m.repos.length === 1);
  expect(r.reposMessages()).toEqual([["nquandt/sand", "dev.azure.com/acme/Platform/api"], ["dev.azure.com/acme/Platform/api"]]);
  // The hello came first, then the events of each turn before its report.
  expect(r.posted[0]!.type).toBe("hello");
  const first = r.posted.findIndex((m) => m.type === "repos");
  expect(r.posted.slice(0, first).some((m) => m.type === "event" && m.event.type === "turn.completed")).toBe(true);
});

test("the list of the hello counts: a turn end with the same list sends nothing", async () => {
  const r = rig({ repos: true });
  r.setWorkspace(["nquandt/sand"]);
  await r.next((m) => m.type === "hello" && (m.repos ?? []).length === 1);
  await r.endTurn();
  r.setWorkspace(["nquandt/sand", "acme/new"]);
  await r.endTurn();
  await r.next((m) => m.type === "repos");
  expect(r.reposMessages()).toEqual([["nquandt/sand", "acme/new"]]);
});

test("an older control plane (no `repos` in the welcome) gets no repos message", async () => {
  const r = rig({});
  await r.next((m) => m.type === "hello");
  const before = r.discoveries();
  r.setWorkspace(["nquandt/sand", "acme/new"]);
  await r.endTurn();
  await r.next((m) => m.type === "event" && m.event.type === "turn.completed");
  expect(r.reposMessages()).toEqual([]);
  // No discovery at the turn end either.
  expect(r.discoveries()).toBe(before);
});

test("stop during command fetch ends the run and cancels a late stream", async () => {
  const started = deferred<Request>();
  const release = deferred();
  const canceled = deferred();
  const r = controlledBridge(async (request) => {
    started.resolve(request);
    await release.promise;
    return new Response(new ReadableStream<Uint8Array>({ cancel: () => canceled.resolve() }), { status: 200 });
  });
  const request = await started.promise;

  r.bridge.stop();
  await r.running;
  release.resolve();
  await canceled.promise;
  expect(request.signal.aborted).toBe(true);
});

test("stop during the welcome repository callback ends the run", async () => {
  const reposStarted = deferred();
  const reposRelease = deferred();
  const r = controlledBridge(async (request) => {
    if (new URL(request.url).pathname.endsWith("/commands")) return commandResponse();
    return Response.json({});
  }, async () => {
    reposStarted.resolve();
    await reposRelease.promise;
    return [];
  });
  await reposStarted.promise;

  r.bridge.stop();
  await r.running;
  reposRelease.resolve();
});

test("stop during the hello post ends the run", async () => {
  const postStarted = deferred();
  const postRelease = deferred();
  const postFinished = deferred();
  const r = controlledBridge(async (request) => {
    if (new URL(request.url).pathname.endsWith("/commands")) return commandResponse();
    postStarted.resolve();
    await postRelease.promise;
    postFinished.resolve();
    return Response.json({});
  });
  await postStarted.promise;

  r.bridge.stop();
  await r.running;
  postRelease.resolve();
  await postFinished.promise;
});

test("stop during a turn-end repository callback ends the run", async () => {
  const helloPosted = deferred();
  const reposStarted = deferred();
  const reposRelease = deferred();
  let discoveries = 0;
  const r = controlledBridge(async (request) => {
    if (new URL(request.url).pathname.endsWith("/commands")) return commandResponse();
    const { messages } = (await request.json()) as { messages: BridgeUp[] };
    if (messages.some((message) => message.type === "hello")) helloPosted.resolve();
    return Response.json({});
  }, async () => {
    if (++discoveries === 1) return [];
    reposStarted.resolve();
    await reposRelease.promise;
    return ["nquandt/sand"];
  });
  await helloPosted.promise;
  const reporting = r.bridge.reportRepos();
  await reposStarted.promise;

  r.bridge.stop();
  await Promise.all([r.running, reporting]);
  reposRelease.resolve();
});
