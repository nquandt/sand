import { afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Handoff, type Lock, type Replica } from "@sand/handoff/handoff.ts";
import { SESSION_PROMPT_WAIT_MAX_SECONDS, type AdapterEvent, type Item } from "../src/contract/session.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { openStores, sqliteSessionStore } from "../src/control/sessions/open.ts";
import { Transcript } from "../src/control/sessions/reducer.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { HandoffStoreOpener } from "../src/control/session-store-lifecycle.ts";
import { SqliteStore, type SandboxEntry } from "../src/control/store.ts";
import { OmpProvider } from "../src/control/providers/omp.ts";
import { Changes, watchHub, watchStore } from "./changes.ts";
import { FakeBridge, readSse, type SseMessage } from "./fake-bridge.ts";
import type { SessionApiOptions } from "../src/control/sessions/api.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const BOB = "bbbbbbbb-0000-0000-0000-000000000002";

let userToken: (oid: string) => Promise<string>;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
  verifier = new EntraVerifier({ tenantId: TENANT, clientId: CLIENT, scope: "sand.use" }, createLocalJWKSet({ keys: [jwk] }));
  userToken = (oid) =>
    new SignJWT({ oid, tid: TENANT, scp: "sand.use", preferred_username: `${oid}@test` })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
      .setAudience(CLIENT)
      .setExpirationTime("5m")
      .sign(privateKey);
});

describe("session API", () => {
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  let alice: string;
  let bob: string;
  const streams: AbortController[] = [];
  const bridges: FakeBridge[] = [];
  /** The waits of a test: each write of the session store, change of the hub, stream frame and bridge command. */
  let changes: Changes;
  const makeService = async (sessionStreams: SessionApiOptions = {}) => {
    const made = new ControlPlane({
      store,
      sessions,
      allowedUsers: new Set([ALICE, BOB]),
      sessionStreams: { heartbeatMs: 50, resyncGap: 100, ...sessionStreams },
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    watchHub(made.sessions!.hub, changes);
    return made;
  };

  beforeEach(async () => {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    changes = new Changes();
    watchStore(sessions, changes);
    service = await makeService();
    alice = await userToken(ALICE);
    bob = await userToken(BOB);
  });

  afterEach(() => {
    service.sessions?.stopRecovery();
    for (const bridge of bridges.splice(0)) bridge.disconnect();
    for (const stream of streams.splice(0)) stream.abort();
  });


  async function call(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  }

  /** Open a stream and collect its frames. */
  async function stream(path: string, token: string, headers: Record<string, string> = {}) {
    const abort = new AbortController();
    streams.push(abort);
    const response = await service.fetch(
      new Request(`http://control.test${path}`, { headers: { authorization: `Bearer ${token}`, ...headers }, signal: abort.signal }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    const frames: SseMessage[] = [];
    const done = readSse(response, (frame) => {
      frames.push(frame);
      changes.bump();
    }, abort.signal);
    return { frames, done, close: () => abort.abort() };
  }

  /** A sandbox token for a sandbox of Alice, as the control plane gives it at the start of a sandbox. */
  async function sandboxToken(sandboxId: string): Promise<string> {
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    return token;
  }

  /** A session of Alice with a connected fake bridge. */
  async function withBridge(script?: ConstructorParameters<typeof FakeBridge>[3], capabilities?: string[]) {
    const created = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", title: "t" });
    expect(created.status).toBe(201);
    const id = created.body.session.id as string;
    const sandboxId = `sbx-${id}`;
    await sessions.setRuntime(id, { currentSandboxId: sandboxId });
    const token = await sandboxToken(sandboxId);
    const bridge = new FakeBridge(service.fetch, id, token, script, capabilities);
    bridge.changes = changes;
    bridges.push(bridge);
    await bridge.connect();
    return { id, bridge, token, sandboxId };
  }

  const prompt = (id: string, content: string, clientRequestId: string = crypto.randomUUID(), intent?: string) =>
    call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId, content, ...(intent ? { intent } : {}) });

  test("a reader opens session stores once after promotion without restarting", async () => {
    interface FakeDb {
      close(): void;
    }
    let mayAcquire = false;
    let epoch = 0;
    const lock: Lock = {
      acquire: async () => mayAcquire,
      renew: async () => {},
      release: async () => {},
      nextEpoch: async () => ++epoch,
      request: async () => {},
      requests: async () => "0",
    };
    const replica: Replica<FakeDb> = {
      exists: async () => true,
      openReader: async () => ({ close() {} }),
      restore: async () => {},
      replicate: () => {
        const { promise: exited, resolve: finish } = Promise.withResolvers<void>();
        return { exited, stop: async () => finish(), kill: () => finish() };
      },
    };
    const handoff = new Handoff<FakeDb>({
      lock,
      replica,
      path: "test.db",
      openWriter: () => ({ close() {} }),
      retryMs: 5,
      renewMs: 100,
      checkMs: 100,
      log: () => {},
    });
    await handoff.start();

    let storesReady = false;
    const { promise: storesOpened, resolve: openedStores } = Promise.withResolvers<void>();
    let openCount = 0;
    const openErrors: string[] = [];

    const delayedStore = new SqliteStore();
    await delayedStore.upsertUser({ id: ALICE, tenant: TENANT, login: `${ALICE}@test` });
    const delayedService = new ControlPlane({
      store: delayedStore,
      allowedUsers: new Set([ALICE]),
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      status: () => ({
        ready: handoff.ready && (handoff.role !== "writer" || storesReady),
        role: handoff.role,
        sessionStoreReady: storesReady,
      }),
    });
    const token = await userToken(ALICE);
    const request = (path: string) =>
      delayedService.fetch(new Request(`http://control.test${path}`, { headers: { authorization: `Bearer ${token}` } }));
    const opener = new HandoffStoreOpener(
      handoff,
      async () => {
        openCount++;
        if (openCount === 1) throw new DOMException("The connection was closed.", "AbortError");
        return openStores();
      },

      (stores) => {
        storesReady = true;
        delayedService.installStores(stores.sessions);
        openedStores();
      },
      (message) => openErrors.push(message),

    );
    opener.start();

    try {
      expect(handoff.role).toBe("reader");
      expect(openCount).toBe(0);
      for (const path of ["/v1/sessions", "/v1/search?q=missing", "/v1/stream"]) {
        const response = await request(path);
        expect(response.status).toBe(503);
        expect(response.headers.get("retry-after")).toBe("1");
        expect(await response.json()).toMatchObject({ error: { code: "unavailable" } });
      }
      expect(await (await request("/healthz")).json()).toEqual({ ok: true, sessionStoreReady: false });
      expect((await request("/ready")).status).toBe(200);
      expect(await (await request("/ready")).json()).toMatchObject({ sessionStoreReady: false, role: "reader" });

      mayAcquire = true;
      await storesOpened;
      expect(openCount).toBe(2);
      expect(openErrors).toEqual(["cannot open the session store: the startup fetch was aborted; retrying"]);
      expect(await (await request("/healthz")).json()).toEqual({ ok: true, sessionStoreReady: true });
      expect(await (await request("/ready")).json()).toMatchObject({ ready: true, sessionStoreReady: true, role: "writer" });
      for (const path of ["/v1/sessions", "/v1/search?q=missing", "/v1/stream"]) {
        const response = await request(path);
        expect(response.status).toBe(200);
        await response.body?.cancel();
      }
    } finally {
      await opener.stop();
      await handoff.close();
      await delayedStore.close();
    }
  });

  test("a prompt goes to the bridge and the stream shows the full turn", async () => {
    const { id } = await withBridge();
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.session.status).toBe("idle");
    const live = await stream(`/v1/sessions/${id}/stream`, alice);

    const sent = await prompt(id, "list the files");
    expect(sent.status).toBe(202);
    const promptId = sent.body.prompt.id as string;
    await changes.when(() => live.frames.some((f) => f.event === "turn.completed"));

    const events = live.frames.filter((f) => f.id);
    expect(events.map((f) => Number(f.id))).toEqual(events.map((_, i) => i + 1));
    const transcript = new Transcript();
    for (const frame of events) transcript.apply(frame.data);
    expect(transcript.list().map((item) => item.id)).toEqual([`u_${promptId}`, `a_${promptId}`]);
    expect(transcript.status).toBe("idle");

    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(snapshot.session.attention).toBe("review");
    expect(snapshot.queue).toEqual([]);
    expect(snapshot.items.map((entry: any) => entry.item.text)).toEqual(["list the files", "done: list the files"]);
    expect(live.frames.some((f) => f.event === "status" && f.data.status === "running")).toBe(true);

    expect((await call("POST", `/v1/sessions/${id}/read`, alice, { seq: snapshot.lastSeq })).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.session.attention).toBe("none");
  });

  test("closing a session stream removes its hub listener", async () => {
    const { id } = await withBridge();
    const reads = spyOn(sessions, "eventsAfter");
    try {
      const live = await stream(`/v1/sessions/${id}/stream`, alice);
      await changes.when(() => live.frames.some((frame) => frame.event === "status"));
      const beforeClose = reads.mock.calls.length;
      live.close();
      await live.done;

      service.sessions!.hub.emitSession(id, { kind: "events", lastSeq: 1 });
      expect(reads).toHaveBeenCalledTimes(beforeClose);
    } finally {
      reads.mockRestore();
    }
  });

  test("an aborted inbound or terminal fetch is handled without raw error logging", async () => {
    const abort = new AbortController();
    abort.abort();
    const response = await service.fetch(new Request("http://control.test/v1/sessions", { signal: abort.signal }));
    expect(response.status).toBe(499);

    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(service.errorResponse(new DOMException("The connection was closed.", "AbortError")).status).toBe(499);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith("control plane terminal request aborted: the upstream fetch was canceled");
    } finally {
      warning.mockRestore();
    }
  });


  test("prompt wait is owner scoped and times out as running", async () => {
    const made = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const id = made.body.session.id as string;
    const sent = await prompt(id, "wait for a bridge");
    const promptId = sent.body.prompt.id as string;
    const waiting = await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=0`, alice);
    expect(waiting.status).toBe(200);
    expect(waiting.body.status).toBe("running");
    expect(waiting.body.prompt.status).toBe("queued");
    expect(waiting.body.bridge).toBe(false);
    expect(waiting.body.sessionStatus).toBe("starting");
    expect((await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=0`, bob)).status).toBe(404);
    expect((await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=nope`, alice)).status).toBe(400);
  });


  test("the request list and answer route validate decisions and normalize form fields", async () => {
    const { id, bridge } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "ask the owner");
    const promptId = sent.body.prompt.id as string;
    const question: AdapterEvent = {
      type: "request.opened",
      request: { id: "q1", kind: "question", title: "Choose", questions: [
        { id: "color", text: "Color", options: ["Red", "Blue"], multiSelect: false },
        { id: "tags", text: "Tags", options: ["A", "B"], multiSelect: true, optional: true },
      ] },
    };
    const permission: AdapterEvent = { type: "request.opened", request: { id: "p1", kind: "permission", title: "Run tool" } };
    const form: AdapterEvent = {
      type: "request.opened",
      request: { id: "f1", kind: "question", title: "Migration", form: { html: "<form></form>", fields: [
        { name: "db", label: "Database", kind: "choice", multi: false, required: true, options: [{ value: "postgres", label: "Postgres" }], other: false, multiline: false, defaults: [] },
        { name: "envs", label: "Environments", kind: "choice", multi: true, required: false, options: [{ value: "dev", label: "Development" }, { value: "test", label: "Test" }], other: false, multiline: false, defaults: [] },
        { name: "notes", label: "Notes", kind: "text", multi: false, required: false, other: false, multiline: true, defaults: [] },
      ] } },
    };
    await bridge.emit([{ type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId }, question, permission, form], promptId);

    const invalid = [
      ["wrong-kind", "q1", { type: "allow_once" }],
      ["wrong-count", "q1", { type: "answer", values: [["Red"]] }],
      ["bad-option", "q1", { type: "answer", values: [["Green"], []] }],
      ["required", "q1", { type: "answer", values: [[], []] }],
      ["too-many", "q1", { type: "answer", values: [["Red", "Blue"], []] }],
      ["approval-kind", "p1", { type: "answer", values: [] }],
    ] as const;
    for (const [clientRequestId, requestId, resolution] of invalid) {
      const response = await call("POST", `/v1/sessions/${id}/requests/${requestId}`, alice, { clientRequestId, resolution });
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("invalid_answer");
    }

    const answered = await call("POST", `/v1/sessions/${id}/requests/q1`, alice, {
      clientRequestId: "valid-question", resolution: { type: "answer", values: [["Red"], []] },
    });
    expect(answered.status).toBe(200);
    const formAnswer = await call("POST", `/v1/sessions/${id}/requests/f1`, alice, {
      clientRequestId: "valid-form", resolution: { type: "answer", values: [], fields: { db: "Postgres", envs: ["dev", "test"] } },
    });
    expect(formAnswer.status).toBe(200);
    const all = await call("GET", `/v1/sessions/${id}/requests`, alice);
    expect(all.body.requests.map((request: any) => [request.id, request.status])).toEqual([["q1", "resolved"], ["p1", "open"], ["f1", "resolved"]]);
    expect(all.body.requests.find((request: any) => request.id === "f1").resolution).toEqual({
      type: "answer", values: [["postgres"], ["dev", "test"], []], fields: { db: "postgres", envs: ["dev", "test"] },
    });
    expect((await call("GET", `/v1/sessions/${id}/requests?status=open`, alice)).body.requests.map((request: any) => request.id)).toEqual(["p1"]);
    expect((await call("GET", `/v1/sessions/${id}/requests?status=resolved`, alice)).status).toBe(400);
  });

  test("request IDs with encoded path characters are answered once", async () => {
    const { id, bridge } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "wait for requests");
    const promptId = sent.body.prompt.id as string;
    const requestIds = ["request/with/slash", "request with space", "request%2Ftext"];
    const opened: AdapterEvent[] = requestIds.map((requestId) => ({
      type: "request.opened",
      request: {
        id: requestId,
        kind: "question",
        title: "Pick",
        questions: [{ id: "pick", text: "Pick", options: ["yes", "no"], multiSelect: false }],
      },
    }));
    await bridge.emit([{ type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId }, ...opened], promptId);

    for (const [index, requestId] of requestIds.entries()) {
      const answered = await call("POST", `/v1/sessions/${id}/requests/${encodeURIComponent(requestId)}`, alice, {
        clientRequestId: `encoded-request-${index}`,
        resolution: { type: "answer", values: [["yes"]] },
      });
      expect(answered.status).toBe(200);
      expect(answered.body.resolved).toBe(requestId);
    }
  });

  test("bad encoding in a session path returns 400 invalid", async () => {
    const { id } = await withBridge();
    const response = await call("POST", `/v1/sessions/${id}/requests/%ZZ`, alice, {});
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("invalid");
  });

  test("an answer made without a bridge is sent once after same-process hello", async () => {
    const { id, bridge, token } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "wait for an answer");
    const promptId = sent.body.prompt.id as string;
    await bridge.emit([
      { type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId },
      { type: "request.opened", request: { id: "r1", kind: "question", title: "Pick", questions: [{ id: "pick", text: "Pick", options: ["A", "B"], multiSelect: false }] } },
    ], promptId);
    bridge.disconnect();
    const answer = await call("POST", `/v1/sessions/${id}/requests/r1`, alice, {
      clientRequestId: "answer-offline", resolution: { type: "answer", values: [["A"]] },
    });
    expect(answer.body).toMatchObject({ resolved: "r1", delivered: false });

    const resumed = FakeBridge.restart(bridge, service.fetch, token);
    bridges.push(resumed);
    await resumed.connect();
    expect(await resumed.resolution("r1")).toEqual({ type: "answer", values: [["A"]] });
    expect(resumed.commands.filter((message) => message.type === "request.resolve")).toHaveLength(1);
  });

  test("a replacement harness process never receives an undelivered answer", async () => {
    const { id, bridge, token } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "the process may change");
    const promptId = sent.body.prompt.id as string;
    await bridge.emit([
      { type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId },
      { type: "request.opened", request: { id: "r2", kind: "question", title: "Pick", questions: [{ id: "pick", text: "Pick", options: ["A", "B"], multiSelect: false }] } },
    ], promptId);
    bridge.disconnect();
    await call("POST", `/v1/sessions/${id}/requests/r2`, alice, {
      clientRequestId: "answer-before-restart", resolution: { type: "answer", values: [["A"]] },
    });

    const replacement = FakeBridge.restart(bridge, service.fetch, token);
    replacement.processNumber++;
    bridges.push(replacement);
    await replacement.connect();
    expect(replacement.commands.filter((message) => message.type === "request.resolve")).toEqual([]);
    expect((await sessions.processingPrompt(id))).toBeNull();
  });

  test("a replacement process cancels an open request", async () => {
    const { id, bridge, token } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "replace the harness process");
    const promptId = sent.body.prompt.id as string;
    await bridge.emit([
      { type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId },
      { type: "request.opened", request: { id: "r3", kind: "question", title: "Pick", questions: [{ id: "pick", text: "Pick", options: ["A", "B"], multiSelect: false }] } },
    ], promptId);
    bridge.disconnect();
    const replacement = FakeBridge.restart(bridge, service.fetch, token);
    replacement.processNumber++;
    bridges.push(replacement);
    await replacement.connect();
    expect(replacement.commands.filter((message) => message.type === "request.resolve")).toEqual([]);
    expect((await call("GET", `/v1/sessions/${id}/requests`, alice)).body.requests).toMatchObject([{ id: "r3", status: "canceled" }]);
  });

  test("until=input long-poll wakes on request.opened", async () => {
    const { id, bridge } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "open a question");
    const promptId = sent.body.prompt.id as string;
    const { promise: subscribed, resolve } = Promise.withResolvers<void>();
    const hub = service.sessions!.hub;
    const original = hub.onSession.bind(hub);
    hub.onSession = (sessionId, listener) => {
      const stop = original(sessionId, listener);
      if (sessionId === id) resolve();
      return stop;
    };
    try {
      const waiting = service.fetch(new Request(`http://control.test/v1/sessions/${id}/prompts/${promptId}/wait?timeout=25&until=input`, {
        headers: { authorization: `Bearer ${alice}` },
      }));
      await subscribed;
      await bridge.emit([
        { type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId },
        { type: "request.opened", request: { id: "r3", kind: "question", title: "Pick", questions: [{ id: "pick", text: "Pick", options: ["A", "B"], multiSelect: false }] } },
      ], promptId);
      const response = await waiting;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "running", needsInput: true, parked: false, requests: [{ id: "r3", status: "open" }] });
    } finally {
      hub.onSession = original;
    }
  });

  test("a prompt wait asked for longer than the cap returns the current status at the cap", async () => {
    const made = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const id = made.body.session.id as string;
    const sent = await prompt(id, "wait past the cap");
    const promptId = sent.body.prompt.id as string;
    const started = Date.now();
    const waiting = await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=600`, alice);
    const elapsed = Date.now() - started;
    expect(waiting.status).toBe(200);
    expect(waiting.body.status).toBe("running");
    expect(elapsed).toBeGreaterThanOrEqual(SESSION_PROMPT_WAIT_MAX_SECONDS * 1000 - 200);
    expect(elapsed).toBeLessThan(SESSION_PROMPT_WAIT_MAX_SECONDS * 1000 + 5000);
  }, SESSION_PROMPT_WAIT_MAX_SECONDS * 1000 + 15_000);

  test("an aborted prompt wait removes its long-poll listener", async () => {
    const made = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const id = made.body.session.id as string;
    const sent = await prompt(id, "wait then disconnect");
    const promptId = sent.body.prompt.id as string;
    const controller = new AbortController();
    const { promise: subscribed, resolve } = Promise.withResolvers<void>();
    const hub = service.sessions!.hub;
    const original = hub.onSession.bind(hub);
    hub.onSession = (sessionId, listener) => {
      const stop = original(sessionId, listener);
      if (sessionId === id) resolve();
      return stop;
    };
    try {
      const waiting = service.fetch(new Request(`http://control.test/v1/sessions/${id}/prompts/${promptId}/wait?timeout=60`, {
        headers: { authorization: `Bearer ${alice}` },
        signal: controller.signal,
      }));
      await subscribed;
      controller.abort();
      const response = await waiting;
      expect(response.status).toBe(200);
      expect(((await response.json()) as { status: string }).status).toBe("running");
    } finally {
      hub.onSession = original;
    }
  });
  test("prompt wait returns done and the final assistant result", async () => {
    const { id } = await withBridge();
    const sent = await prompt(id, "say done");
    const promptId = sent.body.prompt.id as string;
    const waiting = await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=5`, alice);
    expect(waiting.status).toBe(200);
    expect(waiting.body.status).toBe("done");
    expect(waiting.body.prompt.status).toBe("completed");
    expect(waiting.body.result.text).toBe("done: say done");
  });

  test("prompt wait reports failures, interruptions, and hides prompts from another session", async () => {
    const failed = await withBridge(async (p) => [{ type: "turn.failed", turnId: `turn_${p.promptId}`, message: "bridge failure" }]);
    const failedPrompt = await prompt(failed.id, "fail");
    const failedId = failedPrompt.body.prompt.id as string;
    const failedWait = await call("GET", `/v1/sessions/${failed.id}/prompts/${failedId}/wait?timeout=5`, alice);
    expect(failedWait.body.status).toBe("failed");

    const canceled = await withBridge();
    canceled.bridge.manual = true;
    const canceledSent = await prompt(canceled.id, "cancel me");
    const canceledId = canceledSent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(canceled.id))?.id === canceledId);
    await canceled.bridge.emit([{ type: "turn.canceled", turnId: `turn_${canceledId}` }], canceledId);
    const canceledWait = await call("GET", `/v1/sessions/${canceled.id}/prompts/${canceledId}/wait?timeout=1`, alice);
    expect(canceledWait.body.status).toBe("interrupted");

    const another = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const otherId = another.body.session.id as string;
    expect((await call("GET", `/v1/sessions/${otherId}/prompts/${failedId}/wait?timeout=0`, alice)).status).toBe(404);
    expect((await call("GET", `/v1/sessions/${failed.id}/prompts/unknown_prompt/wait?timeout=0`, alice)).status).toBe(404);
    expect((await call("GET", `/v1/sessions/${failed.id}/prompts/${failedId}/wait?timeout=nope`, alice)).status).toBe(400);
  });

  test("interrupting a processing prompt without a bridge records bridge_lost", async () => {
    const { id, bridge, token } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "interrupt after disconnect");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(id))?.id === promptId);
    bridge.disconnect();
    await changes.when(() => !service.sessions!.hub.hasBridge(id));

    const interrupted = await call("POST", `/v1/sessions/${id}/interrupt`, alice, { clientRequestId: crypto.randomUUID() });
    expect(interrupted.status).toBe(200);
    expect(interrupted.body).toMatchObject({ interrupted: true, reason: "bridge_lost" });
    const waiting = await call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=0`, alice);
    expect(waiting.body).toMatchObject({ status: "interrupted", prompt: { status: "canceled", error: "bridge_lost" }, result: { error: "bridge_lost" } });
    const snapshot = await call("GET", `/v1/sessions/${id}`, alice);
    const items = snapshot.body.items as { item: Item }[];
    expect(items.some(({ item }) => item.kind === "notice" && item.text.includes("bridge was lost"))).toBe(true);
    const idle = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const refused = await call("POST", `/v1/sessions/${idle.body.session.id}/interrupt`, alice, { clientRequestId: crypto.randomUUID() });
    expect(refused.status).toBe(409);

    const resumed = FakeBridge.restart(bridge, (request) => service.fetch(request), token);
    bridges.push(resumed);
    await resumed.connect();
    await changes.when(() => resumed.commands.some((command) => command.type === "turn.interrupt"));
    await resumed.idle();
    expect(await sessions.pendingBridgeInterrupt(id, bridge.processNumber)).toBeNull();

    const reconnected = FakeBridge.restart(resumed, (request) => service.fetch(request), token);
    bridges.push(reconnected);
    await reconnected.connect();
    expect(reconnected.commands.some((command) => command.type === "turn.interrupt")).toBe(false);
  });
  test("the newest bridge stream supersedes the old one without recovery or a disconnect event", async () => {
    let recoveries = 0;
    service.sessions?.stopRecovery();
    service = await makeService({
      recoveryIntervalMs: 5,
      bridgeRetryMs: 5,
      startBridge: async () => {
        recoveries++;
        return "started";
      },
    });
    const { id, bridge, token } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "hold while the bridge reconnects");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(id))?.id === promptId);

    const newer = FakeBridge.restart(bridge, (request) => service.fetch(request), token);
    bridges.push(newer);
    await newer.connect();
    await changes.when(() => bridge.superseded);
    await changes.when(async () => (await sessions.eventsAfter(id, 0)).filter((event) => event.type === "bridge.connected").length === 2);
    // A recovery pass that starts now runs fully after the change of streams (the passes do not overlap): the second
    // pass from now. Each pass begins with the list of the processing sessions.
    let passes = 0;
    const list = sessions.processingSessionIds;
    sessions.processingSessionIds = (...args) => {
      passes++;
      changes.bump();
      return list.apply(sessions, args);
    };
    try {
      await changes.when(() => passes >= 2);
    } finally {
      sessions.processingSessionIds = list;
    }

    expect(service.sessions!.hub.hasBridge(id)).toBe(true);
    expect((await sessions.eventsAfter(id, 0)).some((event) => event.type === "bridge.disconnected")).toBe(false);
    expect((await sessions.eventsAfter(id, 0)).some((event) => event.type === "bridge.recovery.started")).toBe(false);
    expect(recoveries).toBe(0);
  });

  test("a restarted control plane starts the bridge for a processing prompt", async () => {
    const original = await withBridge();
    original.bridge.manual = true;
    const sent = await prompt(original.id, "resume after control restart");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(original.id))?.id === promptId);
    original.bridge.disconnect();
    await changes.when(() => !service.sessions!.hub.hasBridge(original.id));
    service.sessions!.stopRecovery();

    let starts = 0;
    service = await makeService({
      recoveryIntervalMs: 5,
      bridgeRetryMs: 5,
      bridgeRecoveryLimitMs: 1_000,
      startBridge: async (_userId, session) => {
        starts++;
        expect(session.id).toBe(original.id);
        const restarted = FakeBridge.restart(original.bridge, (request) => service.fetch(request), original.token);
        bridges.push(restarted);
        await restarted.connect();
        return "started";
      },
    });

    // The hello of the restarted bridge starts the prompt again.
    await changes.when(() => bridges.length > 1 && bridges.at(-1)!.commands.some((command) => command.type === "prompt.start"));
    expect(service.sessions!.hub.hasBridge(original.id)).toBe(true);
    expect(starts).toBe(1);
    expect((await sessions.processingPrompt(original.id))?.id).toBe(promptId);
    const restarted = bridges.at(-1)!;
    expect(restarted.commands.some((command) => command.type === "prompt.start")).toBe(true);
    await restarted.emit([{ type: "turn.completed", turnId: `turn_${promptId}`, stopReason: "end" }], promptId);
    const waiting = await call("GET", `/v1/sessions/${original.id}/prompts/${promptId}/wait?timeout=0`, alice);
    expect(waiting.body.status).toBe("done");
  });

  test("a replacement harness interrupts its previous processing prompt", async () => {
    const original = await withBridge();
    original.bridge.manual = true;
    const sent = await prompt(original.id, "task interrupted by harness replacement");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(original.id))?.id === promptId);
    original.bridge.disconnect();
    await changes.when(() => !service.sessions!.hub.hasBridge(original.id));
    service.sessions!.stopRecovery();

    // The real interval is needed because the recovery callback reconnects through async SQLite and SSE work.
    service = await makeService({
      recoveryIntervalMs: 5,
      bridgeRetryMs: 5,
      bridgeRecoveryLimitMs: 1_000,
      startBridge: async () => {
        const replacement = FakeBridge.restart(original.bridge, (request) => service.fetch(request), original.token);
        replacement.processNumber++;
        bridges.push(replacement);
        await replacement.connect();
        return "started";
      },
    });

    await changes.when(async () => (await sessions.prompt(original.id, promptId))?.status === "canceled");
    const waiting = await call("GET", `/v1/sessions/${original.id}/prompts/${promptId}/wait?timeout=0`, alice);
    expect(waiting.body).toMatchObject({ status: "interrupted", prompt: { status: "canceled", error: "bridge_lost" }, result: { error: "bridge_lost" } });
    const snapshot = await call("GET", `/v1/sessions/${original.id}`, alice);
    const items = snapshot.body.items as { item: Item }[];
    expect(items.some(({ item }) => item.kind === "notice" && item.text.includes("harness restarted"))).toBe(true);
  });

  test("a processing prompt without a bridge is interrupted at the recovery limit", async () => {
    const original = await withBridge();
    original.bridge.manual = true;
    const sent = await prompt(original.id, "wait for bridge recovery");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(original.id))?.id === promptId);
    original.bridge.disconnect();
    await changes.when(() => !service.sessions!.hub.hasBridge(original.id));
    service.sessions!.stopRecovery();
    // Exercise the real SQLite-backed recovery interval; fake timers do not drive its asynchronous store work.
    service = await makeService({ recoveryIntervalMs: 5, bridgeRetryMs: 5, bridgeRecoveryLimitMs: 40 });

    await changes.when(async () => (await sessions.prompt(original.id, promptId))?.status === "canceled");
    const waiting = await call("GET", `/v1/sessions/${original.id}/prompts/${promptId}/wait?timeout=0`, alice);
    expect(waiting.body).toMatchObject({ status: "interrupted", prompt: { status: "canceled", error: "bridge_lost" }, result: { error: "bridge_lost" } });
    const snapshot = await call("GET", `/v1/sessions/${original.id}`, alice);
    const items = snapshot.body.items as { item: Item }[];
    expect(items.some(({ item }) => item.kind === "notice" && item.text.includes("did not reconnect"))).toBe(true);
  });

  test("a completion wakes a prompt long poll before its timeout", async () => {
    const { id, bridge } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "finish later");
    const promptId = sent.body.prompt.id as string;
    await changes.when(async () => (await sessions.processingPrompt(id))?.id === promptId);
    const { promise: subscribed, resolve } = Promise.withResolvers<void>();
    const hub = service.sessions!.hub;
    const onSession = hub.onSession.bind(hub);
    hub.onSession = (sessionId, listener) => {
      const stop = onSession(sessionId, listener);
      if (sessionId === id) resolve();
      return stop;
    };
    const waiting = call("GET", `/v1/sessions/${id}/prompts/${promptId}/wait?timeout=5`, alice);
    await subscribed;
    const started = Date.now();
    await bridge.emit([{ type: "turn.completed", turnId: `turn_${promptId}`, stopReason: "end" }], promptId);
    const result = await waiting;
    expect(result.body.status).toBe("done");
    expect(Date.now() - started).toBeLessThan(1000);
  });
  test("Last-Event-ID: the stream sends only the events after the cursor", async () => {
    const { id } = await withBridge();
    await prompt(id, "one");
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.session.status === "idle" && (await sessions.processingPrompt(id)) === null);
    const before = (await call("GET", `/v1/sessions/${id}`, alice)).body.lastSeq as number;
    await prompt(id, "two");
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.lastSeq > before + 3 && (await sessions.processingPrompt(id)) === null);
    const after = (await call("GET", `/v1/sessions/${id}`, alice)).body.lastSeq as number;

    const resumed = await stream(`/v1/sessions/${id}/stream`, alice, { "last-event-id": String(before) });
    await changes.when(() => resumed.frames.some((f) => f.event === "status"));
    const seqs = resumed.frames.filter((f) => f.id).map((f) => Number(f.id));
    expect(seqs[0]).toBe(before + 1);
    expect(seqs.at(-1)).toBe(after);
    const byQuery = await stream(`/v1/sessions/${id}/stream?after=${after}`, alice);
    await changes.when(() => byQuery.frames.some((f) => f.event === "status"));
    expect(byQuery.frames.filter((f) => f.id)).toEqual([]);
    await changes.when(() => byQuery.frames.some((f) => f.event === "heartbeat"));
  });

  test("a cursor that is too far behind gets resync", async () => {
    const { id } = await withBridge(() => Array.from({ length: 120 }, (_, i) => ({ type: "notice", level: "info", message: `n${i}` }) as AdapterEvent));
    await prompt(id, "many");
    await changes.when(async () => (await sessions.processingPrompt(id)) === null && (await sessions.sessionById(id))!.lastSeq > 120);
    const old = await stream(`/v1/sessions/${id}/stream?after=1`, alice);
    await old.done;
    expect(old.frames.map((f) => f.event)).toEqual(["resync"]);
  });

  test("the same clientRequestId gives the same prompt and one queue entry", async () => {
    const created = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker" });
    const id = created.body.session.id;
    const one = await prompt(id, "x", "same-request-1");
    const two = await prompt(id, "x", "same-request-1");
    expect(one.status).toBe(202);
    expect(two.status).toBe(200);
    expect(two.body.prompt.id).toBe(one.body.prompt.id);
    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(snapshot.queue.length).toBe(1);
    const events = await sessions.eventsAfter(id, 0);
    expect(events.filter((e) => e.type === "prompt.queued").length).toBe(1);

    // A command without a bridge fails, and the receipt keeps no failure.
    expect((await call("POST", `/v1/sessions/${id}/interrupt`, alice, { clientRequestId: "interrupt-1" })).status).toBe(409);
    // A prompt in the queue can be canceled.
    expect((await call("DELETE", `/v1/sessions/${id}/prompts/${one.body.prompt.id}`, alice)).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.queue).toEqual([]);
  });

  test("an approval: the request opens, the person answers, the bridge gets the answer", async () => {
    const { id } = await withBridge(async (p, bridge) => {
      await bridge.emit([
        { type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "running", detail: { type: "shell", command: "rm -rf build" } } },
        { type: "request.opened", request: { id: "r1", kind: "permission", title: "Run rm -rf build?", toolCallItemId: "tc1" } },
      ], p.promptId);
      const answer = (await bridge.resolution("r1")) as { type: string };
      return [
        { type: "request.closed", requestId: "r1", outcome: answer.type === "allow_once" ? "allowed" : "denied" },
        { type: "item.upsert", item: { kind: "tool_call", id: "tc1", name: "bash", status: "completed", detail: { type: "shell", command: "rm -rf build", output: "", exitCode: 0 } } },
      ];
    });
    await prompt(id, "clean");
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.session.attention === "approval");
    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(snapshot.requests.map((r: any) => r.request.id)).toEqual(["r1"]);

    const body = { clientRequestId: "resolve-r1-a", resolution: { type: "allow_once" } };
    const first = await call("POST", `/v1/sessions/${id}/requests/r1`, alice, body);
    expect(first.status).toBe(200);
    expect(first.body.delivered).toBe(true);
    const again = await call("POST", `/v1/sessions/${id}/requests/r1`, alice, body);
    expect(again.body).toEqual(first.body);
    expect((await call("POST", `/v1/sessions/${id}/requests/r1`, alice, { ...body, clientRequestId: "resolve-r1-b" })).status).toBe(409);

    await changes.when(async () => (await sessions.processingPrompt(id)) === null);
    const items = (await call("GET", `/v1/sessions/${id}/items`, alice)).body.items;
    expect(items.find((entry: any) => entry.item.id === "tc1").item.status).toBe("completed");
    expect((await call("GET", `/v1/sessions/${id}/items/tc1`, alice)).body.item.detail.command).toBe("rm -rf build");
  });

  test("drafts go to the stream and into the snapshot; the durable item replaces them", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { id } = await withBridge(async (p, bridge) => {
      await bridge.draft(`a_${p.promptId}`, "Hal", p.promptId);
      await bridge.draft(`a_${p.promptId}`, "Half of the answer", p.promptId);
      await gate;
      return [{ type: "item.upsert", item: { kind: "assistant_message", id: `a_${p.promptId}`, text: "The full answer." } }];
    });
    const live = await stream(`/v1/sessions/${id}/stream`, alice);
    const sent = await prompt(id, "talk");
    const itemId = `a_${sent.body.prompt.id}`;
    await changes.when(() => live.frames.filter((f) => f.event === "draft").length === 2);
    expect(live.frames.filter((f) => f.event === "draft").map((f) => f.data.text)).toEqual(["Hal", "Half of the answer"]);
    expect(live.frames.find((f) => f.event === "draft")!.id).toBeUndefined();
    const during = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(during.drafts).toEqual([{ promptId: sent.body.prompt.id, itemId, itemKind: "assistant_message", text: "Half of the answer" }]);
    release();
    await changes.when(async () => (await sessions.processingPrompt(id)) === null);
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.drafts).toEqual([]);
  });

  test("a bridge restart: the spool goes again, the store adds no event two times", async () => {
    const { id, bridge, token } = await withBridge(async (p, b) => {
      // The network fails after the start of the turn: the rest stays in the spool.
      b.offline = true;
      return [{ type: "item.upsert", item: { kind: "assistant_message", id: `a_${p.promptId}`, text: "after the restart" } }];
    });
    await prompt(id, "go");
    await changes.when(() => bridge.offline && bridge.spool.length >= 2);
    await bridge.idle();
    expect((await sessions.sessionById(id))!.status).toBe("running");
    const storedBefore = await sessions.bridgeSeq(id);
    bridge.disconnect();

    // The new process reads the spool file. It also sends again one event that the store has (a lost ack).
    const next = FakeBridge.restart(bridge, service.fetch, token);
    next.acked = storedBefore - 1;
    next.spool.unshift({ bridgeSeq: storedBefore, event: { type: "turn.started", turnId: "duplicate", origin: "prompt" } });
    bridges.push(next);
    await next.connect();
    await changes.when(async () => (await sessions.processingPrompt(id)) === null);
    expect(next.spool).toEqual([]);
    const events = await sessions.eventsAfter(id, 0);
    expect(events.filter((e) => e.type === "turn.started").length).toBe(1);
    expect(events.filter((e) => e.type === "turn.completed").length).toBe(1);
    expect(events.map((e) => e.type)).toContain("bridge.disconnected");
    expect((await sessions.sessionById(id))!.status).toBe("idle");
  });

  test("a prompt that waits while the bridge is away starts after hello", async () => {
    const created = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", prompt: "first task", clientRequestId: "create-session-1" });
    const again = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", prompt: "first task", clientRequestId: "create-session-1" });
    expect(again.body.session.id).toBe(created.body.session.id);
    const id = created.body.session.id;
    expect(created.body.session.status).toBe("starting");
    await sessions.setRuntime(id, { currentSandboxId: "sbx-late" });
    const bridge = new FakeBridge(service.fetch, id, await sandboxToken("sbx-late"));
    bridge.changes = changes;
    bridges.push(bridge);
    await bridge.connect();
    await changes.when(async () => (await sessions.eventsAfter(id, 0)).some((e) => e.type === "turn.completed"));
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.items.length).toBe(2);
    expect((await sessions.sessionById(id))!.status).toBe("idle");
  });

  test("access: a second person gets 404; a person cannot use the bridge path; a different sandbox gets 404", async () => {
    const { id, sandboxId } = await withBridge();
    expect((await call("GET", `/v1/sessions/${id}`, bob)).status).toBe(404);
    expect((await call("POST", `/v1/sessions/${id}/prompts`, bob, { clientRequestId: "bob-prompt-1", content: "x" })).status).toBe(404);
    expect((await call("GET", `/v1/sessions/${id}/items`, bob)).status).toBe(404);
    expect((await call("GET", "/v1/sessions", bob)).body.sessions).toEqual([]);
    expect((await call("POST", `/bridge/v1/sessions/${id}/events`, alice, { messages: [{ type: "heartbeat" }] })).status).toBe(403);
    const other = await sandboxToken(`${sandboxId}-other`);
    expect((await call("POST", `/bridge/v1/sessions/${id}/events`, other, { messages: [{ type: "heartbeat" }] })).status).toBe(404);
    const own = await sandboxToken(sandboxId);
    expect((await call("GET", "/v1/sessions", own)).status).toBe(403);
    expect((await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: "short", content: "x" })).status).toBe(400);
  });

  test("the list stream sends session.changed; a stopped session stays in the list", async () => {
    const list = await stream("/v1/stream", alice);
    const { id, bridge } = await withBridge();
    await prompt(id, "x");
    await changes.when(() => list.frames.some((f) => f.event === "session.changed" && f.data.id === id && f.data.status === "idle" && f.data.attention === "review"));
    await bridge.idle();
    bridge.disconnect();
    await sessions.setRuntime(id, { status: "paused", currentSandboxId: null });
    const listed = (await call("GET", "/v1/sessions", alice)).body.sessions;
    expect(listed.find((s: any) => s.id === id).status).toBe("paused");
    expect((await call("GET", `/v1/sessions/${id}/items`, alice)).body.items.length).toBe(2);
    expect((await call("PATCH", `/v1/sessions/${id}`, alice, { archived: true })).body.session.status).toBe("archived");
    expect((await call("GET", "/v1/sessions", alice)).body.sessions.map((s: any) => s.id)).not.toContain(id);
    expect((await call("GET", "/v1/sessions?archived=1", alice)).body.sessions.map((s: any) => s.id)).toContain(id);
  });

  test("each sandbox has a terminal session; its status follows the sandbox; a removed sandbox archives it", async () => {
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    const sandbox = (sandboxId: string, name: string, state: string, command: string[] | null) =>
      store.putSandbox({
        userId: ALICE, sandboxId, name, backend: "docker", location: "pc", endpoint: null, state, command,
        cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
      } as SandboxEntry);
    await sandbox("sbx-one", "one", "running", ["/usr/local/bin/omp"]);
    await sandbox("sbx-two", "two", "stopped", null);
    const list = await stream("/v1/stream", alice);
    const terminals = () => call("GET", "/v1/sessions?archived=1", alice).then((r) => r.body.sessions.filter((s: any) => s.mode === "terminal"));
    let found = await terminals();
    expect(found.map((s: any) => [s.title, s.status, s.harness, s.currentSandboxId]).sort()).toEqual([
      ["one", "idle", "omp", "sbx-one"],
      ["two", "paused", "shell", "sbx-two"],
    ]);
    // A second list makes no second record.
    expect((await terminals()).length).toBe(2);
    const one = found.find((s: any) => s.title === "one");

    await sandbox("sbx-one", "one-renamed", "stopped", ["/usr/local/bin/omp"]);
    await store.deleteSandbox(ALICE, "sbx-two");
    found = await terminals();
    expect(found.map((s: any) => [s.title, s.status, s.archivedAt === null]).sort()).toEqual([
      ["one-renamed", "paused", true],
      ["two", "archived", false],
    ]);
    expect(found.find((s: any) => s.title === "one-renamed").id).toBe(one.id);
    await changes.when(() => list.frames.some((f) => f.event === "session.changed" && f.data.id === one.id && f.data.status === "paused"));
    // Bob sees no session of Alice.
    expect((await call("GET", "/v1/sessions", bob)).body.sessions).toEqual([]);
  });

  test("the archive of a terminal session archives its sandbox: no new terminal session; a restore or a delete ends it", async () => {
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    await store.putSandbox({
      userId: ALICE, sandboxId: "sbx-arc", name: "arc", backend: "docker", location: "pc", endpoint: null, state: "stopped", command: null,
      cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
    } as SandboxEntry);
    const active = async () => (await call("GET", "/v1/sessions", alice)).body.sessions.filter((s: any) => s.currentSandboxId === "sbx-arc");
    const [terminal] = await active();
    expect(terminal.mode).toBe("terminal");
    expect((await call("PATCH", `/v1/sessions/${terminal.id}`, alice, { archived: true })).status).toBe(200);
    // Before the fix, the next list made the terminal session active again.
    expect(await active()).toEqual([]);
    expect(await active()).toEqual([]);
    expect(await sessions.sandboxArchived(ALICE, "sbx-arc")).toBe(true);
    // The mark is of Alice only.
    expect(await sessions.sandboxArchived(BOB, "sbx-arc")).toBe(false);

    expect((await call("PATCH", `/v1/sessions/${terminal.id}`, alice, { archived: false })).status).toBe(200);
    expect((await active()).map((s: any) => s.id)).toEqual([terminal.id]);
    expect(await sessions.sandboxArchived(ALICE, "sbx-arc")).toBe(false);

    await call("PATCH", `/v1/sessions/${terminal.id}`, alice, { archived: true });
    await sessions.detachSandbox(ALICE, "sbx-arc");
    expect(await sessions.sandboxArchived(ALICE, "sbx-arc")).toBe(false);
  });

  test("the archive of the chat session of a sandbox: the list shows no terminal session for the sandbox", async () => {
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    await store.putSandbox({
      userId: ALICE, sandboxId: "sbx-chat", name: "chatbox", backend: "docker", location: "pc", endpoint: null, state: "stopped", command: null,
      cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
    } as SandboxEntry);
    const chat = (await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", title: "chatbox" })).body.session;
    await sessions.setRuntime(chat.id, { currentSandboxId: "sbx-chat" });
    const onSandbox = async () => (await call("GET", "/v1/sessions", alice)).body.sessions.filter((s: any) => s.currentSandboxId === "sbx-chat");
    expect((await onSandbox()).map((s: any) => s.mode)).toEqual(["chat"]);
    expect((await call("PATCH", `/v1/sessions/${chat.id}`, alice, { archived: true })).status).toBe(200);
    // Before the fix, the list then made a terminal session for the sandbox.
    expect(await onSandbox()).toEqual([]);
    expect(await onSandbox()).toEqual([]);
  });

  test("import two times, then search", async () => {
    const part = {
      harness: "claude", nativeSessionId: "abc-123", offset: 0, end: 900, title: "local fix",
      events: [
        { type: "turn.started", turnId: "t", origin: "prompt" },
        { type: "item.upsert", item: { kind: "user_message", id: "u1", text: "fix the wombat parser" } },
        { type: "item.upsert", item: { kind: "assistant_message", id: "a1", text: "I changed the wombat parser." } },
        { type: "turn.completed", turnId: "t", stopReason: "end" },
      ],
    };
    const first = await call("POST", "/v1/sessions/import", alice, part);
    const second = await call("POST", "/v1/sessions/import", alice, part);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.applied).toBe(false);
    const id = first.body.session.id;
    expect(first.body.session.source).toBe("capture");
    const hits = (await call("GET", "/v1/search?q=wombat", alice)).body.hits;
    expect(hits.map((h: any) => h.itemId).sort()).toEqual(["a1", "u1"]);
    expect(hits.every((h: any) => h.sessionId === id)).toBe(true);
    expect((await call("GET", "/v1/search?q=wombat", bob)).body.hits).toEqual([]);
    expect((await call("GET", "/v1/search", alice)).status).toBe(400);
    expect((await call("POST", `/v1/sessions/${id}/prompts`, alice, { clientRequestId: "capture-prompt", content: "x" })).status).toBe(409);
  });
  // ------------------------------------------------------------------ 0.9.3: the model and the failures

  /** Connect a fake bridge to a session that exists. */
  async function attach(id: string, script?: ConstructorParameters<typeof FakeBridge>[3]) {
    const sandboxId = `sbx-${id}`;
    await sessions.setRuntime(id, { currentSandboxId: sandboxId });
    const bridge = new FakeBridge(service.fetch, id, await sandboxToken(sandboxId), script);
    bridge.changes = changes;
    bridges.push(bridge);
    await bridge.connect();
    return bridge;
  }

  const configure = (id: string, model: string, clientRequestId: string = crypto.randomUUID()) =>
    call("POST", `/v1/sessions/${id}/configure`, alice, { clientRequestId, model });

  test("the model of a new chat goes to the harness before the first prompt", async () => {
    const created = await call("POST", "/v1/sessions", alice, {
      harness: "fake", backend: "docker", prompt: "first task", clientRequestId: "create-model-1", model: "fake/model-2",
    });
    expect(created.status).toBe(201);
    const id = created.body.session.id as string;
    // The choice is in the state before a bridge is there.
    const before = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(before.config).toMatchObject({ desiredModel: "fake/model-2", configStatus: "pending" });

    const bridge = await attach(id);
    await changes.when(async () => (await sessions.sessionById(id))!.status === "idle" && (await sessions.processingPrompt(id)) === null
      && bridge.commands.some((c) => c.type === "prompt.start"));
    const order = bridge.commands.filter((c) => c.type === "configure" || c.type === "prompt.start").map((c) => c.type);
    expect(order).toEqual(["configure", "configure", "prompt.start"]);
    expect(bridge.configured[0]!.approvalMode).toBe("auto");
    expect(bridge.configured.find((c) => c.model)?.model).toBe("fake/model-2");
    const after = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(after.config).toMatchObject({ desiredModel: "fake/model-2", configStatus: "applied" });
  });
  test("new sessions default to auto approval mode", async () => {
    const created = await call("POST", "/v1/sessions", alice, { harness: "fake", backend: "docker", title: "default approval" });
    expect(created.status).toBe(201);
    const snapshot = (await call("GET", `/v1/sessions/${created.body.session.id}`, alice)).body;
    expect(snapshot.config).toMatchObject({ approvalMode: "auto", approvalStatus: "pending" });
  });

  test("a session accepts no repositories and keeps labels opaque", async () => {
    const created = await call("POST", "/v1/sessions", alice, {
      harness: "fake", backend: "docker", repos: [], labels: { "work.origin": "blank" },
    });
    expect(created.status).toBe(201);
    expect(created.body.session).toMatchObject({ repos: [], labels: { "work.origin": "blank" } });
  });

  test("approval mode changes stream pending, applied, and rejected states", async () => {
    const { id, bridge } = await withBridge();
    // The hello sends the first approval mode to the bridge.
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.config.approvalStatus === "applied");
    const initial = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    const live = await stream(`/v1/sessions/${id}/stream?after=${initial.lastSeq}`, alice);
    const ask = await call("POST", `/v1/sessions/${id}/approval-mode`, alice, { clientRequestId: "approval-change-ask", approvalMode: "ask" });
    expect(ask.status).toBe(200);
    expect(ask.body).toMatchObject({ approvalMode: "ask", status: "pending", delivered: true });
    await changes.when(() => live.frames.some((frame) => frame.event === "config.choice" && frame.data.data.approvalStatus === "applied"));

    bridge.approvalModeError = "raw adapter details must not reach the person";
    const auto = await call("POST", `/v1/sessions/${id}/approval-mode`, alice, { clientRequestId: "approval-change-auto", approvalMode: "auto" });
    expect(auto.body).toMatchObject({ approvalMode: "auto", status: "pending", delivered: true });
    await changes.when(() => live.frames.some((frame) => frame.event === "config.choice" && frame.data.data.approvalStatus === "rejected"));

    const states = live.frames.filter((frame) => frame.event === "config.choice" && frame.data.data.approvalStatus)
      .map((frame) => frame.data.data.approvalStatus);
    expect(states).toEqual(["pending", "applied", "pending", "rejected"]);
    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(snapshot.config).toMatchObject({ approvalMode: "auto", approvalStatus: "rejected", approvalError: "the agent refused the approval mode" });
    expect(JSON.stringify(snapshot)).not.toContain("raw adapter details");
  });

  test("a model change shows on the stream as pending, then applied, with no reload", async () => {
    const { id, bridge } = await withBridge();
    const live = await stream(`/v1/sessions/${id}/stream`, alice);
    const answer = await configure(id, "fake/model-3");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ model: "fake/model-3", status: "pending" });
    await changes.when(() => live.frames.some((f) => f.event === "config.choice" && f.data.data.configStatus === "applied"));
    const states = live.frames.filter((f) => f.event === "config.choice" && f.data.data.configStatus)
      .map((f) => f.data.data.configStatus);
    expect(states).toEqual(["pending", "applied"]);
    expect(bridge.configured.map((c) => c.model).filter(Boolean)).toEqual(["fake/model-3"]);
  });

  test("a refused model shows no success, keeps the prompt, and a different model runs it one time", async () => {
    const { id, bridge } = await withBridge();
    expect((await configure(id, "fake/rejected-1")).status).toBe(200);
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.config?.configStatus === "rejected");
    const sent = await prompt(id, "keep me");
    expect(sent.status).toBe(202);
    // The prompt does not run with a model that the person did not select. The answer of the POST comes after the
    // dispatch, which starts a prompt in the store before it sends `prompt.start`.
    expect(await sessions.processingPrompt(id)).toBeNull();
    expect(bridge.commands.some((c) => c.type === "prompt.start")).toBe(false);
    const refused = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(refused.config.configError).toContain("Model not found");
    expect(refused.queue.map((p: any) => p.content)).toEqual(["keep me"]);
    expect(refused.items.some((entry: any) => entry.item.kind === "notice" && entry.item.text.includes("fake/rejected-1"))).toBe(true);

    expect((await configure(id, "fake/model-2")).status).toBe(200);
    await changes.when(async () => (await sessions.processingPrompt(id)) === null && bridge.commands.some((c) => c.type === "prompt.start")
      && (await sessions.sessionById(id))!.status === "idle");
    expect(bridge.commands.filter((c) => c.type === "prompt.start").length).toBe(1);
    expect((await call("GET", `/v1/sessions/${id}`, alice)).body.config.configStatus).toBe("applied");
  });

  test("a provider refusal shows its reason once, in the snapshot and on the stream, and a retry on a different model runs once", async () => {
    const error = '400 {"error":{"message":"The requested model is not supported.","code":"model_not_available_for_integrator"}} authorization: Bearer ghu_SECRETSECRETSECRET1234';
    const { id, bridge } = await withBridge((p, b) => {
      if (b.configured.at(-1)?.model === "fake/model-2") return [{ type: "item.upsert", item: { kind: "assistant_message", id: `a_${p.promptId}`, text: `done: ${p.content}` } }];
      return [
        { type: "notice", level: "error", message: error },
        { type: "turn.failed", turnId: `turn_${p.promptId}`, message: error, code: "error" },
      ];
    });
    const live = await stream(`/v1/sessions/${id}/stream`, alice);
    const sent = await prompt(id, "do the work");
    const promptId = sent.body.prompt.id as string;
    await changes.when(() => live.frames.some((f) => f.event === "turn.failed"));
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`, alice)).body.failure !== null);

    const notices = (items: any[]) => items.filter((item) => item.kind === "notice");
    // The stream: one notice for the error (the notice and the failed turn are the same error).
    const transcript = new Transcript();
    for (const frame of live.frames.filter((f) => f.id)) transcript.apply(frame.data);
    const shown = notices(transcript.list());
    expect(shown.length).toBe(1);
    expect(shown[0].text).toContain("model_not_available_for_integrator");
    expect(shown[0].text).toContain("Select a different model");
    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(notices(snapshot.items.map((entry: any) => entry.item))).toEqual(shown);
    expect(snapshot.failure).toMatchObject({ promptId, content: "do the work" });
    expect(snapshot.failure.recovery).toContain("Select a different model");
    // No credential goes to the page.
    expect(JSON.stringify(snapshot)).not.toContain("ghu_SECRET");
    expect(JSON.stringify(live.frames.filter((f) => f.event === "item.upsert"))).not.toContain("ghu_SECRET");
    // The server redacts the stored event, thus no live frame has the credential, also the turn.failed frame.
    expect(JSON.stringify(live.frames)).not.toContain("ghu_SECRET");
    const failedFrame = live.frames.find((f) => f.event === "turn.failed") as any;
    expect(failedFrame.data.data.message).toContain("[redacted]");

    // The reason stays after the person read the session.
    await call("POST", `/v1/sessions/${id}/read`, alice, { seq: snapshot.lastSeq });
    const read = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(read.session.attention).toBe("none");
    expect(read.failure).not.toBeNull();
    expect(notices(read.items.map((entry: any) => entry.item)).length).toBe(1);

    const retry = (clientRequestId: string) => call("POST", `/v1/sessions/${id}/prompts/${promptId}/retry`, alice, { clientRequestId, model: "fake/model-2" });
    const first = await retry("retry-0001");
    expect(first.status).toBe(202);
    expect((await retry("retry-0001")).body).toEqual(first.body);
    await changes.when(async () => (await sessions.processingPrompt(id)) === null && (await sessions.sessionById(id))!.status === "idle");
    expect((await retry("retry-0002")).status).toBe(409);
    const starts = bridge.commands.filter((c) => c.type === "prompt.start");
    expect(starts.length).toBe(2);
    const done = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    expect(done.failure).toBeNull();
    expect(done.items.at(-1).item.text).toBe("done: do the work");
  });

  test("the snapshot of an old log (0.9.2) shows its failure as a notice", async () => {
    const { id } = await withBridge();
    await sessions.append(id, [
      { type: "turn.started", actor: "bridge", data: { type: "turn.started", turnId: "t1", origin: "prompt" } },
      { type: "notice", actor: "bridge", data: { type: "notice", level: "error", message: "400 model_not_available_for_integrator" } },
      { type: "turn.failed", actor: "bridge", data: { type: "turn.failed", turnId: "t1", message: "400 model_not_available_for_integrator", code: "error" } },
    ]);
    // 0.9.2 made no item: remove the items that 0.9.3 made.
    await (sessions as any).db.run("DELETE FROM items WHERE session_id = ? AND kind = 'notice'", id);
    const snapshot = (await call("GET", `/v1/sessions/${id}`, alice)).body;
    const shown = snapshot.items.map((entry: any) => entry.item).filter((item: any) => item.kind === "notice");
    expect(shown.length).toBe(1);
    expect(shown[0].text).toContain("model_not_available_for_integrator");
    expect(shown[0].text).toContain("Select a different model");
  });

  test("the model list of the control plane: the default, an unknown model, and no login", async () => {
    const local = new ControlPlane({
      store, sessions, allowedUsers: new Set([ALICE]), verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [new OmpProvider("github-copilot")],
      gateway: {
        handle: async () => new Response("no", { status: 500 }),
        close: () => {},
        models: async () => ({
          models: [{ id: "github-copilot/gpt-4.1", provider: "github-copilot", label: "GPT-4.1" }, { id: "github-copilot/claude-sonnet-5.5", provider: "github-copilot", label: "Claude Sonnet 5.5" }, { id: "github-copilot/claude-sonnet-4.5", provider: "github-copilot", label: "Claude Sonnet 4.5" }],
          source: { "github-copilot": "account" }, errors: [],
        }),
      },
    });
    const ask = async (method: string, path: string, body?: unknown) => {
      const response = await local.fetch(new Request(`http://control.test${path}`, {
        method, headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
      }));
      return { status: response.status, body: (await response.json()) as any };
    };
    // No login: a chat with a prompt gets an error before a sandbox starts.
    const none = await ask("POST", "/v1/sessions", { harness: "omp", backend: "docker", prompt: "hi", clientRequestId: "no-model-1" });
    expect(none.status).toBe(409);
    expect(JSON.stringify(none.body)).toContain("no_model");
    const login = { refresh: "r", access: "a", expires: Date.now() + 10 * 365 * 24 * 3600 * 1000 };
    expect((await ask("PUT", "/v1/logins/github-copilot", { login })).status).toBe(200);
    const list = (await ask("GET", "/v1/models?harness=omp")).body;
    expect(list.default).toBe("github-copilot/claude-sonnet-5.5");
    // The old Claude model stays in the list (a nudge, not a block), but it is not the default.
    expect(list.models.map((m: any) => m.id)).toEqual(["github-copilot/gpt-4.1", "github-copilot/claude-sonnet-5.5", "github-copilot/claude-sonnet-4.5"]);
    const unknown = await ask("POST", "/v1/sessions", { harness: "omp", backend: "docker", model: "github-copilot/o9", clientRequestId: "bad-model-1" });
    expect(unknown.status).toBe(400);
    const made = await ask("POST", "/v1/sessions", { harness: "omp", backend: "docker", prompt: "hi", clientRequestId: "default-model-1" });
    expect(made.status).toBe(201);
    expect((await ask("GET", `/v1/sessions/${made.body.session.id}`)).body.config.desiredModel).toBe("github-copilot/claude-sonnet-5.5");
    // A person can still select an old model.
    const old = await ask("POST", "/v1/sessions", { harness: "omp", backend: "docker", prompt: "hi", model: "github-copilot/claude-sonnet-4.5", clientRequestId: "old-model-1" });
    expect(old.status).toBe(201);
    expect((await ask("GET", `/v1/sessions/${old.body.session.id}`)).body.config.desiredModel).toBe("github-copilot/claude-sonnet-4.5");
  });
});
