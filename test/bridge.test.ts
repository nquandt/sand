/**
 * The bridge (src/bridge) with the OMP adapter, against a real control plane in this process (docs/ui-plan.md, phase 2).
 * The harness is test/fake-omp.ts: it speaks the rpc-ui lines of the recording of spike 0.1.
 *
 * The tests cover the "done" items of phase 2 that do not need Docker or a model:
 * a turn with a tool call and an approval, an interrupt with one end event, a network failure in a turn,
 * a harness that stops, and a bridge that starts again with its spool.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge } from "../src/bridge/bridge.ts";
import { OmpChatAdapter, QUESTIONS_OFF_FILE, QUESTIONS_OFF_NOTICE, QUESTIONS_OFF_OVERLAY, QUESTIONS_OFF_PROMPT } from "../src/bridge/omp.ts";
import { Spool } from "../src/bridge/spool.ts";
import { EntraVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import type { SandboxEntry } from "../src/control/store.ts";
import type { Item } from "../src/contract/session.ts";
import { Changes, watchCalls, watchHub, watchStore } from "./changes.ts";

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function itemsOf(value: unknown): Record<string, unknown>[] {
  const items = recordOf(value).items;
  return Array.isArray(items) ? items.map((item: unknown) => recordOf(item)) : [];
}

const TENANT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ALICE = "aaaaaaaa-0000-0000-0000-000000000001";
const FAKE_OMP = ["bun", join(import.meta.dir, "fake-omp.ts")];

let token: string;
let verifier: EntraVerifier;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  verifier = new EntraVerifier(
    { tenantId: TENANT, clientId: CLIENT, scope: "sand.use" },
    createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" }] }),
  );
  token = await new SignJWT({ oid: ALICE, tid: TENANT, scp: "sand.use", preferred_username: "alice@test" })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(CLIENT)
    .setExpirationTime("10m")
    .sign(privateKey);
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Rig {
  service: ControlPlane;
  /** Each write of the session store, change of the hub and change of a spool of the bridge. */
  changes: Changes;
  sessions: SessionStore;
  id: string;
  sandboxToken: string;
  folder: string;
  adapterLog: string[];
  log: string;
  /** True: each request of the bridge fails, as with no network. */
  offline: { value: boolean };
  /** Keep one commands response alive after the bridge locally drops its socket. */
  staleServerStream: { value: boolean };
  call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
  start(repos?: () => Promise<string[]>): Promise<{ bridge: Bridge; adapter: OmpChatAdapter; running: Promise<void>; spool: Spool }>;
  events(): Promise<{ seq: number; type: string; promptId: string | null; data: unknown }[]>;
}

async function rig(): Promise<Rig> {
  const store = new SqliteStore();
  const sessions = await sqliteSessionStore();
  const service = new ControlPlane({ store, sessions, allowedUsers: new Set([ALICE]), verifier, sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [] });
  const changes = new Changes();
  watchStore(sessions, changes);
  watchHub(service.sessions!.hub, changes);
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  await store.upsertUser({ id: ALICE, tenant: TENANT, login: "alice@test" });
  await store.putSandbox({
    userId: ALICE, sandboxId: "sbx-bridge", name: "chat", backend: "docker", location: "pc", endpoint: null, state: "running",
    command: ["omp"], cloud: null, identity: null, credentialsOutside: false, updatedAt: new Date().toISOString(),
  } as SandboxEntry);
  const created = await call("POST", "/v1/sessions", { harness: "omp", backend: "docker", title: "bridge test", sandboxId: "sbx-bridge" });
  expect(created.status).toBe(201);
  const id = created.body.session.id as string;
  expect(created.body.session.currentSandboxId).toBe("sbx-bridge");
  const sandboxToken = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
  await store.putSandboxToken({ hash: await hashToken(sandboxToken), userId: ALICE, sandboxId: "sbx-bridge", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
  const folder = mkdtempSync(join(tmpdir(), "sand-bridge-"));
  const log = join(folder, "omp.log");
  const adapterLog: string[] = [];
  const offline = { value: false };
  const staleServerStream = { value: false };
  const retainedServerBodies: ReadableStream<Uint8Array>[] = [];
  cleanups.push(async () => {
    for (const body of retainedServerBodies) await body.cancel().catch(() => {});
    rmSync(folder, { recursive: true, force: true });
  });
  const start = async (repos?: () => Promise<string[]>) => {
    const spool = Spool.open(join(folder, "spool", id));
    watchCalls(spool, ["add", "ack", "adopt"], changes);
    const bridge = new Bridge({
      baseUrl: "http://control.test",
      token: sandboxToken,
      sessionId: id,
      spool,
      fetch: async (request) => {
        if (offline.value) throw new Error("no network (test)");
        const response = await service.fetch(request);
        if (staleServerStream.value && new URL(request.url).pathname.endsWith("/commands")) {
          staleServerStream.value = false;
          const [clientBody, retainedBody] = response.body!.tee();
          retainedServerBodies.push(retainedBody);
          return new Response(clientBody, { status: response.status, headers: response.headers });
        }
        return response;
      },
      log: () => {},
      retryMs: [50, 200],
      ...(repos ? { repos } : {}),
    });
    const adapter = new OmpChatAdapter(bridge, {
      command: FAKE_OMP, cwd: folder, env: { ...process.env, SAND_FAKE_OMP_LOG: log }, process: spool.process + 1, draftMs: 20, log: (line) => adapterLog.push(line),
      harnessSettings: () => bridge.getHarnessSettings(), stateDir: folder,
    });
    bridge.adapter = adapter;
    await adapter.start({ resume: spool.native });
    spool.process = adapter.processNumber;
    const running = bridge.run();
    cleanups.push(async () => {
      bridge.stop();
      await adapter.stop();
      await running.catch(() => {});
    });
    await changes.when(async () => (await call("GET", `/v1/sessions/${id}`)).body.bridge === true);
    return { bridge, adapter, running, spool };
  };
  const events = async () => (await sessions.eventsAfter(id, 0, 100_000)).map((e) => ({ seq: e.seq, type: e.type, promptId: e.promptId, data: e.data }));
  return { service, sessions, changes, id, sandboxToken, folder, log, adapterLog, offline, staleServerStream, call, start, events };
}

let requestNumber = 0;
const rid = () => `req-${Date.now()}-${++requestNumber}`;

describe("sand-bridge with the OMP adapter", () => {
  test("a new session binds only to a sandbox of the caller, on the same backend", async () => {
    const r = await rig();
    const foreign = await r.call("POST", "/v1/sessions", { harness: "omp", backend: "docker", sandboxId: "sbx-of-somebody-else" });
    expect(foreign.status).toBe(404);
    const backend = await r.call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandboxId: "sbx-bridge" });
    expect(backend.status).toBe(400);
    // A bridge with the token of a different sandbox gets 404 and stops.
    const other = await r.call("POST", "/v1/sessions", { harness: "omp", backend: "docker" });
    const answer = await r.service.fetch(
      new Request(`http://control.test/bridge/v1/sessions/${other.body.session.id}/commands`, { headers: { authorization: `Bearer ${r.sandboxToken}` } }),
    );
    expect(answer.status).toBe(404);
  });

  test("the hello reports the repositories of the workspace; the control plane fills the session once, with keys only", async () => {
    const r = await rig();
    expect((await r.sessions.sessionById(r.id))!.repos).toEqual([]);
    await r.start(async () => ["nquandt/adoplus", "dev.azure.com/acme/Platform/api"]);
    await r.changes.when(async () => (await r.sessions.sessionById(r.id))!.reportedRepos.length === 2);
    expect((await r.sessions.sessionById(r.id))!.reportedRepos).toEqual(["nquandt/adoplus", "dev.azure.com/acme/Platform/api"]);
    expect((await r.sessions.sessionById(r.id))!.repos).toEqual([]);
    expect((await r.call("GET", "/v1/sessions")).body.sessions[0].reportedRepos).toEqual(["nquandt/adoplus", "dev.azure.com/acme/Platform/api"]);
  });

  test("a bridge whose repository report fails still connects, and the session keeps no repository", async () => {
    const r = await rig();
    await r.start(async () => {
      throw new Error("git is not here");
    });
    expect((await r.sessions.sessionById(r.id))!.repos).toEqual([]);
  });

  test("a turn with a tool call stops at the approval until a person answers", async () => {
    const r = await rig();
    await r.start();
    expect((await r.call("POST", `/v1/sessions/${r.id}/approval-mode`, { clientRequestId: rid(), approvalMode: "ask" })).status).toBe(200);
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.config.approvalStatus === "applied");
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "use a tool please" });
    expect(sent.status).toBe(202);
    const promptId = sent.body.prompt.id as string;

    await r.changes.when(async () => (await r.sessions.openRequests(r.id)).length === 1);
    const snapshot = (await r.call("GET", `/v1/sessions/${r.id}`)).body;
    expect(snapshot.session.attention).toBe("approval");
    expect(snapshot.session.status).toBe("running");
    const request = snapshot.requests[0].request;
    // OMP sends no tool call ID with an approval (open decision: approvals of parallel tool calls).
    expect(request.id).toBeTruthy();
    // The turn waits: no end event yet. (The fake omp sends nothing more until it has the answer.)
    expect((await r.events()).some((e) => e.type.startsWith("turn.") && e.type !== "turn.started")).toBe(false);

    const answered = await r.call("POST", `/v1/sessions/${r.id}/requests/${request.id}`, { clientRequestId: rid(), resolution: { type: "allow_once" } });
    expect(answered.status).toBe(200);
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);

    const events = await r.events();
    expect(events.filter((e) => e.type === "turn.completed").length).toBe(1);
    expect(events.filter((e) => e.type === "turn.started").length).toBe(1);
    const items = (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.map((entry: any) => entry.item);
    const toolCall = items.find((item: any) => item.kind === "tool_call");
    expect(toolCall).toMatchObject({ id: "call_1", name: "bash", status: "completed", detail: { type: "shell", command: "ls -la", exitCode: 0 } });
    expect(items.some((item: any) => item.kind === "assistant_message" && item.text === "The folder has notes.txt.")).toBe(true);
    // The control plane wrote the user message; the copy of the adapter is not in the transcript.
    expect(items.filter((item: any) => item.kind === "user_message").map((item: any) => item.id)).toEqual([`u_${promptId}`]);
    const session = (await r.call("GET", `/v1/sessions/${r.id}`)).body.session;
    expect(session.status).toBe("idle");
    // Nobody read the end of the turn yet.
    expect(session.attention).toBe("review");
    expect(session.native).toMatchObject({ harness: "omp", data: { sessionId: "fake-session" } });
    // The omp process got the answer as the select value.
    expect(readFileSync(r.log, "utf8")).toContain('"type":"extension_ui_response","id":"req_1","value":"Approve"');
  });
  test("auto starts without approval cards and runs tool approvals", async () => {
    const r = await rig();
    await r.start();
    const argv = JSON.parse(readFileSync(r.log, "utf8").split("\n")[0]!).argv as string[];
    expect(argv).toContain("--approval-mode");
    expect(argv).toContain("always-ask");
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "use a tool please" });
    await r.changes.when(async () => (await r.events()).some((event) => event.type === "turn.completed"));
    expect(await r.sessions.openRequests(r.id)).toEqual([]);
    expect((await r.events()).some((event) => event.type === "request.opened")).toBe(false);
    expect(readFileSync(r.log, "utf8")).toContain('"type":"extension_ui_response","id":"req_1","value":"Approve"');
  });

  test("auto leaves a question for the person", async () => {
    const r = await rig();
    await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "ask a question" });
    await r.changes.when(async () => (await r.sessions.openRequests(r.id)).length === 1);
    const request = (await r.sessions.openRequests(r.id))[0]!.request;
    expect(request.kind).toBe("question");
    expect((await r.call("GET", `/v1/sessions/${r.id}`)).body.requests[0].request.kind).toBe("question");
    await r.call("POST", `/v1/sessions/${r.id}/requests/${request.id}`, {
      clientRequestId: rid(), resolution: { type: "answer", values: [["Blue"]] },
    });
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    expect(readFileSync(r.log, "utf8")).toContain('"id":"question_1","value":"Blue"');
  });

  test("E6: the route off starts omp with the overlay and the appended prompt; a question that still comes is canceled", async () => {
    const r = await rig();
    const off = await r.call("PATCH", `/v1/sessions/${r.id}`, { questions: { route: "off" } });
    expect([off.status, off.body.session.questions.route]).toEqual([200, "off"]);
    const first = await r.start();
    const overlay = join(r.folder, QUESTIONS_OFF_FILE);
    const argvs = () => ompLog(r).filter((line) => line.argv).map((line) => line.argv as string[]);
    const argv = argvs()[0]!;
    expect(argv.slice(argv.indexOf("--config"), argv.indexOf("--config") + 4)).toEqual(["--config", overlay, "--append-system-prompt", QUESTIONS_OFF_PROMPT]);
    expect(readFileSync(overlay, "utf8")).toBe(QUESTIONS_OFF_OVERLAY);

    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "ask a question" });
    await r.changes.when(async () => (await r.events()).some((event) => event.type === "turn.completed"));
    expect(ompLog(r)).toContainEqual({ type: "extension_ui_response", id: "question_1", cancelled: true });
    const events = await r.events();
    expect(events.some((event) => event.type === "request.opened")).toBe(false);
    expect(events.some((event) => event.type === "notice" && recordOf(event.data).message === QUESTIONS_OFF_NOTICE)).toBe(true);
    expect(await r.sessions.listRequests(r.id)).toEqual([]);

    // A change of the route reaches omp at the next start: without the overlay.
    expect((await r.call("PATCH", `/v1/sessions/${r.id}`, { questions: { route: "human" } })).status).toBe(200);
    first.bridge.stop();
    await first.adapter.stop();
    await first.running;
    await r.start();
    expect(argvs()).toHaveLength(2);
    expect(argvs()[1]).not.toContain("--config");
    expect(argvs()[1]).not.toContain("--append-system-prompt");
  }, 20_000);

  test("switching to auto approves a waiting tool card", async () => {
    const r = await rig();
    await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/approval-mode`, { clientRequestId: rid(), approvalMode: "ask" });
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.config.approvalStatus === "applied");
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "use a tool please" });
    await r.changes.when(async () => (await r.sessions.openRequests(r.id)).length === 1);
    await r.call("POST", `/v1/sessions/${r.id}/approval-mode`, { clientRequestId: rid(), approvalMode: "auto" });
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    expect(await r.sessions.openRequests(r.id)).toEqual([]);
    expect(readFileSync(r.log, "utf8")).toContain('"type":"extension_ui_response","id":"req_1","value":"Approve"');
  });

  test("a denied tool call fails the tool call, and the turn ends", async () => {
    const r = await rig();
    await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/approval-mode`, { clientRequestId: rid(), approvalMode: "ask" });
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.config.approvalStatus === "applied");
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "a tool again" });
    await r.changes.when(async () => (await r.sessions.openRequests(r.id)).length === 1);
    const request = (await r.sessions.openRequests(r.id))[0]!.request;
    await r.call("POST", `/v1/sessions/${r.id}/requests/${request.id}`, { clientRequestId: rid(), resolution: { type: "deny" } });
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    const items = (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.map((entry: any) => entry.item);
    expect(items.find((item: any) => item.kind === "tool_call")?.status).toBe("failed");
    expect((await r.events()).filter((e) => e.type === "request.resolved" || e.type === "request.closed").length).toBeGreaterThan(0);
  });

  test("an interrupt gives exactly one end event", async () => {
    const r = await rig();
    await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "slow work" });
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.some((entry: any) => entry.item.kind === "tool_call"));
    const interrupted = await r.call("POST", `/v1/sessions/${r.id}/interrupt`, { clientRequestId: rid() });
    expect(interrupted.status).toBe(200);
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    // All the output of omp for the turn is in: its `prompt_result` makes the adapter ask for the session stats,
    // and omp answers in the order of its output. A second end event would come before the usage.
    await r.changes.when(async () => {
      const events = await r.events();
      const end = events.findIndex((e) => e.type === "turn.canceled");
      return end >= 0 && events.slice(end).some((e) => e.type === "usage" && recordOf(e.data).inputTokens !== undefined);
    });
    const ends = (await r.events()).filter((e) => ["turn.completed", "turn.failed", "turn.canceled"].includes(e.type));
    expect(ends.map((e) => e.type)).toEqual(["turn.canceled"]);
    const items = (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.map((entry: any) => entry.item);
    expect(items.find((item: any) => item.kind === "tool_call")?.status).not.toBe("running");
    expect(readFileSync(r.log, "utf8")).toContain('"type":"abort"');
  });

  test("an older bridge stops its harness when the server supersedes its stream", async () => {
    const r = await rig();
    const older = await r.start();
    const newer = await r.service.fetch(new Request(`http://control.test/bridge/v1/sessions/${r.id}/commands`, {
      headers: { authorization: `Bearer ${r.sandboxToken}`, accept: "text/event-stream" },
    }));
    expect(newer.status).toBe(200);
    const newestReader = newer.body!.getReader();
    cleanups.push(async () => newestReader.cancel());

    await older.running;
    await older.adapter.stop();

    expect(older.adapter.running()).toBe(false);
    expect(r.service.sessions!.hub.hasBridge(r.id)).toBe(true);
    expect((await r.events()).some((event) => event.type === "bridge.disconnected")).toBe(false);
  });

  test("the bridge reconnects when the server still holds its stale command stream", async () => {
    const r = await rig();
    r.staleServerStream.value = true;
    const { bridge, adapter } = await r.start();
    await r.changes.when(async () => (await r.events()).some((event) => event.type === "bridge.connected"));
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "slow work while the socket drops" });
    const promptId = sent.body.prompt.id as string;
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.some((entry: any) => entry.item.kind === "tool_call"));

    bridge.dropConnection();
    await r.changes.when(async () => (await r.events()).filter((event) => event.type === "bridge.connected").length >= 2);
    expect(adapter.running()).toBe(true);
    expect(r.service.sessions!.hub.hasBridge(r.id)).toBe(true);
    expect((await r.events()).some((event) => event.type === "bridge.disconnected")).toBe(false);

    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    expect((await r.events()).filter((event) => event.type === "turn.completed" && event.promptId === promptId)).toHaveLength(1);
  }, 20_000);

  test("the harness survives server socket loss and its buffered events replay once in order", async () => {
    const r = await rig();
    const { bridge, adapter, spool } = await r.start();
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "slow work in the dark" });
    const promptId = sent.body.prompt.id as string;
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.some((entry: any) => entry.item.kind === "tool_call"));
    r.offline.value = true;
    r.service.sessions!.hub.closeBridge(r.id);
    await r.changes.when(() => !r.service.sessions!.hub.hasBridge(r.id));
    await r.changes.when(() => spool.entries.some((entry) => entry.event.type === "turn.completed"));
    expect(adapter.running()).toBe(true);
    expect(spool.entries.length).toBeGreaterThan(0);
    expect((await r.sessions.processingPrompt(r.id))?.id).toBe(promptId);

    r.offline.value = false;
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    const events = await r.events();
    const promptEvents = events.filter((event) => event.promptId === promptId);
    const types = promptEvents.map((event) => event.type);
    expect(types.filter((type) => type === "turn.started")).toHaveLength(1);
    expect(types.filter((type) => type === "turn.completed")).toHaveLength(1);
    expect(types.indexOf("turn.started")).toBeLessThan(types.indexOf("turn.completed"));
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    await r.changes.when(() => spool.acked === spool.bridgeSeq);
    expect(spool.acked).toBe(spool.bridgeSeq);
    const items = (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items as { item: Item }[];
    expect(items.some(({ item }) => item.kind === "tool_call" && item.status === "completed")).toBe(true);
    expect(items.filter(({ item }) => item.kind === "assistant_message" && item.text === "The command ended.")).toHaveLength(1);
  }, 20_000);

  test("a stop of the bridge in a turn fails the turn with the reason of the stop, not with the exit code", async () => {
    const r = await rig();
    const { adapter } = await r.start();
    // "until stopped": the tool call ends only with the stop. A tool call that can end on its own (as "slow", after
    // 5 s) can end the turn before the stop does.
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "work until stopped" });
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.some((entry: any) => entry.item.kind === "tool_call"));
    await adapter.stop("the bridge stopped: the control plane refused it (401 the egress ticket is not valid)");
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    const failed = (await r.events()).find((e) => e.type === "turn.failed")!;
    expect(recordOf(failed.data)).toMatchObject({ code: "process_exited", message: "the bridge stopped: the control plane refused it (401 the egress ticket is not valid)" });
  }, 20_000);

  test("a harness that stops fails the turn; the next prompt resumes the native session", async () => {
    const r = await rig();
    await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "crash now" });
    await r.changes.when(async () => (await r.events()).some((e) => e.type === "turn.failed"));
    const failed = (await r.events()).find((e) => e.type === "turn.failed")!;
    expect(recordOf(failed.data).code).toBe("process_exited");
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);

    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "hello again" });
    await r.changes.when(async () => (await r.events()).filter((e) => e.type === "turn.completed").length === 1);
    const argv = readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.argv).map((line) => line.argv as string[]);
    expect(argv.length).toBe(2);
    expect(argv[1]).toContain("--resume");
    expect(argv[1]).toContain("/state/home/.omp/agent/sessions/fake.jsonl");
    // The items of the second process have a different process number.
    const items = (await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body.items.map((entry: any) => entry.item);
    const answers = items.filter((item: any) => item.kind === "assistant_message").map((item: any) => item.id as string);
    expect(new Set(answers.map((id: string) => id.split("/")[0])).size).toBe(2);
  }, 20_000);

  test("a SIGKILLed command child followed by OMP exit 0 gives a clear failed result", async () => {
    const r = await rig();
    await r.start();
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "kill shell child" });
    const promptId = sent.body.prompt.id as string;
    await r.changes.when(async () => (await r.events()).some((event) => event.type === "turn.failed" && event.promptId === promptId));

    const fakeLog: unknown[] = readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((line): unknown => JSON.parse(line));
    const killedChild = fakeLog.map(recordOf).find((line) => line.childSignal === "SIGKILL");
    expect(killedChild).toMatchObject({ childExit: 137, childSignal: "SIGKILL" });
    const failed = (await r.events()).find((event) => event.type === "turn.failed" && event.promptId === promptId)!;
    expect(recordOf(failed.data)).toMatchObject({ code: "harness_exited", message: expect.stringContaining("cause is unknown") });
    expect((await r.events()).find((event) => event.type === "runtime.exited")?.data).toMatchObject({ code: 0 });

    const result = await r.call("GET", `/v1/sessions/${r.id}/prompts/${promptId}/wait?timeout=0`);
    expect(result.body).toMatchObject({ status: "failed", result: { error: expect.stringContaining("command may have been aborted") } });
    const items = itemsOf((await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body);
    const notice = items.map((entry) => recordOf(entry.item)).find((item) => item.kind === "notice" && item.level === "error");
    expect(notice?.text).toContain("select Retry");
  }, 20_000);

  // The bridge runs in a Linux sandbox. Windows has no signals: process.kill(pid, "SIGKILL") ends the process with the
  // exit code 1 and no signal, thus the bridge cannot report one there.
  test.skipIf(process.platform === "win32")("a SIGKILLed OMP process reports sandbox_resources and its signal", async () => {
    const r = await rig();
    await r.start();
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "slow work" });
    const promptId = sent.body.prompt.id as string;
    await r.changes.when(async () => itemsOf((await r.call("GET", `/v1/sessions/${r.id}/items?limit=100`)).body).some((entry) => {
      const item = recordOf(entry.item);
      return item.kind === "tool_call" && item.status === "running";
    }));
    const pid = recordOf(JSON.parse(readFileSync(r.log, "utf8").split("\n")[0]!)).pid;
    if (typeof pid !== "number") throw new Error("the fake OMP did not log its process ID");
    process.kill(pid, "SIGKILL");
    await r.changes.when(async () => (await r.events()).some((event) => event.type === "turn.failed" && event.promptId === promptId));

    const events = await r.events();
    const failed = events.find((event) => event.type === "turn.failed" && event.promptId === promptId)!;
    expect(recordOf(failed.data)).toMatchObject({ code: "sandbox_resources", message: expect.stringContaining("SIGKILL") });
    expect(events.find((event) => event.type === "runtime.exited")?.data).toMatchObject({ code: 137, message: expect.stringContaining("SIGKILL") });
    const result = await r.call("GET", `/v1/sessions/${r.id}/prompts/${promptId}/wait?timeout=0`);
    expect(result.body).toMatchObject({ status: "failed", result: { error: expect.stringContaining("SIGKILL") } });
    expect(r.adapterLog).toContain("omp exited with SIGKILL (exit code 137)");
  }, 20_000);

  test("a bridge that starts again keeps its numbers and ignores a known prompt", async () => {
    const r = await rig();
    const first = await r.start();
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "one" });
    await r.changes.when(async () => (await r.events()).filter((e) => e.type === "turn.completed").length === 1);
    const process1 = first.adapter.processNumber;
    first.bridge.stop();
    await first.adapter.stop();
    await first.running;

    const second = await r.start();
    expect(second.adapter.processNumber).toBe(process1 + 1);
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "two" });
    await r.changes.when(async () => (await r.events()).filter((e) => e.type === "turn.completed").length === 2);
    const events = await r.events();
    expect(events.map((e) => e.type).filter((t) => t === "turn.started").length).toBe(2);
    // The resumed process got the native session of the first process.
    const argv = readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.argv).map((line) => line.argv as string[]);
    expect(argv.at(-1)).toContain("--resume");
  });
  // ------------------------------------------------------------------ 0.9.3: the model

  const ompLog = (r: Rig) => readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const answers = async (r: Rig): Promise<string[]> => (await r.events()).flatMap((event) => {
    const item = recordOf(recordOf(event.data).item);
    return event.type === "item.upsert" && item.kind === "assistant_message" && typeof item.text === "string" ? [item.text] : [];
  });
  const configure = (r: Rig, model: string) => r.call("POST", `/v1/sessions/${r.id}/configure`, { clientRequestId: rid(), model });

  test("the selected model goes to omp before the prompt, and the prompt runs with it, also after a restart of omp", async () => {
    const r = await rig();
    await r.start();
    expect((await configure(r, "fake/model-2")).status).toBe(200);
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "hello" });
    await r.changes.when(async () => (await answers(r)).includes("done: hello [fake/model-2]"));
    const commands = ompLog(r).filter((line) => line.type === "set_model" || line.type === "prompt").map((line) => line.type);
    expect(commands.slice(0, 2)).toEqual(["set_model", "prompt"]);
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.config?.configStatus === "applied");
    expect((await r.call("GET", `/v1/sessions/${r.id}`)).body.config.model).toBe("fake/model-2");

    // A new omp process gets the model again before the next prompt.
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "crash now" });
    await r.changes.when(async () => (await r.events()).some((e) => e.type === "turn.failed"));
    await r.changes.when(async () => (await r.sessions.processingPrompt(r.id)) === null);
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "again" });
    await r.changes.when(async () => (await answers(r)).includes("done: again [fake/model-2]"));
  }, 20_000);

  test("omp refuses a model: the configure fails, no success shows, and the prompt waits", async () => {
    const r = await rig();
    await r.start();
    expect((await configure(r, "fake/rejected-1")).status).toBe(200);
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.config?.configStatus === "rejected");
    const snapshot = (await r.call("GET", `/v1/sessions/${r.id}`)).body;
    expect(snapshot.config.configError).toContain("Model not found: fake/rejected-1");
    expect(snapshot.config.model).not.toBe("fake/rejected-1");
    // One notice for the refusal: the adapter does not add a second one.
    const notices = snapshot.items.map((entry: any) => entry.item).filter((item: any) => item.kind === "notice");
    expect(notices.length).toBe(1);
    await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "wait for me" });
    // The answer of the POST comes after the dispatch, which starts a prompt in the store before it sends it.
    expect(await r.sessions.processingPrompt(r.id)).toBeNull();
    expect(ompLog(r).some((line) => line.type === "prompt")).toBe(false);
    expect((await configure(r, "fake/model-2")).status).toBe(200);
    await r.changes.when(async () => (await answers(r)).includes("done: wait for me [fake/model-2]"));
  }, 20_000);

  test("a model that the provider refuses: the reason shows, and a retry on a different model completes", async () => {
    const r = await rig();
    await r.start();
    await configure(r, "fake/unavailable-1");
    const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: rid(), content: "the task" });
    await r.changes.when(async () => (await r.events()).some((e) => e.type === "turn.failed"));
    await r.changes.when(async () => (await r.call("GET", `/v1/sessions/${r.id}`)).body.failure !== null);
    const snapshot = (await r.call("GET", `/v1/sessions/${r.id}`)).body;
    const notices = snapshot.items.map((entry: any) => entry.item).filter((item: any) => item.kind === "notice");
    expect(notices.length).toBe(1);
    expect(notices[0].text).toContain("model_not_available_for_integrator");
    expect(notices[0].text).toContain("fake/unavailable-1");
    expect(JSON.stringify(snapshot)).not.toContain("ghu_FAKE");
    expect(snapshot.failure.promptId).toBe(sent.body.prompt.id);

    const retry = await r.call("POST", `/v1/sessions/${r.id}/prompts/${sent.body.prompt.id}/retry`, { clientRequestId: rid(), model: "fake/model-2" });
    expect(retry.status).toBe(202);
    await r.changes.when(async () => (await answers(r)).includes("done: the task [fake/model-2]"));
    expect(ompLog(r).filter((line) => line.type === "prompt").length).toBe(2);
  }, 20_000);
});
