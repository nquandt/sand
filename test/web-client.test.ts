/**
 * The web client runtime (@sand/client-core, packages/client-core) against an in-process control plane and the fake bridge
 * (docs/ui-plan.md, phase 3, step 1). No browser: the store of the UI gets the events, as a page does.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore as ServerSessions } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { SessionStore } from "@sand/client-core/store.ts";
import type { StreamEvent } from "@sand/client-core/types.ts";
import { HttpApi } from "@sand/client-core/http.ts";
import { Changes, watchHub, watchStore } from "./changes.ts";
import { FakeBridge } from "./fake-bridge.ts";
import { FakeLink } from "./fake-link.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";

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

describe("web client runtime", () => {
  let store: SqliteStore;
  let sessions: ServerSessions;
  let service: ControlPlane;
  let link: FakeLink;
  let alice: string;
  /** The open stream bodies. `drop()` breaks them, as a lost network connection does. */
  let open: AbortController[];
  /** The requests that the client sent, as "METHOD path". */
  let sent: string[];
  const sessionBodies: unknown[] = [];
  /** True: the next answer of a prompt POST goes missing after the control plane did the command. */
  let loseNextPromptAnswer: boolean;
  const stops: (() => void)[] = [];
  const bridges: FakeBridge[] = [];
  /** Each answer and each stream chunk to the client, each change of the control plane, each event of a page. */
  let changes: Changes;
  /** The signals of the stream requests of the client. */
  let streamSignals: AbortSignal[];

  const transport = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    sent.push(`${request.method} ${url.pathname}`);
    if (request.method === "POST" && url.pathname === "/v1/sessions") sessionBodies.push(await request.clone().json());
    if (url.pathname.endsWith("/stream")) streamSignals.push(request.signal);
    const response = await service.fetch(request).finally(changes.bump);
    if (request.method === "POST" && url.pathname.endsWith("/prompts") && loseNextPromptAnswer) {
      loseNextPromptAnswer = false;
      throw new TypeError("network error: the answer went missing");
    }
    if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) return response;
    const cut = new AbortController();
    open.push(cut);
    const pipe = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        changes.bump();
      },
    });
    void response.body.pipeTo(pipe.writable, { signal: cut.signal }).catch(() => {});
    return new Response(pipe.readable, { status: response.status, headers: response.headers });
  };

  const drop = () => {
    for (const cut of open.splice(0)) cut.abort();
  };

  async function setUp(resyncGap = 100) {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    link = new FakeLink();
    service = new ControlPlane({
      link,
      linkEndpoint: link.endpoint,
      store,
      sessions,
      allowedUsers: new Set([ALICE]),
      sessionStreams: { heartbeatMs: 50, resyncGap },
      verifier,
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    watchStore(sessions, changes);
    watchHub(service.sessions!.hub, changes);
    alice = await userToken(ALICE);
  }

  beforeEach(async () => {
    changes = new Changes();
    streamSignals = [];
    open = [];
    sent = [];
    loseNextPromptAnswer = false;
    sessionBodies.length = 0;
    await setUp();
  });

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    for (const bridge of bridges.splice(0)) bridge.disconnect();
    drop();
  });

  const client = () => new HttpApi({ baseUrl: "http://control.test", token: async () => alice, fetch: transport, retryMs: [10, 20] });

  /** A session of Alice, made with the client, with a connected fake bridge. */
  async function withBridge(api: HttpApi, script?: ConstructorParameters<typeof FakeBridge>[3]) {
    const { id } = await api.createSession({ repos: [], backendId: "docker", harness: "fake", environment: "", prompt: "" });
    const sandboxId = `sbx-${id}`;
    await sessions.setRuntime(id, { currentSandboxId: sandboxId });
    await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: ALICE, sandboxId, parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    const bridge = new FakeBridge(service.fetch, id, token, script);
    bridge.changes = changes;
    bridges.push(bridge);
    await bridge.connect();
    return id;
  }
  test("createSession sends auto approval when the caller omits a mode", async () => {
    const api = client();
    await api.createSession({ repos: [], backendId: "docker", harness: "fake", environment: "", prompt: "" });
    expect(sessionBodies[0]).toMatchObject({ approvalMode: "auto" });
  });

  /** Open a session as a page does: the snapshot, a store, and the stream into the store. */
  async function openPage(api: HttpApi, id: string) {
    const snap = await api.getSession(id);
    expect(snap).toBeDefined();
    const page = new SessionStore(snap!);
    const events: StreamEvent[] = [];
    stops.push(api.subscribe(id, page.lastSeq, (e) => { events.push(e); page.apply(e); changes.bump(); }));
    return { page, events };
  }

  const texts = (page: SessionStore) => page.ids.map((id) => page.text(id));

  test("a prompt from the client: the store of the page shows the full turn", async () => {
    const api = client();
    const id = await withBridge(api);
    const { page, events } = await openPage(api, id);
    await changes.when(() => events.some((e) => e.type === "status"));

    await api.sendPrompt(id, "list the files", "queue");
    await changes.when(() => texts(page).includes("done: list the files") && page.session.status === "idle");
    expect(texts(page)).toEqual(["list the files", "done: list the files"]);
    expect(page.queue).toEqual([]);
    expect(events.some((e) => e.type === "queue.changed" && e.queue.some((p) => p.status === "processing"))).toBe(true);
    await changes.when(() => page.session.attention === "review");

    // The list: the session is there, with the unread turn.
    const [row] = await api.listSessions();
    expect(row?.id).toBe(id);
    expect(row?.unread).toBe(true);
    await api.markRead(id);
    const [after] = await api.listSessions();
    expect(after?.unread).toBe(false);
    expect(after?.attention).toBe("none");
  });

  test("a lost connection: the client connects again with Last-Event-ID and gets each event one time", async () => {
    const api = client();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const id = await withBridge(api, async (p, bridge) => {
      await bridge.emit([{ type: "item.upsert", item: { kind: "assistant_message", id: `first_${p.promptId}`, text: "first part" } }], p.promptId);
      await gate;
      return [{ type: "item.upsert", item: { kind: "assistant_message", id: `a_${p.promptId}`, text: "second part" } }];
    });
    const { page, events } = await openPage(api, id);
    await api.sendPrompt(id, "go", "queue");
    await changes.when(() => texts(page).includes("first part"));

    const streamsBefore = sent.filter((s) => s.startsWith("GET") && s.endsWith("/stream")).length;
    drop();
    release();
    await changes.when(() => texts(page).includes("second part") && page.session.status === "idle");
    expect(sent.filter((s) => s.startsWith("GET") && s.endsWith("/stream")).length).toBeGreaterThan(streamsBefore);

    const seqs = events.flatMap((e) => ("seq" in e ? [e.seq] : []));
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(texts(page)).toEqual(["go", "first part", "second part"]);
  });

  test("an approval: the request shows on the page, the answer from the client closes it", async () => {
    const api = client();
    const id = await withBridge(api, async (p, bridge) => {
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
    const { page } = await openPage(api, id);
    await api.sendPrompt(id, "clean", "queue");
    await changes.when(() => page.requests.length === 1 && page.session.attention === "approval");
    expect(page.requests[0]).toMatchObject({ id: "r1", toolCallItemId: "tc1" });

    // A new page (a reload) gets the open request in the snapshot.
    const reload = await client().getSession(id);
    expect(reload?.requests.map((r) => r.id)).toEqual(["r1"]);

    await api.answerRequest(id, "r1", { type: "allow_once" });
    await changes.when(() => page.requests.length === 0 && page.session.status === "idle");
    const tool = page.items.get("tc1");
    expect(tool?.kind === "tool_call" && tool.status).toBe("completed");
  });

  test("a command with a lost answer: the second attempt has the same clientRequestId, thus one prompt only", async () => {
    const api = client();
    const id = await withBridge(api);
    const { page } = await openPage(api, id);
    loseNextPromptAnswer = true;
    await api.sendPrompt(id, "only once", "queue");
    expect(sent.filter((s) => s === `POST /v1/sessions/${id}/prompts`).length).toBe(2);
    await changes.when(() => texts(page).includes("done: only once") && page.session.status === "idle");
    // The control plane has one prompt: no second turn waits or runs, and the transcript has the text one time.
    await service.sessions!.settled();
    const snap = await api.getSession(id);
    expect(snap?.queue).toEqual([]);
    expect(await sessions.processingPrompt(id)).toBeNull();
    expect(snap?.items.filter((it) => "text" in it && it.text === "only once")).toHaveLength(1);
    expect(texts(page).filter((t) => t === "only once")).toHaveLength(1);
  });

  test("a client far behind gets resync; a new snapshot has all the items", async () => {
    await setUp(2);
    const api = client();
    const id = await withBridge(api);
    await api.sendPrompt(id, "one", "queue");
    await changes.when(async () => (await sessions.sessionById(id))?.status === "idle" && (await sessions.processingPrompt(id)) === null);

    const got: StreamEvent[] = [];
    stops.push(api.subscribe(id, 0, (e) => { got.push(e); changes.bump(); }));
    await changes.when(() => got.some((e) => e.type === "resync"));
    // After resync the client does not connect again by itself: the page loads a new snapshot. The resync stopped the
    // whole stream (its signal), and a stopped stream makes no new connection.
    expect(sent.filter((s) => s.endsWith("/stream")).length).toBe(1);
    expect(streamSignals.at(-1)!.aborted).toBe(true);
    const snap = await api.getSession(id);
    expect(snap?.items.map((it) => ("text" in it ? it.text : it.id))).toEqual(["one", "done: one"]);
  });

  test("the list stream calls back for a change; search marks the match with [[ ]]", async () => {
    const api = client();
    let listChanges = 0;
    stops.push(api.subscribeList(() => {
      listChanges++;
      changes.bump();
    }));
    await changes.when(() => sent.includes("GET /v1/stream"));
    const id = await withBridge(api);
    await changes.when(() => listChanges > 0);

    await api.sendPrompt(id, "find the zebra", "queue");
    await changes.when(async () => (await api.searchTranscripts("zebra")).length > 0);
    const hits = await api.searchTranscripts("zebra");
    expect(hits[0]?.sessionId).toBe(id);
    expect(hits[0]?.snippet).toContain("[[zebra]]");
  });

  test("the account and the backends come from /v1/me and /v1/sandboxes", async () => {
    const api = client();
    await withBridge(api);
    const account = await api.getAccount();
    expect(account.tenant).toBe(TENANT);
    expect(await api.listBackends()).toEqual([]);
    await expect(api.pause("x")).rejects.toMatchObject({ status: 501 });
  });

  test("the New session page: the sandboxes, a session with its bridge, and a retry of a failed start", async () => {
    const api = client();
    const put = (id: string, endpoint: string | null) => service.fetch(new Request(`http://control.test/v1/sandboxes/${id}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${alice}`, "content-type": "application/json" },
      body: JSON.stringify({ name: id, backend: "docker", location: "laptop", state: "running", endpoint, command: null }),
    }));
    expect((await put("dev", "ab".repeat(32))).status).toBe(200);
    expect((await put("old", null)).status).toBe(200);

    expect(await api.listSandboxes()).toEqual([
      { id: "dev", name: "dev", backend: expect.objectContaining({ id: "docker" }), state: "running", reachable: true, chatSessionId: null },
      { id: "old", name: "old", backend: expect.objectContaining({ id: "docker" }), state: "running", reachable: false, chatSessionId: null },
    ]);

    link.answer = "fail";
    const made = await api.createSession({ sandboxId: "dev", repos: [], backendId: "docker", harness: "omp", environment: "", prompt: "hello" });
    expect(made.bridge).toMatchObject({ state: "failed", message: expect.stringContaining("recipe 7") });
    expect(link.runs).toEqual([bridgeStartArgv(made.id, "omp")]);

    link.answer = "ok";
    expect(await api.startBridge(made.id)).toEqual({ state: "started" });
    expect((await api.listSandboxes()).find((s) => s.id === "dev")?.chatSessionId).toBe(made.id);

    // A second chat session on the same sandbox: the control plane refuses it.
    await expect(api.createSession({ sandboxId: "dev", repos: [], backendId: "docker", harness: "omp", environment: "", prompt: "again" }))
      .rejects.toMatchObject({ status: 409 });
  });
});
