import { expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane } from "../src/control/service.ts";
import { nameFromText } from "../src/control/sessions/api.ts";
import { autoRetireHours } from "../src/control/serve.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** Start with a chat (docs/ui-plan.md, phase 3d): the first prompt makes the sandbox; a prompt starts a stopped sandbox. */

const SANDBOX_LINK = "ab".repeat(32);

class LinkedCloud extends FakeBackend {
  failCreate = false;
  /** The spec of each create, in order. */
  readonly specs: Parameters<FakeBackend["create"]>[0]["spec"][] = [];
  /** When set, each create calls `entered` and then waits for `hold` (a test controls the order of a race). */
  hold: { entered: () => void; until: Promise<void> } | undefined;
  override async create(input: Parameters<FakeBackend["create"]>[0]) {
    if (this.failCreate) throw new Error("no capacity in the region");
    this.specs.push(input.spec);
    if (this.hold) {
      this.hold.entered();
      await this.hold.until;
    }
    return super.create(input);
  }
  override async exec(placement: Placement, request: ExecRequest): Promise<ExecResult> {
    if (request.argv[0] === "sh" && request.argv[2]?.includes("sand-link")) {
      return { exitCode: 0, stdout: new TextEncoder().encode(`${SANDBOX_LINK}\n`), stderr: new Uint8Array() };
    }
    if (request.argv[0] === "sh") return { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() };
    return super.exec(placement, request);
  }
}

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

async function setup(options: { now?: () => Date; autoRetireHours?: number } = {}) {
  const link = new FakeLink();
  const cloud = new LinkedCloud({ kind: "azure" });
  const sessions = await sqliteSessionStore();
  const service = new ControlPlane({
    store: new SqliteStore(),
    sessions,
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
    link,
    ...options,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };
  const notices = async (id: string) =>
    ((await call("GET", `/v1/sessions/${id}`)).body.items as any[]).filter((entry) => entry.item.kind === "notice").map((entry) => entry.item);
  /** Wait for the work of the control plane in the background (a sandbox to make or start, and its bridge). */
  const settled = () => service.sessions!.settled();
  return { link, cloud, call, notices, sessions, service, settled };
}

test("the first prompt makes the sandbox, the session, and the bridge; the prompt waits in the queue", async () => {
  const { link, call, notices, settled } = await setup();
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "Fix the login bug, please", sandbox: { new: {} } });
  expect(made.status).toBe(201);
  const session = made.body.session;
  expect(made.body.sandbox.name).toBe("fix-the-login-bug");
  expect(session.currentSandboxId).toBe(made.body.sandbox.sandboxId);
  expect(session.mode).toBe("chat");

  await settled();

  expect(link.runs.length).toBe(1);
  expect(link.runs).toEqual([bridgeStartArgv(session.id, "omp")]);
  const sandboxes = (await call("GET", "/v1/sandboxes")).body.sandboxes as any[];
  expect(sandboxes.map((s) => [s.sandboxId, s.name, s.command])).toEqual([[session.currentSandboxId, "fix-the-login-bug", null]]);

  // One chat session for the sandbox: ensureChat found the session of the prompt.
  const chats = ((await call("GET", "/v1/sessions")).body.sessions as any[]).filter((s) => s.mode === "chat");
  expect(chats.map((s) => s.id)).toEqual([session.id]);
  const snapshot = (await call("GET", `/v1/sessions/${session.id}`)).body;
  expect(snapshot.queue.map((p: any) => [p.content, p.status])).toEqual([["Fix the login bug, please", "queued"]]);
  expect((await notices(session.id)).map((n) => n.text)).toEqual(["Making the sandbox fix-the-login-bug."]);
});

test("a second chat with the same words gets a new sandbox with the same name (names are not unique)", async () => {
  const { link, call, settled } = await setup();
  const first = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "hello", sandbox: { new: {} } });
  await settled();
  expect(link.runs.length).toBe(1);
  const second = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "hello", sandbox: { new: {} } });
  expect(second.body.sandbox.name).toBe("hello");
  expect(second.body.sandbox.sandboxId).not.toBe(first.body.sandbox.sandboxId);
  const given = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "x", sandbox: { new: { name: "hello" } } });
  expect(given.status).toBe(201);
  expect(given.body.sandbox.name).toBe("hello");
  await settled();
  expect(((await call("GET", "/v1/sandboxes?name=hello")).body.sandboxes as any[]).length === 3).toBe(true);
});

test("a failed sandbox shows in the transcript, and the session becomes failed", async () => {
  const { cloud, call, notices, settled } = await setup();
  cloud.failCreate = true;
  const made = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "hi", sandbox: { new: {} } });
  expect(made.status).toBe(201);
  const id = made.body.session.id;
  await settled();
  expect((await call("GET", `/v1/sessions/${id}`)).body.session.status === "failed").toBe(true);
  const texts = (await notices(id)).map((n) => [n.level, n.text]);
  expect(texts).toEqual([["info", "Making the sandbox hi."], ["error", "The sandbox hi was not made: no capacity in the region"]]);
});

test("the request is refused for a harness with no chat adapter, a wrong backend, or with sandboxId", async () => {
  const { call } = await setup();
  expect((await call("POST", "/v1/sessions", { harness: "claude", backend: "azure", sandbox: { new: {} } })).status).toBe(400);
  expect((await call("POST", "/v1/sessions", { harness: "omp", backend: "docker", sandbox: { new: {} } })).status).toBe(400);
  expect((await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandboxId: "sbx_x", sandbox: { new: {} } })).status).toBe(400);
  expect((await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandbox: { new: { name: "Bad Name" } } })).status).toBe(400);
});

test("a prompt for a stopped sandbox starts the sandbox and the bridge again, one time", async () => {
  const { link, call, notices, settled } = await setup();
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  await call("POST", `/v1/sandboxes/${id}/stop`);
  link.started.clear();

  const first = await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-0001", content: "are you there?" });
  const second = await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-0002", content: "and now?" });
  expect([first.status, second.status]).toEqual([202, 202]);
  await settled();
  expect(link.runs.length).toBe(2);
  const sandbox = ((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id);
  expect(sandbox.state).toBe("running");
  expect(link.runs).toEqual([bridgeStartArgv(chat.id, "omp"), bridgeStartArgv(chat.id, "omp")]);
  expect((await notices(chat.id)).map((n) => n.text)).toEqual(["Starting the sandbox web. The prompt starts when the agent is ready."]);
});

test("a prompt starts a sandbox that the cloud provider stopped outside sand (the record still says running)", async () => {
  let clock = Date.parse("2026-12-03T03:00:00.000Z");
  const { link, cloud, call, notices, settled } = await setup({ now: () => new Date(clock) });
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  // The provider stops an idle sandbox; the control plane does not know.
  const [placement] = await cloud.list();
  await cloud.stop(placement!.placement);
  clock += 60_000;
  link.started.clear();

  const sent = await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-0001", content: "are you there?" });
  expect(sent.status).toBe(202);
  await settled();
  expect(link.runs.length).toBe(2);
  expect((await notices(chat.id)).map((n) => n.text)).toEqual(["Starting the sandbox web. The prompt starts when the agent is ready."]);
  const sandbox = ((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id);
  expect(sandbox.state).toBe("running");
});

/** A checkpoint with no repositories and no files, for the tests of retirement. */
const EMPTY_MANIFEST = { version: 1 as const, at: "2026-11-30T10:00:00.000Z", bridgeSeq: 0, native: [], repos: [], files: [], excluded: [], excludedMore: 0, rebuildable: [], harnessVersion: null, image: null };

test("a prompt for a lost sandbox makes new compute with the same sandbox ID and generation", async () => {
  let clock = Date.parse("2026-12-03T03:00:00.000Z");
  const { link, cloud, call, notices, settled } = await setup({ now: () => new Date(clock) });
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  // The compute is gone outside sand (a crash, or a removal in the portal).
  const [placement] = await cloud.list();
  await cloud.remove(placement!.placement, { keepState: false });
  // Past the cache of the cloud states (STATES_TTL_MS).
  clock += 60_000;
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("lost");
  link.started.clear();

  expect((await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-lost-1", content: "still there?" })).status).toBe(202);
  await settled();
  expect(link.runs.length).toBe(2);
  const sandbox = ((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id);
  expect(sandbox.state).toBe("running");
  const after = await cloud.list();
  expect(after.length).toBe(1);
  expect(after[0]!.placement.generation).toBe(placement!.placement.generation);
  expect(link.runs.at(-1)).toEqual(bridgeStartArgv(chat.id, "omp"));
  const texts = (await notices(chat.id)).map((n) => n.text);
  expect(texts.some((text) => text.includes("has no compute, and the session has no checkpoint"))).toBe(true);
  // The chat session stays the same session.
  expect(((await call("GET", "/v1/sessions")).body.sessions as any[]).filter((s) => s.mode === "chat").map((s) => s.id)).toEqual([chat.id]);
});

test("retirement keeps the work; the next prompt makes new compute; no checkpoint refuses", async () => {
  const { link, cloud, call, notices, sessions, settled } = await setup();
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");

  const refused = await call("POST", `/v1/sandboxes/${id}/retire`, {});
  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("no_checkpoint");
  expect((await sessions.sessionById(chat.id))?.status).not.toBe("moving");
  expect((await cloud.list()).length).toBe(1);

  const saved = await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  const retired = await call("POST", `/v1/sandboxes/${id}/retire`, {});
  expect(retired.status).toBe(200);
  expect(retired.body).toEqual({ sessionId: chat.id, checkpoint: { id: saved.id, at: saved.at } });
  expect(await cloud.list()).toEqual([]);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("retired");
  expect((await sessions.sessionById(chat.id))?.status).toBe("idle");
  expect((await notices(chat.id)).some((n) => n.text.startsWith(`Saved at ${saved.at}; no compute.`))).toBe(true);
  link.started.clear();
  const runs = link.runs.length;

  expect((await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-retired-1", content: "continue" })).status).toBe(202);
  await settled();
  expect(link.runs.length).toBe(runs + 1);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("running");
  expect((await notices(chat.id)).some((n) => n.text.includes(`restores from the checkpoint of ${saved.at}`))).toBe(true);
});

test("a start of a retired sandbox makes new compute with the same generation", async () => {
  const { link, cloud, call, sessions } = await setup();
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  const [before] = await cloud.list();
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  expect((await call("POST", `/v1/sandboxes/${id}/retire`, {})).status).toBe(200);
  const runs = link.runs.length;
  const started = await call("POST", `/v1/sandboxes/${id}/start`, {});
  expect(started.status).toBe(200);
  expect(started.body.sandbox.state).toBe("running");
  const [after] = await cloud.list();
  expect(after!.placement.generation).toBe(before!.placement.generation);
  expect(after!.placement.ref).not.toBe(before!.placement.ref);
  expect(link.runs.length).toBe(runs + 1);
});

test("new compute keeps the mcp servers and the instructions of the create call", async () => {
  const { link, cloud, call, sessions, settled } = await setup();
  const made = await call("POST", "/v1/sessions", {
    harness: "omp", backend: "azure", title: "web", sandbox: { new: { name: "web" } },
    mcp: { servers: { docs: { url: "https://docs.example.test/mcp" } } },
    instructions: "Persona: builder.",
  });
  expect(made.status).toBe(201);
  const id = made.body.sandbox.sandboxId;
  await settled();
  expect(link.runs.length).toBe(1);
  const read = async (path: string) => {
    const { placement } = (await cloud.list())[0]!;
    return new TextDecoder().decode(await cloud.getFile(placement, path));
  };
  const check = async () => {
    expect(JSON.parse(await read("/state/home/.omp/agent/mcp.json")).mcpServers.docs).toEqual({ type: "http", url: "https://docs.example.test/mcp" });
    expect(await read("/state/home/.omp/agent/AGENTS.md")).toContain("<!-- sand:instructions:begin -->\nPersona: builder.\n<!-- sand:instructions:end -->\n");
    expect(await read("/state/home/.claude/CLAUDE.md")).toContain("Persona: builder.");
  };
  await check();
  await sessions.saveCheckpoint(made.body.session.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  expect((await call("POST", `/v1/sandboxes/${id}/retire`, {})).status).toBe(200);
  expect(await cloud.list()).toEqual([]);
  expect((await call("POST", `/v1/sandboxes/${id}/start`, {})).status).toBe(200);
  await check();
});

for (const first of ["start", "prompt"] as const) {
  test(`a start and a queued prompt at once make one new compute with the kept spec (${first} first)`, async () => {
    const { link, cloud, call, sessions, service, settled } = await setup();
    const made = await call("POST", "/v1/sessions", {
      harness: "omp", backend: "azure", title: "web", sandbox: { new: { name: "web" } },
      mcp: { servers: { docs: { url: "https://docs.example.test/mcp" } } },
      instructions: "Persona: builder.",
    });
    const id = made.body.sandbox.sandboxId;
    const chat = made.body.session.id;
    await settled();
    expect(link.runs.length).toBe(1);
    await sessions.saveCheckpoint(chat, { manifest: EMPTY_MANIFEST, sandboxId: id });
    expect((await call("POST", `/v1/sandboxes/${id}/retire`, {})).status).toBe(200);
    expect(await cloud.list()).toEqual([]);
    const creates = cloud.specs.length;

    // The first path stops in the create of the new compute until the second path has asked for new compute too.
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    cloud.hold = { entered: entered.resolve, until: release.promise };
    const asked = Promise.withResolvers<void>();
    const inner = (service as any).recreateSandbox.bind(service);
    let calls = 0;
    (service as any).recreateSandbox = (...args: unknown[]) => {
      const result = inner(...args);
      if (++calls === 2) asked.resolve();
      return result;
    };
    const startPath = async () => call("POST", `/v1/sandboxes/${id}/start`, {});
    const promptPath = async () => {
      expect((await call("POST", `/v1/sessions/${chat}/prompts`, { clientRequestId: "prompt-ab25", content: "continue" })).status).toBe(202);
    };
    const firstDone = first === "start" ? startPath() : promptPath();
    await entered.promise;
    const secondDone = first === "start" ? promptPath() : startPath();
    // The second path asks for new compute, or ends without it (as before the fix: the start found no placement).
    await Promise.race([asked.promise, secondDone]);
    // Let the second path run as far as it can (no timers or I/O in the fakes: one turn of the event loop is enough).
    // Without the single flight it reaches a second create here.
    await new Promise((resolve) => setImmediate(resolve));
    release.resolve();
    const [a, b] = await Promise.all([firstDone, secondDone]);
    const started = (first === "start" ? a : b) as { status: number; body: any };
    expect(started.status).toBe(200);
    expect(started.body.sandbox.state).toBe("running");
    // The prompt path runs in the background: wait for its bridge.
    await settled();
    expect(link.runs.length).toBeGreaterThanOrEqual(2);

    // Exactly one new compute, and it has the kept spec.
    expect(cloud.specs.length).toBe(creates + 1);
    const placements = await cloud.list();
    expect(placements.length).toBe(1);
    const read = async (path: string) => new TextDecoder().decode(await cloud.getFile(placements[0]!.placement, path));
    expect(JSON.parse(await read("/state/home/.omp/agent/mcp.json")).mcpServers.docs).toEqual({ type: "http", url: "https://docs.example.test/mcp" });
    expect(await read("/state/home/.omp/agent/AGENTS.md")).toContain("<!-- sand:instructions:begin -->\nPersona: builder.\n<!-- sand:instructions:end -->\n");
    // The record keeps the spec for the next new compute.
    const record = await (service as any).store.getSandbox("id-alice", id);
    expect(record.cloud.spec.mcp.servers.docs).toBeDefined();
    expect(record.cloud.spec.instructions).toBe("Persona: builder.");
  });
}

/** A clock for the control plane that a test moves forward. The session store keeps the real time. */
function clock() {
  let offset = 0;
  return { now: () => new Date(Date.now() + offset), forward: (hours: number) => { offset += hours * 3_600_000; } };
}

test("auto-retire: a sandbox with no activity for 48 hours loses its compute and keeps its work", async () => {
  const time = clock();
  const { link, cloud, call, notices, sessions, service, settled } = await setup({ now: time.now });
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  const saved = await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });

  // Not yet idle for 48 hours.
  time.forward(47);
  expect(await service.retireIdle()).toEqual([]);
  expect((await cloud.list()).length).toBe(1);

  time.forward(2);
  expect(await service.retireIdle()).toEqual([id]);
  expect(await cloud.list()).toEqual([]);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("retired");
  expect((await notices(chat.id)).some((n) => n.text.includes("had no activity since") && n.text.includes(`Saved at ${saved.at}; no compute.`))).toBe(true);
  // A second sweep does nothing: the sandbox has no compute.
  expect(await service.retireIdle()).toEqual([]);

  // The next prompt makes new compute, as after `sand retire`.
  const runs = link.runs.length;
  expect((await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-auto-1", content: "continue" })).status).toBe(202);
  await settled();
  expect(link.runs.length).toBe(runs + 1);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("running");
});

test("auto-retire skips a sandbox with no checkpoint, a queued prompt, or an open terminal, and can be off", async () => {
  const time = clock();
  const { cloud, call, sessions, service } = await setup({ now: time.now });
  const make = async (name: string) => {
    const id = (await call("POST", "/v1/sandboxes", { name, harness: "omp", prepare: true })).body.sandbox.sandboxId as string;
    const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat" && s.currentSandboxId === id);
    return { id, chat };
  };
  await make("bare");
  const queued = await make("queued");
  await sessions.saveCheckpoint(queued.chat.id, { manifest: EMPTY_MANIFEST, sandboxId: queued.id });
  const terminal = await make("terminal");
  await sessions.saveCheckpoint(terminal.chat.id, { manifest: EMPTY_MANIFEST, sandboxId: terminal.id });

  time.forward(49);
  // The bridge of the queued session is not connected in this test: the prompt stays in the queue.
  expect((await call("POST", `/v1/sessions/${queued.chat.id}/prompts`, { clientRequestId: "prompt-queued-1", content: "wait" })).status).toBe(202);
  await service.keepAlive((await (service as any).store.getSandbox("id-alice", terminal.id))!);

  expect(await service.retireIdle()).toEqual([]);
  expect((await cloud.list()).length).toBe(3);

  // The terminal closed 49 hours ago: now it retires.
  time.forward(49);
  expect(await service.retireIdle()).toEqual([terminal.id]);

  const off = await setup({ now: time.now, autoRetireHours: 0 });
  const offId = (await off.call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const offChat = ((await off.call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  await off.sessions.saveCheckpoint(offChat.id, { manifest: EMPTY_MANIFEST, sandboxId: offId });
  time.forward(1000);
  expect(await off.service.retireIdle()).toEqual([]);
});

test("auto-retire covers an archived sandbox; its session stays archived and comes back with new compute after a restore", async () => {
  const time = clock();
  const { link, cloud, call, sessions, service, settled } = await setup({ now: time.now });
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  expect((await call("PATCH", `/v1/sessions/${chat.id}`, { archived: true })).status).toBe(200);
  expect((await sessions.sessionById(chat.id))?.status).toBe("archived");

  time.forward(49);
  expect(await service.retireIdle()).toEqual([id]);
  expect(await cloud.list()).toEqual([]);
  expect((await sessions.sessionById(chat.id))?.status).toBe("archived");

  // Restored, a prompt makes new compute.
  expect((await call("PATCH", `/v1/sessions/${chat.id}`, { archived: false })).status).toBe(200);
  const runs = link.runs.length;
  expect((await call("POST", `/v1/sessions/${chat.id}/prompts`, { clientRequestId: "prompt-unarchived-1", content: "back" })).status).toBe(202);
  await settled();
  expect(link.runs.length).toBe(runs + 1);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("running");
});

test("SAND_AUTO_RETIRE_HOURS", () => {
  expect(autoRetireHours(undefined)).toBeUndefined();
  expect(autoRetireHours("")).toBeUndefined();
  expect(autoRetireHours("0")).toBe(0);
  expect(autoRetireHours("72")).toBe(72);
  expect(() => autoRetireHours("-1")).toThrow();
  expect(() => autoRetireHours("two days")).toThrow();
});

test("nameFromText", () => {
  expect(nameFromText("Fix the login bug in the API")).toBe("fix-the-login-bug");
  expect(nameFromText("  2024 Report: Übersicht!")).toBe("report-ubersicht");
  expect(nameFromText("???")).toBe("chat");
  // A name is not unique (0.20.0): an automatic name gets no "-2".
  expect(nameFromText("")).toBe("chat");
  expect(nameFromText("a".repeat(60))).toBe("a".repeat(30));
});

test("new compute after a retirement gets the kept spec; the API does not show it", async () => {
  const time = clock();
  const { cloud, call, sessions, service } = await setup({ now: time.now });
  const made = await call("POST", "/v1/sandboxes", {
    name: "web", harness: "omp", prepare: true,
    spec: { env: { FEATURE: "on" }, limits: { cpu: 2 }, labels: { team: "core" } },
  });
  expect(made.status).toBe(201);
  expect(made.body.sandbox.labels).toEqual({ team: "core" });
  const id = made.body.sandbox.sandboxId;
  expect(made.body.sandbox.cloud.spec).toBeUndefined();
  expect(JSON.stringify(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]))).not.toContain('"spec"');
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });

  time.forward(49);
  expect(await service.retireIdle()).toEqual([id]);
  const started = await call("POST", `/v1/sandboxes/${id}/start`, {});
  expect(started.status).toBe(200);
  expect(started.body.sandbox.cloud.spec).toBeUndefined();
  const [first, second] = cloud.specs;
  expect(second!.env).toEqual({ FEATURE: "on" });
  expect(second!.limits).toEqual(first!.limits);
  expect(second!.labels?.team).toBe("core");
  expect(second!.image).toBe(first!.image);
});

test("sand keep: the automatic retirement skips the sandbox until --off", async () => {
  const time = clock();
  const { call, sessions, service } = await setup({ now: time.now });
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });

  const kept = await call("PUT", `/v1/sandboxes/${id}/keep`, { keep: true });
  expect(kept.status).toBe(200);
  expect(kept.body.sandbox.cloud.keep).toBe(true);
  expect((await call("PUT", `/v1/sandboxes/${id}/keep`, { keep: "yes" })).status).toBe(400);
  expect((await call("PUT", "/v1/sandboxes/nothing/keep", { keep: true })).status).toBe(404);

  time.forward(49);
  expect(await service.retireIdle()).toEqual([]);
  expect((await call("PUT", `/v1/sandboxes/${id}/keep`, { keep: false })).body.sandbox.cloud.keep).toBeUndefined();
  expect(await service.retireIdle()).toEqual([id]);
});

test("auto-retire never touches a local Docker sandbox: the control plane cannot remove local compute", async () => {
  const time = clock();
  const { cloud, call, sessions, service } = await setup({ now: time.now });
  const id = "sbx-local-laptop";
  expect((await call("PUT", `/v1/sandboxes/${id}`, { name: "laptop", backend: "docker", location: "laptop", state: "running" })).status).toBeLessThan(300);
  const chat = (await call("POST", "/v1/sessions", { harness: "omp", backend: "docker", sandboxId: id })).body.session;
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });

  time.forward(1000);
  expect(await service.retireIdle()).toEqual([]);
  expect(await cloud.list()).toEqual([]);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("running");
});

test("roll: new compute on the current image keeps the work; hold and allow set the record; no checkpoint refuses", async () => {
  const { link, cloud, call, sessions } = await setup();
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  const chat = ((await call("GET", "/v1/sessions")).body.sessions as any[]).find((s) => s.mode === "chat");
  const [before] = await cloud.list();

  expect((await call("POST", `/v1/sandboxes/${id}/roll`, {})).status).toBe(409);
  expect((await cloud.list()).length).toBe(1);

  const saved = await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  const runs = link.runs.length;
  const rolled = await call("POST", `/v1/sandboxes/${id}/roll`, {});
  expect(rolled.status).toBe(200);
  expect(rolled.body.checkpoint).toEqual({ id: saved.id, at: saved.at });
  const [after] = await cloud.list();
  expect(after!.placement.generation).toBe(before!.placement.generation);
  expect(after!.placement.ref).not.toBe(before!.placement.ref);
  expect(((await call("GET", "/v1/sandboxes")).body.sandboxes as any[]).find((s) => s.sandboxId === id).state).toBe("running");
  expect(link.runs.length).toBe(runs + 1);

  const held = await call("PUT", `/v1/sandboxes/${id}/roll`, { hold: true });
  expect(held.status).toBe(200);
  // A roll (new compute) keeps the hold.
  await sessions.saveCheckpoint(chat.id, { manifest: EMPTY_MANIFEST, sandboxId: id });
  expect((await call("POST", `/v1/sandboxes/${id}/roll`, {})).status).toBe(200);
  expect(((await call("GET", `/v1/sandboxes/${id}`)).body.sandbox.cloud.holdRoll)).toBe(true);
  const allowed = await call("PUT", `/v1/sandboxes/${id}/roll`, { hold: false });
  expect(allowed.status).toBe(200);
  expect((await call("PUT", `/v1/sandboxes/${id}/roll`, { hold: "yes" })).status).toBe(400);
  expect((await call("PUT", `/v1/sandboxes/nope/roll`, { hold: true })).status).toBe(404);
});

// Sandbox labels, the name and label filters, the deprecated project, and "start fresh".

test("sandbox labels: set at create, changed with PATCH, no sand. key, and the list filters by name and label", async () => {
  const { call } = await setup();
  const made = await call("POST", "/v1/sandboxes", { name: "web", spec: { project: "shop", labels: { team: "core" } } });
  expect(made.status).toBe(201);
  // The deprecated project is the plain label "project".
  expect(made.body.sandbox.labels).toEqual({ team: "core", project: "shop" });
  const id = made.body.sandbox.sandboxId;
  const other = (await call("POST", "/v1/sandboxes", { name: "api", spec: { labels: { team: "core", env: "dev" } } })).body.sandbox.sandboxId;

  expect((await call("POST", "/v1/sandboxes", { name: "x", spec: { labels: { "sand.owner": "me" } } })).status).toBe(400);
  expect((await call("POST", "/v1/sandboxes", { name: "x", spec: { labels: { "Bad Key": "1" } } })).status).toBe(400);

  const patched = await call("PATCH", `/v1/sandboxes/${id}`, { labels: { env: "dev", project: null } });
  expect(patched.status).toBe(200);
  expect(patched.body.sandbox.labels).toEqual({ team: "core", env: "dev" });
  expect((await call("GET", `/v1/sandboxes/${id}`)).body.sandbox.labels).toEqual({ team: "core", env: "dev" });
  expect((await call("PATCH", `/v1/sandboxes/${id}`, { labels: { "sand.owner": "x" } })).status).toBe(400);
  expect((await call("PATCH", `/v1/sandboxes/${id}`, { name: "renamed" })).status).toBe(400);
  expect((await call("PATCH", "/v1/sandboxes/sbx_00000000000000000000", { labels: { a: "b" } })).status).toBe(404);

  const ids = async (query: string) => ((await call("GET", `/v1/sandboxes?${query}`)).body.sandboxes as any[]).map((s) => s.sandboxId).sort();
  expect(await ids("label=team=core")).toEqual([id, other].sort());
  expect(await ids("label=team=core&label=env=dev")).toEqual([id, other].sort());
  expect(await ids("label=env=dev&name=web")).toEqual([id]);
  expect(await ids("name=api")).toEqual([other]);
  expect(await ids("label=env=prod")).toEqual([]);
  expect((await call("GET", "/v1/sandboxes?label=nokey")).status).toBe(400);
  // createdAt is there and stays the same after a change.
  const listed = (await call("GET", "/v1/sandboxes?name=web")).body.sandboxes[0];
  expect(listed.createdAt).toBe(made.body.sandbox.createdAt);
});

test("a record from before labels: the kept spec labels (no sand. key) and the kept project are its labels", async () => {
  const { labelsOfRow } = await import("../src/control/store.ts");
  const cloud = { ref: "r", generation: 1, image: "i", harness: null, spec: { labels: { team: "core", "sand.owner": "u" }, project: "shop" } } as any;
  expect(labelsOfRow(null, cloud)).toEqual({ team: "core", project: "shop" });
  expect(labelsOfRow(undefined, null)).toEqual({});
  expect(labelsOfRow('{"a":"b"}', cloud)).toEqual({ a: "b" });
});

test("start fresh: sandbox.new.from makes a new sandbox with the name and labels of the old one; the old one stays", async () => {
  const { link, call, settled } = await setup();
  const first = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", prompt: "fix the login", sandbox: { new: { labels: { team: "core" } } } });
  expect(first.status).toBe(201);
  await settled();
  expect(link.runs.length).toBe(1);
  const old = first.body.sandbox.sandboxId;
  expect((await call("GET", `/v1/sandboxes/${old}`)).body.sandbox.labels).toEqual({ team: "core" });

  const fresh = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandbox: { new: { from: old } } });
  expect(fresh.status).toBe(201);
  expect(fresh.body.sandbox.name).toBe(first.body.sandbox.name);
  expect(fresh.body.sandbox.sandboxId).not.toBe(old);
  expect(fresh.body.session.id).not.toBe(first.body.session.id);
  await settled();
  expect(((await call("GET", `/v1/sandboxes/${fresh.body.sandbox.sandboxId}`)).body.sandbox?.labels?.team === "core")).toBe(true);
  expect((await call("GET", `/v1/sandboxes/${old}`)).status).toBe(200);

  expect((await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandbox: { new: { from: "sbx_00000000000000000000" } } })).status).toBe(404);
});
