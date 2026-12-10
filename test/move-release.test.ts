import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { ControlPlane, hashToken } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import type { SessionStore } from "../src/control/sessions/store.ts";
import { SqliteStore } from "../src/control/store.ts";
import { FakeBridge } from "./fake-bridge.ts";

/** The release of a sandbox before a move (POST /v1/sandboxes/{id}/release; docs/session-state.md, section 5). */

const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

describe("the release of a sandbox for a move", () => {
  let store: SqliteStore;
  let sessions: SessionStore;
  let service: ControlPlane;
  const bridges: FakeBridge[] = [];

  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: "Bearer alice", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };

  beforeEach(async () => {
    store = new SqliteStore();
    sessions = await sqliteSessionStore();
    service = new ControlPlane({
      store,
      sessions,
      verifier,
      allowedUsers: new Set(["id-alice"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
    });
    const put = await call("PUT", "/v1/sandboxes/sbx_1", { name: "one", backend: "docker", location: "laptop", state: "running", endpoint: null, command: null });
    expect(put.status).toBe(200);
  });

  afterEach(() => {
    service.sessions?.stopRecovery();
    for (const bridge of bridges.splice(0)) bridge.disconnect();
  });

  /** A chat session on sbx_1 with a connected fake bridge. */
  const withBridge = async () => {
    const created = await call("POST", "/v1/sessions", { harness: "fake", backend: "docker" });
    expect(created.status).toBe(201);
    const id = created.body.session.id as string;
    await sessions.setRuntime(id, { currentSandboxId: "sbx_1" });
    const token = `sbt_${crypto.randomUUID().replaceAll("-", "")}`;
    await store.putSandboxToken({ hash: await hashToken(token), userId: "id-alice", sandboxId: "sbx_1", parentHash: null, createdAt: new Date().toISOString(), revokedAt: null });
    const bridge = new FakeBridge(service.fetch, id, token);
    bridges.push(bridge);
    await bridge.connect();
    return { id, bridge, token };
  };

  const prompt = (id: string, content: string) => call("POST", `/v1/sessions/${id}/prompts`, { clientRequestId: crypto.randomUUID(), content });

  test("the release checkpoints, stops the harness, and holds the queue until the new bridge connects", async () => {
    const { id, bridge, token } = await withBridge();
    const released = await call("POST", "/v1/sandboxes/sbx_1/release", {});
    expect(released.status).toBe(200);
    expect(released.body.sessionId).toBe(id);
    const types = bridge.commands.map((command) => command.type);
    expect(types.indexOf("checkpoint")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("shutdown")).toBeGreaterThan(types.indexOf("checkpoint"));
    expect((await sessions.sessionById(id))?.status).toBe("moving");

    // A prompt during the move waits in the queue.
    bridge.disconnect();
    const sent = await prompt(id, "after the move");
    expect(sent.status).toBe(202);
    const promptId = sent.body.prompt.id as string;
    await Bun.sleep(50);
    expect((await sessions.prompt(id, promptId))?.status).toBe("queued");

    // The bridge in the target sandbox: a new harness process. Its hello releases the queue.
    const target = new FakeBridge(service.fetch, id, token);
    target.processNumber = 2;
    bridges.push(target);
    await target.connect();
    await until(async () => (await sessions.prompt(id, promptId))?.status === "completed", "the queued prompt runs in the target");
    expect((await sessions.sessionById(id))?.status).not.toBe("moving");
  });

  test("an abort releases the queue in the source", async () => {
    const { id, bridge } = await withBridge();
    expect((await call("POST", "/v1/sandboxes/sbx_1/release", {})).status).toBe(200);
    expect((await sessions.sessionById(id))?.status).toBe("moving");
    const aborted = await call("POST", "/v1/sandboxes/sbx_1/release", { abort: true });
    expect(aborted.status).toBe(200);
    expect((await sessions.sessionById(id))?.status).toBe("idle");
    // The bridge is still connected (the fake ignores shutdown): the next prompt runs.
    const sent = await prompt(id, "after the abort");
    await until(async () => (await sessions.prompt(id, sent.body.prompt.id))?.status === "completed", "the prompt runs after the abort");
    expect(bridge.known.has(sent.body.prompt.id)).toBe(true);
  });

  test("a running turn that does not end in time stops the release", async () => {
    const { id, bridge } = await withBridge();
    bridge.manual = true;
    const sent = await prompt(id, "a long turn");
    await until(async () => (await sessions.processingPrompt(id))?.id === sent.body.prompt.id, "the turn starts");
    const released = await call("POST", "/v1/sandboxes/sbx_1/release", { waitSeconds: 0 });
    expect(released.status).toBe(409);
    expect(JSON.stringify(released.body)).toContain("turn_running");
    expect((await sessions.sessionById(id))?.status).not.toBe("moving");
    expect(bridge.commands.some((command) => command.type === "checkpoint")).toBe(false);
  });

  test("a sandbox with no chat session gives no session; an unknown sandbox gives 404", async () => {
    expect((await call("POST", "/v1/sandboxes/sbx_1/release", {})).body).toEqual({ sessionId: null, checkpoint: null });
    expect((await call("POST", "/v1/sandboxes/sbx_9/release", {})).status).toBe(404);
  });
});
