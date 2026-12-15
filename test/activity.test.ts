import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import { ActivityRun, MAX_STEP_LINES, MAX_STEP_BYTES, limitLines, lifecycleRow, type ActivityWriter } from "../src/control/activity.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { listen } from "../src/control/listen.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane } from "../src/control/service.ts";
import { SqliteStore } from "../src/control/store.ts";

/** The activity timeline of a sandbox (docs/research/notes-sandbox-activity-timeline.md, slice 1). */

describe("the rows of a run", () => {
  const rows: { type: string; data: Record<string, unknown> }[] = [];
  const write: ActivityWriter = async (type, data) => { rows.push({ type, data }); };

  test("a step writes started and done, with the time and the lines", async () => {
    rows.length = 0;
    let t = 1000;
    const run = new ActivityRun(write, "start", () => new Date((t += 250)), "run_1");
    expect(await run.step("clone", async (log) => { log.line("Cloning into 'x'..."); return 7; })).toBe(7);
    expect(rows).toEqual([
      { type: "startup.step", data: { runId: "run_1", run: "start", step: "clone", source: "control", state: "started" } },
      { type: "startup.step", data: { runId: "run_1", run: "start", step: "clone", source: "control", state: "done", ms: 250, lines: ["Cloning into 'x'..."] } },
    ]);
  });

  test("a thrown error gives a failed row and goes to the caller; an error line fails the step without a throw", async () => {
    rows.length = 0;
    const run = new ActivityRun(write, "create");
    await expect(run.step("compute", async () => { throw new Error("quota: token=abcdefgh123"); })).rejects.toThrow("quota");
    expect(rows[1]!.data).toMatchObject({ step: "compute", state: "failed", message: "quota: token=[redacted]" });
    await run.step("link", async (log) => { log.line("no connection program", "error"); });
    expect(rows[3]!.data).toMatchObject({ step: "link", state: "failed", message: "no connection program" });
  });

  test("a failed write does not stop the step", async () => {
    const run = new ActivityRun(async () => { throw new Error("disk full"); }, "start");
    const error = console.error;
    console.error = () => {};
    try {
      expect(await run.step("mcp", async () => "ok")).toBe("ok");
      await lifecycleRow(async () => { throw new Error("disk full"); }, "stop", "user:x");
    } finally {
      console.error = error;
    }
  });

  test("lines are redacted and keep their tail", () => {
    expect(limitLines(["git clone https://x-access-token:ghs_abcdefghijklmnopqrstuv@github.com/o/r", "Authorization: Bearer abc.def.ghi1234", "", ""]))
      .toEqual(["git clone https://[redacted]@github.com/o/r", "Authorization: [redacted]"]);
    const many = Array.from({ length: MAX_STEP_LINES + 10 }, (_, i) => `line ${i}`);
    const kept = limitLines(many);
    expect(kept[0]).toBe("(10 earlier lines not kept)");
    expect(kept).toHaveLength(MAX_STEP_LINES + 1);
    expect(kept.at(-1)).toBe(`line ${MAX_STEP_LINES + 9}`);
    const big = limitLines(Array.from({ length: 100 }, () => "x".repeat(1000)));
    expect(big.slice(1).join("\n").length).toBeLessThanOrEqual(MAX_STEP_BYTES);
    expect(big[0]).toMatch(/^\(\d+ earlier lines not kept\)$/);
  });
});

describe("GET /v1/sandboxes/<id>/activity", () => {
  const verifier: UserVerifier = {
    async verify(token) {
      if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
      return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
    },
  };
  const cloud = new FakeBackend({ kind: "azure" });
  const store = new SqliteStore();
  let server: ReturnType<typeof listen>;
  let url: string;

  beforeAll(async () => {
    const service = new ControlPlane({
      store, verifier, allowedUsers: new Set(["id-alice", "id-bob"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()), providers: [], cloud,
      cloudImage: "sand-base", cloudLocation: "testregion", linkEndpoint: "cd".repeat(32),
    });
    server = listen(service, undefined, 0, "127.0.0.1");
    url = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => { void server.stop(true); });

  const api = async (token: string, method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${url}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: answer.status, body: (await answer.json()) as any };
  };

  const steps = (events: any[], runId: string) =>
    events.filter((e) => e.type === "startup.step" && e.data.runId === runId && e.data.state !== "started").map((e) => `${e.data.step}:${e.data.state}`);

  test("a create, a stop, and a start write the steps and the lifecycle", async () => {
    const made = await api("alice", "POST", "/v1/sandboxes", { name: "act", harness: "omp", prepare: true });
    expect(made.status).toBe(201);
    const id = made.body.sandbox.sandboxId as string;
    const first = await api("alice", "GET", `/v1/sandboxes/${id}/activity`);
    expect(first.status).toBe(200);
    const events = first.body.events as any[];
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(first.body.next).toBe(events.length);
    const createRun = events[0].data.runId as string;
    expect(events[0].data).toMatchObject({ run: "create", step: "compute", state: "started", source: "control" });
    // The fake backend has no agent setup and no connection program: those steps fail, and the start goes on to the
    // next step. (No Azure sign-in without a managed identity; no clone and no chat bridge in this request.)
    expect(steps(events, createRun)).toEqual(["compute:done", "connect:done", "network:done", "mcp:done", "agent-setup:failed", "link:failed"]);
    expect(events.find((e) => e.type === "sandbox.lifecycle")?.data).toEqual({ action: "create", actor: "user:id-alice" });

    // A page from `after`, and a limit.
    const page = await api("alice", "GET", `/v1/sandboxes/${id}/activity?after=2&limit=3`);
    expect(page.body.events.map((e: any) => e.seq)).toEqual([3, 4, 5]);
    expect(page.body.next).toBe(5);
    const none = await api("alice", "GET", `/v1/sandboxes/${id}/activity?after=${first.body.next}`);
    expect(none.body).toEqual({ events: [], next: first.body.next });

    // Stop and start (with the preparation, as the web app asks): lifecycle rows, and a start run with the step "start".
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/stop`)).status).toBe(200);
    expect((await api("alice", "POST", `/v1/sandboxes/${id}/start`, { prepare: true })).status).toBe(200);
    const later = (await api("alice", "GET", `/v1/sandboxes/${id}/activity?after=${first.body.next}`)).body.events as any[];
    const actions = later.filter((e) => e.type === "sandbox.lifecycle").map((e) => e.data.action);
    expect(actions).toEqual(["stop", "start"]);
    const startRun = later.find((e) => e.type === "startup.step")!.data;
    expect(startRun).toMatchObject({ run: "start", step: "start" });
    expect(steps(later, startRun.runId)[0]).toBe("start:done");
    expect(steps(later, startRun.runId)).toContain("connect:done");

    // The rows go with the record.
    expect((await api("alice", "DELETE", `/v1/sandboxes/${id}`)).status).toBe(200);
    expect((await api("alice", "GET", `/v1/sandboxes/${id}/activity`)).body).toEqual({ events: [], next: 0 });
  });

  test("only the owner reads the rows; a sandbox token cannot; a bad query is refused", async () => {
    const made = await api("alice", "POST", "/v1/sandboxes", { name: "act2", harness: "omp" });
    const id = made.body.sandbox.sandboxId as string;
    expect((await api("alice", "GET", `/v1/sandboxes/${id}/activity`)).body.events.length).toBeGreaterThan(0);
    expect((await api("bob", "GET", `/v1/sandboxes/${id}/activity`)).body).toEqual({ events: [], next: 0 });
    const { token } = (await api("alice", "POST", `/v1/sandboxes/${id}/token`)).body;
    expect((await api(token, "GET", `/v1/sandboxes/${id}/activity`)).status).toBe(403);
    expect((await api("alice", "GET", `/v1/sandboxes/${id}/activity?after=-1`)).status).toBe(400);
    expect((await api("alice", "GET", `/v1/sandboxes/${id}/activity?after=x`)).status).toBe(400);
    expect((await api("alice", "GET", `/v1/sandboxes/${id}/activity?limit=0`)).status).toBe(400);
    expect((await api(token, "GET", "/v1/sandboxes/other/activity")).status).toBe(403);
  });
});
