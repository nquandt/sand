import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getBundledModels } from "@oh-my-pi/pi-catalog";
import type { BridgeDown } from "../src/contract/session.ts";
import { OmpGateway } from "../src/control/gateway.ts";
import { OmpProvider } from "../src/control/providers/omp.ts";
import { sessionLimitSettings } from "../src/control/serve.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import type { SessionApiOptions } from "../src/control/sessions/api.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore, type User } from "../src/control/store.ts";

// S5 (docs/control-plane.md, "Session deadline and turn limit"). One fake clock for the store and the API, and a
// fake timer: the test moves the clock and runs the check itself. No sleep, no network.

// The OMP library writes its logs below the home directory. Keep the test out of the real one.
const home = mkdtempSync(join(tmpdir(), "sand-limits-"));
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeAll(() => {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
});
afterAll(() => {
  process.env.HOME = saved.HOME;
  process.env.USERPROFILE = saved.USERPROFILE;
});

const START = Date.parse("2026-03-01T10:00:00.000Z");
const TEN_YEARS = 10 * 365 * 24 * 60 * 60 * 1000;
const SERVICE = "33333333-3333-3333-3333-333333333333";
const users: Record<string, User> = {
  "entra-alice": { id: "alice", tenant: "t", login: "alice" },
  "entra-bob": { id: "bob", tenant: "t", login: "bob" },
};

describe("session deadline and turn limit", () => {
  let clock: number;
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  /** The timers that the API set: the last one is the current one (a new timer cancels the old one). */
  let timers: { delayMs: number; canceled: boolean }[];
  /** The model requests that reached the fake provider. */
  let modelCalls: number;

  const makeService = (options: SessionApiOptions = {}) =>
    AesSealer.fromBase64(AesSealer.newKey()).then((sealer) => new ControlPlane({
      store,
      sessions,
      verifier: { verify: async (token) => users[token] ?? Promise.reject(new Error("unknown")) },
      allowedUsers: new Set(["alice", "bob"]),
      sealer,
      now: () => new Date(clock),
      providers: [new OmpProvider("github-copilot")],
      gateway: new OmpGateway({ fetch: provider as typeof fetch }),
      sessionLimits: { maxTimeoutSeconds: 3600, maxTurns: 10 },
      sessionStreams: {
        now: () => clock,
        limitTimer: (delayMs) => {
          const timer = { delayMs, canceled: false };
          timers.push(timer);
          return () => (timer.canceled = true);
        },
        ...options,
      },
    }));

  /** A fake model provider in the OpenAI chat format. */
  const provider = async (...args: Parameters<typeof fetch>) => {
    const request = new Request(args[0] as string, args[1]);
    if (request.url.includes("/chat/completions")) modelCalls++;
    const chunk = (delta: object, finish: string | null) =>
      `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    return new Response(chunk({ role: "assistant", content: "hello" }, null) + chunk({}, "stop") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  };

  const call = async (method: string, path: string, token = "entra-alice", body?: unknown) => {
    const response = await service.fetch(
      new Request(`http://control.test${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };

  /** A chat session of Alice with limits, on a sandbox, with a fake bridge channel that records its commands. */
  const limited = async (limits: Record<string, unknown>, bridge = true) => {
    const made = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", title: "t", limits });
    expect(made.status).toBe(201);
    const id = made.body.session.id as string;
    const sandboxId = `sbx-${id}`;
    // A service session: the service events go to its feed.
    await sessions.db.run("UPDATE sessions SET via = ? WHERE id = ?", SERVICE, id);
    await sessions.setRuntime(id, { currentSandboxId: sandboxId, status: "idle" });
    const sent: BridgeDown[] = [];
    if (bridge) service.sessions!.hub.attachBridge(id, { send: (message) => (sent.push(message), true), close() {} });
    return { id, sandboxId, sent, made: made.body.session };
  };

  const prompt = (id: string, content: string) => call("POST", `/v1/sessions/${id}/prompts`, "entra-alice", { clientRequestId: crypto.randomUUID(), content });

  const serviceEvents = async () =>
    (await sessions.serviceEventsAfter(SERVICE, 0, {})).events.map((event) => [event.type, event.promptId ?? null, event.errorCode ?? null]);

  const audits = async () => (await store.listAudit(100)).filter((entry) => entry.action === "session.ended");

  const login = async () => {
    const login = { refresh: "refresh-alice", access: "access-alice", expires: Date.now() + TEN_YEARS };
    expect((await call("PUT", "/v1/logins/github-copilot", "entra-alice", { login })).status).toBe(200);
  };

  const sandboxToken = async (sandboxId: string) => (await call("POST", `/v1/sandboxes/${sandboxId}/token`)).body.token as string;

  const model = () => getBundledModels("github-copilot").find((entry) => entry.api === "openai-completions")!.id;
  const ask = (token: string) =>
    service.fetch(new Request("http://control.test/gateway/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ model: model(), messages: [{ role: "user", content: "hi" }] }),
    }));

  beforeEach(async () => {
    clock = START;
    timers = [];
    modelCalls = 0;
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    sessions.now = () => new Date(clock).toISOString();
    service = await makeService();
    await service.sessions!.limitsStarted;
  });

  afterEach(() => {
    service.sessions?.stopRecovery();
  });

  test("the create call stores an absolute deadline and the turn limit; the session shows them", async () => {
    const { id, made } = await limited({ timeoutSeconds: 600, maxTurns: 5 });
    const deadlineAt = new Date(START + 600_000).toISOString();
    expect(made.limits).toEqual({ deadlineAt, maxTurns: 5, turns: 0 });
    expect(made.ended).toBeNull();
    // The timer waits for the deadline.
    expect(timers.at(-1)).toEqual({ delayMs: 600_000, canceled: false });
    expect((await call("GET", `/v1/sessions/${id}`)).body.session.limits).toEqual({ deadlineAt, maxTurns: 5, turns: 0 });
    // A session with no limits has none, and gets none.
    const plain = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker" });
    expect(plain.body.session).toMatchObject({ limits: null, ended: null });
    // Only the deadline: no turn limit.
    expect((await limited({ timeoutSeconds: 60 })).made.limits).toEqual({ deadlineAt: new Date(START + 60_000).toISOString(), maxTurns: null, turns: 0 });
    // The earlier deadline now sets the timer.
    expect(timers.at(-1)).toEqual({ delayMs: 60_000, canceled: false });
  });

  test("validation: a bad value or a value over the maximum of the deployment is 400", async () => {
    const bad = [
      { timeoutSeconds: 0 },
      { timeoutSeconds: -5 },
      { timeoutSeconds: 1.5 },
      { timeoutSeconds: "60" },
      { maxTurns: 0 },
      { maxTurns: 2.5 },
      { timeoutSeconds: 3601 },
      { maxTurns: 11 },
      { deadline: "2026-03-01T11:00:00Z" },
    ];
    for (const limits of bad) {
      const made = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", limits });
      expect([limits, made.status, made.body.error?.code]).toEqual([limits, 400, "invalid"]);
    }
    // At the maximum: allowed.
    expect((await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", limits: { timeoutSeconds: 3600, maxTurns: 10 } })).status).toBe(201);
    // A terminal session has no agent turn.
    const terminal = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", mode: "terminal", limits: { maxTurns: 3 } });
    expect(terminal.status).toBe(400);
    expect(terminal.body.error.message).toContain("only to a chat session");
  });

  test("the deployment settings: defaults, bounds, and a bad value stops the start", () => {
    expect(sessionLimitSettings({})).toEqual({});
    expect(sessionLimitSettings({ SAND_SESSION_MAX_TIMEOUT_SECONDS: "7200", SAND_SESSION_MAX_TURNS: "50" })).toEqual({ maxTimeoutSeconds: 7200, maxTurns: 50 });
    for (const env of [
      { SAND_SESSION_MAX_TIMEOUT_SECONDS: "59" },
      { SAND_SESSION_MAX_TIMEOUT_SECONDS: "2592001" },
      { SAND_SESSION_MAX_TIMEOUT_SECONDS: "1e4" },
      { SAND_SESSION_MAX_TURNS: "0" },
      { SAND_SESSION_MAX_TURNS: "100001" },
      { SAND_SESSION_MAX_TURNS: "ten" },
    ]) {
      expect(() => sessionLimitSettings(env)).toThrow(/must be a whole number/);
    }
  });

  test("the deadline mid-turn: interrupt, ended and archived, prompts canceled, audit, events", async () => {
    const { id, sandboxId, sent } = await limited({ timeoutSeconds: 120 });
    const live: { kind: string; status?: string }[] = [];
    const unsubscribe = service.sessions!.hub.onSession(id, (signal) => live.push(signal as { kind: string; status?: string }));
    const running = await prompt(id, "a long task");
    expect(running.status).toBe(202);
    const runningId = running.body.prompt.id as string;
    expect(sent.map((command) => command.type)).toEqual(["prompt.start"]);
    const queued = (await prompt(id, "the next task")).body.prompt.id as string;

    // Before the deadline: nothing.
    clock = START + 119_000;
    await service.sessions!.enforceLimits();
    expect((await call("GET", `/v1/sessions/${id}`)).body.session.ended).toBeNull();

    clock = START + 120_000;
    await service.sessions!.enforceLimits();
    // The running turn gets the interrupt.
    expect(sent.map((command) => command.type)).toEqual(["prompt.start", "turn.interrupt"]);
    const snapshot = (await call("GET", `/v1/sessions/${id}`)).body;
    expect(snapshot.session).toMatchObject({
      status: "archived",
      ended: { reason: "deadline", at: new Date(START + 120_000).toISOString() },
      limits: { deadlineAt: new Date(START + 120_000).toISOString(), maxTurns: null, turns: 0 },
    });
    expect(snapshot.items.some((entry: any) => entry.item.kind === "notice" && entry.item.text.includes("reached its deadline"))).toBe(true);
    // The running prompt is interrupted with the reason; the queued prompt is canceled.
    const waitRunning = await call("GET", `/v1/sessions/${id}/prompts/${runningId}/wait?timeout=0`);
    expect(waitRunning.body).toMatchObject({ status: "interrupted", prompt: { status: "canceled", error: "deadline" } });
    const waitQueued = await call("GET", `/v1/sessions/${id}/prompts/${queued}/wait?timeout=0`);
    expect(waitQueued.body).toMatchObject({ prompt: { status: "canceled", error: "deadline" } });

    // The log has the end, after the cancel of the turn.
    const log = await sessions.eventsAfter(id, 0);
    const ended = log.find((event) => event.type === "session.ended")!;
    expect(ended.data).toMatchObject({ reason: "deadline", turns: 0 });
    expect(log.findIndex((event) => event.type === "turn.canceled")).toBeLessThan(log.indexOf(ended));

    // The service feed: the interrupt and the end, each with the reason as the error code.
    const feed = await serviceEvents();
    expect(feed).toContainEqual(["prompt.interrupted", runningId, "deadline"]);
    expect(feed).toContainEqual(["prompt.canceled", queued, null]);
    expect(feed.at(-1)).toEqual(["session.ended", null, "deadline"]);
    expect(feed.some(([type]) => type === "session.deleted")).toBe(false);

    // The audit record.
    expect(await audits()).toEqual([
      expect.objectContaining({
        actor: "service:session-limits",
        via: SERVICE,
        detail: expect.objectContaining({ sessionId: id, owner: "alice", reason: "deadline", promptId: runningId, turns: 0 }),
      }),
    ]);

    // The sandbox is archived as by its owner: the idle retirement then releases it.
    expect(await sessions.sandboxArchived("alice", sandboxId)).toBe(true);

    // A second check, a late model request, a new prompt or a restore change nothing.
    await service.sessions!.enforceLimits();
    await login();
    expect(await audits()).toHaveLength(1);
    expect((await ask(await sandboxToken(sandboxId))).status).toBe(403);
    const refused = await prompt(id, "one more");
    expect([refused.status, refused.body.error.code]).toEqual([409, "session_ended"]);
    const restore = await call("PATCH", `/v1/sessions/${id}`, "entra-alice", { archived: false });
    expect([restore.status, restore.body.error.code]).toEqual([409, "session_ended"]);
    expect(modelCalls).toBe(0);
    // The subscribers heard the end: new events and the archived status.
    expect(live.some((signal) => signal.kind === "events")).toBe(true);
    expect(live.some((signal) => signal.kind === "status" && signal.status === "archived")).toBe(true);
    unsubscribe();
  });

  test("the deadline with no bridge: the turn is canceled for the same harness when it connects again", async () => {
    const { id } = await limited({ timeoutSeconds: 30 });
    await prompt(id, "work");
    const processing = await sessions.processingPrompt(id);
    expect(processing).not.toBeNull();
    // The bridge goes away during the turn.
    service.sessions!.hub.closeBridge(id);
    clock = START + 30_000;
    await service.sessions!.enforceLimits();
    const waited = await call("GET", `/v1/sessions/${id}/prompts/${processing!.id}/wait?timeout=0`);
    expect(waited.body).toMatchObject({ status: "interrupted", prompt: { error: "deadline" } });
    expect((await call("GET", `/v1/sessions/${id}`)).body.session.ended.reason).toBe("deadline");
  });

  test("the turn limit: each model request of the sandbox counts; one more ends the session", async () => {
    const { id, sandboxId, sent } = await limited({ maxTurns: 2 });
    const token = await sandboxToken(sandboxId);
    await login();
    const running = (await prompt(id, "work")).body.prompt.id as string;

    expect((await ask(token)).status).toBe(200);
    expect((await ask(token)).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${id}`)).body.session.limits).toMatchObject({ maxTurns: 2, turns: 2 });
    // A request of the person (not of the sandbox) is no agent turn.
    expect((await ask("entra-alice")).status).toBe(200);
    expect(modelCalls).toBe(3);

    const third = await ask(token);
    expect(third.status).toBe(403);
    expect(((await third.json()) as any).error.code).toBe("turn_limit");
    expect(modelCalls).toBe(3);
    expect(sent.map((command) => command.type)).toEqual(["prompt.start", "turn.interrupt"]);
    const session = (await call("GET", `/v1/sessions/${id}`)).body.session;
    expect(session).toMatchObject({ status: "archived", ended: { reason: "turn_limit" }, limits: { turns: 2 } });
    expect((await call("GET", `/v1/sessions/${id}/prompts/${running}/wait?timeout=0`)).body).toMatchObject({ status: "interrupted", prompt: { error: "turn_limit" } });
    expect((await serviceEvents()).at(-1)).toEqual(["session.ended", null, "turn_limit"]);
    expect((await audits()).map((entry) => entry.detail.reason)).toEqual(["turn_limit"]);
    // Later requests: refused, with no second end.
    expect((await ask(token)).status).toBe(403);
    expect(await audits()).toHaveLength(1);
  });

  test("neither limit hit: the turns count, the session stays open, the timer waits", async () => {
    const { id, sandboxId, sent } = await limited({ timeoutSeconds: 3600, maxTurns: 10 });
    await login();
    const token = await sandboxToken(sandboxId);
    await prompt(id, "work");
    clock = START + 1_800_000;
    for (let index = 0; index < 3; index++) expect((await ask(token)).status).toBe(200);
    await service.sessions!.enforceLimits();
    const session = (await call("GET", `/v1/sessions/${id}`)).body.session;
    expect(session).toMatchObject({ ended: null, limits: { turns: 3, maxTurns: 10 } });
    expect(session.status).not.toBe("archived");
    expect(sent.map((command) => command.type)).toEqual(["prompt.start"]);
    expect(await audits()).toEqual([]);
    expect((await serviceEvents()).some(([type]) => type === "session.ended")).toBe(false);
    // The timer is set to the rest of the hour.
    expect(timers.at(-1)).toEqual({ delayMs: 1_800_000, canceled: false });
    // A session with no limits costs no row and is never refused.
    const plain = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker" });
    await sessions.setRuntime(plain.body.session.id, { currentSandboxId: "sbx-plain" });
    const plainToken = await sandboxToken("sbx-plain");
    expect((await ask(plainToken)).status).toBe(200);
    expect((await call("GET", `/v1/sessions/${plain.body.session.id}`)).body.session.limits).toBeNull();
  });

  test("a restart with a pending deadline: the stored deadline still ends the session", async () => {
    const { id: due } = await limited({ timeoutSeconds: 60 });
    const { id: later } = await limited({ timeoutSeconds: 600 });
    await prompt(due, "work");
    // The control plane stops; the deadline of `due` passes while it is down.
    service.sessions!.stopRecovery();
    expect(timers.every((timer) => timer.canceled)).toBe(true);
    clock = START + 300_000;
    timers = [];
    service = await makeService();
    await service.sessions!.limitsStarted;
    const ended = (await call("GET", `/v1/sessions/${due}`)).body.session;
    expect(ended).toMatchObject({ status: "archived", ended: { reason: "deadline", at: new Date(START + 300_000).toISOString() } });
    expect((await audits()).map((entry) => entry.detail.sessionId)).toEqual([due]);
    // The other deadline did not pass: the new timer waits for its rest.
    expect((await call("GET", `/v1/sessions/${later}`)).body.session.ended).toBeNull();
    expect(timers).toEqual([{ delayMs: 300_000, canceled: false }]);

    // The timer fires at the deadline.
    clock = START + 600_000;
    await service.sessions!.enforceLimits();
    expect((await call("GET", `/v1/sessions/${later}`)).body.session.ended).toMatchObject({ reason: "deadline" });
    // No deadline is left: no new timer.
    expect(timers).toHaveLength(1);
  });

  test("a far deadline sets the timer to at most an hour, and the next check sets it again", async () => {
    service.sessions!.stopRecovery();
    service = await makeService({ maxTimeoutSeconds: 86_400 });
    await service.sessions!.limitsStarted;
    await limited({ timeoutSeconds: 3 * 3600 });
    expect(timers.at(-1)!.delayMs).toBe(3600_000);
    clock = START + 3600_000;
    await service.sessions!.enforceLimits();
    expect(timers.at(-1)!.delayMs).toBe(3600_000);
    clock = START + 3 * 3600_000 - 1;
    await service.sessions!.enforceLimits();
    expect(timers.at(-1)!.delayMs).toBe(1);
  });

  // ------------------------------------------------------------------ E6: the escalate timer (docs/elicitation.md, 3.4)

  /** A chat session that Alice's CLI makes as the parent (`sand new --prompt`), with the feed of SERVICE. */
  const parentSession = async (questions: Record<string, unknown> = { route: "parent" }) => {
    const made = await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", title: "t", questions });
    expect(made.status).toBe(201);
    const id = made.body.session.id as string;
    await sessions.db.run("UPDATE sessions SET via = ? WHERE id = ?", SERVICE, id);
    return { id, made: made.body.session };
  };
  /** The agent asks: the event that the bridge sends. Then the API sets its timer, as after a bridge batch. */
  const openQuestion = async (id: string, requestId: string, title = "Which secret database name?") => {
    await sessions.append(id, [{ type: "request.opened", actor: "bridge", data: { type: "request.opened", request: { id: requestId, kind: "question", title, options: ["a", "b"] } } }]);
    await service.sessions!.enforceLimits();
  };
  const escalations = async () => (await store.listAudit(100)).filter((entry) => entry.action === "request.escalate");
  const requestFeed = async (include: boolean) =>
    (await sessions.serviceEventsAfter(SERVICE, 0, {}, undefined, { requests: include })).events
      .filter((event) => event.type.startsWith("request."))
      .map((event) => [event.type, event.requestId, event.requestKind]);

  test("E6: a person's parent session escalates after 30 minutes; the stored due time survives a restart", async () => {
    const { id, made } = await parentSession();
    expect(made.questions).toEqual({ route: "parent", escalateAfterSeconds: 1800, parent: "user:alice" });
    clock = START + 60_000;
    await openQuestion(id, "q1");
    expect(timers.at(-1)).toEqual({ delayMs: 1800_000, canceled: false });

    // The control plane stops; the due time passes while it is down.
    service.sessions!.stopRecovery();
    clock = START + 60_000 + 1800_000 + 5;
    timers = [];
    service = await makeService();
    await service.sessions!.limitsStarted;

    const [request] = (await call("GET", `/v1/sessions/${id}/requests`)).body.requests;
    expect(request).toMatchObject({ id: "q1", status: "open", escalatedAt: new Date(clock).toISOString() });
    const escalated = (await sessions.eventsAfter(id, 0)).filter((event) => event.type === "request.escalated");
    expect(escalated.map((event) => [event.actor, event.data])).toEqual([["control", { requestId: "q1", kind: "question", by: "timer", note: "the caller did not answer" }]]);
    expect(await escalations()).toEqual([expect.objectContaining({
      actor: "system:sand", via: SERVICE,
      detail: { owner: "user:alice", approver: null, sessionId: id, requestId: "q1", kind: "question", by: "timer", outcome: "ok" },
    })]);
    // E4: the feed row, only with include=requests, and with no text of the question.
    expect(await requestFeed(true)).toEqual([["request.opened", "q1", "question"], ["request.escalated", "q1", "question"]]);
    expect(await requestFeed(false)).toEqual([]);
    expect(JSON.stringify(await sessions.serviceEventsAfter(SERVICE, 0, {}, undefined, { requests: true }))).not.toContain("secret database");
    // No timer is left, and a second sweep escalates nothing again.
    expect(timers).toEqual([]);
    await service.sessions!.enforceLimits();
    expect(await escalations()).toHaveLength(1);
    // The request stays open: the owner still answers.
    const answered = await call("POST", `/v1/sessions/${id}/requests/q1`, "entra-alice", { clientRequestId: crypto.randomUUID(), resolution: { type: "answer", values: [["a"]] } });
    expect(answered.status).toBe(200);
    expect(await requestFeed(true)).toContainEqual(["request.answered", "q1", "question"]);
  });

  test("E6: the parent escalates at once with a note; a change of the route moves or clears the timer", async () => {
    const { id } = await parentSession({ route: "parent", escalateAfterSeconds: 600 });
    await openQuestion(id, "q1");
    await openQuestion(id, "q2");
    expect(timers.at(-1)!.delayMs).toBe(600_000);

    const note = "Please pick; token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is not for you";
    const escalated = await call("POST", `/v1/sessions/${id}/requests/q1/escalate`, "entra-alice", { clientRequestId: crypto.randomUUID(), note });
    expect([escalated.status, escalated.body]).toEqual([200, { escalated: "q1", kind: "question" }]);
    const event = (await sessions.eventsAfter(id, 0)).find((entry) => entry.type === "request.escalated")!;
    expect(event.data).toMatchObject({ requestId: "q1", by: "parent", note: expect.stringContaining("Please pick") });
    expect(JSON.stringify(event.data)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    // The audit has no note.
    expect(JSON.stringify(await escalations())).not.toContain("Please pick");
    // One escalation for each request.
    const again = await call("POST", `/v1/sessions/${id}/requests/q1/escalate`, "entra-alice", { clientRequestId: crypto.randomUUID() });
    expect(again.status).toBe(409);
    expect((await call("POST", `/v1/sessions/${id}/requests/nope/escalate`, "entra-alice", { clientRequestId: crypto.randomUUID() })).status).toBe(409);
    expect((await call("POST", `/v1/sessions/${id}/requests/q2/escalate`, "entra-alice", { clientRequestId: crypto.randomUUID(), note: "x".repeat(1001) })).status).toBe(400);

    // A longer time moves the due time of the open request (from the time it opened).
    clock = START + 100_000;
    expect((await call("PATCH", `/v1/sessions/${id}`, "entra-alice", { questions: { escalateAfterSeconds: 3000 } })).status).toBe(200);
    expect(timers.at(-1)!.delayMs).toBe(2_900_000);
    // The route human: no timer, and the escalate route is for the parent route only.
    expect((await call("PATCH", `/v1/sessions/${id}`, "entra-alice", { questions: { route: "human" } })).body.session.questions)
      .toEqual({ route: "human", escalateAfterSeconds: null, parent: "user:alice" });
    expect(timers.at(-1)!.canceled).toBe(true);
    clock = START + 10_000_000;
    await service.sessions!.enforceLimits();
    expect(await escalations()).toHaveLength(1);
    const refused = await call("POST", `/v1/sessions/${id}/requests/q2/escalate`, "entra-alice", { clientRequestId: crypto.randomUUID() });
    expect([refused.status, refused.body.error.code]).toEqual([409, "not_parent_route"]);
  });

  test("E6: the checks of the question setting", async () => {
    const bad = async (body: Record<string, unknown>) => (await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker", ...body })).status;
    // A person's session with no setting: human, no timer.
    expect((await call("POST", "/v1/sessions", "entra-alice", { harness: "fake", backend: "docker" })).body.session.questions)
      .toEqual({ route: "human", escalateAfterSeconds: null, parent: "user:alice" });
    expect(await bad({ questions: { route: "off" }, approvalMode: "ask" })).toBe(400);
    expect(await bad({ questions: { route: "human", escalateAfterSeconds: 60 } })).toBe(400);
    expect(await bad({ questions: { route: "parent", escalateAfterSeconds: 0 } })).toBe(400);
    expect(await bad({ questions: { route: "nobody" } })).toBe(400);
    expect(await bad({ mode: "terminal", questions: { route: "parent" } })).toBe(400);
    // The approval mode ask and the route off exclude each other, also later.
    const { id } = await parentSession({ route: "off" });
    const ask = await call("POST", `/v1/sessions/${id}/approval-mode`, "entra-alice", { clientRequestId: crypto.randomUUID(), approvalMode: "ask" });
    expect([ask.status, ask.body.error.code]).toEqual([400, "invalid"]);
    expect((await call("PATCH", `/v1/sessions/${id}`, "entra-alice", { questions: { route: "human" } })).status).toBe(200);
    expect((await call("POST", `/v1/sessions/${id}/approval-mode`, "entra-alice", { clientRequestId: crypto.randomUUID(), approvalMode: "ask" })).status).toBe(200);
  });
});
