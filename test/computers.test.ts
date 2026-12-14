import { beforeEach, describe, expect, test } from "bun:test";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { PING_MS, STATUS_KEEP_MS, type HostDialer } from "../src/control/computers.ts";
import { HostError, type HostArgs, type HostOp, type HostResult } from "../src/host/protocol.ts";
import { FakeLink } from "./fake-link.ts";

/** The control plane side of the local agent (docs/host-agent.md): computers, their token, the dial, and the web flow. */

const AGENT = "ab".repeat(32);
const SANDBOX_LINK = "ce".repeat(32);

/** A token is the name of the user. */
const verifier: UserVerifier = {
  async verify(token) {
    if (token !== "alice" && token !== "bob") throw new IdentityError("the token is not valid");
    return { id: `id-${token}`, tenant: "t", login: `${token}@example.test` };
  },
};

interface Call {
  endpoint: string;
  op: HostOp;
  args: unknown;
  timeoutMs: number;
}

/** A dialer with no network. `answer` plays the agent; by default each operation succeeds. */
class FakeDialer implements HostDialer {
  readonly endpoint = "ee".repeat(32);
  calls: Call[] = [];
  offline = false;
  answer: (op: HostOp, args: unknown) => Promise<unknown> = async (op, args) =>
    op === "ping" ? { version: "test", platform: "linux", docker: "ok", sandboxes: 0 } : op === "revoked" ? {} : { sandboxId: (args as { sandboxId: string }).sandboxId, state: "running" };

  async call<O extends HostOp>(endpoint: string, op: O, args: HostArgs<O>, timeoutMs: number): Promise<HostResult<O>> {
    this.calls.push({ endpoint, op, args, timeoutMs });
    if (this.offline) throw new HostError("unavailable", "no connection to the computer: timed out");
    return (await this.answer(op, args)) as HostResult<O>;
  }

  ops(): HostOp[] {
    return this.calls.map((call) => call.op);
  }
}

/** A link that tells the test when the control plane starts a bridge. */
class SignalLink extends FakeLink {
  private waiters: (() => void)[] = [];
  bridgeStarted(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  override async open(endpoint: string, handlers: Parameters<FakeLink["open"]>[1]) {
    const stream = await super.open(endpoint, handlers);
    return {
      write: (bytes: Uint8Array) => {
        stream.write(bytes);
        for (const wake of this.waiters.splice(0)) wake();
      },
      close: () => stream.close(),
    };
  }
}

describe("computers of the local agent", () => {
  let dialer: FakeDialer;
  let link: SignalLink;
  let store: SqliteStore;
  let service: ControlPlane;
  let now: Date;

  const make = async (withDialer = true) => {
    dialer = new FakeDialer();
    link = new SignalLink();
    store = new SqliteStore();
    now = new Date("2026-12-01T10:00:00Z");
    service = new ControlPlane({
      store,
      sessions: await sqliteSessionStore(),
      verifier,
      allowedUsers: new Set(["id-alice", "id-bob"]),
      sealer: await AesSealer.fromBase64(AesSealer.newKey()),
      providers: [],
      linkEndpoint: link.endpoint,
      link,
      now: () => now,
      ...(withDialer ? { hostDialer: dialer } : {}),
    });
  };

  const call = async (method: string, path: string, body?: unknown, bearer = "alice") => {
    const answer = await service.fetch(new Request(`http://control.test${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: answer.status, body: (await answer.json()) as any };
  };

  const register = async (extra: Record<string, unknown> = {}, bearer = "alice") =>
    call("POST", "/v1/computers", { name: "laptop", endpoint: AGENT, platform: "windows", version: "0.34.0", ...extra }, bearer);

  const audits = async (action: string) => (await store.listAudit(200)).filter((entry) => entry.action === action);

  beforeEach(() => make());

  test("a person registers a computer; the token is in the answer only, and the list shows it online", async () => {
    const made = await register();
    expect(made.status).toBe(201);
    expect(made.body.token).toMatch(/^cpt_[A-Za-z0-9_-]{43}$/);
    expect(made.body.controlEndpoint).toBe(dialer.endpoint);
    expect(made.body.computer).toMatchObject({ name: "laptop", platform: "windows", version: "0.34.0", online: false, revokedAt: null });
    const id = made.body.computer.id as string;
    expect(id).toMatch(/^cmp_[0-9a-f]{20}$/);
    expect(JSON.stringify(await store.getComputer(id))).not.toContain(made.body.token);

    const list = await call("GET", "/v1/computers");
    expect(list.body.available).toBe(true);
    expect(list.body.computers).toEqual([expect.objectContaining({ id, online: true, docker: "ok", checkedAt: now.toISOString() })]);
    expect(dialer.calls).toEqual([{ endpoint: AGENT, op: "ping", args: {}, timeoutMs: PING_MS }]);
    expect((await audits("computer.register"))[0]).toMatchObject({ actor: "user:id-alice", detail: { computerId: id, name: "laptop", platform: "windows" } });

    // Another person sees no computer of Alice, and cannot revoke it.
    expect((await call("GET", "/v1/computers", undefined, "bob")).body.computers).toEqual([]);
    expect((await call("DELETE", `/v1/computers/${id}`, undefined, "bob")).status).toBe(404);
  });

  test("the online state: a ping is kept for some seconds, then the next list dials again", async () => {
    const id = (await register()).body.computer.id as string;
    await call("GET", "/v1/computers");
    await call("GET", "/v1/computers");
    expect(dialer.ops()).toEqual(["ping"]);

    dialer.offline = true;
    now = new Date(now.getTime() + STATUS_KEEP_MS - 1);
    expect((await call("GET", "/v1/computers")).body.computers[0].online).toBe(true);
    now = new Date(now.getTime() + 1);
    const offline = (await call("GET", "/v1/computers")).body.computers[0];
    expect(offline).toMatchObject({ id, online: false, detail: expect.stringContaining("no connection") });
    expect(dialer.ops()).toEqual(["ping", "ping"]);
  });

  test("the registration checks its input and its limits", async () => {
    expect((await register({ endpoint: "zz" })).status).toBe(400);
    expect((await register({ platform: "plan9" })).status).toBe(400);
    expect((await register({ name: "" })).status).toBe(400);
    expect((await register({ name: "a\nb" })).status).toBe(400);
    expect((await register({ version: "1 2" })).status).toBe(400);
    expect((await register()).status).toBe(201);
    // The same endpoint again: revoke the first one first.
    expect((await register()).status).toBe(409);
    for (let index = 1; index < 20; index += 1) {
      expect((await register({ endpoint: index.toString(16).padStart(64, "0") })).status).toBe(201);
    }
    expect((await register({ endpoint: "f".repeat(64) })).status).toBe(409);

    await make(false);
    expect((await register()).status).toBe(501);
    expect((await call("GET", "/v1/computers")).body).toEqual({ available: false, computers: [] });
  });

  test("the token of a computer is good only on the paths of the agent", async () => {
    const { token, computer } = (await register()).body;
    const hello = await call("POST", "/v1/computers/self/hello", { version: "0.34.1", platform: "windows" }, token);
    expect(hello.status).toBe(200);
    expect(hello.body).toEqual({ computer: { id: computer.id, name: "laptop" }, controlEndpoint: dialer.endpoint });
    expect(await store.getComputer(computer.id)).toMatchObject({ lastSeenAt: now.toISOString(), version: "0.34.1" });
    expect((await call("GET", "/v1/link", undefined, token)).body).toEqual({ endpoint: link.endpoint });
    expect((await call("GET", "/v1/logins", undefined, token)).status).toBe(200);

    // A path of a person, of a sandbox, of an administrator, or a sandbox that is not on this computer: refused.
    for (const [method, path] of [
      ["GET", "/v1/me"], ["GET", "/v1/sessions"], ["GET", "/v1/sandboxes"], ["GET", "/v1/computers"],
      ["POST", "/v1/computers"], [`DELETE`, `/v1/computers/${computer.id}`], ["GET", "/v1/admin/users"],
      ["GET", "/v1/sandboxes/sbx_00000000000000000000"], ["PUT", "/v1/sandboxes/sbx_00000000000000000000"],
      ["POST", "/v1/sandboxes/sbx_00000000000000000000/token"], ["POST", "/v1/computers/self/hello/x"],
    ] as const) {
      expect([method, path, (await call(method, path, method === "GET" ? undefined : {}, token)).status]).toEqual([method, path, 403]);
    }
    expect((await call("GET", "/v1/computers", undefined, "cpt_not-a-token")).status).toBe(401);
  });

  test("a revoke stops the token at once, and tells the agent", async () => {
    const { token, computer } = (await register()).body;
    const revoked = await call("DELETE", `/v1/computers/${computer.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.computer).toMatchObject({ id: computer.id, revokedAt: now.toISOString(), online: false });
    expect(dialer.calls).toEqual([{ endpoint: AGENT, op: "revoked", args: {}, timeoutMs: PING_MS }]);
    expect((await call("POST", "/v1/computers/self/hello", {}, token)).status).toBe(401);
    expect((await call("GET", "/v1/computers")).body.computers).toEqual([]);
    expect((await audits("computer.revoke"))[0]).toMatchObject({ actor: "user:id-alice", detail: { computerId: computer.id, by: "person" } });
    expect((await audits("computer.op"))[0]).toMatchObject({ detail: { computerId: computer.id, op: "revoked", ok: true } });
    // A second revoke changes nothing, and dials no more.
    expect((await call("DELETE", `/v1/computers/${computer.id}`)).status).toBe(200);
    expect(dialer.calls.length).toBe(1);
  });

  test("an offline agent: the revoke still holds, and the agent gets 401 at its next heartbeat", async () => {
    const { token, computer } = (await register()).body;
    dialer.offline = true;
    expect((await call("DELETE", `/v1/computers/${computer.id}`)).status).toBe(200);
    expect((await call("POST", "/v1/computers/self/hello", {}, token)).status).toBe(401);
    expect((await audits("computer.op"))[0]).toMatchObject({ detail: { op: "revoked", ok: false, error: "unavailable" } });
  });

  test("sand host disable: the agent revokes its own computer with its token", async () => {
    const { token, computer } = (await register()).body;
    expect((await call("DELETE", "/v1/computers/self", undefined, token)).body).toEqual({ revoked: true });
    expect(dialer.calls).toEqual([]);
    expect((await audits("computer.revoke"))[0]).toMatchObject({ actor: `computer:${computer.id}`, detail: { by: "computer" } });
    expect((await call("POST", "/v1/computers/self/hello", {}, token)).status).toBe(401);
  });

  describe("a new session on a computer", () => {
    let token: string;
    let computerId: string;

    beforeEach(async () => {
      ({ token, computer: { id: computerId } } = (await register()).body);
      // The agent: make the sandbox, then connect it as `sand new` does (its record with the sand-link endpoint).
      dialer.answer = async (op, args) => {
        if (op === "ping") return { version: "test", platform: "linux", docker: "ok", sandboxes: 0 };
        const { sandboxId } = args as { sandboxId: string };
        const state = op === "stop" ? "stopped" : "running";
        const put = await call("PUT", `/v1/sandboxes/${sandboxId}`, { state, endpoint: SANDBOX_LINK, identity: "steal", backend: "azure" }, token);
        expect(put.status).toBe(200);
        return { sandboxId, state, endpoint: SANDBOX_LINK };
      };
    });

    const create = (extra: Record<string, unknown> = {}, sandbox: Record<string, unknown> = {}) =>
      call("POST", "/v1/sessions", {
        harness: "omp", backend: "docker", mode: "chat", clientRequestId: crypto.randomUUID(),
        sandbox: { new: { name: "fix-login", computer: computerId, ...sandbox } }, ...extra,
      });

    test("the agent makes the sandbox, and the control plane starts the bridge through sand-link", async () => {
      const started = link.bridgeStarted();
      const made = await create();
      expect(made.status).toBe(201);
      const sandboxId = made.body.sandbox.sandboxId as string;
      expect(made.body.session.currentSandboxId).toBe(sandboxId);
      await started;
      expect(dialer.calls.map(({ op, args }) => [op, args])).toEqual([
        ["create", { sandboxId, name: "fix-login", harness: "omp" }],
      ]);
      expect(link.runs).toEqual([bridgeStartArgv(made.body.session.id, "omp")]);
      const record = await store.getSandbox("id-alice", sandboxId);
      // The agent cannot set an identity or a different backend; the location is the computer.
      expect(record).toMatchObject({ backend: "docker", location: "laptop", endpoint: SANDBOX_LINK, state: "running", identity: null });
      expect(await store.computerOfSandbox("id-alice", sandboxId)).toBe(computerId);
      expect((await audits("computer.sandbox"))[0]).toMatchObject({ actor: `computer:${computerId}`, detail: { computerId, sandboxId, state: "running" } });

      // Now the token reaches the sandbox paths of this sandbox, and still no others.
      expect((await call("GET", `/v1/sandboxes/${sandboxId}`, undefined, token)).status).toBe(200);
      expect((await call("POST", `/v1/sandboxes/${sandboxId}/exec`, { argv: ["id"] }, token)).status).toBe(403);
      expect((await call("DELETE", `/v1/sandboxes/${sandboxId}`, undefined, token)).status).toBe(403);
    });

    test("a prompt to a stopped sandbox: the agent starts it and connects it, then the bridge starts", async () => {
      const first = link.bridgeStarted();
      const made = await create();
      await first;
      const sandboxId = made.body.sandbox.sandboxId as string;
      await call("PUT", `/v1/sandboxes/${sandboxId}`, { state: "stopped" }, token);
      dialer.calls = [];

      const second = link.bridgeStarted();
      const sent = await call("POST", `/v1/sessions/${made.body.session.id}/prompts`, { clientRequestId: "prompt-0001", content: "go on" });
      expect(sent.status).toBe(202);
      await second;
      expect(dialer.ops()).toEqual(["start", "agent"]);
      expect(link.runs.length).toBe(2);
    });

    test("the stop and start buttons of the sandbox go to the agent", async () => {
      const first = link.bridgeStarted();
      const made = await create();
      await first;
      const sandboxId = made.body.sandbox.sandboxId as string;
      dialer.calls = [];
      const stopped = await call("POST", `/v1/sandboxes/${sandboxId}/stop`, {});
      expect(stopped.status).toBe(200);
      expect(stopped.body.sandbox.state).toBe("stopped");
      expect(dialer.ops()).toEqual(["stop"]);

      const second = link.bridgeStarted();
      const started = await call("POST", `/v1/sandboxes/${sandboxId}/start`, {});
      expect(started.status).toBe(200);
      expect(started.body.sandbox.state).toBe("running");
      await second;
      expect(dialer.ops()).toEqual(["stop", "start", "agent"]);

      dialer.offline = true;
      const failed = await call("POST", `/v1/sandboxes/${sandboxId}/stop`, {});
      expect(failed.status).toBe(502);
      expect(failed.body.error.message).toContain('the computer "laptop" did not stop the sandbox');

      // A delete while the computer is offline keeps the record; then the agent deletes the sandbox.
      const kept = await call("DELETE", `/v1/sandboxes/${sandboxId}`);
      expect(kept.status).toBe(502);
      expect((await call("GET", `/v1/sandboxes/${sandboxId}`)).status).toBe(200);
      dialer.offline = false;
      dialer.calls = [];
      expect((await call("DELETE", `/v1/sandboxes/${sandboxId}`)).status).toBe(200);
      expect(dialer.ops()).toEqual(["delete"]);
      expect((await call("GET", `/v1/sandboxes/${sandboxId}`)).status).toBe(404);
    });

    test("a failure of the agent shows in the transcript, and the sandbox record is failed", async () => {
      dialer.answer = async () => {
        throw new HostError("refused", 'the image "evil" is not in the list of this computer');
      };
      const made = await create();
      expect(made.status).toBe(201);
      const sandboxId = made.body.sandbox.sandboxId as string;
      // The session API fails the session after the dial, with no I/O: each turn of the event loop runs its next steps.
      for (let turn = 0; turn < 50 && (await store.getSandbox("id-alice", sandboxId))?.state !== "failed"; turn += 1) await new Promise(setImmediate);
      expect((await store.getSandbox("id-alice", sandboxId))?.state).toBe("failed");
      expect((await audits("computer.op"))[0]).toMatchObject({ detail: { op: "create", ok: false, error: "refused" } });
      expect(link.runs).toEqual([]);
    });

    test("the request is wrong: another backend, extra fields, a computer of another person or a revoked one", async () => {
      expect((await create({ backend: "azure" })).status).toBe(400);
      expect((await create({ repos: [{ repo: "acme/app" }] })).body.error.message).toContain("repos");
      expect((await create({}, { labels: { team: "a" } })).body.error.message).toContain("labels");
      expect((await create({}, { computer: "cmp_00000000000000000000" })).body.error.message).toContain("no such computer");
      const bobs = (await register({ endpoint: "cd".repeat(32) }, "bob")).body.computer.id;
      expect((await create({}, { computer: bobs })).status).toBe(400);
      await call("DELETE", `/v1/computers/${computerId}`);
      expect((await create()).body.error.message).toContain("revoked");
      expect(dialer.ops()).toEqual(["revoked"]);
    });
  });
});
