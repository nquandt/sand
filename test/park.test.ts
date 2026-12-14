/**
 * E8a, park on demand (docs/elicitation.md, section 3.5): the converter, the store, and the session API with a fake
 * cloud backend and a fake bridge. A parked prompt stays `processing` with its requests open, the keep-alive and the
 * bridge recovery skip it, and an answer wakes the sandbox and continues the prompt with the answers.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bridge } from "../src/bridge/bridge.ts";
import { OmpChatAdapter } from "../src/bridge/omp.ts";
import { Spool } from "../src/bridge/spool.ts";
import { OmpRpcUiConverter } from "../src/adapters/omp/convert.ts";
import type { AdapterEvent, Item } from "../src/contract/session.ts";
import { BRIDGE_FEATURE_PARK } from "../src/contract/types.ts";
import { DirSessionFiles } from "../src/control/session-files.ts";
import { continuationText, SessionApi, SessionApiError, type SandboxHost } from "../src/control/sessions/api.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore, TerminalSandbox } from "../src/control/sessions/store.ts";
import { FakeBridge } from "./fake-bridge.ts";

const OWNER = "park-owner";
const SANDBOX = "sbx_park";
const ASK: Item = { kind: "tool_call", id: "toolu_1", name: "ask", status: "running", detail: { type: "other", title: "ask" } };
const QUESTION = {
  id: "q1", kind: "question" as const, title: "Which database?", toolCallItemId: "toolu_1",
  questions: [{ id: "q1", text: "Which database?", options: ["postgres", "sqlite"], multiSelect: false }],
};

/** The fields of an answer of the session API that the tests read. */
interface Reply {
  prompt?: { id: string };
  error?: { code: string; message?: string };
  session?: unknown;
  requests?: unknown;
  [key: string]: unknown;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A message of a bridge to the control plane (the tests match its type and fields). */
type Posted = { type: string; promptId?: string; event?: { type: string } };

/** A session API with a fake cloud backend ("azure"): the host records the stops and starts of the sandbox. */
async function rig(options: { via?: string; computer?: string } = {}) {
  const store = await sqliteSessionStore();
  const dir = mkdtempSync(join(tmpdir(), "sand-park-"));
  const sandbox: TerminalSandbox = {
    sandboxId: SANDBOX, name: "task1", backend: options.computer ? "docker" : "azure", state: "running", harness: "omp",
    ...(options.via ? { via: options.via } : {}), ...(options.computer ? { computer: options.computer } : {}),
  };
  const audits: { action: string; detail: Record<string, unknown> }[] = [];
  const api = new SessionApi(store, {
    heartbeatMs: 50, recoveryIntervalMs: 60 * 60_000, files: new DirSessionFiles(dir), sandboxes: async () => [sandbox],
    audit: async (entry) => void audits.push(entry),
  });
  const bridges: FakeBridge[] = [];
  cleanups.push(async () => {
    api.stopRecovery();
    for (const bridge of bridges) bridge.disconnect();
    await store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = await store.createSession({
    ownerUserId: OWNER, tenantId: "t", title: "park", harness: "omp", backend: "azure", mode: "chat", source: "bridge", status: "idle",
    currentSandboxId: SANDBOX, ...(options.via ? { via: options.via } : {}),
  });
  const stops: string[] = [];
  const starts: string[] = [];
  // The park stops the sandbox in the background: a test waits on this hook, not on a clock.
  const stopWaiters: { count: number; wake: () => void }[] = [];
  const stopped = (count = 1): Promise<void> =>
    stops.length >= count ? Promise.resolve() : new Promise((wake) => stopWaiters.push({ count, wake }));
  /** What a start of the sandbox does (the prepare starts the bridge). */
  let onStart: () => Promise<void> = async () => {};
  const host: SandboxHost = {
    cloudBackend: "azure",
    cloneProblem: () => null,
    newSandbox: async () => {
      throw new Error("not in this test");
    },
    startSandbox: async (id) => {
      starts.push(id);
      sandbox.state = "running";
      await onStart();
    },
    stopSandbox: async (id) => {
      stops.push(id);
      sandbox.state = "stopped";
      for (const waiter of stopWaiters.filter((entry) => stops.length >= entry.count)) {
        stopWaiters.splice(stopWaiters.indexOf(waiter), 1);
        waiter.wake();
      }
    },
  };
  // The messages of each bridge: a test waits for the next one that matches, after the control plane took it.
  const postWatchers: { match: (message: Posted) => boolean; wake: () => void }[] = [];
  const posted = (match: (message: Posted) => boolean): Promise<void> => new Promise((wake) => postWatchers.push({ match, wake }));
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const parts = url.pathname.split("/").filter(Boolean);
    try {
      if (parts[0] === "bridge") {
        const sent = request.method === "POST" ? ((await request.clone().json()) as { messages?: Posted[] }).messages ?? [] : [];
        const response = await api.bridge(request, parts, SANDBOX, OWNER);
        if (response.status === 200) {
          for (const watcher of postWatchers.filter((entry) => sent.some(entry.match))) {
            postWatchers.splice(postWatchers.indexOf(watcher), 1);
            watcher.wake();
          }
        }
        return response;
      }
      return (await api.client(request, url, parts, { id: OWNER, tenant: "t" }, host)) ?? Response.json({ error: { code: "not_found" } }, { status: 404 });
    } catch (error) {
      if (error instanceof SessionApiError) return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
      throw error;
    }
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new Request(`http://control.test${path}`, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    // The JSON of the session API in a test: the asserts check its shape.
    return { status: response.status, body: (await response.json()) as Reply };
  };
  const connect = async (bridge: FakeBridge, park: boolean | string[]) => {
    if (park) bridge.helloExtra = { features: park === true ? [BRIDGE_FEATURE_PARK] : park };
    bridge.stopOnShutdown = true;
    bridges.push(bridge);
    await bridge.connect();
    return bridge;
  };
  /** A connected bridge, and a prompt whose `ask` call waits for the question `q1`. */
  const waiting = async (park: boolean | string[] = true, events: AdapterEvent[] = [{ type: "item.upsert", item: ASK }, { type: "request.opened", request: QUESTION }]) => {
    const bridge = new FakeBridge(fetch, session.id, "token");
    bridge.manual = true;
    await connect(bridge, park);
    const reached = bridge.handled((command) => command.type === "prompt.start");
    const sent = await call("POST", `/v1/sessions/${session.id}/prompts`, { clientRequestId: crypto.randomUUID(), content: "migrate the tables" });
    const promptId = sent.body.prompt!.id;
    await reached;
    expect(bridge.activePrompt).toBe(promptId);
    await bridge.emit([{ type: "turn.started", turnId: `turn_${promptId}`, origin: "prompt", promptId }, ...events], promptId);
    return { bridge, promptId };
  };
  return {
    store, api, id: session.id, call, connect, waiting, stops, starts, audits, sandbox, fetch, dir, bridges, stopped, posted,
    /** Resolves when the control plane took the end of the turn of a prompt. */
    completed: (promptId: string) => posted((message) => message.event?.type === "turn.completed" && message.promptId === promptId),
    setOnStart: (run: () => Promise<void>) => (onStart = run),
  };
}

const FAKE_OMP = ["bun", join(import.meta.dir, "fake-omp.ts")];

test("sand-bridge with omp: park checkpoints while the ask call runs, stops omp; the answer continues in a new omp process", async () => {
  const r = await rig();
  const folder = mkdtempSync(join(tmpdir(), "sand-park-bridge-"));
  const log = join(folder, "omp.log");
  const checkpoints: { omp: boolean; running: string[] }[] = [];
  const runs: { bridge: Bridge; adapter: OmpChatAdapter; running: Promise<void> }[] = [];
  cleanups.push(async () => {
    for (const run of runs) {
      run.bridge.stop();
      await run.adapter.stop();
      await run.running.catch(() => {});
    }
    rmSync(folder, { recursive: true, force: true });
  });
  // The sandbox disk: the spool stays between the stop and the start, as on a stopped Azure sandbox.
  const start = async () => {
    const connected = r.posted((message) => message.type === "hello");
    const spool = Spool.open(join(folder, "spool"));
    let adapter!: OmpChatAdapter;
    const bridge = new Bridge({
      baseUrl: "http://control.test", token: "token", sessionId: r.id, spool, fetch: r.fetch, log: () => {}, retryMs: [50, 200],
      checkpointer: {
        enabled: true, busy: false, lastAt: 0,
        run: async () => {
          checkpoints.push({ omp: adapter.running(), running: (await r.store.runningItems(r.id)).map((item) => item.id) });
          return { id: `ckp_${checkpoints.length}`, at: new Date().toISOString() };
        },
      },
    });
    adapter = new OmpChatAdapter(bridge, {
      command: FAKE_OMP, cwd: folder, env: { ...process.env, SAND_FAKE_OMP_LOG: log }, process: spool.process + 1, draftMs: 20, log: () => {},
      harnessSettings: () => bridge.getHarnessSettings(), stateDir: folder,
    });
    bridge.adapter = adapter;
    await adapter.start({ resume: spool.native });
    spool.process = adapter.processNumber;
    runs.push({ bridge, adapter, running: bridge.run() });
    await connected;
    expect((await r.call("GET", `/v1/sessions/${r.id}`)).body.bridge).toBe(true);
  };
  await start();
  const asked = r.posted((message) => message.event?.type === "request.opened");
  const sent = await r.call("POST", `/v1/sessions/${r.id}/prompts`, { clientRequestId: "prompt-0001", content: "ask a question" });
  const promptId = sent.body.prompt!.id;
  await asked;
  expect(await r.store.openRequests(r.id)).toHaveLength(1);
  const request = (await r.store.openRequests(r.id))[0]!.request;

  const parked = await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" });
  expect(parked).toMatchObject({ status: 200, body: { parked: true, promptId, requestIds: [request.id], checkpointId: null } });
  // The checkpoint ran before the stop of omp, while the linked `ask` call ran.
  expect(checkpoints).toEqual([{ omp: true, running: [request.toolCallItemId!] }]);
  await r.stopped();
  await runs[0]!.running;
  expect(runs[0]!.adapter.running()).toBe(false);
  const types = (await r.store.eventsAfter(r.id, 0)).map((event) => event.type);
  expect(types).toContain("turn.parked");
  expect(types).not.toContain("turn.failed");
  expect(types).not.toContain("runtime.exited");
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("processing");
  // The stop of omp did not end the question: the request stays open and its `ask` call `running`.
  expect(await r.store.listRequests(r.id)).toMatchObject([{ id: request.id, status: "open" }]);
  expect((await r.store.item(r.id, request.toolCallItemId!))?.item).toMatchObject({ status: "running" });

  r.setOnStart(start);
  const continued = r.completed(promptId);
  await r.call("POST", `/v1/sessions/${r.id}/requests/${request.id}`, { clientRequestId: "answer-0001", resolution: { type: "answer", values: [["Blue"]] } });
  await continued;
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("completed");
  const prompts = readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { prompt?: string; argv?: string[] });
  expect(prompts.filter((line) => line.argv)).toHaveLength(2);
  // The new omp resumed the native session, and got the continuation with the answer, not the first text again.
  expect(prompts.filter((line) => line.argv)[1]!.argv).toContain("--resume");
  expect(prompts.filter((line) => line.prompt).map((line) => line.prompt!.split("\n")[0])).toEqual([
    "ask a question", expect.stringMatching(/^\[sand\] This sandbox was suspended/),
  ]);
  const answer = (await r.store.items(r.id)).map((entry) => entry.item).find((item) => item.kind === "assistant_message" && item.text.startsWith("continued:"));
  expect(answer).toMatchObject({ text: `continued: {"Which color?":"Blue"}` });
}, 20_000);

test("converter: a park keeps the requests open, sends turn.parked and no failure; an unknown request refuses the park", () => {
  const converter = new OmpRpcUiConverter();
  converter.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "pick" });
  converter.push({ type: "agent_start" });
  converter.push({ type: "tool_execution_start", toolCallId: "toolu_1", toolName: "ask", args: { question: "Which?" } });
  const opened = converter.push({ type: "extension_ui_request", id: "ui_1", method: "select", title: "Which?", options: ["A", "B"] });
  expect(opened).toContainEqual(expect.objectContaining({ type: "request.opened", request: expect.objectContaining({ id: "ui_1", toolCallItemId: "toolu_1" }) }));
  expect(() => converter.park(["ui_2"])).toThrow("not open");
  converter.push({ type: "tool_execution_start", toolCallId: "toolu_9", toolName: "bash", args: { command: "make" } });
  expect(() => converter.park(["ui_1"])).toThrow("toolu_9 still run");
  converter.push({ type: "tool_execution_end", toolCallId: "toolu_9", toolName: "bash", isError: false, result: { content: [] } });
  converter.park(["ui_1"]);
  const events = converter.processExited(0);
  expect(events).toEqual([{ type: "turn.parked", turnId: "proc1/c1", requestIds: ["ui_1"] }]);
  // The next exit of a later process is a failure again.
  converter.newProcess();
  converter.noteCommand({ type: "prompt", commandId: "c2", promptId: "p1", text: "continue" });
  converter.push({ type: "agent_start" });
  expect(converter.processExited(1).map((event) => event.type)).toEqual(["turn.failed", "runtime.exited"]);
});

/** What omp 18.22.2 sends at the end of its standard input while an `ask` dialog waits (recorded with a fake model). */
const OMP_DISCONNECT = (requestId: string, toolCallId: string) => {
  const result = { content: [{ type: "text", text: "RPC client disconnected before extension UI response completed" }], details: {} };
  const aborted = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Request was aborted" };
  return [
    { type: "extension_ui_request", id: "w2", method: "setWidget", widgetKey: "autoresearch" },
    { type: "tool_execution_end", toolCallId, toolName: "ask", result, isError: true },
    { type: "message_start", messageId: "msg-3", message: { role: "toolResult", toolCallId, toolName: "ask", ...result, isError: true } },
    { type: "message_end", messageId: "msg-3", message: { role: "toolResult", toolCallId, toolName: "ask", ...result, isError: true } },
    { type: "extension_ui_request", id: "c3", method: "cancel", targetId: requestId },
    { type: "turn_end" },
    { type: "turn_start" },
    { type: "message_start", messageId: "msg-4", message: aborted },
    { type: "message_end", messageId: "msg-4", message: aborted },
    { type: "turn_end", message: aborted },
  ];
};

test("converter: what omp sends while it stops for the park (the failed ask call, cancel, an aborted turn) does not close the question", () => {
  const converter = new OmpRpcUiConverter();
  converter.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "pick" });
  converter.push({ type: "agent_start" });
  const call = { type: "toolCall", id: "toolu_ask1", name: "ask", arguments: { html: "<form></form>" } };
  converter.push({ type: "message_update", messageId: "msg-2", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call } });
  converter.push({ type: "message_end", messageId: "msg-2", message: { role: "assistant", content: [call], stopReason: "toolUse" } });
  // omp 18.22.2: the dialog request comes before `tool_execution_start`.
  converter.push({ type: "extension_ui_request", id: "ui_1", method: "select", title: "Database", options: ["Postgres", "SQLite", "Other (type your own)"], initialIndex: 0, selectionMarker: "radio" });
  converter.push({ type: "tool_execution_start", toolCallId: "toolu_ask1", toolName: "ask", args: call.arguments });
  expect(converter.uiRequest("ui_1")).toBeDefined();
  converter.park(["ui_1"]);
  converter.stopForPark();
  expect(OMP_DISCONNECT("ui_1", "toolu_ask1").flatMap((message) => converter.push(message))).toEqual([]);
  expect(converter.processExited(0)).toEqual([{ type: "turn.parked", turnId: "proc1/c1", requestIds: ["ui_1"] }]);
  // A line of the old process that is read after its exit is dropped too; the next process is converted again.
  expect(converter.push({ type: "extension_ui_request", id: "c4", method: "cancel", targetId: "ui_1" })).toEqual([]);
  converter.newProcess();
  converter.noteCommand({ type: "prompt", commandId: "c2", promptId: "p1", text: "continue" });
  expect(converter.push({ type: "agent_start" }).map((event) => event.type)).toEqual(["turn.started"]);
});

test("converter: a cancel of omp before the stop for the park still closes the request, and the park is refused", () => {
  const converter = new OmpRpcUiConverter();
  converter.noteCommand({ type: "prompt", commandId: "c1", promptId: "p1", text: "pick" });
  converter.push({ type: "agent_start" });
  converter.push({ type: "extension_ui_request", id: "ui_1", method: "select", title: "Which?", options: ["A", "B"] });
  converter.park(["ui_1"]);
  // The checkpoint runs; the dialog of omp ends meanwhile (for example its timeout).
  expect(converter.push({ type: "extension_ui_request", id: "c2", method: "cancel", targetId: "ui_1" })).toEqual([{ type: "request.closed", requestId: "ui_1", outcome: "canceled" }]);
  expect(() => converter.park(["ui_1"])).toThrow("not open");
});

test("continuation: the answers by question text, the ask call, and who answered", () => {
  const text = continuationText([{ request: QUESTION, resolution: { type: "answer", values: [["postgres"]] }, via: null }]);
  expect(text).toContain("Your `ask` call toolu_1 shows \"outcome unknown\"");
  expect(text).toContain("The answer of the owner is:\n{\"Which database?\":\"postgres\"}\n");
  expect(text).toEndWith("Do not ask the same question again.");
  const form = continuationText([{ request: { ...QUESTION, toolCallItemId: undefined }, resolution: { type: "answer", values: [], fields: { db: "sqlite", envs: ["dev", "test"] } }, via: "app" }]);
  expect(form).toContain("The answer of the caller is:\n{\"db\":\"sqlite\",\"envs\":[\"dev\",\"test\"]}");
});

test("park → answer → wake → continuation: the prompt stays processing while parked and completes after the answer", async () => {
  const r = await rig();
  const { bridge, promptId } = await r.waiting();
  const parked = await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" });
  expect(parked).toMatchObject({ status: 200, body: { parked: true, promptId, requestIds: ["q1"] } });
  expect(bridge.commands.filter((command) => command.type === "park")).toMatchObject([{ requestIds: ["q1"] }]);
  await r.stopped();
  expect(bridge.commands).toContainEqual(expect.objectContaining({ type: "shutdown", reason: "park" }));

  // The parked state: the prompt stays processing, the request stays open, the session is paused with attention input.
  const wait = await r.call("GET", `/v1/sessions/${r.id}/prompts/${promptId}/wait?timeout=0`);
  expect(wait.body).toMatchObject({ status: "running", needsInput: true, parked: true, sessionStatus: "paused", requests: [{ id: "q1", status: "open" }] });
  const snapshot = await r.call("GET", `/v1/sessions/${r.id}`);
  expect(snapshot.body.session).toMatchObject({ status: "paused", attention: "input", parked: { promptId } });
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("processing");
  // The keep-alive and the bridge recovery skip a parked session.
  expect(await r.store.activeCloudSandboxes("azure")).toEqual([]);
  expect(await r.store.processingSessionIds()).toEqual([]);
  const types = (await r.store.eventsAfter(r.id, 0)).map((event) => event.type);
  expect(types.slice(types.indexOf("turn.parked"))).toContain("session.parked");
  expect(types).not.toContain("turn.failed");
  expect(r.audits).toMatchObject([{ action: "session.park", detail: { sessionId: r.id, promptId, automatic: false } }]);
  // A second park with the same client request ID gets the same answer; a new one: the session is parked.
  expect((await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" })).body).toEqual(parked.body);
  expect((await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0002" })).body.error?.code).toBe("parked");

  // The answer is stored, not delivered; it starts the sandbox, and the new bridge (a new omp process) gets the continuation.
  let resumed: FakeBridge | undefined;
  r.setOnStart(async () => {
    const next = FakeBridge.restart(bridge, r.fetch, "token");
    next.processNumber++;
    next.manual = false;
    resumed = await r.connect(next, true);
  });
  const continued = r.completed(promptId);
  const answer = await r.call("POST", `/v1/sessions/${r.id}/requests/q1`, { clientRequestId: "answer-0001", resolution: { type: "answer", values: [["postgres"]] } });
  expect(answer.body).toMatchObject({ resolved: "q1", delivered: false, parked: true });
  await continued;
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("completed");
  expect(r.starts).toEqual([SANDBOX]);
  const continuations = resumed!.commands.filter((command) => command.type === "prompt.resume");
  expect(continuations).toHaveLength(1);
  expect(continuations[0]).toMatchObject({ promptId });
  expect((continuations[0] as { content: string }).content).toContain("{\"Which database?\":\"postgres\"}");
  // The first text of the prompt never runs again, and the old bridge never got the answer.
  expect(resumed!.commands.filter((command) => command.type === "prompt.start")).toEqual([]);
  expect([...bridge.commands, ...resumed!.commands].filter((command) => command.type === "request.resolve")).toEqual([]);
  const done = await r.call("GET", `/v1/sessions/${r.id}`);
  expect(done.body.session).toMatchObject({ status: "idle", parked: null });
  expect((await r.store.item(r.id, "toolu_1"))?.item).toMatchObject({ status: "canceled", error: expect.stringContaining("parked") });
  expect(await r.store.parkOf(r.id)).toBeNull();
});

test("a sandbox on a computer of the local agent parks: the stop goes to the agent, and the answer starts it again", async () => {
  const r = await rig({ computer: "cmp_0123456789abcdef0123" });
  const { bridge, promptId } = await r.waiting();
  const parked = await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" });
  expect(parked).toMatchObject({ status: 200, body: { parked: true, promptId } });
  await r.stopped();
  r.setOnStart(async () => {
    const next = FakeBridge.restart(bridge, r.fetch, "token");
    next.processNumber++;
    next.manual = false;
    await r.connect(next, true);
  });
  const continued = r.completed(promptId);
  await r.call("POST", `/v1/sessions/${r.id}/requests/q1`, { clientRequestId: "answer-0001", resolution: { type: "answer", values: [["postgres"]] } });
  await continued;
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("completed");
  expect(r.starts).toEqual([SANDBOX]);
});

test("a failed park: the turn goes on, and an answer that came during the try reaches the running harness", async () => {
  const r = await rig();
  const { bridge } = await r.waiting();
  const gate = Promise.withResolvers<void>();
  bridge.parkGate = gate.promise;
  bridge.parkRefusal = "the checkpoint failed";
  const reached = bridge.received((command) => command.type === "park");
  const delivered = bridge.received((command) => command.type === "request.resolve");
  const parking = r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" });
  await reached;
  const answer = await r.call("POST", `/v1/sessions/${r.id}/requests/q1`, { clientRequestId: "answer-0001", resolution: { type: "answer", values: [["sqlite"]] } });
  expect(answer.body).toMatchObject({ resolved: "q1", delivered: false, parked: true });
  gate.resolve();
  expect(await parking).toMatchObject({ status: 409, body: { error: { code: "park_failed", message: expect.stringContaining("the checkpoint failed") } } });
  await delivered;
  expect(bridge.commands.filter((command) => command.type === "request.resolve")).toMatchObject([{ requestId: "q1", resolution: { type: "answer", values: [["sqlite"]] } }]);
  expect(r.stops).toEqual([]);
  expect(await r.store.parkOf(r.id)).toBeNull();
});

test("an old bridge (no park feature, or the `park` of 0.33.0 that let omp cancel the requests) is never parked", async () => {
  for (const features of [false, ["park"]]) {
    const r = await rig();
    const { bridge, promptId } = await r.waiting(features);
    const refused = await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-old-bridge" });
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "park_unsupported" } } });
    expect(bridge.commands.some((command) => command.type === "park")).toBe(false);
    expect(r.stops).toEqual([]);
    expect((await r.call("GET", `/v1/sessions/${r.id}`)).body.session).toMatchObject({ status: "running", parked: null });
    expect((await r.store.prompt(r.id, promptId))?.status).toBe("processing");
  }
});

test("a parked request that was canceled, not answered, ends the prompt: no continuation without an answer", async () => {
  const r = await rig();
  const { bridge, promptId } = await r.waiting();
  // The harness closed the question as it stopped (as omp did with the bridge of 0.33.0).
  bridge.parkStopEvents = [{ type: "request.closed", requestId: "q1", outcome: "canceled" }];
  const parked = await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" });
  expect(parked).toMatchObject({ status: 200, body: { parked: false, canceled: true, promptId, requestIds: ["q1"] } });
  expect(parked.body.resumed).toBeUndefined();
  expect(bridge.commands.filter((command) => command.type === "prompt.resume" || command.type === "shutdown")).toEqual([]);
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("canceled");
  expect(await r.store.parkOf(r.id)).toBeNull();
  expect(r.stops).toEqual([]);
  const notices = (await r.store.items(r.id)).map((entry) => entry.item).filter((item) => item.kind === "notice");
  expect(notices).toContainEqual(expect.objectContaining({ text: expect.stringContaining("was canceled, not answered") }));
  expect((await r.call("GET", `/v1/sessions/${r.id}`)).body.session).toMatchObject({ parked: null });
});

test("a park needs only questions and no other running work", async () => {
  const approval = await rig();
  await approval.waiting(true, [{ type: "request.opened", request: { id: "a1", kind: "permission", title: "Allow tool: bash" } }]);
  expect((await approval.call("POST", `/v1/sessions/${approval.id}/park`, { clientRequestId: "park-0001" })).body.error?.code).toBe("not_waiting");

  const busy = await rig();
  const shell: Item = { kind: "tool_call", id: "toolu_2", name: "bash", status: "running", detail: { type: "shell", command: "make" } };
  await busy.waiting(true, [{ type: "item.upsert", item: ASK }, { type: "item.upsert", item: shell }, { type: "request.opened", request: QUESTION }]);
  const refused = await busy.call("POST", `/v1/sessions/${busy.id}/park`, { clientRequestId: "park-0001" });
  expect(refused).toMatchObject({ status: 409, body: { error: { code: "busy", message: expect.stringContaining("toolu_2") } } });
});

test("an interrupt of a parked prompt ends the prompt and the park; it does not wake the sandbox", async () => {
  const r = await rig();
  const { promptId } = await r.waiting();
  expect((await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" })).status).toBe(200);
  await r.stopped();
  const interrupted = await r.call("POST", `/v1/sessions/${r.id}/interrupt`, { clientRequestId: "stop-0001" });
  expect(interrupted.body).toMatchObject({ interrupted: true, reason: "parked" });
  expect((await r.store.prompt(r.id, promptId))?.status).toBe("canceled");
  expect(await r.store.parkOf(r.id)).toBeNull();
  expect((await r.call("GET", `/v1/sessions/${r.id}/requests`)).body.requests).toMatchObject([{ id: "q1", status: "canceled" }]);
  expect(r.starts).toEqual([]);
});

test("the feed of a service gets session.parked (with include=requests), not session.stopped", async () => {
  const r = await rig({ via: "app-park" });
  await r.waiting();
  expect((await r.call("POST", `/v1/sessions/${r.id}/park`, { clientRequestId: "park-0001" })).status).toBe(200);
  const withRequests = await r.store.serviceEventsAfter("app-park", 0, {}, undefined, { requests: true });
  const types = withRequests.events.map((event) => event.type);
  expect(types).toContain("session.parked");
  expect(types).not.toContain("session.stopped");
  expect(withRequests.events.find((event) => event.type === "session.parked")).toMatchObject({ status: "paused", promptId: expect.any(String) });
  expect((await r.store.serviceEventsAfter("app-park", 0, {})).events.map((event) => event.type)).not.toContain("session.parked");
});

test("a store with a parked prompt: a new harness process does not end it", async () => {
  const store: SessionStore = await sqliteSessionStore();
  cleanups.push(() => store.db.close());
  const session = await store.createSession({ ownerUserId: OWNER, tenantId: "t", title: "s", harness: "omp", backend: "azure", mode: "chat", source: "bridge", status: "idle", currentSandboxId: SANDBOX });
  const { prompt } = await store.queuePrompt(session.id, { clientRequestId: "prompt-0001", content: "x", intent: "queue", author: OWNER });
  await store.startNextPrompt(session.id);
  await store.append(session.id, [
    { type: "turn.started", actor: "bridge", promptId: prompt.id, data: { type: "turn.started", turnId: "t1", origin: "prompt", promptId: prompt.id } },
    { type: "request.opened", actor: "bridge", promptId: prompt.id, data: { type: "request.opened", request: QUESTION } },
    { type: "turn.parked", actor: "bridge", promptId: prompt.id, data: { type: "turn.parked", turnId: "t1", requestIds: ["q1"] } },
    // The harness of a woken sandbox can stop before the continuation: the parked prompt waits on.
    { type: "runtime.exited", actor: "bridge", data: { type: "runtime.exited", code: 1 } },
  ]);
  expect((await store.prompt(session.id, prompt.id))?.status).toBe("processing");
  expect(await store.listRequests(session.id, { status: "open" })).toHaveLength(1);
  expect((await store.sessionById(session.id))).toMatchObject({ status: "paused", parked: { promptId: prompt.id } });
});
