import { beforeEach, describe, expect, test } from "bun:test";
import { IdentityError, type UserVerifier } from "../src/control/identity.ts";
import { AesSealer } from "../src/control/seal.ts";
import { bridgeStartArgv, ControlPlane } from "../src/control/service.ts";
import { sqliteSessionStore } from "../src/control/sessions/open.ts";
import { SqliteStore } from "../src/control/store.ts";
import { IrohHostDialer, PING_MS, STATUS_KEEP_MS, type HostDialer, type HostTarget } from "../src/control/computers.ts";
import type { HostTimer } from "../src/host/agent.ts";
import type { HostConnection, HostIroh } from "../src/host/protocol.ts";
import { decodeRequest, encodeRequest, endpointOfKey, HostError, signRegistration, verifyRegistration, type HostArgs, type HostOp, type HostResult } from "../src/host/protocol.ts";
import { FakeLink } from "./fake-link.ts";
import { CLIENT_HEADER, VERSION } from "../src/version.ts";


/** The control plane side of the local agent (docs/host-agent.md): computers, their token, the dial, and the web flow. */

/** The iroh key of the agent (an Ed25519 seed), and its endpoint ID. */
const keyOf = (index: number) => index.toString(16).padStart(64, "0");
const AGENT_KEY = keyOf(1);
const AGENT = endpointOfKey(AGENT_KEY);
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
  computer: string;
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

  async call<O extends HostOp>(target: HostTarget, op: O, args: HostArgs<O>, timeoutMs: number): Promise<HostResult<O>> {
    this.calls.push({ endpoint: target.endpoint, computer: target.id, op, args, timeoutMs });
    for (const waiter of this.waiters.filter((entry) => entry.op === op)) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.wake();
    }
    if (this.offline) throw new HostError("unavailable", "no connection to the computer: timed out");
    return (await this.answer(op, args)) as HostResult<O>;
  }

  private waiters: { op: HostOp; wake: () => void }[] = [];
  /** Resolves at the next dial of `op`. */
  dialed(op: HostOp): Promise<void> {
    return new Promise((wake) => this.waiters.push({ op, wake }));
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

  /** `sand host enable`: a challenge for the person, signed with the key of the agent. */
  const register = async (extra: Record<string, unknown> = {}, bearer = "alice", key = AGENT_KEY) => {
    const endpoint = (extra.endpoint as string | undefined) ?? endpointOfKey(key);
    const { challenge } = (await call("POST", "/v1/computers/challenge", {}, bearer)).body;
    const signature = /^[0-9a-f]{64}$/.test(endpoint) ? signRegistration(key, challenge, endpoint) : "x";
    return call("POST", "/v1/computers", { name: "laptop", endpoint, platform: "windows", version: VERSION, challenge, signature, ...extra }, bearer);
  };

  const audits = async (action: string) => (await store.listAudit(200)).filter((entry) => entry.action === action);

  beforeEach(() => make());

  test("a person registers a computer; the token is in the answer only, and the list shows it online", async () => {
    const made = await register();
    expect(made.status).toBe(201);
    expect(made.body.token).toMatch(/^cpt_[A-Za-z0-9_-]{43}$/);
    expect(made.body.controlEndpoint).toBe(dialer.endpoint);
    expect(made.body.computer).toMatchObject({ name: "laptop", platform: "windows", version: VERSION, online: false, revokedAt: null, outdated: false });
    const id = made.body.computer.id as string;
    expect(id).toMatch(/^cmp_[0-9a-f]{20}$/);
    expect(JSON.stringify(await store.getComputer(id))).not.toContain(made.body.token);

    const list = await call("GET", "/v1/computers");
    expect(list.body.available).toBe(true);
    expect(list.body.computers).toEqual([expect.objectContaining({ id, online: true, docker: "ok", checkedAt: now.toISOString() })]);
    expect(dialer.calls).toEqual([{ endpoint: AGENT, computer: id, op: "ping", args: {}, timeoutMs: PING_MS }]);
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
      expect((await register({}, "alice", keyOf(100 + index))).status).toBe(201);
    }
    expect((await register({}, "alice", keyOf(200))).status).toBe(409);

    await make(false);
    expect((await register()).status).toBe(501);
    expect((await call("GET", "/v1/computers")).body).toEqual({ available: false, computers: [] });
  });

  test("two registrations of one endpoint at the same time: the unique index gives 409, not 500", async () => {
    // Both requests pass the check of the live endpoint before either writes (the race).
    store.liveComputerOfEndpoint = async () => null;
    expect((await register()).status).toBe(201);
    const second = await register();
    expect(second).toMatchObject({ status: 409, body: { error: { code: "conflict", message: expect.stringContaining("revoke it first") } } });
    expect(await store.listComputers("id-alice")).toHaveLength(1);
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
    // A token of no computer (for example after a restore of the database): a different code, not a revoke.
    expect(await call("GET", "/v1/computers", undefined, "cpt_not-a-token")).toMatchObject({ status: 401, body: { error: { code: "computer_unknown" } } });
    expect(await call("POST", "/v1/computers/self/hello", {}, "cpt_not-a-token")).toMatchObject({ status: 401, body: { error: { code: "computer_unknown" } } });
  });

  test("a revoke stops the token at once, and tells the agent", async () => {
    const { token, computer } = (await register()).body;
    const revoked = await call("DELETE", `/v1/computers/${computer.id}`);
    expect(revoked.status).toBe(200);
    expect(revoked.body.computer).toMatchObject({ id: computer.id, revokedAt: now.toISOString(), online: false });
    expect(dialer.calls).toEqual([{ endpoint: AGENT, computer: computer.id, op: "revoked", args: {}, timeoutMs: PING_MS }]);
    // The agent deletes its files only for this code (docs/host-agent.md, section 4.5).
    expect(await call("POST", "/v1/computers/self/hello", {}, token)).toMatchObject({ status: 401, body: { error: { code: "computer_revoked" } } });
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

  test("nobody can register the endpoint of a computer of a different person", async () => {
    const alice = await register();
    expect(alice.status).toBe(201);
    // Bob names the endpoint of Alice, with a signature of his own key: refused.
    expect((await register({ endpoint: AGENT }, "bob", keyOf(9))).status).toBe(403);
    // Bob replays the challenge and the signature of Alice: the challenge names Alice.
    const { challenge } = (await call("POST", "/v1/computers/challenge", {})).body;
    const signature = signRegistration(AGENT_KEY, challenge, AGENT);
    const replay = await call("POST", "/v1/computers", { name: "x", endpoint: AGENT, platform: "linux", version: VERSION, challenge, signature }, "bob");
    expect(replay.status).toBe(403);
    expect(replay.body.error.message).toContain("different person");
    // With the key itself (the same computer), a second live registration is refused for each person.
    expect((await register({}, "bob")).status).toBe(409);
    // No challenge, or an old one.
    expect((await call("POST", "/v1/computers", { name: "x", endpoint: endpointOfKey(keyOf(3)), platform: "linux", version: VERSION }, "bob")).status).toBe(400);
    const old = (await call("POST", "/v1/computers/challenge", {}, "bob")).body.challenge;
    now = new Date(now.getTime() + 5 * 60_000 + 1);
    const late = await call("POST", "/v1/computers", { name: "x", endpoint: endpointOfKey(keyOf(3)), platform: "linux", version: VERSION, challenge: old, signature: signRegistration(keyOf(3), old, endpointOfKey(keyOf(3))) }, "bob");
    expect(late.status).toBe(400);
    // After the revoke, the computer can register again.
    await call("DELETE", `/v1/computers/${alice.body.computer.id}`);
    expect((await register({}, "bob")).status).toBe(201);
  });

  test("an agent of an older release: the heartbeat and the revoke pass the version check; the list says outdated", async () => {
    const { token, computer } = (await register({ version: "0.1.0" })).body;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", [CLIENT_HEADER]: "sand/0.1.0" };
    const hello = await service.fetch(new Request("http://control.test/v1/computers/self/hello", { method: "POST", headers, body: "{}" }));
    expect(hello.status).toBe(200);
    expect((await call("GET", "/v1/computers")).body.computers[0]).toMatchObject({ id: computer.id, outdated: true });
    const made = await call("POST", "/v1/sessions", {
      harness: "omp", backend: "docker", mode: "chat", clientRequestId: crypto.randomUUID(),
      sandbox: { new: { name: "fix-login", computer: computer.id } },
    });
    expect(made.status).toBe(400);
    expect(made.body.error.message).toContain("sand update");
    // Another path of the agent still gets the version check.
    const link = await service.fetch(new Request("http://control.test/v1/link", { headers }));
    expect(link.status).toBe(426);
    await call("DELETE", `/v1/computers/${computer.id}`);
    const revoked = await service.fetch(new Request("http://control.test/v1/computers/self/hello", { method: "POST", headers, body: "{}" }));
    expect(revoked.status).toBe(401);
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

    /** Resolves with the sandbox ID when the control plane writes a record with this state. */
    const sandboxState = (state: string) =>
      new Promise<string>((resolve) => {
        const put = store.putSandbox.bind(store);
        store.putSandbox = async (entry) => {
          await put(entry);
          if (entry.state === state) resolve(entry.sandboxId);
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
      const failed = sandboxState("failed");
      const made = await create();
      expect(made.status).toBe(201);
      const sandboxId = made.body.sandbox.sandboxId as string;
      expect(await failed).toBe(sandboxId);
      expect((await audits("computer.op"))[0]).toMatchObject({ detail: { op: "create", ok: false, error: "refused" } });
      expect(link.runs).toEqual([]);
    });

    test("labels and instructions go to the agent as typed fields of create", async () => {
      const started = link.bridgeStarted();
      const made = await create({ instructions: "Use pnpm." }, { labels: { team: "web" } });
      expect(made.status).toBe(201);
      await started;
      const sandboxId = made.body.sandbox.sandboxId as string;
      expect(dialer.calls.map(({ op, args }) => [op, args])).toEqual([
        ["create", { sandboxId, name: "fix-login", harness: "omp", instructions: "Use pnpm.", labels: { team: "web" } }],
      ]);
      // The record of the control plane has the labels too (the list of the web app).
      expect((await call("GET", `/v1/sandboxes/${sandboxId}`)).body.sandbox.labels).toEqual({ team: "web" });
    });

    test("an image of the request goes to the agent; a cloud sandbox takes no image", async () => {
      const started = link.bridgeStarted();
      const made = await create({}, { image: "ghcr.io/acme/dev:1" });
      expect(made.status).toBe(201);
      await started;
      expect(dialer.calls.map(({ op, args }) => [op, args])).toEqual([
        ["create", { sandboxId: made.body.sandbox.sandboxId, name: "fix-login", harness: "omp", image: "ghcr.io/acme/dev:1" }],
      ]);
      expect((await create({}, { image: "--privileged" })).status).toBe(400);
      expect((await create({ sandbox: { new: { image: "ghcr.io/acme/dev:1" } } })).body.error.message).toContain('"image" is only for a new sandbox on a computer');
    });

    test("the agent sets only the state, the endpoint and the credentials of the record; the endpoint one time", async () => {
      const started = link.bridgeStarted();
      const made = await create();
      await started;
      const sandboxId = made.body.sandbox.sandboxId as string;
      const put = await call("PUT", `/v1/sandboxes/${sandboxId}`, { state: "stopped", name: "other", labels: { a: "b" }, command: "evil" }, token);
      expect(put.status).toBe(200);
      expect(await store.getSandbox("id-alice", sandboxId)).toMatchObject({ name: "fix-login", state: "stopped", command: null });
      // A stolen token cannot send the chat of the session to another endpoint.
      expect((await call("PUT", `/v1/sandboxes/${sandboxId}`, { endpoint: "ad".repeat(32) }, token)).status).toBe(409);
      expect((await store.getSandbox("id-alice", sandboxId))?.endpoint).toBe(SANDBOX_LINK);
    });

    test("a delete removes the link of the sandbox to the computer, and a revoke ends the sandbox tokens of the computer", async () => {
      const first = link.bridgeStarted();
      const made = await create();
      await first;
      const sandboxId = made.body.sandbox.sandboxId as string;
      const issued = await call("POST", `/v1/sandboxes/${sandboxId}/token`, {}, token);
      expect(issued.status).toBe(201);
      const sandboxToken = issued.body.token as string;
      expect((await call("PUT", `/v1/sandboxes/${sandboxId}`, { state: "running" }, sandboxToken)).status).toBe(200);

      await call("DELETE", `/v1/computers/${computerId}`);
      expect((await call("PUT", `/v1/sandboxes/${sandboxId}`, { state: "running" }, sandboxToken)).status).toBe(401);
    });

    test("after a delete, the token of the computer gets no sandbox token for that sandbox", async () => {
      const first = link.bridgeStarted();
      const made = await create();
      await first;
      const sandboxId = made.body.sandbox.sandboxId as string;
      expect((await call("DELETE", `/v1/sandboxes/${sandboxId}`)).status).toBe(200);
      expect(await store.computerOfSandbox("id-alice", sandboxId)).toBeNull();
      expect((await call("POST", `/v1/sandboxes/${sandboxId}/token`, {}, token)).status).toBe(403);
    });

    test("a create that times out: the control plane dials delete, which cancels the create on the computer", async () => {
      dialer.answer = async (op, args) => {
        if (op === "create") throw new HostError("unavailable", "the computer did not answer in 300 s");
        return { sandboxId: (args as { sandboxId: string }).sandboxId, state: "deleted" };
      };
      const deleted = dialer.dialed("delete");
      const made = await create();
      const sandboxId = made.body.sandbox.sandboxId as string;
      await deleted;
      expect((await store.getSandbox("id-alice", sandboxId))?.state).toBe("failed");
      expect(dialer.calls.map(({ op, args }) => [op, args])).toEqual([
        ["create", expect.objectContaining({ sandboxId })],
        ["delete", { sandboxId }],
      ]);
    });

    test("a delete while the record is creating: not found on the computer is not a success", async () => {
      let finish: () => void = () => {};
      dialer.answer = async (op, args) => {
        const { sandboxId } = args as { sandboxId: string };
        if (op === "create") return new Promise((resolve) => (finish = () => resolve({ sandboxId, state: "running", endpoint: null })));
        throw new HostError("not_found", "this computer has no sandbox");
      };
      const dialed = dialer.dialed("create");
      const made = await create();
      const sandboxId = made.body.sandbox.sandboxId as string;
      await dialed;
      const kept = await call("DELETE", `/v1/sandboxes/${sandboxId}`);
      expect(kept.status).toBe(502);
      expect((await store.getSandbox("id-alice", sandboxId))?.state).toBe("creating");
      finish();
    });

    test("the request is wrong: another backend, extra fields, a computer of another person or a revoked one", async () => {
      expect((await create({ backend: "azure" })).status).toBe(400);
      expect((await create({ mcp: { servers: {} } })).body.error.message).toContain("mcp");
      expect((await create({}, { from: "sbx_00000000000000000000" })).body.error.message).toContain("from");
      expect((await create({}, { labels: { "sand.computer": "cmp_00000000000000000001" } })).status).toBe(400);
      expect((await create({}, { computer: "cmp_00000000000000000000" })).body.error.message).toContain("no such computer");
      const bobs = (await register({}, "bob", keyOf(7))).body.computer.id;
      expect((await create({}, { computer: bobs })).status).toBe(400);
      await call("DELETE", `/v1/computers/${computerId}`);
      expect((await create()).body.error.message).toContain("revoked");
      expect(dialer.ops()).toEqual(["revoked"]);
    });
  });
});

describe("the frames and the registration proof of sand/host/1", () => {
  test("a request names the computer; a request with no computer or a wrong one is refused", () => {
    const id = "cmp_0123456789abcdef0123";
    expect(decodeRequest(encodeRequest(id, "ping", {}))).toEqual({ computer: id, op: "ping", args: {} });
    expect(() => decodeRequest(new TextEncoder().encode(JSON.stringify({ v: 1, op: "ping", args: {} })))).toThrow(HostError);
    expect(() => decodeRequest(new TextEncoder().encode(JSON.stringify({ v: 1, computer: "x", op: "ping", args: {} })))).toThrow(HostError);
  });

  test("only the key of the endpoint signs its registration", () => {
    const endpoint = endpointOfKey(AGENT_KEY);
    const signature = signRegistration(AGENT_KEY, "c1", endpoint);
    expect(verifyRegistration(endpoint, "c1", signature)).toBe(true);
    expect(verifyRegistration(endpoint, "c2", signature)).toBe(false);
    expect(verifyRegistration(endpointOfKey(keyOf(2)), "c1", signature)).toBe(false);
    expect(verifyRegistration(endpoint, "c1", "x")).toBe(false);
  });
});

describe("the dial over iroh", () => {
  /** A clock that fires only when the test says. */
  const clock = () => {
    const pending: { ms: number; done: () => void; cancelled: boolean }[] = [];
    const timer: HostTimer = (ms, done) => {
      const entry = { ms, done, cancelled: false };
      pending.push(entry);
      return { cancel: () => void (entry.cancelled = true) };
    };
    return { timer, pending, fire: () => pending.filter((entry) => !entry.cancelled).forEach((entry) => entry.done()) };
  };
  /** An iroh library with no network: `connect` gives the connection of the test when it says. */
  const fakeIroh = (connect: () => Promise<HostConnection>): HostIroh => ({
    Endpoint: {
      bind: async () => ({
        id: () => ({ toString: () => "ee".repeat(32) }),
        acceptNext: async () => null,
        online: async () => {},
        connect,
        close: async () => {},
      }),
    },
    EndpointAddr: class {} as unknown as HostIroh["EndpointAddr"],
    EndpointId: { fromString: (value: string) => value },
  });
  const connection = (closes: string[]) => ({
    remoteId: () => ({ toString: () => AGENT }),
    // The agent never answers.
    openBi: () => new Promise<never>(() => {}),
    acceptBi: () => new Promise<never>(() => {}),
    closed: () => new Promise<string>(() => {}),
    close: (_code: bigint, reason: number[]) => void closes.push(new TextDecoder().decode(new Uint8Array(reason))),
  });

  test("a time-out closes the connection to the computer", async () => {
    const { timer, pending, fire } = clock();
    const closes: string[] = [];
    const opened = Promise.withResolvers<void>();
    const dialer = await IrohHostDialer.start("11".repeat(32), async () => fakeIroh(async () => (opened.resolve(), connection(closes))), timer);
    const result = dialer.call({ id: "cmp_0123456789abcdef0123", endpoint: AGENT }, "ping", {}, PING_MS).catch((error: unknown) => error);
    await opened.promise;
    expect(pending.map((entry) => entry.ms)).toEqual([PING_MS]);
    fire();
    expect(await result).toMatchObject({ code: "unavailable", message: "the computer did not answer in 5 s" });
    expect(closes).toEqual(["timed out"]);
  });

  test("a connection that opens after the time-out is closed at once", async () => {
    const { timer, fire } = clock();
    const closes: string[] = [];
    const late = Promise.withResolvers<HostConnection>();
    const dialer = await IrohHostDialer.start("11".repeat(32), async () => fakeIroh(() => late.promise), timer);
    const result = dialer.call({ id: "cmp_0123456789abcdef0123", endpoint: AGENT }, "ping", {}, PING_MS).catch((error: unknown) => error);
    fire();
    expect(await result).toMatchObject({ code: "unavailable" });
    const settled = Promise.withResolvers<void>();
    const conn = connection(closes);
    late.resolve({ ...conn, close: (code, reason) => (conn.close(code, reason), settled.resolve()) });
    await settled.promise;
    expect(closes).toEqual(["timed out"]);
  });
});
