import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBackend } from "../src/backends/fake.ts";
import { Catalog } from "../src/engine/catalog.ts";
import { Engine } from "../src/engine/engine.ts";
import { agentKey, CLOSE_MS, forgetComputer, heartbeat, HostAgent, onHeartbeat, type HeartbeatResult, hostDir, MAX_CONNECTIONS, PARENT_CHECK_MS, privateAclCommand, processRuns, readComputer, REQUEST_MS, watchParent, windowsUser, writeComputer, type HostTimer } from "../src/host/agent.ts";
import { HOST_LIMITS, HostOps, imageList } from "../src/host/ops.ts";
import type { RepositoryCheck } from "../src/contract/repo-spec.ts";
import { INSTRUCTIONS_PATHS } from "../src/control/instructions.ts";
import type { ExecRequest } from "../src/contract/types.ts";
import {
  COMPUTER_LABEL,
  decodeReply,
  decodeRequest,
  encodeRequest,
  HostError,
  hostKey,
  MAX_SANDBOXES,
  type HostConnection,
  type HostReply,
} from "../src/host/protocol.ts";

/** The local agent (docs/host-agent.md): the fixed list of operations, its checks, and its files. */

const CONTROL = "ee".repeat(32);
const COMPUTER = "cmp_0123456789abcdef0123";
const id = (n: number) => `sbx_${n.toString(16).padStart(20, "0")}`;
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe("the local agent", () => {
  let engine: Engine;
  let reports: { id: string; state: string; endpoint?: string | null }[];
  let connected: string[];
  /** The steps of connect, the wait for the address record, and the report, in order. */
  let order: string[];
  let revoked: number;
  let lines: string[];
  let agent: HostAgent;
  let ops: HostOps;
  /** What `connect` does after it records the sandbox (a test makes it wait or fail). */
  let onConnect: () => Promise<void>;
  let execs: { id: string; argv: string[] }[];
  /** Exit code of the clone steps. */
  let cloneExit: number;
  /** What the check of a repository waits for (a test holds a create there). */
  let onCheck: () => Promise<void>;
  /** The Docker objects of each sandbox ID that exist before the create. */
  let objects: Record<string, Array<{ name: string; labels: Record<string, string> }>>;
  /** Why the agent does no operation now (null: it works). */
  let blocked: string | null;

  beforeEach(() => {
    engine = new Engine({ catalog: new Catalog(":memory:"), backends: [new FakeBackend({ kind: "docker" })] });
    reports = [];
    connected = [];
    order = [];
    revoked = 0;
    lines = [];
    execs = [];
    cloneExit = 0;
    onConnect = async () => {};
    onCheck = async () => {};
    objects = {};
    blocked = null;
    const exec = engine.exec.bind(engine);
    engine.exec = async (nameOrId: string, request: ExecRequest) => {
      if (request.argv[0] === "sh" && request.argv[3] === "sh") {
        execs.push({ id: nameOrId, argv: request.argv.slice(4) });
        return { exitCode: cloneExit, stdout: new Uint8Array(), stderr: new TextEncoder().encode(cloneExit ? "fatal: no access\n" : "") };
      }
      return exec(nameOrId, request);
    };
    ops = new HostOps({
      engine,
      computerId: COMPUTER,
      images: imageList(["ghcr.io/acme/dev:1"]),
      credentials: "outside",
      version: "0.34.0",
      platform: "windows",
      docker: async () => "ok",
      connect: async (record) => {
        connected.push(record.id);
        order.push("connect");
        await onConnect();
        return "ce".repeat(32);
      },
      published: async (endpoint) => {
        order.push(`published ${endpoint.slice(0, 4)}`);
      },
      checkRepository: async (repo): Promise<RepositoryCheck> => {
        await onCheck();
        return { repo, key: `github.com/${repo}`, host: "github.com", login: "ok", reachable: true, cloneUrl: `https://github.com/${repo}.git` } as unknown as RepositoryCheck;
      },
      objectsOf: async (sandboxId) => objects[sandboxId] ?? [],
      log: (line) => lines.push(line),
      report: async (record, endpoint) => {
        reports.push({ id: record.id, state: record.state, ...(endpoint !== undefined ? { endpoint } : {}) });
        order.push(`report ${record.state}`);
      },
    });
    agent = new HostAgent({
      ops,
      computerId: () => COMPUTER,
      controlEndpoint: () => CONTROL,
      revoked: () => void (revoked += 1),
      blocked: () => blocked,
      log: (line) => lines.push(line),
    });
  });

  const send = async (op: string, args: unknown): Promise<HostReply> => decodeReply((await agent.handle(bytes({ v: 1, computer: COMPUTER, op, args }))).reply);
  const refusal = (reply: HostReply) => (reply.ok ? null : reply.error.code);

  test("an operation outside the list, or an argument outside the schema, is refused before any work", async () => {
    for (const [op, args] of [
      ["exec", { sandboxId: id(1), argv: ["sh"] }],
      ["docker", { args: ["run", "--privileged", "alpine"] }],
      ["toString", {}],
      ["__proto__", {}],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", mounts: ["/:/host"] }],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", image: "--privileged" }],
      ["create", { sandboxId: id(1), name: "a", harness: "omp", env: { A: "1" } }],
      ["create", { sandboxId: "sbx_../../etc", name: "a", harness: "omp" }],
      ["start", { sandboxId: id(1), command: ["sh"] }],
      ["ping", { extra: true }],
    ] as const) {
      const reply = await send(op, args);
      expect([op, refusal(reply)]).toEqual([op, "refused"]);
    }
    for (const raw of ["not json", `{"v":2,"computer":"${COMPUTER}","op":"ping","args":{}}`, `{"v":1,"computer":"${COMPUTER}","op":"ping"}`, '{"v":1,"op":"ping","args":{}}', "[]"]) {
      expect(refusal(decodeReply((await agent.handle(new TextEncoder().encode(raw))).reply))).toBe("refused");
    }
    expect(engine.list()).toEqual([]);
    expect(reports).toEqual([]);
  });

  test("the agent accepts only the endpoint of the control plane", () => {
    expect(agent.accepts(CONTROL)).toBe(true);
    expect(agent.accepts(CONTROL.toUpperCase())).toBe(true);
    expect(agent.accepts("ab".repeat(32))).toBe(false);
  });

  test("a connection from another endpoint is closed before a byte is read", async () => {
    const closes: bigint[] = [];
    let read = false;
    const connection = {
      remoteId: () => ({ toString: () => "ab".repeat(32) }),
      acceptBi: async () => {
        read = true;
        throw new Error("must not read");
      },
      close: (code: bigint) => closes.push(code),
    } as unknown as HostConnection;
    await agent.serve(connection);
    expect(read).toBe(false);
    expect(closes).toEqual([1n]);
    expect(lines[0]).toContain("refused a connection");
  });

  test("create, stop, start, agent and delete, on the sandboxes of this agent only", async () => {
    const made = await send("create", { sandboxId: id(1), name: "fix-login", harness: "omp" });
    expect(made).toEqual({ v: 1, ok: true, result: { sandboxId: id(1), state: "running", endpoint: "ce".repeat(32) } });
    const record = engine.get(id(1));
    expect(record.spec).toMatchObject({
      name: "fix-login", backend: "docker", image: "sand-base:latest", harness: "omp", credentials: "outside",
      labels: { [COMPUTER_LABEL]: COMPUTER }, limits: HOST_LIMITS, egress: { mode: "open", allowHosts: [] },
    });
    expect(connected).toEqual([id(1)]);
    expect(reports).toEqual([{ id: id(1), state: "running", endpoint: "ce".repeat(32) }]);

    expect(await send("stop", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "stopped" } });
    expect(refusal(await send("agent", { sandboxId: id(1) }))).toBe("bad_state");
    expect(await send("start", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "running" } });
    expect(await send("agent", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "running", endpoint: "ce".repeat(32) } });
    expect(reports.map((entry) => entry.state)).toEqual(["running", "stopped", "running", "running"]);
    // The control plane gets an endpoint only after the pkarr relay has its address record (src/host/record.ts).
    expect(order).toEqual(["connect", "published cece", "report running", "report stopped", "report running", "connect", "published cece", "report running"]);

    // A sandbox of "sand new" on the same computer is not found for the agent.
    const own = await engine.create({ name: "mine", backend: "docker", image: "sand-base:latest" });
    for (const op of ["start", "stop", "delete", "agent"]) expect(refusal(await send(op, { sandboxId: own.id }))).toBe("not_found");
    expect(engine.get(own.id).state).toBe("running");

    expect(await send("ping", {})).toEqual({ v: 1, ok: true, result: { version: "0.34.0", platform: "windows", docker: "ok", sandboxes: 1 } });
    expect(await send("delete", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "deleted" } });
    expect(engine.list().map((entry) => entry.id)).toEqual([own.id]);
  });

  test("create: only an image of the list, a chat harness, a new ID, and at most 10 sandboxes", async () => {
    expect(refusal(await send("create", { sandboxId: id(1), name: "a", harness: "omp", image: "alpine:latest" }))).toBe("refused");
    expect(refusal(await send("create", { sandboxId: id(1), name: "a", harness: "nope" }))).toBe("refused");
    expect(await send("create", { sandboxId: id(1), name: "a", harness: "omp", image: "ghcr.io/acme/dev:1" })).toMatchObject({ ok: true });
    expect(engine.get(id(1)).spec.image).toBe("ghcr.io/acme/dev:1");
    expect(refusal(await send("create", { sandboxId: id(1), name: "b", harness: "omp" }))).toBe("conflict");
    for (let n = 2; n <= MAX_SANDBOXES; n += 1) expect(await send("create", { sandboxId: id(n), name: `s${n}`, harness: "omp" })).toMatchObject({ ok: true });
    expect(refusal(await send("create", { sandboxId: id(99), name: "over", harness: "omp" }))).toBe("conflict");
  });

  test("the limit of 10 counts the creates that run now: two creates at the same time do not both pass", async () => {
    for (let n = 1; n < MAX_SANDBOXES; n += 1) expect(await send("create", { sandboxId: id(n), name: `s${n}`, harness: "omp" })).toMatchObject({ ok: true });
    // The tenth create waits in the check of its repository: it has no container yet.
    const gate = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    onCheck = () => {
      held.resolve();
      return gate.promise;
    };
    const tenth = send("create", { sandboxId: id(10), name: "s10", harness: "omp", repos: [{ repo: "acme/app" }] });
    await held.promise;
    onCheck = async () => {};
    expect(await send("create", { sandboxId: id(11), name: "s11", harness: "omp" })).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringContaining(`${MAX_SANDBOXES} sandboxes`) } });
    gate.resolve();
    expect(await tenth).toMatchObject({ ok: true });
    expect(ops.own()).toHaveLength(MAX_SANDBOXES);
  });

  test("an ID with Docker objects that the agent did not make (a sandbox of sand new with another SAND_HOME) is refused", async () => {
    objects[id(1)] = [{ name: `sand-${id(1)}-workspace`, labels: { "sand.sandbox": id(1) } }];
    expect(await send("create", { sandboxId: id(1), name: "a", harness: "omp" })).toMatchObject({
      ok: false, error: { code: "conflict", message: expect.stringContaining(`sand-${id(1)}-workspace`) },
    });
    expect(engine.list()).toEqual([]);
    // An object of a different computer is not of this agent either.
    objects[id(2)] = [{ name: "sand-x-g1", labels: { [COMPUTER_LABEL]: "cmp_ffffffffffffffffffff" } }];
    expect(refusal(await send("create", { sandboxId: id(2), name: "b", harness: "omp" }))).toBe("conflict");
    // The objects of this agent (a create of this ID that failed before) do not stop it.
    objects[id(3)] = [{ name: `sand-${id(3)}-workspace`, labels: { [COMPUTER_LABEL]: COMPUTER } }];
    expect(await send("create", { sandboxId: id(3), name: "c", harness: "omp" })).toMatchObject({ ok: true });
  });

  test("a blocked agent (a 401 with no code of sand at the heartbeat) does no operation, but still takes revoked", async () => {
    blocked = "the control plane did not take the token of this computer at the last heartbeat (status 401)";
    for (const [op, args] of [["create", { sandboxId: id(1), name: "a", harness: "omp" }], ["ping", {}], ["stop", { sandboxId: id(1) }]] as const) {
      expect(await send(op, args)).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining("status 401") } });
    }
    expect(engine.list()).toEqual([]);
    const answer = await agent.handle(encodeRequest(COMPUTER, "revoked", {}));
    expect(answer.revoked).toBe(true);
    blocked = null;
    expect(await send("ping", {})).toMatchObject({ ok: true });
  });

  test("a request for a different computer is refused before any work", async () => {
    const other = "cmp_ffffffffffffffffffff";
    for (const [op, args] of [["create", { sandboxId: id(1), name: "a", harness: "omp" }], ["revoked", {}], ["ping", {}]] as const) {
      const answer = await agent.handle(encodeRequest(other, op, args as never));
      expect(answer.revoked).toBe(false);
      expect(refusal(decodeReply(answer.reply))).toBe("refused");
    }
    expect(engine.list()).toEqual([]);
  });

  test("create with labels, instructions and repositories: the steps of sand new, in the sandbox", async () => {
    const made = await send("create", {
      sandboxId: id(1), name: "fix-login", harness: "omp",
      labels: { team: "web" }, instructions: "Use pnpm.", repos: [{ repo: "acme/app", ref: "main" }],
    });
    expect(made).toMatchObject({ ok: true, result: { state: "running" } });
    expect(engine.get(id(1)).spec.labels).toEqual({ team: "web", [COMPUTER_LABEL]: COMPUTER });
    for (const path of INSTRUCTIONS_PATHS) expect(new TextDecoder().decode(await engine.getFile(id(1), path))).toContain("Use pnpm.");
    expect(execs.map((entry) => entry.argv[0])).toContain("git");
    expect(execs.some((entry) => entry.argv.includes("https://github.com/acme/app.git"))).toBe(true);
    // The endpoint goes to the control plane after the clone.
    expect(reports).toEqual([{ id: id(1), state: "running", endpoint: "ce".repeat(32) }]);
    // The label of the computer is not the choice of the control plane.
    expect(refusal(await send("create", { sandboxId: id(2), name: "b", harness: "omp", labels: { "sand.computer": "cmp_ffffffffffffffffffff" } }))).toBe("refused");
  });

  test("a create that fails after the container (a clone, the connect) deletes the container", async () => {
    cloneExit = 128;
    const failed = await send("create", { sandboxId: id(1), name: "a", harness: "omp", repos: [{ repo: "acme/app" }] });
    expect(failed).toMatchObject({ ok: false, error: { code: "backend", message: expect.stringContaining("fatal: no access") } });
    expect(engine.list()).toEqual([]);
    cloneExit = 0;
    onConnect = async () => {
      throw new Error("the control plane did not answer");
    };
    expect(refusal(await send("create", { sandboxId: id(2), name: "b", harness: "omp" }))).toBe("backend");
    expect(engine.list()).toEqual([]);
    expect(reports).toEqual([]);
  });

  test("a delete during a create cancels it: the create removes the container and fails", async () => {
    let release: () => void = () => {};
    const connecting = new Promise<void>((resolve) => {
      onConnect = () => {
        resolve();
        return new Promise<void>((done) => (release = done));
      };
    });
    const creating = send("create", { sandboxId: id(1), name: "a", harness: "omp" });
    await connecting;
    expect(engine.list().map((entry) => entry.id)).toEqual([id(1)]);
    expect(await send("delete", { sandboxId: id(1) })).toMatchObject({ ok: true, result: { state: "deleted" } });
    release();
    expect(refusal(await creating)).toBe("conflict");
    expect(engine.list()).toEqual([]);
    expect(reports).toEqual([]);
  });

  test("after a revoke the agent stops its sandboxes; a sandbox of sand new stays on", async () => {
    await send("create", { sandboxId: id(1), name: "a", harness: "omp" });
    await send("create", { sandboxId: id(2), name: "b", harness: "omp" });
    await send("stop", { sandboxId: id(2) });
    const own = await engine.create({ name: "mine", backend: "docker", image: "sand-base:latest" });
    expect(await ops.stopAll()).toEqual([id(1)]);
    expect(engine.get(id(1)).state).toBe("stopped");
    expect(engine.get(own.id).state).toBe("running");
  });

  test("revoked: the answer, then the agent stops", async () => {
    const answer = await agent.handle(encodeRequest(COMPUTER, "revoked", {}));
    expect(answer.revoked).toBe(true);
    expect(decodeReply(answer.reply)).toEqual({ v: 1, ok: true, result: {} });
    // The stop is after the answer is sent (serve).
    expect(revoked).toBe(0);
    const writes: number[][] = [];
    const connection = {
      remoteId: () => ({ toString: () => CONTROL }),
      acceptBi: async () => ({
        recv: { readToEnd: async () => [...encodeRequest(COMPUTER, "revoked", {})] },
        send: { writeAll: async (data: number[]) => void writes.push(data), finish: async () => {} },
      }),
      closed: async () => "closed",
      close: () => {},
    } as unknown as HostConnection;
    await agent.serve(connection);
    expect(decodeReply(new Uint8Array(writes[0]!))).toEqual({ v: 1, ok: true, result: {} });
    expect(revoked).toBe(1);
  });

  /** A clock of the test: the timers run when the test says. */
  const clock = () => {
    const timers: { ms: number; done: () => void; live: boolean }[] = [];
    const timer: HostTimer = (ms, done) => {
      const entry = { ms, done, live: true };
      timers.push(entry);
      return { cancel: () => void (entry.live = false) };
    };
    const fire = (ms: number) => {
      for (const entry of timers.filter((item) => item.live && item.ms === ms)) {
        entry.live = false;
        entry.done();
      }
    };
    return { timer, fire, live: () => timers.filter((entry) => entry.live).map((entry) => entry.ms) };
  };

  test("a connection that sends no request in 30 s, or does not close, is closed", async () => {
    const time = clock();
    const slow = new HostAgent({ ops, computerId: () => COMPUTER, controlEndpoint: () => CONTROL, revoked: () => {}, log: (line) => lines.push(line), timer: time.timer });
    const closes: bigint[] = [];
    let reading: () => void = () => {};
    const read = new Promise<void>((resolve) => (reading = resolve));
    const silent = {
      remoteId: () => ({ toString: () => CONTROL }),
      acceptBi: async () => ({
        recv: { readToEnd: () => (reading(), new Promise<number[]>(() => {})) },
        send: { writeAll: async () => {}, finish: async () => {} },
      }),
      close: (code: bigint) => void closes.push(code),
    } as unknown as HostConnection;
    const served = slow.serve(silent);
    await read;
    expect(time.live()).toEqual([REQUEST_MS]);
    time.fire(REQUEST_MS);
    await served;
    expect(closes).toEqual([0n]);
    expect(lines.at(-1)).toContain("the request took more than 30 s");

    let closing: () => void = () => {};
    const waits = new Promise<void>((resolve) => (closing = resolve));
    const open = {
      remoteId: () => ({ toString: () => CONTROL }),
      acceptBi: async () => ({
        recv: { readToEnd: async () => [...encodeRequest(COMPUTER, "ping", {})] },
        send: { writeAll: async () => {}, finish: async () => {} },
      }),
      closed: () => (closing(), new Promise<string>(() => {})),
      close: (code: bigint) => void closes.push(code),
    } as unknown as HostConnection;
    const second = slow.serve(open);
    await waits;
    time.fire(CLOSE_MS);
    await second;
    expect(closes).toEqual([0n, 0n]);
    expect(time.live()).toEqual([]);
  });

  test("at most 16 connections at the same time; one more is refused", async () => {
    const time = clock();
    const capped = new HostAgent({ ops, computerId: () => COMPUTER, controlEndpoint: () => CONTROL, revoked: () => {}, log: (line) => lines.push(line), timer: time.timer });
    const refused: number[] = [];
    let next = 0;
    let more: () => void = () => {};
    const handshakes: (() => void)[] = [];
    const total = MAX_CONNECTIONS + 1;
    const allSeen = new Promise<void>((resolve) => (more = resolve));
    const endpoint = {
      acceptNext: async () => {
        if (next === total) {
          more();
          return null;
        }
        const index = next++;
        return {
          // The handshakes never end: each holds its place.
          accept: () => new Promise((resolve) => handshakes.push(() => resolve({ connect: async () => { throw new Error("gone"); } }))),
          refuse: async () => void refused.push(index),
        };
      },
    } as unknown as Parameters<HostAgent["listen"]>[0];
    await capped.listen(endpoint);
    await allSeen;
    expect(refused).toEqual([MAX_CONNECTIONS]);
    expect(lines).toContain(`refused a connection: ${MAX_CONNECTIONS} connections are open`);
    expect(time.live()).toHaveLength(MAX_CONNECTIONS);
    expect(handshakes).toHaveLength(MAX_CONNECTIONS);
  });
});

describe("the protocol", () => {
  test("a request round trip and the reply codes", () => {
    expect(decodeRequest(encodeRequest(COMPUTER, "start", { sandboxId: id(3) }))).toEqual({ computer: COMPUTER, op: "start", args: { sandboxId: id(3) } });
    // An unknown error code becomes "backend"; a reply that is not of the protocol is an error.
    expect(decodeReply(bytes({ v: 1, ok: false, error: { code: "evil", message: "x" } }))).toEqual({ v: 1, ok: false, error: { code: "backend", message: "x" } });
    expect(() => decodeReply(bytes({ v: 2, ok: true }))).toThrow(HostError);
    expect(() => decodeReply(new TextEncoder().encode("<html>"))).toThrow(HostError);
  });

  test("the host key comes from the link key and differs from it", () => {
    const link = "11".repeat(32);
    expect(hostKey(link)).toMatch(/^[0-9a-f]{64}$/);
    expect(hostKey(link)).not.toBe(link);
    expect(hostKey(link)).toBe(hostKey(link));
    expect(hostKey("22".repeat(32))).not.toBe(hostKey(link));
  });
});

describe("the files and the heartbeat of the agent", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sand-host-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("the key, the record and the token; forget removes them", () => {
    const key = agentKey(home);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(agentKey(home)).toBe(key);
    expect(readComputer(home)).toBeNull();
    writeComputer(home, { id: COMPUTER, name: "laptop", control: "https://control.test", controlEndpoint: CONTROL, images: ["sand-base:latest"] }, "cpt_secret");
    expect(readComputer(home)).toEqual({ computer: expect.objectContaining({ id: COMPUTER, controlEndpoint: CONTROL }), token: "cpt_secret" });
    expect(readFileSync(join(hostDir(home), "computer.json"), "utf8")).not.toContain("cpt_secret");
    if (process.platform !== "win32") expect(statSync(join(hostDir(home), "token")).mode & 0o777).toBe(0o600);
    else {
      // Windows: only the person has rights on the token (no inherited rights of Users or Authenticated Users).
      const acl = Bun.spawnSync(["icacls", join(hostDir(home), "token")], { stdout: "pipe" }).stdout.toString();
      expect(acl).toContain(windowsUser());
      expect(acl).not.toMatch(/Users:|Authenticated Users|Everyone|\(I\)/);
    }
    forgetComputer(home);
    expect(readComputer(home)).toBeNull();
    expect(existsSync(join(hostDir(home), "key"))).toBe(false);
  });

  test("the Windows command of a private file: no inherited rights, full rights of the person only", () => {
    expect(privateAclCommand("C:\\sand\\host\\token.new", "CORP\\ann")).toEqual(["icacls", "C:\\sand\\host\\token.new", "/inheritance:r", "/grant:r", "CORP\\ann:F"]);
    expect(windowsUser({ USERDOMAIN: "CORP" }, "ann")).toBe("CORP\\ann");
    expect(windowsUser({}, "ann")).toBe("ann");
  });

  test("the agent stops when its parent ends (schtasks /End ends conhost.exe only)", async () => {
    const pending: { ms: number; done: () => void; cancelled: boolean }[] = [];
    const timer: HostTimer = (ms, done) => {
      const entry = { ms, done, cancelled: false };
      pending.push(entry);
      return { cancel: () => void (entry.cancelled = true) };
    };
    const fire = () => {
      const entry = pending.shift()!;
      if (!entry.cancelled) entry.done();
    };
    let parentRuns = true;
    const checked: number[] = [];
    let gone = 0;
    const watch = watchParent(4242, () => void (gone += 1), { runs: (pid) => (checked.push(pid), parentRuns), timer });
    expect(pending.map((entry) => entry.ms)).toEqual([PARENT_CHECK_MS]);
    fire();
    fire();
    expect([checked, gone]).toEqual([[4242, 4242], 0]);
    parentRuns = false;
    fire();
    expect([checked.length, gone, pending.length]).toEqual([3, 1, 0]);

    // A stop of the agent for another reason ends the checks.
    const other = watchParent(4242, () => void (gone += 1), { runs: () => false, timer });
    other.cancel();
    fire();
    expect(gone).toBe(1);
    watch.cancel();

    // The real check: this process runs; a process that has ended does not.
    expect(processRuns(process.pid)).toBe(true);
    const ended = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
    await ended.exited;
    expect(processRuns(ended.pid)).toBe(false);
  });

  test("the heartbeat: ok with the host endpoint, revoked on 401, failed otherwise", async () => {
    const seen: Request[] = [];
    const answer = (status: number, body: unknown) => (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Request(input as string, init));
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    const facts = { version: "0.34.0", platform: "linux" };
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(200, { controlEndpoint: CONTROL }))).toEqual({ kind: "ok", controlEndpoint: CONTROL });
    expect(seen[0]!.url).toBe("https://control.test/v1/computers/self/hello");
    expect(seen[0]!.headers.get("authorization")).toBe("Bearer cpt_x");
    // Only the error code of sand is a revoke or an unknown computer.
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(401, { error: { code: "computer_revoked", message: "x" } }))).toEqual({ kind: "revoked" });
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(401, { error: { code: "computer_unknown", message: "x" } }))).toEqual({ kind: "unknown" });
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(401, {}))).toEqual({ kind: "unauthorized", reason: "status 401 with no error code of sand" });
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(401, { error: { code: "unauthenticated" } }))).toEqual({ kind: "unauthorized", reason: "status 401 (unauthenticated)" });
    // A proxy in front of the control plane: a 401 with an HTML page.
    const proxy = (async () => new Response("<html>401 Authorization Required</html>", { status: 401 })) as unknown as typeof fetch;
    expect(await heartbeat("https://control.test", "cpt_x", facts, proxy)).toEqual({ kind: "unauthorized", reason: "status 401 with no error code of sand" });
    expect(await heartbeat("https://control.test", "cpt_x", facts, answer(503, {}))).toEqual({ kind: "failed", reason: "status 503" });
    const down = (async () => {
      throw new Error("no network");
    }) as unknown as typeof fetch;
    expect(await heartbeat("https://control.test", "cpt_x", facts, down)).toEqual({ kind: "failed", reason: "no network" });
  });

  test("after a heartbeat: only a revoke deletes; a 401 of a proxy blocks until a good heartbeat; an unknown computer keeps its files", async () => {
    writeComputer(home, { id: COMPUTER, name: "laptop", control: "https://control.test", controlEndpoint: CONTROL, images: ["sand-base:latest"] }, "cpt_secret");
    agentKey(home);
    const steps: string[] = [];
    let blocked = null as string | null;
    const parts = {
      revoke: async () => {
        steps.push("revoke");
        forgetComputer(home);
      },
      unknown: async () => void steps.push("unknown"),
      block: (reason: string | null) => {
        blocked = reason;
        steps.push(`block ${reason === null ? "off" : "on"}`);
      },
      endpoint: (value: string) => void steps.push(`endpoint ${value.slice(0, 4)}`),
      log: () => {},
    };
    const after = (result: HeartbeatResult) => onHeartbeat(result, { controlEndpoint: CONTROL }, parts);

    await after({ kind: "unauthorized", reason: "status 401 with no error code of sand" });
    expect(blocked).toContain("status 401");
    await after({ kind: "failed", reason: "no network" });
    expect(blocked).not.toBeNull();
    await after({ kind: "unknown" });
    // No revoke yet: the key, the record and the token stay.
    expect(readComputer(home)).not.toBeNull();
    expect(existsSync(join(hostDir(home), "key"))).toBe(true);
    await after({ kind: "ok", controlEndpoint: "dd".repeat(32) });
    expect(blocked).toBeNull();
    expect(steps).toEqual(["block on", "unknown", "block off", "endpoint dddd"]);

    await after({ kind: "revoked" });
    expect(steps.at(-1)).toBe("revoke");
    expect(readComputer(home)).toBeNull();
  });
});
