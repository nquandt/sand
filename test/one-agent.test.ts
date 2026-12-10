import { expect, test } from "bun:test";
import { FakeBackend } from "../src/backends/fake.ts";
import type { ExecRequest, ExecResult, Placement } from "../src/contract/types.ts";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeLink } from "./fake-link.ts";

/** One agent for each sandbox (docs/ui-plan.md, phase 3c): the control plane makes the chat session of a cloud sandbox and starts its bridge. */

const SANDBOX_LINK = "ab".repeat(32);

/** A cloud backend whose sandboxes answer the start of sand-link with an endpoint. */
class LinkedCloud extends FakeBackend {
  starts = 0;

  override async start(placement: Placement): Promise<void> {
    this.starts++;
    await super.start(placement);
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

async function setup() {
  const link = new FakeLink();
  const cloud = new LinkedCloud({ kind: "azure" });
  const service = new ControlPlane({
    store: new SqliteStore(),
    sessions: await sqliteSessionStore(),
    verifier,
    allowedUsers: new Set(["id-alice"]),
    sealer: await AesSealer.fromBase64(AesSealer.newKey()),
    providers: [],
    cloud,
    cloudLocation: "testregion",
    linkEndpoint: link.endpoint,
    link,
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };
  return { link, call, cloud, service };
}

test("a new omp sandbox gets one chat session with a bridge, and no terminal agent", async () => {
  const { link, call } = await setup();
  const made = await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true });
  expect(made.status).toBe(201);
  const sandbox = made.body.sandbox;
  expect(sandbox.command).toBeNull();
  expect(sandbox.endpoint).toBe(SANDBOX_LINK);

  const sessions = (await call("GET", "/v1/sessions")).body.sessions as any[];
  const mine = sessions.filter((s) => s.currentSandboxId === sandbox.sandboxId);
  expect(mine.map((s) => s.mode)).toEqual(["chat"]);
  expect(mine[0]).toMatchObject({ harness: "omp", title: "web" });
  expect(link.runs).toEqual([bridgeStartArgv(mine[0].id, "omp")]);

  // A second "New chat" on the sandbox is refused: the sandbox has its agent.
  const second = await call("POST", "/v1/sessions", { harness: "omp", backend: "azure", sandboxId: sandbox.sandboxId, startBridge: true });
  expect(second.status).toBe(409);
});

test("a start after a stop starts the bridge of the same chat session again", async () => {
  const { link, call } = await setup();
  const id = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox.sandboxId;
  await call("POST", `/v1/sandboxes/${id}/stop`);
  link.started.clear(); // The stop ended all processes of the sandbox.
  const started = await call("POST", `/v1/sandboxes/${id}/start`, { prepare: true });
  expect(started.status).toBe(200);
  const chats = ((await call("GET", "/v1/sessions")).body.sessions as any[]).filter((s) => s.mode === "chat");
  expect(chats).toHaveLength(1);
  expect(link.runs).toEqual([bridgeStartArgv(chats[0].id, "omp"), bridgeStartArgv(chats[0].id, "omp")]);
});

test("starting a cloud bridge resumes an auto-stopped sandbox first", async () => {
  const { link, call, cloud, service } = await setup();
  const sandbox = (await call("POST", "/v1/sandboxes", { name: "web", harness: "omp", prepare: true })).body.sandbox as { sandboxId: string };
  const sessions = (await call("GET", "/v1/sessions")).body.sessions as { id: string; currentSandboxId: string | null }[];
  const session = sessions.find((entry) => entry.currentSandboxId === sandbox.sandboxId);
  if (!session) throw new Error("the chat session was not created");
  cloud.starts = 0;

  expect((await call("POST", `/v1/sandboxes/${sandbox.sandboxId}/stop`)).status).toBe(200);
  link.started.clear();
  const answer = await call("POST", `/v1/sessions/${session.id}/bridge`);

  expect(answer.status).toBe(200);
  expect(cloud.starts).toBe(1);
  service.sessions?.stopRecovery();
});

test("the claude harness is disabled: the control plane refuses a new sandbox with it", async () => {
  const { link, call } = await setup();
  const answer = await call("POST", "/v1/sandboxes", { name: "cc", harness: "claude", prepare: true });
  expect(answer.status).toBe(400);
  expect(answer.body.error.message).toContain('unknown harness "claude"');
  expect(link.runs).toEqual([]);
});
