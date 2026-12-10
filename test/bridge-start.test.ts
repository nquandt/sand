import { beforeEach, describe, expect, test } from "bun:test";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { lastLine } from "../src/control/sandbox-exec.ts";
import { exitCode } from "../src/link/frames.ts";
import { FakeBridge } from "./fake-bridge.ts";
import { FakeLink, NO_LINK } from "./fake-link.ts";

/** The start of a chat bridge by the control plane, through sand-link (POST /v1/sessions with startBridge, POST .../bridge). */

const ENDPOINT = "ab".repeat(32);

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

describe("the control plane starts the chat bridge", () => {
  let link: FakeLink;
  let store: SqliteStore;
  let service: ControlPlane;

  const make = async (withLink: boolean) => {
    link = new FakeLink();
    store = new SqliteStore();
    service = new ControlPlane({
      store,
      sessions: await sqliteSessionStore(),
      verifier,
      allowedUsers: new Set(["id-alice"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      linkEndpoint: link.endpoint,
      ...(withLink ? { link } : {}),
    });
    for (const [id, endpoint] of [["sbx_1", ENDPOINT], ["sbx_2", null], ["sbx_3", NO_LINK], ["sbx_4", ENDPOINT], ["sbx_5", ENDPOINT]] as const) {
      const put = await call("PUT", `/v1/sandboxes/${id}`, { name: id, backend: "docker", location: "laptop", state: "running", endpoint, command: null });
      expect(put.status).toBe(200);
    }
  };

  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };

  const create = (sandboxId: string, extra: Record<string, unknown> = {}) =>
    call("POST", "/v1/sessions", { harness: "omp", backend: "docker", sandboxId, startBridge: true, clientRequestId: crypto.randomUUID(), ...extra });

  beforeEach(() => make(true));

  test("a new session starts its bridge; a second start finds it; a connected bridge needs no start", async () => {
    const first = await create("sbx_1", { prompt: "hello" });
    expect(first.status).toBe(201);
    expect(first.body.bridge).toEqual({ state: "started" });
    const id = first.body.session.id as string;
    expect(link.runs).toEqual([bridgeStartArgv(id, "omp")]);

    expect((await call("POST", `/v1/sessions/${id}/bridge`)).body).toEqual({ bridge: { state: "running" } });

    const sbt = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(sbt), userId: "id-alice", sandboxId: "sbx_1", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    const bridge = new FakeBridge(service.fetch, id, sbt, async () => []);
    await bridge.connect();
    try {
      expect((await call("POST", `/v1/sessions/${id}/bridge`)).body).toEqual({ bridge: { state: "connected" } });
      expect(link.runs.length).toBe(2);
    } finally {
      bridge.disconnect();
    }
  });

  test("the same clientRequestId gives one session, and starts the bridge again", async () => {
    const clientRequestId = crypto.randomUUID();
    const a = await create("sbx_1", { clientRequestId });
    const b = await create("sbx_1", { clientRequestId });
    expect(b.body.session.id).toBe(a.body.session.id);
    expect(b.body.bridge).toEqual({ state: "running" });
    expect(link.runs.length).toBe(2);
  });

  test("a failure is in the answer, and the session stays", async () => {
    const noEndpoint = await create("sbx_2");
    expect(noEndpoint.status).toBe(201);
    expect(noEndpoint.body.bridge.state).toBe("failed");
    expect(noEndpoint.body.bridge.message).toContain('run "sand agent sbx_2"');

    const noRoute = await create("sbx_3");
    expect(noRoute.body.bridge).toMatchObject({ state: "failed", message: expect.stringContaining("no route to the endpoint") });

    link.answer = "fail";
    const failed = await create("sbx_1");
    expect(failed.body.bridge.message).toContain("the token file does not exist");
    expect(failed.body.bridge.message).toContain("recipe 7");

    link.answer = "drop";
    const dropped = await create("sbx_4");
    expect(dropped.body.bridge.message).toContain("closed the connection");

    // The person can try again when the cause is gone.
    link.answer = "ok";
    expect((await call("POST", `/v1/sessions/${failed.body.session.id}/bridge`)).body).toEqual({ bridge: { state: "started" } });
    expect((await call("GET", "/v1/sessions")).body.sessions.filter((s: any) => s.mode === "chat").length).toBe(4);
  });

  test("a sandbox has one chat session; its terminal session does not count", async () => {
    // The list makes a terminal session for each sandbox.
    expect((await call("GET", "/v1/sessions")).body.sessions.filter((s: any) => s.mode === "terminal").length).toBe(5);
    const first = await create("sbx_5");
    expect(first.status).toBe(201);
    const second = await create("sbx_5");
    expect(second.status).toBe(409);
    expect(second.body.error.message ?? second.body.message).toContain(first.body.session.id);
    expect(link.runs.length).toBe(1);
  });

  test("the request is wrong: no sandbox, not a chat session, or no link", async () => {
    expect((await call("POST", "/v1/sessions", { harness: "omp", backend: "docker", startBridge: true })).status).toBe(400);
    expect((await create("sbx_1", { mode: "terminal" })).status).toBe(400);
    const plain = await call("POST", "/v1/sessions", { harness: "omp", backend: "docker" });
    expect((await call("POST", `/v1/sessions/${plain.body.session.id}/bridge`)).status).toBe(409);

    await make(false);
    expect((await create("sbx_1")).status).toBe(501);
    expect((await call("GET", "/v1/sessions")).body.sessions.filter((s: any) => s.mode === "chat")).toEqual([]);
    expect(link.runs).toEqual([]);
  });

  test("lastLine removes the control sequences and the carriage returns", () => {
    expect(lastLine("\x1b[?2004hstarted\r\n\r\n")).toBe("started");
    expect(lastLine("")).toBe("");
    expect(exitCode(new Uint8Array([0, 0, 1, 0]))).toBe(256);
  });
});
